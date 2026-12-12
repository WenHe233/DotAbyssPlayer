import * as THREE from 'three';
import {
  BoneData,
  RegionAttachment,
  SkeletonData,
  SkeletonMesh,
  Skin,
  SlotData,
  TextureAtlasRegion,
  TextureAtlasPage,
  ThreeJsTexture,
} from '@esotericsoftware/spine-threejs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DOT_CAMERA_BASE_FOV_DEG,
  DOT_CAMERA_BASE_LENS_SHIFT_Y,
  DOT_CAMERA_BASE_Y,
  DOT_CAMERA_BASE_Z_UNITY,
  calArcRoute2D,
  calArcRoute3D,
  computeDotCameraProjectionMatrix,
  computeMoveThrowTrajectory,
  evalMoveThrowAtTime,
  evalPosMoveScalar,
} from '../src/engine';
import { Bg2DLayer, STAGE_LOGICAL_HEIGHT, STAGE_LOGICAL_WIDTH } from '../src/stage/Bg2DLayer';
import { CharaStandLayer, evaluateCharaReaction } from '../src/stage/CharaStandLayer';
import { StageCompositor } from '../src/stage/compositor';
import { DOT_CAMERA_FAR, DotStage3DLayer } from '../src/stage/DotStage3DLayer';
import {
  createAbyssStageMaterial,
  createSpineDotMaterialCustomizer,
  evaluateAbyssYiqHsv,
  getWhiteFallbackTexture,
} from '../src/stage/dotMaterials';
import { DotParticleEmitter } from '../src/stage/dotParticles';
import {
  LIVE2D_CAMERA_VISIBLE_H_RATIO,
  Live2DLayer,
  evaluateCubismMotionSegments,
} from '../src/stage/Live2DLayer';
import { ScreenFxLayer } from '../src/stage/ScreenFxLayer';
import { StillUiLayer, normalizeLineworkPreset } from '../src/stage/StillUiLayer';
import type { DotStageSceneJson } from '../src/types/contracts';

