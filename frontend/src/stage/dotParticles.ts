import * as THREE from 'three';
import type { DotStageParticleDesc } from '../types/contracts';
import { getWhiteFallbackTexture } from './dotMaterials';

function hash01(seed: number): number {
  let x = (seed ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x / 4294967295;
}

function sampleMinMax(val: number | [number, number] | undefined, fallback: number, r: number): number {
  if (val === undefined) return fallback;
  if (Array.isArray(val)) {
    return val[0] + (val[1] - val[0]) * r;
  }
  return val;
}

/**
 * Deterministic `InstancedBufferGeometry` GPU/CPU hybrid particle evaluator for `StageAssets` & `dotprefab`.
 * Evaluates purely from `elapsedTime` + deterministic per-particle seeds, supporting instant `<16ms` Seek!
 */
export class DotParticleEmitter extends THREE.Object3D {
  private readonly desc: DotStageParticleDesc;
  private readonly count: number;
  private readonly mesh: THREE.Mesh;
  private readonly geom: THREE.InstancedBufferGeometry;
  private readonly mat: THREE.ShaderMaterial;

  private readonly attrOffset: THREE.InstancedBufferAttribute;
  private readonly attrScaleFrame: THREE.InstancedBufferAttribute;
  private readonly attrColor: THREE.InstancedBufferAttribute;

  private readonly seeds: Float32Array;
  private readonly isSilent: boolean;
  private readonly startDelaySec: number;
  private elapsedTime = 0;

  constructor(desc: DotStageParticleDesc, texture: THREE.Texture | null, seedBase = 1337) {
    super();
    this.desc = desc;
    this.startDelaySec = Math.max(
      0,
      Array.isArray(desc.startDelay) ? desc.startDelay[0] : (desc.startDelay ?? 0)
    );
    const maxLife = Math.max(
      0.1,
      Array.isArray(desc.startLifetime) ? desc.startLifetime[1] : (desc.startLifetime ?? 2.5)
    );
    const expected =
      desc.rateOverTime && desc.rateOverTime > 0
        ? Math.ceil(desc.rateOverTime * maxLife)
        : (desc.burstCount ?? 1);
    this.count = Math.max(1, Math.min(64, desc.maxParticles ?? 64, expected));

    const renderMode = desc.renderMode ?? 0;
    const renderAlignment = desc.renderAlignment ?? 0;
    const ext = desc.meshExtent;
    // Skip disabled None renderer (5) and any non-planar 3D volume mesh where all 3 extents > 1e-4
    // (e.g. DisasterAppearanceBrown Cube_02 [0.01, 0.01, 0.01], EffFbxClinder001, ImpactGrab_01)
    const isUnsupported3DVolumeMesh =
      renderMode === 4 && Boolean(ext && ext[0] > 1e-4 && ext[1] > 1e-4 && ext[2] > 1e-4);

    const hasTexture = Boolean(texture || desc.texture);
    const hasZeroRateAndNoBurst =
      desc.rateOverTime !== undefined && desc.rateOverTime <= 0 && (desc.burstCount ?? 0) <= 0;
    const startAlphaZero = desc.startColor !== undefined && (desc.startColor[3] ?? 1) <= 0.004;
    const matAlphaZero = desc.materialColor !== undefined && (desc.materialColor[3] ?? 1) <= 0.004;
    const lifetimeAlphaZero = Boolean(
      desc.colorOverLifetime &&
        desc.colorOverLifetime.length > 0 &&
        desc.colorOverLifetime.every((s) => (s.color[3] ?? 0) <= 0.004)
    );
    // Never render untextured container ParticleSystems (e.g. Eff_GospelChargeStart/Portals),
    // 3D cylinder meshes, or all-zero-alpha emitters (e.g. Ring_01) as giant white billboards!
    this.isSilent =
      renderMode === 5 ||
      isUnsupported3DVolumeMesh ||
      !hasTexture ||
      hasZeroRateAndNoBurst ||
      startAlphaZero ||
      matAlphaZero ||
      lifetimeAlphaZero;

    // Geometry & alignment selection:
    //  1) Horizontal XZ plane (`renderMode === 2` HorizontalBillboard, or `renderMode === 4` flat XZ disc `ext.y < 1e-4` e.g. EffFbxCircle003)
    //  2) Local XY plane (`renderAlignment === 2` Local, or `renderMode === 4` local XY quad `ext.z < 1e-4` e.g. Ring_02 / Builtin Quad)
    //  3) Default View-space camera-facing billboard
    const isHorizontalXZ =
      renderMode === 2 || (renderMode === 4 && Boolean(ext && ext[1] < 1e-4));
    const isLocalXY =
      !isHorizontalXZ &&
      (renderAlignment === 2 || (renderMode === 4 && Boolean(ext && ext[2] < 1e-4)));
    const useLocalSpace = isHorizontalXZ || isLocalXY;

    let baseQuad: THREE.PlaneGeometry;
    if (isHorizontalXZ) {
      const w = ext ? Math.max(1e-5, 2.0 * ext[0]) : 1.0;
      const d = ext ? Math.max(1e-5, 2.0 * ext[2]) : 1.0;
      baseQuad = new THREE.PlaneGeometry(w, d);
      baseQuad.rotateX(-Math.PI * 0.5);
    } else if (isLocalXY) {
      const w = ext ? Math.max(1e-5, 2.0 * ext[0]) : 1.0;
      const h = ext ? Math.max(1e-5, 2.0 * ext[1]) : 1.0;
      baseQuad = new THREE.PlaneGeometry(w, h);
    } else if (ext) {
      baseQuad = new THREE.PlaneGeometry(
        Math.max(1e-5, 2.0 * ext[0]),
        Math.max(1e-5, 2.0 * Math.max(ext[1], ext[2]))
      );
    } else {
      baseQuad = new THREE.PlaneGeometry(1, 1);
    }

    this.geom = new THREE.InstancedBufferGeometry();
    this.geom.index = baseQuad.index;
    this.geom.attributes.position = baseQuad.attributes.position;
    this.geom.attributes.uv = baseQuad.attributes.uv;
    this.geom.instanceCount = this.count;

    this.attrOffset = new THREE.InstancedBufferAttribute(new Float32Array(this.count * 3), 3);
    this.attrScaleFrame = new THREE.InstancedBufferAttribute(new Float32Array(this.count * 2), 2);
    this.attrColor = new THREE.InstancedBufferAttribute(new Float32Array(this.count * 4), 4);
    this.geom.setAttribute('iOffset', this.attrOffset);
    this.geom.setAttribute('iScaleFrame', this.attrScaleFrame);
    this.geom.setAttribute('iColor', this.attrColor);

    this.seeds = new Float32Array(this.count);
    for (let i = 0; i < this.count; i++) {
      this.seeds[i] = seedBase + i * 7919;
    }

    const tilesX = Math.max(1, desc.tilesX ?? 1);
    const tilesY = Math.max(1, desc.tilesY ?? 1);

    this.mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: desc.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      uniforms: {
        uMap: { value: texture ?? getWhiteFallbackTexture() },
        uHasMap: { value: texture ? 1.0 : 0.0 },
        uTiles: { value: new THREE.Vector2(tilesX, tilesY) },
        uLocalSpace: { value: useLocalSpace ? 1.0 : 0.0 },
      },
      vertexShader: `
        attribute vec3 iOffset;
        attribute vec2 iScaleFrame;
        attribute vec4 iColor;
        uniform vec2 uTiles;
        uniform float uLocalSpace;
        varying vec2 vUv;
        varying vec4 vColor;

        void main() {
          vColor = iColor;
          float frame = floor(iScaleFrame.y);
          float tx = mod(frame, uTiles.x);
          float ty = floor(frame / uTiles.x);
          vUv = vec2((uv.x + tx) / uTiles.x, (uv.y + (uTiles.y - 1.0 - ty)) / uTiles.y);

          if (uLocalSpace > 0.5) {
            vec3 localPos = iOffset + position * iScaleFrame.x;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(localPos, 1.0);
          } else {
            // Camera-facing billboard in view space
            vec4 centerView = modelViewMatrix * vec4(iOffset, 1.0);
            centerView.xy += position.xy * iScaleFrame.x;
            gl_Position = projectionMatrix * centerView;
          }
        }
      `,
      fragmentShader: `
        uniform sampler2D uMap;
        uniform float uHasMap;
        varying vec2 vUv;
        varying vec4 vColor;

        void main() {
          if (uHasMap < 0.5) discard;
          vec4 tex = texture2D(uMap, vUv);
          vec4 col = tex * vColor;
          if (col.a < 0.004) discard;
          gl_FragColor = col;
        }
      `,
    });

    this.mesh = new THREE.Mesh(this.geom, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = desc.renderQueue ?? 3100;
    this.mesh.visible = !this.isSilent;
    this.add(this.mesh);
    this.evaluateAtTime(0);
  }

  private evalColorOverLifetime(age01: number, baseCol: [number, number, number, number]): [number, number, number, number] {
    const stops = this.desc.colorOverLifetime;
    if (!stops || stops.length === 0) return baseCol;
    if (age01 <= stops[0].t) {
      const c = stops[0].color;
      return [baseCol[0] * c[0], baseCol[1] * c[1], baseCol[2] * c[2], baseCol[3] * c[3]];
    }
    for (let i = 0; i + 1 < stops.length; i++) {
      const a = stops[i];
      const b = stops[i + 1];
      if (age01 <= b.t) {
        const f = b.t > a.t ? (age01 - a.t) / (b.t - a.t) : 0;
        return [
          baseCol[0] * (a.color[0] + (b.color[0] - a.color[0]) * f),
          baseCol[1] * (a.color[1] + (b.color[1] - a.color[1]) * f),
          baseCol[2] * (a.color[2] + (b.color[2] - a.color[2]) * f),
          baseCol[3] * (a.color[3] + (b.color[3] - a.color[3]) * f),
        ];
      }
    }
    const last = stops[stops.length - 1].color;
    return [baseCol[0] * last[0], baseCol[1] * last[1], baseCol[2] * last[2], baseCol[3] * last[3]];
  }

  private evalSizeOverLifetime(age01: number): number {
    const keys = this.desc.sizeOverLifetime;
    if (!keys || keys.length === 0) return 1;
    if (age01 <= keys[0].t) return keys[0].size;
    for (let i = 0; i + 1 < keys.length; i++) {
      const a = keys[i];
      const b = keys[i + 1];
      if (age01 <= b.t) {
        const f = b.t > a.t ? (age01 - a.t) / (b.t - a.t) : 0;
        return a.size + (b.size - a.size) * f;
      }
    }
    return keys[keys.length - 1].size;
  }

  public advance(dt: number): void {
    this.evaluateAtTime(this.elapsedTime + dt);
  }

  public evaluateAtTime(timeSec: number): void {
    this.elapsedTime = Math.max(0, timeSec);
    if (this.isSilent) {
      this.mesh.visible = false;
      return;
    }
    if (this.elapsedTime < this.startDelaySec) {
      this.mesh.visible = false;
      return;
    }
    this.mesh.visible = true;
    const activeTime = this.elapsedTime - this.startDelaySec;

    const desc = this.desc;
    const sc = desc.startColor ?? [1, 1, 1, 1];
    const mc = desc.materialColor ?? [1, 1, 1, 1];
    const baseCol: [number, number, number, number] = [
      sc[0] * mc[0],
      sc[1] * mc[1],
      sc[2] * mc[2],
      sc[3] * mc[3],
    ];
    const grav = -9.81 * (desc.gravityModifier ?? 0);
    const shapeScale = desc.shapeScale ?? [1, 1, 1];
    const radius = desc.shapeRadius ?? 0.5;
    const totalFrames = Math.max(1, (desc.tilesX ?? 1) * (desc.tilesY ?? 1));
    const looping = desc.looping !== false;
    const maxSpeed = Array.isArray(desc.startSpeed)
      ? Math.max(Math.abs(desc.startSpeed[0]), Math.abs(desc.startSpeed[1]))
      : Math.abs(desc.startSpeed ?? 0.5);
    const isStationarySingle = this.count === 1 && maxSpeed <= 0.01;

    const offArr = this.attrOffset.array as Float32Array;
    const sfArr = this.attrScaleFrame.array as Float32Array;
    const colArr = this.attrColor.array as Float32Array;

    for (let i = 0; i < this.count; i++) {
      const s0 = this.seeds[i];
      const life = Math.max(0.1, sampleMinMax(desc.startLifetime, 2.5, hash01(s0 + 1)));
      const phaseOffset = (i / this.count) * life;

      const localT = looping ? (activeTime + phaseOffset) % life : activeTime - phaseOffset;
      if (localT < 0 || (!looping && localT > life)) {
        sfArr[i * 2] = 0;
        colArr[i * 4 + 3] = 0;
        continue;
      }

      const cycle = looping ? Math.floor((activeTime + phaseOffset) / life) : 0;
      const cs = s0 + cycle * 104729;
      const age01 = Math.min(1, localT / life);

      const r1 = hash01(cs + 11) * 2 - 1;
      const r2 = hash01(cs + 23) * 2 - 1;
      const r3 = hash01(cs + 37) * 2 - 1;

      let sx = 0;
      let sy = 0;
      let sz = 0;
      let dx = 0;
      let dy = 1;
      let dz = 0;

      if (!isStationarySingle) {
        if (desc.shapeType === 'sphere' || desc.shapeType === 'circle') {
          const theta = hash01(cs + 41) * Math.PI * 2;
          const rr = radius * Math.sqrt(hash01(cs + 43));
          sx = Math.cos(theta) * rr * shapeScale[0];
          sy = (desc.shapeType === 'circle' ? 0 : r2 * radius) * shapeScale[1];
          sz = Math.sin(theta) * rr * shapeScale[2];
          dx = r1 * 0.35;
          dy = 0.85;
          dz = r3 * 0.35;
        } else if (desc.shapeType === 'cone') {
          const theta = hash01(cs + 47) * Math.PI * 2;
          const rr = radius * Math.sqrt(hash01(cs + 53));
          sx = Math.cos(theta) * rr;
          sy = 0;
          sz = Math.sin(theta) * rr;
          dx = sx * 0.4;
          dy = 1.0;
          dz = sz * 0.4;
        } else {
          // Default box emitter (snow, ground fog, dust)
          sx = r1 * 0.5 * shapeScale[0];
          sy = r2 * 0.5 * shapeScale[1];
          sz = r3 * 0.5 * shapeScale[2];
          dx = r1 * 0.2;
          dy = 1.0;
          dz = r3 * 0.1;
        }
      }

      const speed = sampleMinMax(desc.startSpeed, 0.5, hash01(cs + 59));
      const px = sx + dx * speed * localT;
      const py = sy + dy * speed * localT + 0.5 * grav * localT * localT;
      const pz = sz + dz * speed * localT;

      const size =
        sampleMinMax(desc.startSize, 0.25, hash01(cs + 61)) * this.evalSizeOverLifetime(age01);
      const rgba = this.evalColorOverLifetime(age01, baseCol);

      offArr[i * 3] = px;
      offArr[i * 3 + 1] = py;
      offArr[i * 3 + 2] = pz;

      sfArr[i * 2] = size;
      sfArr[i * 2 + 1] = Math.min(totalFrames - 1, Math.floor(age01 * totalFrames));

      colArr[i * 4] = rgba[0];
      colArr[i * 4 + 1] = rgba[1];
      colArr[i * 4 + 2] = rgba[2];
      colArr[i * 4 + 3] = rgba[3];
    }

    this.attrOffset.needsUpdate = true;
    this.attrScaleFrame.needsUpdate = true;
    this.attrColor.needsUpdate = true;
  }

  public dispose(): void {
    this.geom.dispose();
    this.mat.dispose();
  }
}