beforeAll(() => {
  // Silence jsdom's unimplemented canvas.getContext warning during headless unit tests
  HTMLCanvasElement.prototype.getContext = (() => null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

describe('Off-Axis LensShift Perspective Camera Math (DotNovelStageCamera)', () => {
  it('matches unpacked DotNovelStageCamera.prefab base constants and projects chest height (0, 0.5482, 0) to screen center', () => {
    expect(DOT_CAMERA_BASE_Y).toBeCloseTo(6.01, 5);
    expect(DOT_CAMERA_BASE_Z_UNITY).toBeCloseTo(-14.63, 5);
    expect(DOT_CAMERA_BASE_FOV_DEG).toBeCloseTo(26.26804, 5);
    expect(DOT_CAMERA_BASE_LENS_SHIFT_Y).toBeCloseTo(-0.8, 5);

    const proj = computeDotCameraProjectionMatrix(new THREE.Matrix4(), 1.0, 0.0, 16 / 9);
    // Column-major element[9] = (top + bottom) / (top - bottom) = 2 * lensShiftY = -1.6
    expect(proj.elements[9]).toBeCloseTo(-1.6, 5);

    // Camera in Three.js sits at (0, +6.01, +14.63) with zero rotation (looking straight along -Z)
    const cam = new THREE.PerspectiveCamera(DOT_CAMERA_BASE_FOV_DEG, 16 / 9, 0.5, 27.0);
    cam.position.set(0, DOT_CAMERA_BASE_Y, -DOT_CAMERA_BASE_Z_UNITY);
    cam.rotation.set(0, 0, 0);
    cam.updateMatrixWorld(true);
    cam.projectionMatrix.copy(proj);
    cam.projectionMatrixInverse.copy(proj).invert();

    // Unity character chest point (0, +0.5482, 0) -> under scale.z = -1 root is (0, +0.5482, 0)
    const focalPoint = new THREE.Vector3(0, 0.5482, 0).project(cam);
    expect(focalPoint.x).toBeCloseTo(0, 3);
    expect(focalPoint.y).toBeCloseTo(0, 3);

    // Ground (0, 0, 0) projects below center; head (0, 1.5, 0) projects above center
    const groundNdc = new THREE.Vector3(0, 0, 0).project(cam);
    const headNdc = new THREE.Vector3(0, 1.5, 0).project(cam);
    expect(groundNdc.y).toBeLessThan(-0.12);
    expect(headNdc.y).toBeGreaterThan(0.2);
  });

  it('scales lensShiftY proportionally with zoom so focal horizon stays locked at NDC.y = 0', () => {
    const projZoom2 = computeDotCameraProjectionMatrix(new THREE.Matrix4(), 2.0, 0.0, 16 / 9);
    // At zoom=2.0, lensShiftY = -0.8 * 2 = -1.6 -> element[9] = 2 * (-1.6) = -3.2
    expect(projZoom2.elements[9]).toBeCloseTo(-3.2, 4);

    const cam = new THREE.PerspectiveCamera(DOT_CAMERA_BASE_FOV_DEG / 2, 16 / 9, 0.5, 27.0);
    cam.position.set(0, DOT_CAMERA_BASE_Y, -DOT_CAMERA_BASE_Z_UNITY);
    cam.rotation.set(0, 0, 0);
    cam.updateMatrixWorld(true);
    cam.projectionMatrix.copy(projZoom2);
    cam.projectionMatrixInverse.copy(projZoom2).invert();

    // Without proportional lensShiftY * zoom scaling, focalAtZoom2.y would jump off-screen (+1.643);
    // scaling lensShiftY by zoom keeps it locked near center (~0.0429 NDC from tan(fov/2) nonlinearity)
    const focalAtZoom2 = new THREE.Vector3(0, 0.5482, 0).project(cam);
    expect(focalAtZoom2.y).toBeCloseTo(-0.04294, 4);
  });

  it('projects 3D WorldUICanvas balloon BackGround pivots above actor head (TOP) and below actor feet (BOTTOM) with zero occlusion', () => {
    expect(DOT_CAMERA_FAR).toBeCloseTo(76.0, 5);
    expect(STAGE_LOGICAL_WIDTH).toBe(1920);
    expect(STAGE_LOGICAL_HEIGHT).toBe(1080);

    const layer = new DotStage3DLayer();
    layer.resize(1920, 1080);

    // Project SD actor head top (y = +0.85m) and feet (y = 0m) through the exact same camera
    const headTopNdc = new THREE.Vector3(0, 0.85, 0).project(layer.camera);
    const feetNdc = new THREE.Vector3(0, 0, 0).project(layer.camera);
    const headTopYPercent = -headTopNdc.y * 0.5 + 0.5;
    const feetYPercent = -feetNdc.y * 0.5 + 0.5;

    // 1. SCREEN + NONE (`DotNovelTextUIBalloon.prefab` on 1920x1080 UICanvas): exact screen center (0.5, 0.5)
    const screenNone = layer.projectBalloonAnchor('SCREEN', 'NONE', 0, 0, 1.0);
    expect(screenNone.anchorXPercent).toBeCloseTo(0.5, 5);
    expect(screenNone.anchorYPercent).toBeCloseTo(0.5, 5);
    expect(screenNone.worldUiScale).toBeCloseTo(1.0, 4);

    const screenOffset = layer.projectBalloonAnchor('SCREEN', 'NONE', 192, -108, 1.0);
    expect(screenOffset.anchorXPercent).toBeCloseTo(0.6, 5);
    expect(screenOffset.anchorYPercent).toBeCloseTo(0.6, 5);

    // 2. TOP (+102.5 WorldUI px = +1.025m): BackGround bottom edge MUST sit strictly ABOVE SD head top (+0.85m)!
    const topAnchor = layer.projectBalloonAnchor('hero', 'TOP', 0, 0, 1.0);
    expect(topAnchor.anchorXPercent).toBeCloseTo(0.5, 4);
    expect(topAnchor.anchorYPercent).toBeLessThan(headTopYPercent - 0.02);
    expect(topAnchor.worldUiScale).toBeCloseTo(1.0, 3);

    // 3. Fixed-FOV WorldCanvasCamera zoom invariance:
    // At zoom=1.5 (prologue:1) and zoom=0.6 (main:127), worldUiScale MUST remain ~1.0 (never scaled by zoom!)
    layer.initCamera(0, 0, 1.5);
    const zoomInHeadNdc = new THREE.Vector3(0, 0.85, 0).project(layer.camera);
    const zoomInHeadTopY = -zoomInHeadNdc.y * 0.5 + 0.5;
    const topZoom15 = layer.projectBalloonAnchor('hero', 'TOP', 0, 20, 1.0);
    expect(topZoom15.worldUiScale).toBeCloseTo(1.0, 3);
    expect(topZoom15.anchorYPercent).toBeGreaterThan(0.25); // Never blown off top of screen!
    expect(topZoom15.anchorYPercent).toBeLessThan(zoomInHeadTopY - 0.04);

    layer.initCamera(0, 0, 0.6);
    const topZoom06 = layer.projectBalloonAnchor('hero', 'TOP', 0, 0, 1.0);
    expect(topZoom06.worldUiScale).toBeCloseTo(1.0, 3); // Never shrunk to 17px unreadable text!
    layer.initCamera(0, 0, 1.0);

    // LEFTTOP (-8, +102.5) and RIGHTTOP (+8, +102.5) shift horizontally in WorldUICanvas
    const leftTop = layer.projectBalloonAnchor('hero', 'LEFTTOP', 0, 0, 1.0);
    const rightTop = layer.projectBalloonAnchor('hero', 'RIGHTTOP', 0, 0, 1.0);
    expect(leftTop.anchorXPercent).toBeLessThan(0.5);
    expect(rightTop.anchorXPercent).toBeGreaterThan(0.5);

    // 4. BOTTOM (-13.5 WorldUI px = -0.135m): BackGround top edge MUST sit strictly BELOW actor feet (0m)!
    const bottomAnchor = layer.projectBalloonAnchor('hero', 'BOTTOM', 0, 0, 1.0);
    expect(bottomAnchor.anchorXPercent).toBeCloseTo(0.5, 4);
    expect(bottomAnchor.anchorYPercent).toBeGreaterThan(feetYPercent + 0.015);
    layer.dispose();
  });

  it('parses 9-float meshes.bin slices and evaluates MultiEffect + Transform animation tracks', async () => {
    // Build a synthetic 3-vertex triangle in 9-float interleaved layout [px,py,pz, u,v, r,g,b,a] + 3 uint16 indices
    const byteLen = 3 * 9 * 4 + 4 * 2; // 108 bytes vertices + 8 bytes aligned uint16 indices
    const buf = new ArrayBuffer(byteLen);
    const f32 = new Float32Array(buf, 0, 27);
    f32.set([
      -1, 0, 0, 0, 0, 1, 1, 1, 1,
      1, 0, 0, 1, 0, 1, 1, 1, 1,
      0, 2, 0, 0.5, 1, 1, 1, 1, 1,
    ]);
    const u16 = new Uint16Array(buf, 108, 3);
    u16.set([0, 1, 2]);

    const doc: DotStageSceneJson = {
      id: '101502001',
      meshBin: '/data/shared/dot_stages/101502001/meshes.bin',
      textureBaseUrl: '/data/shared/dot_stages/101502001/textures',
      materials: [
        {
          name: 'FxMat',
          shader: 'MultiEffect',
          renderQueue: 3000,
          textures: {},
        },
      ],
      root: {
        name: 'StageRoot',
        active: true,
        position: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        scale: [1, 1, 1],
        children: [
          {
            name: 'BeamMesh',
            active: true,
            position: [0, 0, 0],
            rotation: [0, 0, 0, 1],
            scale: [1, 1, 1],
            subMeshes: [
              {
                vertexByteOffset: 0,
                vertexCount: 3,
                vertexStrideFloats: 9,
                indexByteOffset: 108,
                indexCount: 3,
                indexType: 'uint16',
                materialIndex: 0,
              },
            ],
          },
        ],
      },
      animations: [
        {
          name: 'BeamPulse',
          duration: 1.0,
          loop: true,
          tracks: [
            {
              path: 'BeamMesh',
              property: 'localEulerAngles.z',
              keyframes: [
                { t: 0, v: 0 },
                { t: 1, v: 90 },
              ],
            },
            {
              path: 'BeamMesh',
              property: 'MultiEffect._mainTexColor.a',
              keyframes: [
                { t: 0, v: 1.0 },
                { t: 1, v: 0.2 },
              ],
            },
          ],
        },
      ],
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('.bin')) {
        return new Response(buf, { status: 200 });
      }
      return new Response(JSON.stringify(doc), { status: 200 });
    }) as typeof fetch;

    try {
      const layer = new DotStage3DLayer();
      await layer.loadDotBg('room1', '101502001', '/data/shared/dot_stages/101502001/stage.json');
      layer.showDotBg('room1');
      layer.update(0.5);

      const snap = layer.snapshot();
      expect(snap.activeBgTag).toBe('room1');
      expect(snap.loadedBgs.length).toBe(1);
      expect(snap.loadedBgs[0].visible).toBe(true);
      expect(snap.loadedBgs[0].stageId).toBe('101502001');
      layer.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('PosMoveType, Quadratic Bézier ArcMove & 3D Projectile MoveThrow', () => {
  it('distinguishes relative delta (LINEAR/ADD) from absolute target (LINEARTARGET/SET)', () => {
    // Relative LINEAR: start=10, param=+5 -> ends at 15
    expect(evalPosMoveScalar('LINEAR', 10, 5, 0.5, 1.0).value).toBeCloseTo(12.5, 5);
    expect(evalPosMoveScalar('LINEAR', 10, 5, 1.0, 1.0).value).toBeCloseTo(15, 5);

    // Absolute LINEARTARGET: start=10, param=5 -> ends at 5!
    expect(evalPosMoveScalar('LINEARTARGET', 10, 5, 0.5, 1.0).value).toBeCloseTo(7.5, 5);
    expect(evalPosMoveScalar('LINEARTARGET', 10, 5, 1.0, 1.0).value).toBeCloseTo(5, 5);

    expect(evalPosMoveScalar('SET', 10, -3, 0, 0).value).toBe(-3);
    expect(evalPosMoveScalar('ADD', 10, -3, 0, 0).value).toBe(7);
  });

  it('evaluates quadratic Bézier arc trajectories in 2D and 3D (XY / YZ / ZX planes)', () => {
    const start2d: [number, number] = [0, 0];
    const end2d: [number, number] = [100, 0];
    const mid2d = calArcRoute2D(start2d, end2d, [50, 80], 0.5);
    expect(mid2d[0]).toBeCloseTo(50, 5);
    // Quadratic Bézier midpoint B(0.5) = 0.25*P0 + 0.5*Control + 0.25*P2 -> 0.5 * 80 = 40
    expect(mid2d[1]).toBeCloseTo(40, 5);

    const p0: [number, number, number] = [-2, 0, 0];
    const p2: [number, number, number] = [2, 0, 0];
    expect(calArcRoute3D(p0, p2, 'XY', 0, 3.0, 0)).toEqual([-2, 0, 0]);
    expect(calArcRoute3D(p0, p2, 'XY', 0, 3.0, 1)).toEqual([2, 0, 0]);
    const mid3d = calArcRoute3D(p0, p2, 'ZX', 3.0, 0, 0.5);
    expect(mid3d[0]).toBeCloseTo(0, 5);
    expect(mid3d[2]).toBeCloseTo(1.5, 5);
  });

  it('computes 3D parabolic MoveThrow trajectories that land strictly at target and orient along tangent', () => {
    const start: [number, number, number] = [-3, 0.5, 0];
    const end: [number, number, number] = [3, 1.2, -0.5];
    const duration = 1.2;
    const traj = computeMoveThrowTrajectory(start, end, [2.0, 6.0, 0], duration);

    const atStart = evalMoveThrowAtTime(start, traj.initialVelocity, traj.gravity, 0, true, [0, 0, 0], false);
    expect(atStart.position[0]).toBeCloseTo(start[0], 5);
    expect(atStart.position[1]).toBeCloseTo(start[1], 5);
    expect(atStart.eulerDeg[2]).toBeGreaterThan(0); // Launched upward to compensate gravity!

    const atEnd = evalMoveThrowAtTime(
      start,
      traj.initialVelocity,
      traj.gravity,
      duration,
      true,
      [0, 0, 0],
      false
    );
    expect(atEnd.position[0]).toBeCloseTo(end[0], 4);
    expect(atEnd.position[1]).toBeCloseTo(end[1], 4);
    expect(atEnd.position[2]).toBeCloseTo(end[2], 4);
    expect(atEnd.eulerDeg[2]).toBeLessThan(0); // Descending at impact!
  });
});

describe('SubImage Native Sizing & Direct Scale Multiplier Bug Fix', () => {
  it('preserves native 20x20 pixel dimensions and applies scale(150, 150) as direct 150x multiplier without /100 or clamp', () => {
    const stillUi = new StillUiLayer();
    stillUi.createSubImage('color_cover', 'abg18200a', {
      url: '/data/shared/subimages/abg18200a.webp',
      width: 20,
      height: 20,
    });
    stillUi.scale('color_cover', 150, 150, 0, 'SET');
    stillUi.finishAnimations();

    const snap = stillUi.snapshot();
    expect(snap.length).toBe(1);
    expect(snap[0].nativeWidth).toBe(20);
    expect(snap[0].nativeHeight).toBe(20);
    expect(snap[0].scaleX).toBe(150);
    expect(snap[0].scaleY).toBe(150);
  });
});

describe('Spine 4.1 + Three.js r170 Compatibility & Shared Texture Uniform Cloning', () => {
  it('instantiates SkeletonMesh with a RegionAttachment and executes spineMesh.update(0) on Three r170 without updateRange crash', () => {
    const skelData = new SkeletonData();
    const rootBone = new BoneData(0, 'root', null);
    skelData.bones.push(rootBone);

    const slotData = new SlotData(0, 'body', rootBone);
    slotData.attachmentName = 'body_quad';
    skelData.slots.push(slotData);

    const canvasImg = document.createElement('canvas') as unknown as HTMLImageElement;
    const spineTex = new ThreeJsTexture(canvasImg);
    const page = new TextureAtlasPage('SpineSD.png');
    page.width = 64;
    page.height = 64;
    page.setTexture(spineTex);

    const region = new TextureAtlasRegion(page, 'body_quad');
    region.width = 32;
    region.height = 32;
    region.originalWidth = 32;
    region.originalHeight = 32;
    region.u = 0;
    region.v = 0;
    region.u2 = 0.5;
    region.v2 = 0.5;
    region.texture = spineTex;

    const attachment = new RegionAttachment('body_quad', 'body_quad');
    attachment.region = region;
    attachment.width = 0.64;
    attachment.height = 0.64;
    attachment.updateRegion();

    const defaultSkin = new Skin('default');
    defaultSkin.setAttachment(0, 'body_quad', attachment);
    skelData.defaultSkin = defaultSkin;
    skelData.skins.push(defaultSkin);

    const spineMesh = new SkeletonMesh(
      skelData,
      createSpineDotMaterialCustomizer({
        uTintColor: { value: new THREE.Vector4(0, 0, 0, 1) },
        uOpacity: { value: 1 },
        uMaterialMode: { value: 0 },
        uMaterialValue: { value: 1 },
        uTime: { value: 0 },
      })
    );
    spineMesh.zOffset = -0.0005;

    // Must NOT throw `Cannot set properties of undefined (setting 'offset')` on Three r170!
    expect(() => spineMesh.update(0)).not.toThrow();
    expect(() => spineMesh.update(0.016)).not.toThrow();

    const batches = (spineMesh as unknown as {
      batches: Array<{
        geometry: THREE.BufferGeometry;
        vertexBuffer: { updateRanges: Array<{ start: number; count: number }> };
      }>;
    }).batches;
    expect(batches.length).toBe(1);
    const batch = batches[0];
    expect(batch.geometry.drawRange.count).toBe(6);
    expect(batch.vertexBuffer.updateRanges).toEqual([{ start: 0, count: 36 }]);
    expect(batch.geometry.getIndex()?.updateRanges).toEqual([{ start: 0, count: 6 }]);

    spineMesh.dispose();
  });

  it('preserves shared texCache THREE.Texture instances across cloned node materials without premature needsUpdate', async () => {
    const byteLen = 3 * 9 * 4 + 4 * 2;
    const buf = new ArrayBuffer(byteLen);
    new Float32Array(buf, 0, 27).set([
      -1, 0, 0, 0, 0, 1, 1, 1, 1,
      1, 0, 0, 1, 0, 1, 1, 1, 1,
      0, 1, 0, 0.5, 1, 1, 1, 1, 1,
    ]);
    new Uint16Array(buf, 108, 3).set([0, 1, 2]);

    const slice = {
      vertexByteOffset: 0,
      vertexCount: 3,
      vertexStrideFloats: 9,
      indexByteOffset: 108,
      indexCount: 3,
      indexType: 'uint16' as const,
      materialIndex: 0,
    };

    const doc: DotStageSceneJson = {
      id: '101802002',
      meshBin: '/data/shared/dot_stages/101802002/meshes.bin',
      textureBaseUrl: '/data/shared/dot_stages/101802002/textures',
      materials: [
        {
          name: 'WallMat',
          shader: 'UnlitMap',
          renderQueue: 2000,
          textures: { main: 'wall_01.webp' },
        },
      ],
      root: {
        name: 'RoomRoot',
        active: true,
        position: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        scale: [1, 1, 1],
        children: [
          {
            name: 'WallA',
            active: true,
            position: [0, 0, 0],
            rotation: [0, 0, 0, 1],
            scale: [1, 1, 1],
            subMeshes: [slice],
          },
          {
            name: 'WallB',
            active: true,
            position: [2, 0, 0],
            rotation: [0, 0, 0, 1],
            scale: [1, 1, 1],
            subMeshes: [slice],
          },
        ],
      },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('.bin')) return new Response(buf, { status: 200 });
      return new Response(JSON.stringify(doc), { status: 200 });
    }) as typeof fetch;

    try {
      const layer = new DotStage3DLayer();
      await layer.loadDotBg('bg_1', '101802002', '/data/shared/dot_stages/101802002/stage.json');

      const internalRooms = (layer as unknown as {
        bgRooms: Map<string, { instance: { materialsByNodePath: Map<string, THREE.ShaderMaterial[]> } }>;
      }).bgRooms;
      const inst = internalRooms.get('bg_1')!.instance;
      const matA = inst.materialsByNodePath.get('WallA')![0];
      const matB = inst.materialsByNodePath.get('WallB')![0];

      expect(matA).not.toBe(matB); // Independent ShaderMaterial clones per node
      const texA = matA.uniforms.uMainTex.value as THREE.Texture;
      const texB = matB.uniforms.uMainTex.value as THREE.Texture;
      expect(texA).toBe(texB); // Exact same cached THREE.Texture reference!
      expect(texA.version).toBe(0); // Not prematurely marked needsUpdate before img.onload!

      layer.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('populates independent per-slot texSTs and texColors on UnlitMapRGB materials (ground atlas & untextured UpperRock)', () => {
    const mat = createAbyssStageMaterial(
      {
        name: '1010_UpperRock',
        shader: 'UnlitMapRGB',
        renderQueue: 2000,
        textures: { mask01: 'Mask01.webp' },
        texSTs: {
          tex01: [4, 4, 0.25, 0.5],
          tex02: [2, 2, 0.5, 0],
          mask01: [1.5, 1.5, 0, 0],
        },
        texColors: {
          tex01: [0.387, 0.078, 0.193, 1],
          tex02: [0.12, 0.04, 0.09, 1],
        },
      },
      (slot) => (slot === 'Mask01.webp' ? new THREE.Texture() : null),
      { value: new THREE.Vector4(1, 1, 1, 1) }
    );

    const white = getWhiteFallbackTexture();
    expect(mat.uniforms.uTex01.value).toBe(white);
    expect(mat.uniforms.uTex02.value).toBe(white);
    expect(mat.uniforms.uHasMask01.value).toBe(1.0);
    expect((mat.uniforms.uTex01ST.value as THREE.Vector4).toArray()).toEqual([4, 4, 0.25, 0.5]);
    expect((mat.uniforms.uTex02ST.value as THREE.Vector4).toArray()).toEqual([2, 2, 0.5, 0]);
    expect((mat.uniforms.uMask01ST.value as THREE.Vector4).toArray()).toEqual([1.5, 1.5, 0, 0]);
    expect((mat.uniforms.uTex01Color.value as THREE.Vector4).x).toBeCloseTo(0.387, 5);
    expect((mat.uniforms.uTex02Color.value as THREE.Vector4).x).toBeCloseTo(0.12, 5);
  });

  it('draws StillUiLayer multi-layer EventStills at 1080p center-anchored Y-flipped coordinates and honors layer.alpha', async () => {
    const drawCalls: Array<{ alpha: number; x: number; y: number; w: number; h: number }> = [];
    const alphaStack: number[] = [];
    let curAlpha = 1;
    const mockCtx = {
      get globalAlpha() {
        return curAlpha;
      },
      set globalAlpha(v: number) {
        curAlpha = v;
      },
      clearRect: () => {},
      save: () => {
        alphaStack.push(curAlpha);
      },
      restore: () => {
        curAlpha = alphaStack.pop() ?? 1;
      },
      translate: () => {},
      scale: () => {},
      rotate: () => {},
      drawImage: (_img: unknown, x: number, y: number, w: number, h: number) => {
        drawCalls.push({ alpha: curAlpha, x, y, w, h });
      },
    } as unknown as CanvasRenderingContext2D;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'StillIPrologue',
          width: 1920,
          height: 1080,
          layers: [
            { name: 'HiddenOverlay', url: '/data/l_zero.png', x: 0, y: 0, width: 1920, height: 1080, alpha: 0 },
            { name: 'HeroLayer', url: '/data/l_hero.png', x: 100, y: 80, width: 400, height: 200, alpha: 0.45 },
            { name: 'BorderOverlay', url: '/data/l_border.png', x: 0, y: 0, width: 1280, height: 828, alpha: 0.8 },
          ],
          states: {
            '0': ['HiddenOverlay', 'HeroLayer'],
            '2': [],
            '3': ['BorderOverlay'],
          },
        }),
        { status: 200 }
      )) as typeof fetch;

    try {
      const stillUi = new StillUiLayer();
      stillUi.resize(1920, 1080); // uiUnit = 1080 / 1080 = 1.0
      (stillUi as unknown as { ctx: CanvasRenderingContext2D }).ctx = mockCtx;

      const fakeCompleteImg = { complete: true, naturalWidth: 400, naturalHeight: 200 } as HTMLImageElement;
      const cache = (stillUi as unknown as { imageCache: Map<string, HTMLImageElement> }).imageCache;
      cache.set('/data/l_zero.png', fakeCompleteImg);
      cache.set('/data/l_hero.png', fakeCompleteImg);
      cache.set('/data/l_border.png', fakeCompleteImg);

      await stillUi.loadStill('still', 'StillIPrologue', '/data/shared/stills/stilliprologue/still.json');
      stillUi.fadeItem('still', null, 1, 0);
      stillUi.render({ x: 0, y: 0, zoom: 1, rotateDeg: 0, shakeOffsetX: 0, shakeOffsetY: 0 });

      // HiddenOverlay (alpha=0) MUST be skipped; HeroLayer draws at (cx - lw/2 = -100, -cy - lh/2 = -180, 400, 200)
      expect(drawCalls.length).toBe(1);
      expect(drawCalls[0].alpha).toBeCloseTo(0.45, 5);
      expect(drawCalls[0].x).toBeCloseTo(-100, 5);
      expect(drawCalls[0].y).toBeCloseTo(-180, 5);
      expect(drawCalls[0].w).toBeCloseTo(400, 5);
      expect(drawCalls[0].h).toBeCloseTo(200, 5);

      // Empty state '2' ([]) falls back to base state '0' instead of blanking the CG
      drawCalls.length = 0;
      stillUi.changeStillState('still', '2');
      stillUi.render({ x: 0, y: 0, zoom: 1, rotateDeg: 0, shakeOffsetX: 0, shakeOffsetY: 0 });
      expect(drawCalls.length).toBe(1);

      // Partial overlay state '3' (1280x828 < 1900) retains base state '0' underneath
      drawCalls.length = 0;
      stillUi.changeStillState('still', '3');
      stillUi.render({ x: 0, y: 0, zoom: 1, rotateDeg: 0, shakeOffsetX: 0, shakeOffsetY: 0 });
      expect(drawCalls.length).toBe(2);
      expect(drawCalls[1].alpha).toBeCloseTo(0.8, 5);

      stillUi.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('enables transparent NormalBlending with depthWrite=false on *_AA and srcBlend=5/dstBlend=10 3D stage materials', () => {
    const aaMat = createAbyssStageMaterial(
      {
        name: '1807_Atlas01_AA',
        shader: 'UnlitMap',
        renderQueue: 2000,
        textures: { main: 'Atlas01.webp' },
      },
      () => new THREE.Texture(),
      { value: new THREE.Vector4(1, 1, 1, 1) }
    );
    expect(aaMat.transparent).toBe(true);
    expect(aaMat.depthWrite).toBe(false);
    expect(aaMat.blending).toBe(THREE.NormalBlending);

    const blendMat = createAbyssStageMaterial(
      {
        name: '1806_Atlas01Emission',
        shader: 'UnlitMap',
        renderQueue: 2000,
        srcBlend: 5,
        dstBlend: 10,
        textures: { main: 'Atlas01.webp' },
      },
      () => new THREE.Texture(),
      { value: new THREE.Vector4(1, 1, 1, 1) }
    );
    expect(blendMat.transparent).toBe(true);
    expect(blendMat.depthWrite).toBe(false);
  });

  it('positions CharaStandLayer base body (Y-flipped) and natural-sized face layers around local pivot without canvasW/2 drift', async () => {
    const drawCalls: Array<{ x: number; y: number; w: number; h: number }> = [];
    const mockCtx = {
      globalAlpha: 1,
      filter: '',
      clearRect: () => {},
      save: () => {},
      restore: () => {},
      translate: () => {},
      scale: () => {},
      rotate: () => {},
      drawImage: (_img: unknown, x: number, y: number, w: number, h: number) => {
        drawCalls.push({ x, y, w, h });
      },
    } as unknown as CanvasRenderingContext2D;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: '100101000G',
          canvasWidth: 1819,
          canvasHeight: 2048,
          pivotX: 0.5,
          pivotY: 0.5,
          baseLayers: [{ url: '/data/body.png', x: 0, y: -530, width: 1000, height: 2000 }],
          faces: {
            NORMAL: [{ url: '/data/face_normal.png', x: 10, y: 240, width: 1819, height: 2048 }],
          },
        }),
        { status: 200 }
      )) as typeof fetch;

    try {
      const chara = new CharaStandLayer();
      chara.resize(1920, 1080); // 1920x1080 ground-truth logical stage -> unit = 1080 / 1080 = 1.0
      (chara as unknown as { ctx: CanvasRenderingContext2D }).ctx = mockCtx;

      const imgCache = (chara as unknown as { imageCache: Map<string, HTMLImageElement> }).imageCache;
      imgCache.set('/data/body.png', { complete: true, naturalWidth: 1000, naturalHeight: 2000 } as HTMLImageElement);
      // Legacy manifest (no schemaVersion: 4): Face PNG is 197x155 even if container m_SizeDelta had 1819x2048!
      imgCache.set('/data/face_normal.png', { complete: true, naturalWidth: 197, naturalHeight: 155 } as HTMLImageElement);

      await chara.loadCharacter('c1', '100101000G', '/data/shared/charastands/100101000G/manifest.json');
      chara.show('c1', 0, 0, 'NORMAL', 0);
      chara.render({ x: 0, y: 0, zoom: 1, rotateDeg: 0, shakeOffsetX: 0, shakeOffsetY: 0 });

      expect(drawCalls.length).toBe(2);
      // 1. Body: x=0, y=-530 -> cy = +530, top-left = (-500, +530 - 1000 = -470), size = (1000, 2000)
      expect(drawCalls[0]).toEqual({ x: -500, y: -470, w: 1000, h: 2000 });
      // 2. Face: uses naturalWidth=197, naturalHeight=155; x=10, y=240 -> cx=10, cy=-240, top-left = (10 - 98.5, -240 - 77.5)
      expect(drawCalls[1].w).toBe(197);
      expect(drawCalls[1].h).toBe(155);
      expect(drawCalls[1].x).toBeCloseTo(-88.5, 4);
      expect(drawCalls[1].y).toBeCloseTo(-317.5, 4);

      chara.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('honors schemaVersion=4 0.75-prescaled CharaStand face dimensions, CharaHeightPos defaultHeight, and DXBC YIQ-HSV matrix', async () => {
    // 1. Verify DXBC YIQ-HSV color matrix identity & 1000_BackGround_A_00 (_Hue=9.39, _Sat=1.10, _Val=0.36)
    const idRgb = evaluateAbyssYiqHsv([0.8, 0.5, 0.3], [0, 1, 1]);
    expect(idRgb[0]).toBeCloseTo(0.8, 3);
    expect(idRgb[1]).toBeCloseTo(0.5, 3);
    expect(idRgb[2]).toBeCloseTo(0.3, 2);

    const caveSky = evaluateAbyssYiqHsv([1.0, 0.6, 0.4], [9.39, 1.1, 0.36]);
    expect(caveSky[0]).toBeLessThan(0.42);
    expect(caveSky[0]).toBeGreaterThan(0.3);

    // 2. Verify CharaStand schemaVersion=4 (106501000G: Mid=+102, face layer.width=161.25x156.75 vs raw 215x209)
    const drawCalls: Array<{ x: number; y: number; w: number; h: number }> = [];
    const mockCtx = {
      globalAlpha: 1,
      filter: '',
      clearRect: () => {},
      save: () => {},
      restore: () => {},
      translate: () => {},
      scale: () => {},
      rotate: () => {},
      drawImage: (_img: unknown, x: number, y: number, w: number, h: number) => {
        drawCalls.push({ x, y, w, h });
      },
    } as unknown as CanvasRenderingContext2D;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          schemaVersion: 4,
          id: '106501000G',
          canvasWidth: 1819,
          canvasHeight: 1969,
          defaultHeight: 102,
          heightType: 1,
          baseLayers: [{ url: '/data/b4.webp', x: 126, y: -530, width: 1364.25, height: 1476.75 }],
          faces: {
            HAPPY: [{ url: '/data/f4.webp', x: -2.625, y: -4.25, width: 161.25, height: 156.75 }],
          },
        }),
        { status: 200 }
      )) as typeof fetch;

    try {
      const chara = new CharaStandLayer();
      chara.resize(1920, 1080);
      (chara as unknown as { ctx: CanvasRenderingContext2D }).ctx = mockCtx;
      const imgCache = (chara as unknown as { imageCache: Map<string, HTMLImageElement> }).imageCache;
      imgCache.set('/data/b4.webp', { complete: true, naturalWidth: 1819, naturalHeight: 1969 } as HTMLImageElement);
      imgCache.set('/data/f4.webp', { complete: true, naturalWidth: 215, naturalHeight: 209 } as HTMLImageElement);

      await chara.loadCharacter('sophia', '106501000G', '/data/shared/charastands/106501000G/manifest.json');
      // Default Y initialized to Mid=+102, and show() without x/y preserves it!
      chara.show('sophia', undefined, undefined, 'HAPPY', 0);
      expect(chara.snapshot()[0].y).toBe(102);

      // Test LEFTD (-200) & CHARAHEIGHT (+102 + -20 = +82) presets
      chara.moveAxis('sophia', 'LEFTD', 0, 0, 'SET');
      chara.moveAxis('sophia', 'CHARAHEIGHT', -20, 0, 'SET');
      expect(chara.snapshot()[0].x).toBe(-200);
      expect(chara.snapshot()[0].y).toBe(82);

      chara.render({ x: 0, y: 0, zoom: 1, rotateDeg: 0, shakeOffsetX: 0, shakeOffsetY: 0 });
      expect(drawCalls.length).toBe(2);
      expect(drawCalls[0].w).toBeCloseTo(1364.25, 3);
      expect(drawCalls[0].h).toBeCloseTo(1476.75, 3);
      // Face MUST render at 0.75-scaled 161.25x156.75, NOT raw 215x209!
      expect(drawCalls[1].w).toBeCloseTo(161.25, 3);
      expect(drawCalls[1].h).toBeCloseTo(156.75, 3);

      chara.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('stitches multi-slot 3D rooms edge-to-edge with zeroed prefab roots and hides 3D canvas when inactive', async () => {
    const makeRoomDoc = (id: string, floorWidth: number, authoredRootX: number): DotStageSceneJson => ({
      schemaVersion: 6,
      id,
      floorWidth,
      materials: [],
      root: {
        name: `Root_${id}`,
        active: true,
        position: [authoredRootX, 0, 0], // e.g. 101901001 saved [-15, 0, 0] in Unity editor
        rotation: [0, 0, 0, 1],
        scale: [1, 1, 1],
      },
    });

    const docsByUrl: Record<string, DotStageSceneJson> = {
      '/data/shared/dot_stages/r0/stage.json': makeRoomDoc('101901001', 10.0, -15.0),
      '/data/shared/dot_stages/r1/stage.json': makeRoomDoc('101901002', 10.0, -15.0),
      '/data/shared/dot_stages/r_neg1/stage.json': makeRoomDoc('101901000', 12.0, 8.0),
      '/data/shared/dot_stages/r1_alt/stage.json': makeRoomDoc('101901003', 14.0, 0.0),
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const doc = docsByUrl[String(input)];
      return doc ? new Response(JSON.stringify(doc), { status: 200 }) : new Response(null, { status: 404 });
    }) as typeof fetch;

    try {
      const layer = new DotStage3DLayer();
      // Initially hidden so pure 2D episodes (side:6, main:94) are never covered!
      expect(layer.hasActiveContent()).toBe(false);
      expect(layer.canvas.style.visibility).toBe('hidden');

      await layer.loadDotBg('bg_c', '101901001', '/data/shared/dot_stages/r0/stage.json');
      await layer.loadDotBg('bg_r', '101901002', '/data/shared/dot_stages/r1/stage.json');
      await layer.loadDotBg('bg_l', '101901000', '/data/shared/dot_stages/r_neg1/stage.json');
      await layer.loadDotBg('bg_r2', '101901003', '/data/shared/dot_stages/r1_alt/stage.json');

      // Preloaded but not shown yet -> still inactive & hidden!
      layer.render();
      expect(layer.hasActiveContent()).toBe(false);
      expect(layer.canvas.style.visibility).toBe('hidden');

      layer.showDotBg('bg_c', 0);
      layer.showDotBg('bg_r', 1);
      layer.showDotBg('bg_l', -1);
      layer.render();
      expect(layer.hasActiveContent()).toBe(true);
      expect(layer.canvas.style.visibility).toBe('visible');

      const rooms = (layer as unknown as {
        bgRooms: Map<
          string,
          { visible: boolean; slotId: number | null; instance: { root: THREE.Group; nodesByPath: Map<string, THREE.Object3D> } }
        >;
      }).bgRooms;

      // Authored root offset [-15, 0, 0] MUST be zeroed; slot positions MUST be -11.0, 0.0, +10.0!
      expect(rooms.get('bg_c')!.instance.nodesByPath.get('')!.position.x).toBe(0);
      expect(rooms.get('bg_c')!.visible).toBe(true);
      expect(rooms.get('bg_r')!.visible).toBe(true);
      expect(rooms.get('bg_l')!.visible).toBe(true);
      expect(rooms.get('bg_c')!.instance.root.position.x).toBeCloseTo(0, 5);
      expect(rooms.get('bg_r')!.instance.root.position.x).toBeCloseTo(10.0, 5); // 0.5*10 + 0.5*10
      expect(rooms.get('bg_l')!.instance.root.position.x).toBeCloseTo(-11.0, 5); // -0.5*10 - 0.5*12

      // Replacing slot +1 with bg_r2 (width 14) hides ONLY bg_r while keeping bg_c & bg_l visible!
      layer.showDotBg('bg_r2', 1);
      expect(rooms.get('bg_r')!.visible).toBe(false);
      expect(rooms.get('bg_c')!.visible).toBe(true);
      expect(rooms.get('bg_l')!.visible).toBe(true);
      expect(rooms.get('bg_r2')!.visible).toBe(true);
      expect(rooms.get('bg_r2')!.instance.root.position.x).toBeCloseTo(12.0, 5); // 0.5*10 + 0.5*14

      // Snapshot & restore preserves multi-slot positions
      const snap = layer.snapshot();
      layer.deleteDotBg();
      layer.render();
      expect(layer.canvas.style.visibility).toBe('hidden');

      await layer.restore(snap);
      expect(rooms.get('bg_c')!.visible).toBe(true);
      expect(rooms.get('bg_l')!.instance.root.position.x).toBeCloseTo(-11.0, 5);
      expect(rooms.get('bg_r2')!.instance.root.position.x).toBeCloseTo(12.0, 5);

      layer.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('caps burst ParticleSystems (maxParticles=1000 -> 1), suppresses untextured/zero-alpha emitters, keys SlashRGB black boxes, orders SdEmo Icon in front of Ballon, and Cover-fits 4:3 Live2D', async () => {
    // 1. Burst particle emitter with Unity default maxParticles=1000 & rateOverTime=0 -> 1 instance, NOT 256!
    const burstTex = new THREE.Texture();
    const burstEmitter = new DotParticleEmitter(
      {
        maxParticles: 1000,
        rateOverTime: 0,
        burstCount: 1,
        startLifetime: 0.6,
        texture: 'hit.webp',
        materialColor: [0.5, 0.8, 1.0, 1.0],
      },
      burstTex
    );
    expect((burstEmitter as unknown as { count: number }).count).toBe(1);
    expect((burstEmitter as unknown as { mesh: THREE.Mesh }).mesh.visible).toBe(true);
    burstEmitter.dispose();

    // Untextured container ParticleSystem (Portals) & all-zero-alpha (Ring_01) MUST stay hidden
    const emptyContainer = new DotParticleEmitter({ maxParticles: 1000, rateOverTime: 10 }, null);
    expect((emptyContainer as unknown as { mesh: THREE.Mesh }).mesh.visible).toBe(false);
    emptyContainer.dispose();

    const zeroAlphaRing = new DotParticleEmitter(
      {
        maxParticles: 1000,
        rateOverTime: 4,
        texture: 'ring.webp',
        colorOverLifetime: [
          { t: 0, color: [1, 1, 1, 0] },
          { t: 1, color: [1, 1, 1, 0] },
        ],
      },
      burstTex
    );
    expect((zeroAlphaRing as unknown as { mesh: THREE.Mesh }).mesh.visible).toBe(false);
    zeroAlphaRing.dispose();

    // 2. MultiEffect SlashRGB enables uBlackKeyAlpha=1.0, while opaque background wall keeps depthWrite=true & uBlackKeyAlpha=0
    const slashMat = createAbyssStageMaterial(
      {
        name: 'SlashEffectBlue_Mat',
        shader: 'MultiEffect',
        renderQueue: 3000,
        srcBlend: 5,
        dstBlend: 10,
        zWrite: false,
        textures: { main: 'SlashRGB.webp' },
      },
      () => new THREE.Texture(),
      { value: new THREE.Vector4(1, 1, 1, 1) }
    );
    expect(slashMat.uniforms.uBlackKeyAlpha.value).toBe(1.0);
    expect(slashMat.transparent).toBe(true);
    expect(slashMat.vertexShader).toContain('color / 255.0');

    const opaqueSkyMat = createAbyssStageMaterial(
      {
        name: '1000_BackGround_A_00',
        shader: 'MultiEffect',
        renderQueue: 2000,
        srcBlend: 1,
        dstBlend: 0,
        zWrite: true,
        textures: { main: '1000_BackGround_A_00.webp' },
      },
      () => new THREE.Texture(),
      { value: new THREE.Vector4(1, 1, 1, 1) }
    );
    expect(opaqueSkyMat.uniforms.uBlackKeyAlpha.value).toBe(0.0);
    expect(opaqueSkyMat.depthWrite).toBe(true);

    // 3. SdEmo same-sortingOrder (80 === 80 with Icon listed before Ballon) MUST place Icon closer to camera (+Z_three) & higher renderOrder
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('emo.json')) {
        return new Response(
          JSON.stringify({
            schemaVersion: 3,
            name: 'Exclamation',
            offset: [0, 0.6, -0.1],
            duration: 1.5,
            parts: [
              { name: 'Icon', kind: 'icon', url: '/data/icon.png', width: 64, height: 64, sortingOrder: 80 },
              { name: 'Ballon', kind: 'balloon', url: '/data/balloon.png', width: 128, height: 136, sortingOrder: 80 },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ id: 'PropBox', materials: [], root: { name: 'Box', position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      const layer = new DotStage3DLayer();
      await layer.loadDotObject('actor1', 'OBJECT', 'PropBox', '', '/data/prop/stage.json');
      layer.showDotObject('actor1', 0);
      await layer.setObjectEmotion('actor1', 'Exclamation', '/data/shared/dot_emos/exclamation/emo.json');

      const fgScene = (layer as unknown as { fgScene: THREE.Scene }).fgScene;
      fgScene.updateMatrixWorld(true);
      const obj = (layer as unknown as { dotObjects: Map<string, { root: THREE.Group; emoGroup: THREE.Group }> }).dotObjects.get('actor1')!;
      expect(obj.emoGroup.children.length).toBe(2);
      const balloonMesh = obj.emoGroup.children[0] as THREE.Mesh;
      const iconMesh = obj.emoGroup.children[1] as THREE.Mesh;

      const actorWorld = new THREE.Vector3();
      const balloonWorld = new THREE.Vector3();
      const iconWorld = new THREE.Vector3();
      obj.root.getWorldPosition(actorWorld);
      balloonMesh.getWorldPosition(balloonWorld);
      iconMesh.getWorldPosition(iconWorld);

      // Camera sits at Z_three = +14.63 -> larger world Z is closer to camera!
      expect(balloonWorld.z).toBeGreaterThan(actorWorld.z + 0.05);
      expect(iconWorld.z).toBeGreaterThan(balloonWorld.z + 0.004);
      expect(iconMesh.renderOrder).toBeGreaterThan(balloonMesh.renderOrder);
      layer.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4. Live2DLayer .moc3 CanvasInfo (ppu=1696, canvas=2176x1696, origin=(1088, 848)) 1:1 R18Camera ortho=5.0 framing
    const l2d = new Live2DLayer();
    const fakeModel = {
      visible: false,
      alpha: 1,
      x: 0,
      y: 0,
      deltaTime: 0,
      scale: { x: 1, y: 1, set(sx: number, sy: number) { this.x = sx; this.y = sy; } },
      internalModel: { originalWidth: 2176, originalHeight: 1696, pixelsPerUnit: 1696 },
    };
    (l2d as unknown as { app: unknown; model: unknown; visible: boolean }).app = {
      renderer: { width: 1920, height: 1080 },
      render: () => {},
    };
    (l2d as unknown as { model: unknown }).model = fakeModel;
    (l2d as unknown as { visible: boolean }).visible = true;
    (l2d as unknown as { computeBaseFit: () => void }).computeBaseFit();
    l2d.update(0.016, { x: 0, y: 0, zoom: 1, rotateDeg: 0, shakeOffsetX: 0, shakeOffsetY: 0 }, 0);

    const expectedFit = 1080 / (1696 * LIVE2D_CAMERA_VISIBLE_H_RATIO); // 0.88703167 (Novel.unity Live2dCamera z=-903, fov=67.9723358°)
    expect(fakeModel.scale.x).toBeCloseTo(expectedFit, 5);
    expect(2176 * fakeModel.scale.x).toBeGreaterThan(1920); // Zero left/right black bars on 16:9!
    expect(fakeModel.x).toBeCloseTo(960 - 1088 * expectedFit, 4);
    expect(fakeModel.y).toBeCloseTo(540 - 848 * expectedFit, 4);
    l2d.dispose();
  });

  it('supports UnlitMap _MaskTex feathering, particle startDelay + XZ/Local meshExtent discs, ClampToEdge texWraps + _ruleValue dissolve, and stale SdEmo cleanup', async () => {
    // 1. UnlitMap with textures.mask (1502_WidwLavaRoomBrige) enables uHasMaskTex=1, transparent=true, depthWrite=false
    const bridgeMat = createAbyssStageMaterial(
      {
        name: '1502_WidwLavaRoomBrige',
        shader: 'UnlitMap',
        renderQueue: 2000,
        textures: { main: 'bridge.webp', mask: 'BrigeMask_Gradient.webp' },
        texSTs: { mask: [1, 2, 0, 0.25] },
      },
      (slot) => (slot ? new THREE.Texture() : null),
      { value: new THREE.Vector4(1, 1, 1, 1) }
    );
    expect(bridgeMat.uniforms.uHasMaskTex.value).toBe(1.0);
    expect((bridgeMat.uniforms.uMaskTexST.value as THREE.Vector4).toArray()).toEqual([1, 2, 0, 0.25]);
    expect(bridgeMat.transparent).toBe(true);
    expect(bridgeMat.depthWrite).toBe(false);
    expect(bridgeMat.fragmentShader).toContain('col.a *= m.r * m.a');

    // 2. EffFbxCircle003 horizontal XZ disc particle (startSize=169.1, startDelay=3.5, meshExtent=[0.008716, 0, 0.008684])
    const pTex = new THREE.Texture();
    const magicCircle = new DotParticleEmitter(
      {
        maxParticles: 1000,
        rateOverTime: 0,
        burstCount: 1,
        startDelay: 3.5,
        startLifetime: 2.0,
        startSpeed: 0,
        startSize: 169.1,
        renderMode: 4,
        meshExtent: [0.008716, 0.0, 0.008684],
        texture: 'circle.webp',
      },
      pTex
    );
    const mcMesh = (magicCircle as unknown as { mesh: THREE.Mesh }).mesh;
    const mcMat = (magicCircle as unknown as { mat: THREE.ShaderMaterial }).mat;
    const mcGeom = (magicCircle as unknown as { geom: THREE.InstancedBufferGeometry }).geom;
    expect(mcMat.uniforms.uLocalSpace.value).toBe(1.0);
    // Before startDelay=3.5 -> hidden; after 3.5 -> visible and flat on XZ plane (all vertex Y == 0, diameter ~2.95m at 169.1x)!
    magicCircle.evaluateAtTime(1.0);
    expect(mcMesh.visible).toBe(false);
    magicCircle.evaluateAtTime(3.6);
    expect(mcMesh.visible).toBe(true);
    const posAttr = mcGeom.attributes.position as THREE.BufferAttribute;
    for (let vi = 0; vi < posAttr.count; vi++) {
      expect(Math.abs(posAttr.getY(vi))).toBeLessThan(1e-6);
    }
    expect((posAttr.getX(1) - posAttr.getX(0)) * 169.1).toBeCloseTo(2.9477, 3);
    magicCircle.dispose();

    // 3D volumetric cylinder & small FBX cube particle meshes (all 3 extents > 1e-4, e.g. Cube_02 [0.01, 0.01, 0.01] * 80) are suppressed
    const volCylinder = new DotParticleEmitter(
      { renderMode: 4, meshExtent: [0.5, 1.2, 0.5], texture: 'cyl.webp' },
      pTex
    );
    expect((volCylinder as unknown as { mesh: THREE.Mesh }).mesh.visible).toBe(false);
    volCylinder.dispose();

    const smallVolCube = new DotParticleEmitter(
      { renderMode: 4, startSize: 80.0, meshExtent: [0.01, 0.01, 0.01], texture: 'cube.webp' },
      pTex
    );
    expect((smallVolCube as unknown as { mesh: THREE.Mesh }).mesh.visible).toBe(false);
    smallVolCube.dispose();

    // 3. texWraps ClampToEdgeWrapping + bare _ruleValue / _emissionMapUV tracks + clearStaleObjectEmotion (>0.25s only)
    const byteLen = 3 * 9 * 4 + 4 * 2;
    const buf = new ArrayBuffer(byteLen);
    new Float32Array(buf, 0, 27).set([
      -1, 0, 0, 0, 0, 1, 1, 1, 1,
      1, 0, 0, 1, 0, 1, 1, 1, 1,
      0, 1, 0, 0.5, 1, 1, 1, 1, 1,
    ]);
    new Uint16Array(buf, 108, 3).set([0, 1, 2]);

    const slashDoc: DotStageSceneJson = {
      schemaVersion: 7,
      id: 'SlashEffectBlue',
      meshBin: '/data/slash/meshes.bin',
      materials: [
        {
          name: 'SlashMat',
          shader: 'MultiEffect',
          renderQueue: 3000,
          mainTexST: [1.9, 1.0, -1.05, 0.0],
          textures: { main: 'SlashRGB.webp', emission: 'SlashEmissionMap.webp' },
          texWraps: { main: [1, 1], emission: [1, 0] },
        },
      ],
      root: {
        name: 'SlashRoot',
        position: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        scale: [1, 1, 1],
        children: [
          {
            name: 'SlashMesh',
            position: [0, 0, 0],
            rotation: [0, 0, 0, 1],
            scale: [1, 1, 1],
            subMeshes: [
              {
                vertexByteOffset: 0,
                vertexCount: 3,
                vertexStrideFloats: 9,
                indexByteOffset: 108,
                indexCount: 3,
                indexType: 'uint16',
                materialIndex: 0,
              },
            ],
          },
        ],
      },
      animations: [
        {
          name: 'SlashEffectBase',
          duration: 0.4,
          loop: false,
          tracks: [
            { path: 'SlashMesh', property: '_ruleValue', keyframes: [{ t: 0, v: 0 }, { t: 0.4, v: 1 }] },
            { path: 'SlashMesh', property: '_mainTexUV.z', keyframes: [{ t: 0, v: -1.05 }, { t: 0.4, v: 0.85 }] },
            { path: 'SlashMesh', property: '_emissionMapUV.x', keyframes: [{ t: 0, v: 1.9 }, { t: 0.4, v: 2.4 }] },
          ],
        },
      ],
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('.bin')) return new Response(buf, { status: 200 });
      if (u.endsWith('emo.json')) {
        return new Response(
          JSON.stringify({ name: 'Trouble', offset: [0, 0.6, -0.1], duration: 1.5, balloonUrl: '/data/b.png' }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify(slashDoc), { status: 200 });
    }) as typeof fetch;

    try {
      const layer = new DotStage3DLayer();
      await layer.loadDotPrefab('slash1', 'SlashEffectBlue', '/data/slash/stage.json', 0, 0, 0, 'None', 'NONE');
      layer.showDotPrefab('slash1', true);
      layer.update(0.45);

      const pf = (layer as unknown as {
        dotPrefabs: Map<string, { instance: { materialsByNodePath: Map<string, THREE.ShaderMaterial[]> } }>;
      }).dotPrefabs.get('slash1')!;
      const mat = pf.instance.materialsByNodePath.get('SlashMesh')![0];
      expect((mat.uniforms.uMainTex.value as THREE.Texture).wrapS).toBe(THREE.ClampToEdgeWrapping);
      expect((mat.uniforms.uMainTex.value as THREE.Texture).wrapT).toBe(THREE.ClampToEdgeWrapping);
      expect((mat.uniforms.uEmissionTex.value as THREE.Texture).wrapS).toBe(THREE.ClampToEdgeWrapping);
      expect((mat.uniforms.uEmissionTex.value as THREE.Texture).wrapT).toBe(THREE.RepeatWrapping);
      expect(mat.uniforms.uRuleValue.value).toBeCloseTo(1.0, 5);
      expect((mat.uniforms.uMainTexST.value as THREE.Vector4).z).toBeCloseTo(0.85, 5);
      expect((mat.uniforms.uEmissionTexST.value as THREE.Vector4).x).toBeCloseTo(2.4, 5);

      // Verify clearStaleObjectEmotion preserves same-turn emo (<=0.25s) and clears previous-turn emo (>0.25s)
      await layer.loadDotObject('hero', 'OBJECT', 'SlashEffectBlue', '', '/data/slash/stage.json');
      layer.showDotObject('hero', 0);
      await layer.setObjectEmotion('hero', 'Trouble', '/data/emo/emo.json');
      layer.update(0.1);
      layer.clearStaleObjectEmotion('hero', 0.25);
      expect(layer.snapshot().objects[0].activeEmo).toBe('Trouble'); // Preserved!
      layer.update(0.25); // total 0.35s > 0.25s
      layer.clearStaleObjectEmotion('hero', 0.25);
      expect(layer.snapshot().objects[0].activeEmo).toBeNull(); // Cleared!

      layer.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('60fps Dynamic & Timing 1:1 Ground-Truth Parity (Live2D Mecanim, 2D Reactions, ScreenFx & 3D Shaders)', () => {
  it('runs 600+ frames of 10-layer Live2D Mecanim with 0 non-target 0ms jumps, 0 intermediate discrete Form frames, exitTime auto-loop/auto-reset, SE events, Multiply blink, and Override->Additive lip-sync', async () => {
    // 1. Stepped [2, t1, v1] & Cubic Bezier [1, cx1, cy1, cx2, cy2, t1, v1] segment evaluation
    const steppedSegs = [0, 0, 2, 0.5, 1, 2, 1.0, 0];
    expect(evaluateCubismMotionSegments(steppedSegs, 0.25)).toBe(0);
    expect(evaluateCubismMotionSegments(steppedSegs, 0.499)).toBe(0);
    expect(evaluateCubismMotionSegments(steppedSegs, 0.5)).toBe(1);

    const bezierSegs = [0, 0, 1, 0.33333, 0, 0.66667, 10, 1.0, 10];
    expect(evaluateCubismMotionSegments(bezierSegs, 0.5)).toBeCloseTo(5.0, 3);

    // 2. Build multi-layer Live2D model with `live2d_meta.json (schemaVersion: 2)`
    const clipsJson: Record<string, object> = {
      '/l2d/motions/scene01_loop.motion3.json': {
        Meta: { Duration: 2.0, Loop: true },
        Curves: [
          { Target: 'Parameter', Id: 'ParamBodyAngleY', Segments: [0, -4, 0, 1.0, 4, 0, 2.0, -4] },
          { Target: 'Parameter', Id: 'ParamEyeLOpen', Segments: [0, 1, 0, 2.0, 1] },
          { Target: 'Parameter', Id: 'ParamMouthOpenY', Segments: [0, 0.2, 0, 2.0, 0.2] },
        ],
      },
      '/l2d/motions/scene02.motion3.json': {
        Meta: { Duration: 1.0, Loop: false },
        Curves: [
          { Target: 'Parameter', Id: 'ParamBodyAngleY', Segments: [0, 4, 0, 1.0, 10] },
          { Target: 'Parameter', Id: 'ParamEyeLOpen', Segments: [0, 1, 0, 1.0, 1] },
        ],
      },
      '/l2d/motions/scene02_loop.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [
          { Target: 'Parameter', Id: 'ParamBodyAngleY', Segments: [0, 10, 0, 0.5, 6, 0, 1.0, 10] },
          { Target: 'Parameter', Id: 'ParamEyeLOpen', Segments: [0, 1, 0, 1.0, 1] },
        ],
      },
      '/l2d/motions/faceangletop.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [{ Target: 'Parameter', Id: 'ParamAngleY', Segments: [0, 20, 0, 1.0, 20] }],
      },
      '/l2d/motions/faceemotion01.motion3.json': {
        Meta: { Duration: 1.0, Loop: false },
        Curves: [
          { Target: 'Parameter', Id: 'ParamCheek', Segments: [0, 1, 0, 1.0, 1] },
          { Target: 'Parameter', Id: 'ParMouthEyeForm1', Segments: [0, 1, 2, 1.0, 1] },
          { Target: 'PartOpacity', Id: 'PartSweat', Segments: [0, 1, 0, 1.0, 1] },
        ],
      },
      '/l2d/motions/eyeopen00.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [{ Target: 'Parameter', Id: 'ParamEyeLOpen', Segments: [0, 0, 0, 1.0, 0] }],
      },
      '/l2d/motions/eyebrowemotion01.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [
          { Target: 'Parameter', Id: 'ParamBrowLY', Segments: [0, -0.8, 0, 1.0, -0.8] },
          { Target: 'Parameter', Id: 'ParamBrowForm12', Segments: [0, 1, 2, 1.0, 1] },
        ],
      },
    };

    const metaDoc = {
      schemaVersion: 2,
      id: 'l2d_10310100112',
      canvasInfo: { pixelsPerUnit: 1696, originX: 1088, originY: 848, canvasWidth: 2176, canvasHeight: 1696 },
      defaultParameters: {
        ParamBodyAngleY: 0,
        ParamAngleY: 0,
        ParamCheek: 0,
        ParamEyeLOpen: 1,
        ParamEyeROpen: 1,
        ParamBrowLY: 0,
        ParamBrowForm12: 0,
        ParMouthEyeForm1: 0,
        ParamMouthOpenY: 0,
        ParamMouthOpenY_a: 0,
      },
      defaultPartOpacities: { PartSweat: 0 },
      eyeBlink: { blendMode: 'Multiply', mean: 2.0, maxDeviation: 0.1, timescale: 6.0, parameterIds: ['ParamEyeLOpen'] },
      lipSync: { blendMode: 'Additive', gain: 100, smoothing: 0.45, parameters: [{ id: 'ParamMouthOpenY' }] },
      animator: {
        layers: [
          {
            index: 0,
            name: 'Scene',
            defaultWeight: 0, // Serialized 0 on Unity Base Layer -> effective MUST be 1.0!
            blendingMode: 'Override',
            defaultState: 'scene01_loop',
            states: [
              { name: 'scene01_loop', clip: 'scene01_loop', speed: 1, transitions: [] },
              {
                name: 'scene02',
                clip: 'scene02',
                speed: 1,
                transitions: [
                  { destination: 'scene02_loop', duration: 0.4, hasExitTime: true, exitTime: 0.9, hasFixedDuration: true, conditions: [] },
                ],
              },
              { name: 'scene02_loop', clip: 'scene02_loop', speed: 1, transitions: [] },
            ],
            anyStateTransitions: [
              { destination: 'scene02', duration: 0.5, hasExitTime: false, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'Scene02' }] },
            ],
          },
          {
            index: 1,
            name: 'FaceAngle',
            defaultWeight: 0.9,
            blendingMode: 'Override',
            defaultState: 'Stay',
            states: [
              { name: 'Stay', clip: null, transitions: [] },
              { name: 'FaceAngleTop', clip: 'faceangletop', transitions: [] },
              { name: 'FaceAngleReset', clip: null, transitions: [] },
            ],
            anyStateTransitions: [
              { destination: 'FaceAngleTop', duration: 0.5, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'FaceAngleTop' }] },
              { destination: 'FaceAngleReset', duration: 0.5, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'FaceAngleReset' }] },
            ],
          },
          {
            index: 2,
            name: 'FaceEmotion',
            defaultWeight: 0.95,
            blendingMode: 'Override',
            defaultState: 'Stay',
            states: [
              { name: 'Stay', clip: null, transitions: [] },
              {
                name: 'FaceEmotion01',
                clip: 'faceemotion01',
                transitions: [
                  { destination: 'FaceEmotionReset', duration: 0.75, hasExitTime: true, exitTime: 0.7, hasFixedDuration: true, conditions: [] },
                ],
              },
              { name: 'FaceEmotionReset', clip: null, transitions: [] },
            ],
            anyStateTransitions: [
              { destination: 'FaceEmotion01', duration: 0.4, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'FaceEmotion01' }] },
            ],
          },
          {
            index: 3,
            name: 'EyeOpen',
            defaultWeight: 1.0,
            blendingMode: 'Override',
            defaultState: 'Stay',
            states: [
              { name: 'Stay', clip: null, transitions: [] },
              { name: 'EyeOpen00', clip: 'eyeopen00', transitions: [] },
              { name: 'EyeOpenReset', clip: null, transitions: [] },
            ],
            anyStateTransitions: [
              { destination: 'EyeOpen00', duration: 0.4, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'EyeOpen00' }] },
              { destination: 'EyeOpenReset', duration: 0.4, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'EyeOpenReset' }] },
            ],
          },
          {
            index: 4,
            name: 'EyebrowEmotion',
            defaultWeight: 1.0,
            blendingMode: 'Override',
            defaultState: 'Stay',
            states: [
              { name: 'Stay', clip: null, transitions: [] },
              { name: 'EyebrowEmotion01', clip: 'eyebrowemotion01', transitions: [] },
              { name: 'EyebrowEmotionReset', clip: null, transitions: [] },
            ],
            anyStateTransitions: [
              { destination: 'EyebrowEmotion01', duration: 0.5, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'EyebrowEmotion01' }] },
              { destination: 'EyebrowEmotionReset', duration: 0.5, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'EyebrowEmotionReset' }] },
            ],
          },
        ],
      },
      clips: {
        scene01_loop: { name: 'scene01_loop', url: '/l2d/motions/scene01_loop.motion3.json', duration: 2.0, loop: true },
        scene02: { name: 'scene02', url: '/l2d/motions/scene02.motion3.json', duration: 1.0, loop: false },
        scene02_loop: {
          name: 'scene02_loop',
          url: '/l2d/motions/scene02_loop.motion3.json',
          duration: 1.0,
          loop: true,
          seEvents: [{ time: 0.3, cue: 'adult_extraction01_1', volume: 0.85, url: '/data/shared/se/adult_extraction01_1.ogg' }],
        },
        faceangletop: { name: 'faceangletop', url: '/l2d/motions/faceangletop.motion3.json', duration: 1.0, loop: true },
        faceemotion01: { name: 'faceemotion01', url: '/l2d/motions/faceemotion01.motion3.json', duration: 1.0, loop: false },
        eyeopen00: { name: 'eyeopen00', url: '/l2d/motions/eyeopen00.motion3.json', duration: 1.0, loop: true },
        eyebrowemotion01: { name: 'eyebrowemotion01', url: '/l2d/motions/eyebrowemotion01.motion3.json', duration: 1.0, loop: true },
      },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('live2d_meta.json')) return new Response(JSON.stringify(metaDoc), { status: 200 });
      if (u.endsWith('model3.json')) return new Response(JSON.stringify({ Version: 3, FileReferences: { Motions: {} } }), { status: 200 });
      const clip = clipsJson[u];
      return clip ? new Response(JSON.stringify(clip), { status: 200 }) : new Response(null, { status: 404 });
    }) as typeof fetch;

    try {
      const l2d = new Live2DLayer();
      const firedSe: string[] = [];
      l2d.setSeTriggerCallback((cue) => firedSe.push(cue));
      // Default lipSyncMulti MUST be false!
      expect(l2d.isLipSyncMulti()).toBe(false);

      await l2d.loadModel('/l2d/l2d_10310100112.model3.json');
      l2d.show();

      const dt = 1 / 60;
      let fractionalFormFrames = 0;
      let suddenNonTargetJumps = 0;
      let prevAngleY = 0;
      let prevBrowY = 0;

      for (let frame = 0; frame < 620; frame++) {
        if (frame === 30) l2d.playMotion('FaceAngleTop');
        if (frame === 60) l2d.playMotion('EyebrowEmotion01'); // MUST NOT clobber FaceAngleTop!
        if (frame === 90) l2d.playMotion('EyeOpen00'); // Closes eyes -> Multiply blink MUST keep 0!
        if (frame === 120) l2d.playMotion('FaceEmotion01'); // Auto-exits at exitTime=0.70 -> FaceEmotionReset!
        if (frame === 180) l2d.playMotion('Scene02'); // Auto-exits at exitTime=0.90 -> scene02_loop!
        if (frame === 320) l2d.playMotion('EyebrowEmotionReset'); // Smooth 0.5s fadeout, NOT 0ms delete!

        const params = l2d.evaluateAndApplyToCore(dt, 0, true);
        const angleY = params.get('ParamAngleY') ?? 0;
        const browY = params.get('ParamBrowLY') ?? 0;
        const browForm12 = params.get('ParamBrowForm12') ?? 0;
        const mouthEyeForm1 = params.get('ParMouthEyeForm1') ?? 0;

        if ((browForm12 > 0.001 && browForm12 < 0.999) || (mouthEyeForm1 > 0.001 && mouthEyeForm1 < 0.999)) {
          fractionalFormFrames++;
        }
        if (frame > 0) {
          // 20 deg over 0.5s at 60fps = 0.67 deg/frame; any 0ms jump would be > 5 deg in 1 frame!
          if (Math.abs(angleY - prevAngleY) > 2.5 || Math.abs(browY - prevBrowY) > 0.15) {
            suddenNonTargetJumps++;
          }
        }
        // Once EyeOpen00 settled (after frame 130), ParamEyeLOpen MUST remain strictly 0 even during random blinks!
        if (frame >= 130) {
          expect(params.get('ParamEyeLOpen')).toBeCloseTo(0, 5);
        }
        prevAngleY = angleY;
        prevBrowY = browY;
      }

      expect(fractionalFormFrames).toBe(0);
      expect(suddenNonTargetJumps).toBe(0);
      // FaceAngleTop (weight=0.9 * 20 = 18.0) survived Eyebrow, EyeOpen, FaceEmotion, and Scene02!
      expect(prevAngleY).toBeCloseTo(18.0, 3);
      // EyebrowEmotionReset smoothly returned ParamBrowLY to 0
      expect(prevBrowY).toBeCloseTo(0, 3);
      // FaceEmotion01 auto-returned to FaceEmotionReset (ParamCheek -> 0) via exitTime=0.70!
      expect(l2d.evaluateAndApplyToCore(0, 0, false).get('ParamCheek')).toBeCloseTo(0, 3);
      // Scene02 auto-chained into looping scene02_loop and fired rising-edge adult_se across multiple cycles!
      expect(l2d.snapshot().activeMotions.find((m) => m.group === 'Scene')?.motionName).toBe('scene02_loop');
      expect(firedSe.filter((c) => c === 'adult_extraction01_1').length).toBeGreaterThanOrEqual(4);

      // Verify multi-speaker lip-sync suffix isolation & final 0.30s Override -> Additive switch
      l2d.setLipSyncMode(true);
      l2d.setActiveVoiceCue('vo_1001_05_a.ogg');
      l2d.setVoicePlaybackProgress(1.2, true); // > 0.30s -> Override on ParamMouthOpenY_a ONLY
      let pMouth = l2d.evaluateAndApplyToCore(0.1, 0.8, false);
      expect(pMouth.get('ParamMouthOpenY_a')!).toBeGreaterThan(0.4);
      expect(pMouth.get('ParamMouthOpenY')).toBeCloseTo(0, 4); // Unsuffixed mouth NEVER touched in multi mode!

      l2d.setActiveVoiceCue('vo_1001_06_non.ogg'); // `_non` -> zero mouth override!
      pMouth = l2d.evaluateAndApplyToCore(0.1, 0.9, false);
      expect(pMouth.get('ParamMouthOpenY')).toBeCloseTo(0, 4);

      l2d.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('matches TemplateCharaStand 4 reaction curves (<0.1px), prevents faceless flicker, renders emotion.json, MONOTONE/SEPIATONE tween, screen-space LineWork, and 3D dotchangeobjectshader / X-only camera follow', async () => {
    // 1. Exact NovelCharaReaction extrema (`Jump 0.25s +40px`, `Hop 0.50s 2x+40px`, `Shake 0.50s 9-extrema`, `Nod 0.50s -30.65px`)
    expect(evaluateCharaReaction('JUMP', 0.1245).dy).toBeCloseTo(40.0, 2);
    expect(evaluateCharaReaction('JUMP', 0.25).dy).toBeCloseTo(0.0, 4);
    expect(evaluateCharaReaction('HOP', 0.1254).dy).toBeCloseTo(40.0, 2);
    expect(evaluateCharaReaction('HOP', 0.25).dy).toBeCloseTo(0.0, 4);
    expect(evaluateCharaReaction('HOP', 0.3749).dy).toBeCloseTo(40.0, 2);
    expect(evaluateCharaReaction('SHAKE', 0.0357).dx).toBeCloseTo(8.96, 2);
    expect(evaluateCharaReaction('SHAKE', 0.0876).dx).toBeCloseTo(-9.24, 2);
    expect(evaluateCharaReaction('NOD', 0.2506).dy).toBeCloseTo(-30.65, 2);

    // 2. CharaStand zero-faceless-frame fallback when switching to an undecoded face + 2D emotion.json rendering + 0° pose tilt
    const drawnUrls: string[] = [];
    let rotCalls = 0;
    const mockCtx = {
      globalAlpha: 1,
      filter: '',
      clearRect: () => {},
      save: () => {},
      restore: () => {},
      translate: () => {},
      scale: () => {},
      rotate: (rad: number) => {
        if (Math.abs(rad) > 1e-5) rotCalls++;
      },
      drawImage: (img: { __url?: string }) => {
        drawnUrls.push(img.__url || 'unknown');
      },
    } as unknown as CanvasRenderingContext2D;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('emotion.json')) {
        return new Response(
          JSON.stringify({
            schemaVersion: 3,
            id: 'Exclamation',
            duration: 0.8,
            parts: [{ name: 'Icon', url: '/data/emo_2d.png', x: 0, y: 0, width: 120, height: 120 }],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 6,
          id: '100101000G',
          defaultHeight: 160,
          layerCoordsScaled: true,
          baseLayers: [{ url: '/data/body.webp', x: 0, y: -500, width: 1000, height: 1500 }],
          faces: {
            NORMAL: [{ url: '/data/f_norm.webp', x: 0, y: 200, width: 160, height: 150 }],
            ANGRY: [{ url: '/data/f_angry.webp', x: 0, y: 200, width: 160, height: 150 }],
          },
          poseLayers: {
            POSE01: [{ url: '/data/pose01_arm.webp', x: 10, y: -100, width: 400, height: 500 }],
          },
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      const chara = new CharaStandLayer();
      chara.resize(1920, 1080);
      (chara as unknown as { ctx: CanvasRenderingContext2D }).ctx = mockCtx;
      const cache = (chara as unknown as { imageCache: Map<string, HTMLImageElement> }).imageCache;
      cache.set('/data/body.webp', { __url: 'body', complete: true, naturalWidth: 1000, naturalHeight: 1500 } as unknown as HTMLImageElement);
      cache.set('/data/f_norm.webp', { __url: 'f_norm', complete: true, naturalWidth: 160, naturalHeight: 150 } as unknown as HTMLImageElement);
      // Simulate `f_angry.webp` still decoding over network (complete = false)!
      const pendingAngry = { __url: 'f_angry', complete: false, naturalWidth: 0, naturalHeight: 0 };
      cache.set('/data/f_angry.webp', pendingAngry as unknown as HTMLImageElement);
      cache.set('/data/pose01_arm.webp', { __url: 'pose01_arm', complete: true, naturalWidth: 400, naturalHeight: 500 } as unknown as HTMLImageElement);
      cache.set('/data/emo_2d.png', { __url: 'emo_2d', complete: true, naturalWidth: 120, naturalHeight: 120 } as unknown as HTMLImageElement);

      await chara.loadCharacter('c1', '100101000G', '/data/c1/manifest.json');
      chara.show('c1', 0, undefined, 'NORMAL', 0);
      chara.setPose('c1', 'POSE01');
      // `charareaction, c1, Hop, 2.0` -> speed = 2.0 -> actual duration = 0.50 / 2.0 = 0.25s!
      expect(chara.react('c1', 'Hop', 2.0)).toBeCloseTo(0.25, 5);
      const emo2dDur = await chara.setEmotion('c1', 'Exclamation', '/data/shared/emotions2d/exclamation/emotion.json');
      expect(emo2dDur).toBeCloseTo(0.8, 5);

      // Switch to undecoded ANGRY -> MUST keep rendering f_norm (0 faceless frames!) and 0° fake pose rotation!
      chara.setFace('c1', 'ANGRY');
      chara.render({ x: 0, y: 0, zoom: 1, rotateDeg: 0, shakeOffsetX: 0, shakeOffsetY: 0 });
      expect(drawnUrls).toEqual(['body', 'f_norm', 'pose01_arm', 'emo_2d']);
      expect(rotCalls).toBe(0);

      // Once ANGRY finishes decoding, next frame switches cleanly to f_angry!
      drawnUrls.length = 0;
      pendingAngry.complete = true;
      pendingAngry.naturalWidth = 160;
      pendingAngry.naturalHeight = 150;
      chara.render({ x: 0, y: 0, zoom: 1, rotateDeg: 0, shakeOffsetX: 0, shakeOffsetY: 0 });
      expect(drawnUrls).toEqual(['body', 'f_angry', 'pose01_arm', 'emo_2d']);
      chara.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3. ScreenFxLayer MONOTONE / SEPIATONE timed transition & StillUiLayer 6-tier LineWork normalization
    const fx = new ScreenFxLayer();
    fx.setScreenEffect('MONOTONE', true, 1.0, 1.0);
    expect(fx.snapshot().screenEffect).toBe('GRAYSCALE');
    expect(fx.snapshot().screenEffectIntensity).toBeCloseTo(0, 5);
    fx.update(0.5);
    expect(fx.snapshot().screenEffectIntensity).toBeCloseTo(0.5, 4);
    expect(fx.getStageCssFilter()).toBe('grayscale(50%)');
    fx.setScreenEffect('SEPIATONE', true, 0.8, 0);
    expect(fx.getStageCssFilter()).toBe('sepia(80%)');

    expect(normalizeLineworkPreset('Black', 'Strong')).toBe('BlackStrong');
    expect(normalizeLineworkPreset('White', 'Light')).toBe('WhiteLight');

    // 4. DotStage3DLayer X-only camera follow, _isNotReverse upright LEFT-facing `?!`, changeDotObjectShader, and tag-isolated STOP flush
    const comp = new StageCompositor();
    comp.moveCamera2D('X', 200, 2.0, 'LINEARTARGET'); // CONT background 2D camera pan
    comp.finishAnimationsForTag('actor_stop'); // Flushing a specific actor tag MUST NOT snap CONT camera pan!
    expect(comp.snapshot().camera2d.x).toBe(0);

    const origFetch2 = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('emo.json')) {
        return new Response(
          JSON.stringify({ name: 'Question', offset: [0, 0.6, -0.1], isNotReverse: true, duration: 1.5, balloonUrl: '/b.png' }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          id: 'PropShader',
          materials: [{ name: 'M', shader: 'MultiEffect', renderQueue: 3000, textures: { main: 'fx.webp' } }],
          root: { name: 'R', position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      await comp.dot3d.loadDotObject('p1', 'OBJECT', 'PropShader', '', '/data/p1/stage.json');
      comp.dot3d.showDotObject('p1', 0);
      comp.dot3d.moveDotObject('p1', 4.5, 2.8, 0, 0, 'SET');
      comp.dot3d.initCamera(0, 1.2, 1.0);
      // Camera follow with keepOffset=false snaps X to 4.5 while strictly keeping camera Y at 1.2!
      comp.dot3d.setCameraFollowTarget('p1', true, false);
      expect(comp.dot3d.snapshot().camera.x).toBeCloseTo(4.5, 5);
      expect(comp.dot3d.snapshot().camera.y).toBeCloseTo(1.2, 5);

      // Facing LEFT with isNotReverse=true MUST keep emoGroup.scale.x === +1 (never mirrored!)
      await comp.dot3d.setObjectEmotion('p1', 'Question', '/data/q/emo.json');
      comp.dot3d.setObjectDirection('p1', 'LEFT');
      const p1Internal = (comp.dot3d as unknown as { dotObjects: Map<string, { emoGroup: THREE.Group; propInstance: { allMaterials: THREE.ShaderMaterial[] } }> }).dotObjects.get('p1')!;
      expect(p1Internal.emoGroup.scale.x).toBe(1);

      // dotchangeobjectshader updates _RuleValue and _MainTex_ST uniforms
      comp.dot3d.changeDotObjectShader('p1', '_RuleValue', [0.65]);
      comp.dot3d.changeDotObjectShader('p1', '_MainTex_ST', [2, 3, 0.1, 0.2]);
      const p1Mat = p1Internal.propInstance.allMaterials[0];
      expect(p1Mat.uniforms.uRuleValue.value).toBeCloseTo(0.65, 5);
      expect((p1Mat.uniforms.uMainTexST.value as THREE.Vector4).toArray()).toEqual([2, 3, 0.1, 0.2]);
    } finally {
      globalThis.fetch = origFetch2;
      comp.dispose();
    }
  });

  it('verifies Round-2 fixes: [R1-3] MosaicInsted_01 opacity=0 exclusion, [R1-4] Bg2DLayer 2744x2744 pan bleed, and [R1-7b] SdEmo v5 nested Transform hierarchy', async () => {
    // 1. [R1-3] MosaicInsted_01 (`opacity: 0.0` in `live2d_meta.json`) stays in `mosaicIndexSet` (white sprite hidden)
    // while excluded from `mosaicDrawableIndices` (never rasterizes floating mosaic blocks!)
    const l2d = new Live2DLayer();
    (l2d as unknown as { meta: unknown }).meta = {
      schemaVersion: 3,
      id: 'l2d_10310100112',
      mosaicRenderers: [
        { id: 'Mosaic_01', sortingOrder: 40, opacity: 1.0 },
        { id: 'Mosaic_02', sortingOrder: 42, opacity: 1.0 },
        { id: 'MosaicInsted_01', sortingOrder: 41, opacity: 0.0 },
      ],
    };
    const mockModel = {
      internalModel: {
        getDrawableIDs: () => ['ArtMesh0', 'Mosaic_01', 'MosaicInsted_01', 'Mosaic_02', 'HairFront'],
      },
    };
    (l2d as unknown as { discoverAndPatchMosaicRenderer: (m: unknown) => void }).discoverAndPatchMosaicRenderer(
      mockModel
    );
    const l2dIntern = l2d as unknown as {
      mosaicIndexSet: Set<number>;
      mosaicDrawableIndices: number[];
    };
    expect([...l2dIntern.mosaicIndexSet].sort()).toEqual([1, 2, 3]); // All 3 white placeholder textures hidden!
    expect(l2dIntern.mosaicDrawableIndices).toEqual([1, 3]); // Only Mosaic_01 & Mosaic_02 rasterized into mask!
    l2d.dispose();

    // 2. [R1-4] Bg2DLayer renders 2744x2744 native `CenterBg/Place` sizeDelta at 1080p (`±412px` X pan bleed)
    const bg = new Bg2DLayer();
    bg.resize(1920, 1080);
    let lastDrawRect: [number, number, number, number] = [0, 0, 0, 0];
    (bg as unknown as { ctx: CanvasRenderingContext2D }).ctx = {
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      filter: '',
      fillStyle: '',
      clearRect: () => {},
      save: () => {},
      restore: () => {},
      translate: () => {},
      scale: () => {},
      rotate: () => {},
      fillRect: () => {},
      drawImage: (_img: unknown, dx: number, dy: number, dw: number, dh: number) => {
        lastDrawRect = [dx, dy, dw, dh];
      },
    } as unknown as CanvasRenderingContext2D;
    (bg as unknown as { imageCache: Map<string, HTMLImageElement> }).imageCache.set('/data/abg_001.webp', {
      complete: true,
      naturalWidth: 2744,
      naturalHeight: 2744,
    } as unknown as HTMLImageElement);
    bg.setBackground('abg_001', '/data/abg_001.webp', 0);
    bg.move(-100, 0, 0, 'SET');
    bg.render({ x: 0, y: 0, zoom: 1, rotateDeg: 0, shakeOffsetX: 0, shakeOffsetY: 0 });
    expect(lastDrawRect).toEqual([-1372, -1372, 2744, 2744]); // Right edge at 960 - 100 + 1372 = 2232 > 1920!
    bg.dispose();

    // 3. [R1-7b] SdEmo_Sweat v5 nested `nodes` (`Pos -> Pos/Ballon -> Pos/Ballon/Pos (y=+0.62) -> Pos/Ballon/Pos/Icon`)
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('sweat/emo.json')) {
        return new Response(
          JSON.stringify({
            schemaVersion: 5,
            name: 'Sweat',
            offset: [0, 0.6, -0.1],
            isNotReverse: false,
            duration: 1.0,
            nodes: [
              { path: 'Pos', parentPath: '', localPosition: [0, 0, 0], localScale: [1, 1, 1], active: true },
              { path: 'Pos/Ballon', parentPath: 'Pos', localPosition: [0, 0, 0], localScale: [1, 1, 1], active: true },
              { path: 'Pos/Ballon/Pos', parentPath: 'Pos/Ballon', localPosition: [0, 0.62, 0], localScale: [1, 1, 1], active: true },
              { path: 'Pos/Ballon/Pos/Icon', parentPath: 'Pos/Ballon/Pos', localPosition: [-0.3, -0.4, 0], localScale: [1, 1, 1], active: false },
            ],
            parts: [
              { name: 'Ballon', path: 'Pos/Ballon', kind: 'balloon', url: '/b.png', width: 128, height: 136, pivot: [0.5, 0], pixelsPerUnit: 100, alpha: 1.0, sortingOrder: 80 },
              { name: 'Icon', path: 'Pos/Ballon/Pos/Icon', kind: 'icon', url: '/i.png', width: 64, height: 64, pivot: [0.5, 0.5], pixelsPerUnit: 100, alpha: 1.0, sortingOrder: 81 },
            ],
            keyframes: [
              { path: 'Pos/Ballon', property: 'localScale.x', keyframes: [{ t: 0, v: 0.5 }, { t: 0.2, v: 1.2 }] },
              { path: 'Pos/Ballon', property: 'localScale.y', keyframes: [{ t: 0, v: 0.5 }, { t: 0.2, v: 1.2 }] },
              { path: 'Pos/Ballon/Pos/Icon', property: 'active', keyframes: [{ t: 0, v: 0 }, { t: 0.1, v: 1 }] },
              { path: 'Pos/Ballon/Pos/Icon', property: 'localPosition.y', keyframes: [{ t: 0, v: -0.4 }, { t: 0.2, v: -0.52 }] },
              { path: 'Pos/Ballon/Pos/Icon', property: 'm_Color.a', keyframes: [{ t: 0, v: 1.0 }, { t: 0.2, v: 0.4 }] },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ id: 'HeroProp', materials: [], root: { name: 'R', position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      const layer = new DotStage3DLayer();
      await layer.loadDotObject('h1', 'OBJECT', 'HeroProp', '', '/data/h1/stage.json');
      layer.showDotObject('h1', 0);
      const sweatDur = await layer.setObjectEmotion('h1', 'Sweat', '/data/shared/dot_emos/sweat/emo.json');
      expect(sweatDur).toBeCloseTo(1.0, 5);

      const obj = (layer as unknown as { dotObjects: Map<string, { emoGroup: THREE.Group }> }).dotObjects.get('h1')!;
      const ud = obj.emoGroup.userData as {
        nodesByPath: Map<string, THREE.Group>;
        meshesByPath: Map<string, THREE.Mesh[]>;
      };
      const iconGroup = ud.nodesByPath.get('Pos/Ballon/Pos/Icon')!;
      const iconMesh = ud.meshesByPath.get('Pos/Ballon/Pos/Icon')![0];
      expect(iconGroup.visible).toBe(false); // Initially inactive at t = 0

      layer.update(0.2);
      const fgScene = (layer as unknown as { fgScene: THREE.Scene }).fgScene;
      fgScene.updateMatrixWorld(true);

      expect(iconGroup.visible).toBe(true); // Activated by m_IsActive track!
      expect((iconMesh.material as THREE.MeshBasicMaterial).opacity).toBeCloseTo(0.4, 3);
      // World Y of sweat icon MUST include parent `Pos/Ballon/Pos (y=+0.62)` scaled by `Pos/Ballon (1.2x)`:
      // emotionOffset.y (0.40) + offset.y (0.60) + 1.2 * (0.62 - 0.52) = 1.12m above ground (NEVER down at ankles!)
      const iconWorld = new THREE.Vector3();
      const iconScale = new THREE.Vector3();
      iconGroup.getWorldPosition(iconWorld);
      iconGroup.getWorldScale(iconScale);
      expect(iconWorld.y).toBeGreaterThan(1.0);
      expect(Math.abs(iconScale.y)).toBeCloseTo(1.2, 4); // Inherits Ballon 1.2x pop scale!
      expect(await layer.setObjectEmotion('h1', null, null)).toBe(0);
      layer.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
