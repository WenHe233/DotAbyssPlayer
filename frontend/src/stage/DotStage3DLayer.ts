import * as THREE from 'three';
import {
  AtlasAttachmentLoader,
  MeshBatcher,
  SkeletonBinary,
  SkeletonMesh,
  TextureAtlas,
  ThreeJsTexture,
} from '@esotericsoftware/spine-threejs';
import type {
  DotEmoJson,
  DotMessageTailType,
  DotStageAnimClipDesc,
  DotStageNodeDesc,
  DotStageSceneJson,
  DotUnitMetaJson,
} from '../types/contracts';
import {
  calArcRoute3D,
  computeMoveThrowTrajectory,
  evalMoveThrowAtTime,
  evalPosMoveScalar,
  parsePosMoveType,
  type DotArcMoveType,
  type PosMoveType,
} from '../engine/easing';
import {
  DotBgKawaseBlurPass,
  createAbyssStageMaterial,
  createSpineDotMaterialCustomizer,
  type DotStageMaterialDescV8,
  type SpineSharedMaterialUniforms,
} from './dotMaterials';
import { DotParticleEmitter } from './dotParticles';

// Polyfill browser globals when running in headless test environments (jsdom)
if (typeof globalThis !== 'undefined') {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.WebGLRenderingContext === 'undefined') {
    g.WebGLRenderingContext = { DYNAMIC_DRAW: THREE.DynamicDrawUsage };
  }
  if (typeof g.ImageBitmap === 'undefined') {
    g.ImageBitmap = class ImageBitmapPolyfill {};
  }
}

/**
 * Patches `@esotericsoftware/spine-threejs@4.1.56` `MeshBatcher.prototype.end` for `three@0.170.0+`.
 * Three r162+ removed `.updateRange = { offset, count }` on `InterleavedBuffer` and `BufferAttribute`
 * in favor of `.clearUpdateRanges()` + `.addUpdateRange(start, count)`.
 */
let spineMeshBatcherPatched = false;
export function ensureSpineMeshBatcherPatched(): void {
  if (spineMeshBatcherPatched) return;
  spineMeshBatcherPatched = true;

  type BufferWithUpdateRanges = {
    needsUpdate: boolean;
    updateRange?: { offset: number; count: number };
    clearUpdateRanges?: () => void;
    addUpdateRange?: (start: number, count: number) => void;
  };

  interface PatchedBatcherInternal {
    vertexBuffer: BufferWithUpdateRanges;
    verticesLength: number;
    indicesLength: number;
    geometry: THREE.BufferGeometry;
    closeMaterialGroups: () => void;
  }

  MeshBatcher.prototype.end = function patchedSpineMeshBatcherEnd(this: MeshBatcher): void {
    const self = this as unknown as PatchedBatcherInternal;
    const vLen = self.verticesLength;
    const vBuf = self.vertexBuffer;
    vBuf.needsUpdate = vLen > 0;
    if (typeof vBuf.clearUpdateRanges === 'function' && typeof vBuf.addUpdateRange === 'function') {
      vBuf.clearUpdateRanges();
      if (vLen > 0) {
        vBuf.addUpdateRange(0, vLen);
      }
    } else if (vBuf.updateRange) {
      vBuf.updateRange.offset = 0;
      vBuf.updateRange.count = vLen;
    }

    const geo = self.geometry;
    self.closeMaterialGroups();
    const index = geo.getIndex() as unknown as BufferWithUpdateRanges | null;
    if (!index) {
      throw new Error('BufferAttribute must not be null.');
    }
    const iLen = self.indicesLength;
    index.needsUpdate = iLen > 0;
    if (typeof index.clearUpdateRanges === 'function' && typeof index.addUpdateRange === 'function') {
      index.clearUpdateRanges();
      if (iLen > 0) {
        index.addUpdateRange(0, iLen);
      }
    } else if (index.updateRange) {
      index.updateRange.offset = 0;
      index.updateRange.count = iLen;
    }
    geo.drawRange.start = 0;
    geo.drawRange.count = iLen;
  };
}

ensureSpineMeshBatcherPatched();

/**
 * Exact Off-Axis Perspective Camera constants reverse-engineered from
 * `IngameCameras.prefab` & `Project.Novel.NovelDotCameraView::SetCameraZoom`:
 *   - Default world position: (0, +6.01, -14.63) in Unity left-handed space
 *   - Rotation: (0, 0, 0) — ZERO pitch tilt, preventing keystone distortion on pixel billboards!
 *   - Base vertical FOV: 26.26804 deg
 *   - Base lensShift: (0, -0.8)
 *   - Dynamic equations:
 *       fov = 26.26804 / zoom
 *       lensShiftY = (-0.8 - lensPosY) * zoom
 */
export const DOT_CAMERA_BASE_FOV_DEG = 26.2680435;
export const DOT_CAMERA_BASE_LENS_SHIFT_Y = -0.8;
export const DOT_CAMERA_BASE_Y = 6.01;
export const DOT_CAMERA_BASE_Z_UNITY = -14.63;
export const DOT_CAMERA_NEAR = 0.5;
export const DOT_CAMERA_FAR = 76.0;

/**
 * Computes the exact Three.js off-axis perspective projection matrix replicating Unity's
 * `Camera.fieldOfView = 26.26804 / zoom` and `Camera.lensShift = (0, (-0.8 - lensPosY) * zoom)`.
 */
export function computeDotCameraProjectionMatrix(
  outMatrix: THREE.Matrix4,
  zoom = 1.0,
  lensPosY = 0.0,
  aspect = 16 / 9,
  near = DOT_CAMERA_NEAR,
  far = DOT_CAMERA_FAR
): THREE.Matrix4 {
  const safeZoom = Math.max(0.05, zoom);
  const fovRad = THREE.MathUtils.degToRad(DOT_CAMERA_BASE_FOV_DEG / safeZoom);
  const lensShiftY = (DOT_CAMERA_BASE_LENS_SHIFT_Y - lensPosY) * safeZoom;
  const halfH = near * Math.tan(fovRad * 0.5);
  const halfW = halfH * aspect;

  // Unity Camera.lensShift.y shifts frustum bounds vertically without tilting optical plane
  const top = halfH * (1 + 2 * lensShiftY);
  const bottom = -halfH * (1 - 2 * lensShiftY);
  outMatrix.makePerspective(-halfW, halfW, top, bottom, near, far);
  return outMatrix;
}

export interface MovePointStep {
  pointNo: number;
  duration: number;
  isArc: boolean;
  arcType: DotArcMoveType;
  target: [number, number, number];
  mid1: number;
  mid2: number;
  motion: string;
  direction: 'RIGHT' | 'LEFT';
  easing: PosMoveType;
}

export interface DotCameraSnapshot {
  initX: number;
  initY: number;
  initZoom: number;
  x: number;
  y: number;
  zoom: number;
  lensY: number;
  followTag: string | null;
  followOffset: [number, number];
}

export interface DotObjectSnapshot {
  tag: string;
  objectType: 'CHARA' | 'ENEMY' | 'BOSS' | 'OBJECT';
  assetId: string;
  metaOrSceneUrl: string;
  talkerIconId: string;
  visible: boolean;
  alpha: number;
  position: [number, number, number];
  scale: [number, number];
  rotateZ: number;
  direction: 'RIGHT' | 'LEFT';
  shadowVisible: boolean;
  materialMode: 0 | 1 | 2; // 0=Normal, 1=Hologram, 2=MotionBlur
  materialValue: number;
  color: [number, number, number, number]; // 0..255
  motion: string;
  motionLoop: boolean;
  motionSpeed: number;
  activeEmo: string | null;
  activeEmoUrl: string | null;
}

export interface DotPrefabSnapshot {
  tag: string;
  path: string;
  sceneUrl: string;
  visible: boolean;
  position: [number, number, number];
  eulerDeg: [number, number, number];
  scale: [number, number, number];
  targetTag: string;
  followType: string;
}

export interface DotStageSnapshot {
  activeBgTag: string | null;
  loadedBgs: Array<{ tag: string; stageId: string; url: string; visible: boolean; slotId?: number | null }>;
  loadedAssets: Array<{ tag: string; assetName: string; url: string; visible: boolean; stateId: string; pos: [number, number, number] }>;
  bgColor: [number, number, number, number]; // 0..255
  bgBlur: number;
  defaultObjectColor: [number, number, number, number];
  camera: DotCameraSnapshot;
  objects: DotObjectSnapshot[];
  prefabs: DotPrefabSnapshot[];
}

interface BuiltPrefabInstance {
  root: THREE.Group;
  sceneDoc: DotStageSceneJson;
  nodesByPath: Map<string, THREE.Object3D>;
  materialsByNodePath: Map<string, THREE.ShaderMaterial[]>;
  allMaterials: THREE.ShaderMaterial[];
  referencedTextures: Set<THREE.Texture>;
  particles: DotParticleEmitter[];
  animTime: number;
}

interface RuntimeDotObject {
  snap: DotObjectSnapshot;
  root: THREE.Group;
  flipGroup: THREE.Group;
  visualGroup: THREE.Group;
  shadowMesh: THREE.Mesh;
  spineMesh: SkeletonMesh | null;
  spineUniforms: SpineSharedMaterialUniforms;
  propInstance: BuiltPrefabInstance | null;
  centerOffset: [number, number, number];
  emotionOffset: [number, number, number];
  headHeight: number;
  sockets: Record<string, [number, number, number]>;
  emoGroup: THREE.Group | null;
  emoMeta: DotEmoJson | null;
  emoElapsed: number;
  // Active tweens
  fadeTween: { start: number; to: number; elapsed: number; duration: number } | null;
  moveTweens: {
    x: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
    y: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
    z: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  };
  arcTween: {
    start: [number, number, number];
    end: [number, number, number];
    arcType: DotArcMoveType;
    mid1: number;
    mid2: number;
    elapsed: number;
    duration: number;
    type: PosMoveType;
  } | null;
  movePoints: MovePointStep[];
  movePointCursor: number;
  movePointActive: boolean;
  movePointLoop: boolean;
  scaleTween: {
    sx: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType };
    sy: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType };
  } | null;
  rotTween: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  colorTween: {
    start: [number, number, number, number];
    to: [number, number, number, number];
    elapsed: number;
    duration: number;
  } | null;
  matTween: { start: number; to: number; elapsed: number; duration: number } | null;
  jumpTween: { height: number; elapsed: number; duration: number; count: number; loop: boolean } | null;
  jumpOffsetY: number;
  shakeTween: { ampX: number; ampY: number; elapsed: number; duration: number; count: number; loop: boolean } | null;
  shakeOffset: [number, number];
  motionRemainingLoops: number;
  nextMotion: string;
  nextMotionSpeed: number;
}

interface RuntimeDotPrefab {
  snap: DotPrefabSnapshot;
  instance: BuiltPrefabInstance | null;
  root: THREE.Group;
  moveTweens: {
    x: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
    y: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
    z: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  };
  arcTween: RuntimeDotObject['arcTween'];
  rotTweens: {
    x: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
    y: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
    z: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  };
  scaleTweens: {
    x: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
    y: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
    z: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  };
  throwTween: {
    start: [number, number, number];
    initialVel: [number, number, number];
    gravity: [number, number, number];
    elapsed: number;
    duration: number;
    isLookAt: boolean;
    baseRot: [number, number, number];
    facingLeft: boolean;
  } | null;
}

function evalKeyframeTrack(
  keyframes: Array<{ t: number; v: number } | [number, number, ...number[]]>,
  time: number
): number {
  if (!keyframes || keyframes.length === 0) return 0;
  const kt = (k: { t: number; v: number } | [number, number, ...number[]]) =>
    Array.isArray(k) ? k[0] : k.t;
  const kv = (k: { t: number; v: number } | [number, number, ...number[]]) =>
    Array.isArray(k) ? k[1] : k.v;
  if (time <= kt(keyframes[0])) return kv(keyframes[0]);
  for (let i = 0; i + 1 < keyframes.length; i++) {
    const ta = kt(keyframes[i]);
    const va = kv(keyframes[i]);
    const tb = kt(keyframes[i + 1]);
    const vb = kv(keyframes[i + 1]);
    if (time <= tb) {
      // Stepped track guard when outSlope is Infinity (e.g. m_IsActive boolean curve)
      const ki = keyframes[i];
      const outSlope = Array.isArray(ki) ? (ki as number[])[3] : undefined;
      if (outSlope !== undefined && !Number.isFinite(outSlope)) return va;
      const f = tb > ta ? (time - ta) / (tb - ta) : 0;
      return va + (vb - va) * f;
    }
  }
  return kv(keyframes[keyframes.length - 1]);
}

export class DotStage3DLayer {
  public readonly canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer | null = null;
  private blurPass: DotBgKawaseBlurPass | null = null;

  /** Background scene (blurred when `dotbgblur > 0`) */
  private bgScene: THREE.Scene;
  private bgUnityRoot: THREE.Group;

  /** Foreground actors & props scene (always rendered razor-sharp!) */
  private fgScene: THREE.Scene;
  private fgUnityRoot: THREE.Group;

  public readonly camera: THREE.PerspectiveCamera;
  private aspect = 16 / 9;

  private globalBgColorUniform = { value: new THREE.Vector4(1, 1, 1, 1) };
  private bgColorBytes: [number, number, number, number] = [255, 255, 255, 255];
  private bgColorTween: {
    start: [number, number, number, number];
    to: [number, number, number, number];
    elapsed: number;
    duration: number;
  } | null = null;

  private bgBlur = 0;
  private bgBlurTween: { start: number; to: number; elapsed: number; duration: number } | null = null;
  private defaultObjectColor: [number, number, number, number] = [0, 0, 0, 255];

  private camState: DotCameraSnapshot = {
    initX: 0,
    initY: 0,
    initZoom: 1,
    x: 0,
    y: 0,
    zoom: 1,
    lensY: 0,
    followTag: null,
    followOffset: [0, 0],
  };
  private camMoveX: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null = null;
  private camMoveY: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null = null;
  private camZoomTween: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null = null;
  private camLensTween: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null = null;
  private camShake: {
    ampX: number;
    ampY: number;
    ampZ: number;
    elapsed: number;
    duration: number;
    count: number;
    loop: boolean;
    attenuation: boolean;
  } | null = null;
  private camShakeOffset: [number, number, number] = [0, 0, 0];

  private bgRooms = new Map<
    string,
    {
      tag: string;
      stageId: string;
      url: string;
      visible: boolean;
      slotId: number | null;
      floorWidth: number;
      instance: BuiltPrefabInstance;
    }
  >();
  private shownBgSlots = new Map<number, string>();
  private activeBgTag: string | null = null;

  private dotAssets = new Map<
    string,
    { tag: string; assetName: string; url: string; visible: boolean; stateId: string; pos: [number, number, number]; instance: BuiltPrefabInstance }
  >();
  private dotObjects = new Map<string, RuntimeDotObject>();
  private dotPrefabs = new Map<string, RuntimeDotPrefab>();

  private texCache = new Map<string, THREE.Texture>();
  private texPendingPromises = new Map<THREE.Texture, Promise<void>>();
  private sceneJsonCache = new Map<string, Promise<{ doc: DotStageSceneJson; bin: ArrayBuffer | null } | null>>();
  private spineSkeletonCache = new Map<string, Promise<{ meta: DotUnitMetaJson; skelData: ReturnType<SkeletonBinary['readSkeletonData']> } | null>>();
  private emoCache = new Map<string, Promise<DotEmoJson | null>>();

  private shaderClock = 0;
  private nextDeterministicMeshSeq = 1;
  private lastResizeW = 0;
  private lastResizeH = 0;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'stage-layer stage-dot3d-layer';
    this.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:18;visibility:hidden;';

    this.bgScene = new THREE.Scene();
    this.bgUnityRoot = new THREE.Group();
    // Unity left-handed (x, y, +z into screen) -> Three.js right-handed (x, y, -z into screen)
    this.bgUnityRoot.scale.set(1, 1, -1);
    this.bgScene.add(this.bgUnityRoot);

    this.fgScene = new THREE.Scene();
    this.fgUnityRoot = new THREE.Group();
    this.fgUnityRoot.scale.set(1, 1, -1);
    this.fgScene.add(this.fgUnityRoot);

    this.camera = new THREE.PerspectiveCamera(DOT_CAMERA_BASE_FOV_DEG, 16 / 9, DOT_CAMERA_NEAR, DOT_CAMERA_FAR);
    this.syncCameraMatrix();
    this.initRenderer();
  }

  private initRenderer(): void {
    if (typeof window === 'undefined') return;
    try {
      const renderer = new THREE.WebGLRenderer({
        canvas: this.canvas,
        alpha: true,
        antialias: true,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
      });
      renderer.autoClear = false;
      renderer.sortObjects = true;
      const deterministicSort = (
        a: { renderOrder: number; id: number },
        b: { renderOrder: number; id: number }
      ): number => (a.renderOrder !== b.renderOrder ? a.renderOrder - b.renderOrder : a.id - b.id);
      renderer.setOpaqueSort(deterministicSort);
      renderer.setTransparentSort(deterministicSort);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.setClearColor(0x000000, 0);
      this.renderer = renderer;
      this.blurPass = new DotBgKawaseBlurPass(640, 360);
    } catch {
      this.renderer = null;
    }
  }

  public resize(pixelWidth: number, pixelHeight: number): void {
    const w = Math.max(2, Math.round(pixelWidth));
    const h = Math.max(2, Math.round(pixelHeight));
    if (w === this.lastResizeW && h === this.lastResizeH) return;
    this.lastResizeW = w;
    this.lastResizeH = h;
    this.aspect = w / h;
    if (this.renderer) {
      this.renderer.setSize(w, h, false);
      this.blurPass?.resize(w, h);
    } else {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.syncCameraMatrix();
    if (this.hasActiveContent()) {
      this.render();
    }
  }

  public syncCameraMatrix(): void {
    const [sx, sy, sz] = this.camShakeOffset;
    // Unity MainCamera is at (camX, 6.01 + camY, -14.63); under scale.z = -1, Z_three = +14.63!
    this.camera.position.set(
      this.camState.x + sx,
      DOT_CAMERA_BASE_Y + this.camState.y + sy,
      -DOT_CAMERA_BASE_Z_UNITY + sz
    );
    this.camera.rotation.set(0, 0, 0);
    this.camera.updateMatrixWorld(true);

    computeDotCameraProjectionMatrix(
      this.camera.projectionMatrix,
      this.camState.zoom,
      this.camState.lensY,
      this.aspect,
      DOT_CAMERA_NEAR,
      DOT_CAMERA_FAR
    );
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
  }

  public hasActiveContent(): boolean {
    for (const r of this.bgRooms.values()) if (r.visible) return true;
    for (const a of this.dotAssets.values()) if (a.visible) return true;
    for (const o of this.dotObjects.values()) if (o.snap.visible) return true;
    for (const p of this.dotPrefabs.values()) if (p.snap.visible) return true;
    return false;
  }

  private static unityWrapToThree(wrapMode?: number): THREE.Wrapping {
    // Unity TextureWrapMode: 0=Repeat, 1=Clamp, 2=Mirror, 3=MirrorOnce
    if (wrapMode === 1 || wrapMode === 3) return THREE.ClampToEdgeWrapping;
    if (wrapMode === 2) return THREE.MirroredRepeatWrapping;
    return THREE.RepeatWrapping;
  }

  private loadTexture(url: string, wrapU = 0, wrapV = 0): THREE.Texture | null {
    if (!url) return null;
    const wu = Number.isFinite(wrapU) ? Math.trunc(wrapU) : 0;
    const wv = Number.isFinite(wrapV) ? Math.trunc(wrapV) : 0;
    const cacheKey = `${url}#w${wu}${wv}`;
    const hit = this.texCache.get(cacheKey);
    if (hit) return hit;
    const tex = new THREE.Texture();
    tex.flipY = true;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = DotStage3DLayer.unityWrapToThree(wu);
    tex.wrapT = DotStage3DLayer.unityWrapToThree(wv);
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    if (typeof Image !== 'undefined') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      const isInertJsdomImage =
        typeof navigator !== 'undefined' &&
        /jsdom/i.test(navigator.userAgent) &&
        !(img as unknown as { __customAsyncMock?: boolean }).__customAsyncMock;

      if (!isInertJsdomImage) {
        const pending = new Promise<void>((resolve) => {
          const finish = () => {
            this.texPendingPromises.delete(tex);
            resolve();
          };
          img.onload = () => {
            tex.image = img;
            tex.userData.loaded = true;
            tex.needsUpdate = true;
            if (typeof img.decode === 'function') {
              img.decode().then(finish, finish);
            } else {
              finish();
            }
          };
          img.onerror = finish;
        });
        this.texPendingPromises.set(tex, pending);
      } else {
        img.onload = () => {
          tex.image = img;
          tex.userData.loaded = true;
          tex.needsUpdate = true;
        };
      }
      img.src = url;
    }
    this.texCache.set(cacheKey, tex);
    return tex;
  }

  private async waitForInstanceTextures(inst: BuiltPrefabInstance, timeoutMs = 2000): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const tex of inst.referencedTextures) {
      const p = this.texPendingPromises.get(tex);
      if (p) pending.push(p);
    }
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      Promise.all(pending).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timer !== null) clearTimeout(timer);
  }

  private async fetchSceneBundle(stageJsonUrl: string): Promise<{ doc: DotStageSceneJson; bin: ArrayBuffer | null } | null> {
    if (!stageJsonUrl) return null;
    let pending = this.sceneJsonCache.get(stageJsonUrl);
    if (!pending) {
      pending = (async () => {
        try {
          const resp = await fetch(stageJsonUrl);
          if (!resp.ok) return null;
          const doc = (await resp.json()) as DotStageSceneJson;
          let bin: ArrayBuffer | null = null;
          if (doc.meshBin) {
            const baseDir = stageJsonUrl.slice(0, stageJsonUrl.lastIndexOf('/') + 1);
            const binUrl =
              doc.meshBin.startsWith('/') || doc.meshBin.startsWith('http')
                ? doc.meshBin
                : `${baseDir}${doc.meshBin}`;
            const binResp = await fetch(binUrl);
            if (binResp.ok) bin = await binResp.arrayBuffer();
          }
          return { doc, bin };
        } catch {
          return null;
        }
      })();
      this.sceneJsonCache.set(stageJsonUrl, pending);
    }
    return pending;
  }

  private buildPrefabInstance(
    doc: DotStageSceneJson,
    bin: ArrayBuffer | null,
    stageJsonUrl: string,
    seedBase = 1001
  ): BuiltPrefabInstance {
    const baseDir = stageJsonUrl.slice(0, stageJsonUrl.lastIndexOf('/') + 1);
    const texBase = doc.textureBaseUrl
      ? doc.textureBaseUrl.replace(/\/$/, '')
      : `${baseDir}textures`;

    const referencedTextures = new Set<THREE.Texture>();
    const resolveSlotTex = (
      fname?: string,
      slotKey?: string,
      texWraps?: Record<string, [number, number]>
    ): THREE.Texture | null => {
      if (!fname) return null;
      const fullUrl =
        fname.startsWith('/') || fname.startsWith('http') ? fname : `${texBase}/${fname}`;
      const wrapPair =
        (slotKey ? texWraps?.[slotKey] : undefined) ??
        texWraps?.[fname] ??
        texWraps?.main;
      const t = this.loadTexture(fullUrl, wrapPair?.[0] ?? 0, wrapPair?.[1] ?? 0);
      if (t) referencedTextures.add(t);
      return t;
    };

    const builtMaterials = (doc.materials || []).map((mDesc) =>
      mDesc.shader === 'MultiGrab'
        ? null
        : createAbyssStageMaterial(
            mDesc,
            (fname, slotKey) => resolveSlotTex(fname, slotKey, mDesc.texWraps),
            this.globalBgColorUniform
          )
    );

    const nodesByPath = new Map<string, THREE.Object3D>();
    const materialsByNodePath = new Map<string, THREE.ShaderMaterial[]>();
    const particles: DotParticleEmitter[] = [];
    let particleSeed = seedBase;

    const buildRec = (nDesc: DotStageNodeDesc, relPath: string): THREE.Object3D => {
      const grp = new THREE.Group();
      grp.name = nDesc.name;
      grp.visible = nDesc.active !== false;
      grp.position.set(nDesc.position[0], nDesc.position[1], nDesc.position[2]);
      grp.quaternion.set(nDesc.rotation[0], nDesc.rotation[1], nDesc.rotation[2], nDesc.rotation[3]);
      grp.scale.set(nDesc.scale[0], nDesc.scale[1], nDesc.scale[2]);
      nodesByPath.set(relPath, grp);

      if (nDesc.subMeshes && nDesc.subMeshes.length > 0 && bin) {
        const nodeMats: THREE.ShaderMaterial[] = [];
        for (const slice of nDesc.subMeshes) {
          const matDesc = doc.materials[slice.materialIndex] as
            | (DotStageMaterialDescV8 & { shaderName?: string })
            | undefined;
          // Spec 1.4: Skip URP `_CameraOpaqueTexture` screen-refraction `Abyss/MultiGrabEffect` quads
          // (`Decoration/GrabEffect/Pos/Quad` at wZ = -3.57, srcBlend=1, dstBlend=0, zWrite=true)
          if (
            matDesc?.shader === 'MultiGrab' ||
            (matDesc?.shaderName && /multigrab/i.test(matDesc.shaderName))
          ) {
            continue;
          }

          const stride = slice.vertexStrideFloats ?? 9;
          const floatView = new Float32Array(bin, slice.vertexByteOffset, slice.vertexCount * stride);
          const geo = new THREE.BufferGeometry();
          const interleaved = new THREE.InterleavedBuffer(floatView, stride);
          geo.setAttribute('position', new THREE.InterleavedBufferAttribute(interleaved, 3, 0));
          geo.setAttribute('uv', new THREE.InterleavedBufferAttribute(interleaved, 2, 3));
          if (stride >= 9) {
            geo.setAttribute('color', new THREE.InterleavedBufferAttribute(interleaved, 4, 5));
          } else {
            const ones = new Float32Array(slice.vertexCount * 4).fill(1);
            geo.setAttribute('color', new THREE.BufferAttribute(ones, 4));
          }

          const idxArr =
            slice.indexType === 'uint32'
              ? new Uint32Array(bin, slice.indexByteOffset, slice.indexCount)
              : new Uint16Array(bin, slice.indexByteOffset, slice.indexCount);
          geo.setIndex(new THREE.BufferAttribute(idxArr, 1));

          const fallbackMat = builtMaterials.find((m): m is THREE.ShaderMaterial => m !== null) ?? null;
          const baseMat = builtMaterials[slice.materialIndex] ?? fallbackMat;
          // Clone material so each node can animate independent MultiEffect curves, while
          // re-binding all Texture uniforms back to the shared `texCache` instances so
          // UniformsUtils.clone() does not orphan unloaded textures with needsUpdate=true & image=null!
          const mat = baseMat ? baseMat.clone() : new THREE.ShaderMaterial();
          if (baseMat) {
            mat.uniforms.uGlobalBgColor = this.globalBgColorUniform;
            mat.userData = { ...baseMat.userData };
            for (const [uKey, uSlot] of Object.entries(baseMat.uniforms)) {
              const origVal = uSlot?.value as THREE.Texture | undefined;
              if (origVal && origVal.isTexture && mat.uniforms[uKey]) {
                mat.uniforms[uKey].value = origVal;
              }
            }
          }

          // Spec 1.5: Strictly unique deterministic renderOrder + coplanar Z-fighting polygonOffset
          const seqIdx = this.nextDeterministicMeshSeq++;
          const baseRq = matDesc?.renderQueue ?? 1500;
          const sortLayer = matDesc?.sortingLayer ?? 0;
          const sortOrd = matDesc?.sortingOrder ?? 0;
          const subBias = Math.max(-0.45, Math.min(0.45, sortLayer * 0.01 + sortOrd * 0.0001));

          mat.polygonOffset = true;
          mat.polygonOffsetFactor = mat.depthWrite ? 0 : -1;
          mat.polygonOffsetUnits = mat.depthWrite
            ? -((seqIdx % 128) * 0.25)
            : -(1 + (seqIdx % 64) * 0.25);

          nodeMats.push(mat);

          const mesh = new THREE.Mesh(geo, mat);
          mesh.renderOrder = baseRq + subBias + (seqIdx % 45000) * 0.00001;
          grp.add(mesh);
        }
        if (nodeMats.length > 0) {
          materialsByNodePath.set(relPath, nodeMats);
        }
      }

      if (nDesc.sprite) {
        const sp = nDesc.sprite;
        const ppu = Math.max(1, sp.pixelsPerUnit ?? 100);
        const geo = new THREE.PlaneGeometry(sp.width / ppu, sp.height / ppu);
        const tex = resolveSlotTex(sp.texture);
        const col = sp.color ?? [1, 1, 1, 1];
        const mat = new THREE.MeshBasicMaterial({
          map: tex ?? undefined,
          color: new THREE.Color(col[0], col[1], col[2]),
          opacity: col[3],
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const m = new THREE.Mesh(geo, mat);
        m.renderOrder = sp.renderQueue ?? 3000;
        grp.add(m);
      }

      if (nDesc.particle) {
        const pMatDesc = (doc.materials || []).find((m) => m.name === `${nDesc.name}_Particle`);
        const pTexName =
          nDesc.particle.texture || pMatDesc?.textures?.main || pMatDesc?.textures?.tex01;
        const pTex = resolveSlotTex(pTexName, 'main', pMatDesc?.texWraps);
        const mergedParticleDesc = {
          ...nDesc.particle,
          texture: pTexName,
          additive: Boolean(
            nDesc.particle.additive ||
              pMatDesc?.additive ||
              pMatDesc?.dstBlend === 1 ||
              pMatDesc?.dstBlend === 6
          ),
          materialColor: nDesc.particle.materialColor ?? pMatDesc?.color,
          renderQueue: nDesc.particle.renderQueue ?? pMatDesc?.renderQueue,
        };
        const emitter = new DotParticleEmitter(mergedParticleDesc, pTex, (particleSeed += 997));
        particles.push(emitter);
        grp.add(emitter);
      }

      if (nDesc.children) {
        for (const ch of nDesc.children) {
          const chPath = relPath ? `${relPath}/${ch.name}` : ch.name;
          grp.add(buildRec(ch, chPath));
        }
      }
      return grp;
    };

    const rootGroup = new THREE.Group();
    rootGroup.name = `Prefab_${doc.id}`;
    const builtRoot = buildRec(doc.root, '');
    rootGroup.add(builtRoot);

    const allMaterials = builtMaterials.filter((m): m is THREE.ShaderMaterial => m !== null);
    for (const ml of materialsByNodePath.values()) {
      for (const m of ml) allMaterials.push(m);
    }

    return {
      root: rootGroup,
      sceneDoc: doc,
      nodesByPath,
      materialsByNodePath,
      allMaterials,
      referencedTextures,
      particles,
      animTime: 0,
    };
  }

  private evaluatePrefabAnimations(inst: BuiltPrefabInstance, timeSec: number): void {
    inst.animTime = timeSec;
    for (const p of inst.particles) {
      p.evaluateAtTime(timeSec);
    }
    const clips: DotStageAnimClipDesc[] | undefined = inst.sceneDoc.animations;
    if (!clips || clips.length === 0) return;

    for (const clip of clips) {
      const dur = Math.max(0.016, clip.duration || 1);
      const t = clip.loop ? timeSec % dur : Math.min(timeSec, dur);
      for (const trk of clip.tracks) {
        const val = evalKeyframeTrack(trk.keyframes, t);
        const node = inst.nodesByPath.get(trk.path);
        const prop = trk.property;

        if (node) {
          if (prop === 'localPosition.x') node.position.x = val;
          else if (prop === 'localPosition.y') node.position.y = val;
          else if (prop === 'localPosition.z') node.position.z = val;
          else if (prop === 'localScale.x') node.scale.x = val;
          else if (prop === 'localScale.y') node.scale.y = val;
          else if (prop === 'localScale.z') node.scale.z = val;
          else if (prop === 'localEulerAngles.x') node.rotation.x = THREE.MathUtils.degToRad(val);
          else if (prop === 'localEulerAngles.y') node.rotation.y = THREE.MathUtils.degToRad(val);
          else if (prop === 'localEulerAngles.z') node.rotation.z = THREE.MathUtils.degToRad(val);
          else if (prop === 'localRotation.x') {
            node.quaternion.x = val;
            node.quaternion.normalize();
          } else if (prop === 'localRotation.y') {
            node.quaternion.y = val;
            node.quaternion.normalize();
          } else if (prop === 'localRotation.z') {
            node.quaternion.z = val;
            node.quaternion.normalize();
          } else if (prop === 'localRotation.w') {
            node.quaternion.w = val;
            node.quaternion.normalize();
          } else if (prop === 'active') node.visible = val >= 0.5;
        }

        if (prop.startsWith('MultiEffect.') || prop.startsWith('material.') || prop.startsWith('_')) {
          const mats = inst.materialsByNodePath.get(trk.path);
          if (!mats) continue;
          const field = prop.startsWith('MultiEffect.')
            ? prop.slice('MultiEffect.'.length)
            : prop.startsWith('material.')
              ? prop.slice('material.'.length)
              : prop;
          for (const m of mats) {
            const u = m.uniforms;
            if (
              (field === '_ruleValue' ||
                field === '_RuleValue' ||
                field === '_dotNovelRuleValue' ||
                field === '_DotNovelRuleValue') &&
              u.uRuleValue
            ) {
              u.uRuleValue.value = val;
            } else if ((field === '_ruleAngle' || field === '_RuleAngle') && u.uRuleAngle) {
              u.uRuleAngle.value = val;
            } else if ((field === '_mosaicValue' || field === '_MosaicValue') && u.uMosaicValue) {
              u.uMosaicValue.value = val;
            } else if ((field === '_maskValue' || field === '_MaskValue') && u.uMaskValue) {
              u.uMaskValue.value = val;
            } else if ((field === '_noAlphaValue' || field === '_NoAlphaValue') && u.uNoAlphaValue) {
              u.uNoAlphaValue.value = val;
            } else if ((field === '_mainTexUV.x' || field === '_MainTex_ST.x') && u.uMainTexST) {
              u.uMainTexST.value.x = val;
            } else if ((field === '_mainTexUV.y' || field === '_MainTex_ST.y') && u.uMainTexST) {
              u.uMainTexST.value.y = val;
            } else if (
              (field === '_mainTexUV.width' || field === '_mainTexUV.z' || field === '_MainTex_ST.z') &&
              u.uMainTexST
            ) {
              u.uMainTexST.value.z = val;
            } else if (
              (field === '_mainTexUV.height' || field === '_mainTexUV.w' || field === '_MainTex_ST.w') &&
              u.uMainTexST
            ) {
              u.uMainTexST.value.w = val;
            } else if ((field === '_ruleTexUV.x' || field === '_RuleTex_ST.x' || field === '_Tex01_ST.x') && u.uRuleTexST) {
              u.uRuleTexST.value.x = val;
            } else if ((field === '_ruleTexUV.y' || field === '_RuleTex_ST.y' || field === '_Tex01_ST.y') && u.uRuleTexST) {
              u.uRuleTexST.value.y = val;
            } else if (
              (field === '_ruleTexUV.width' || field === '_ruleTexUV.z' || field === '_RuleTex_ST.z' || field === '_Tex01_ST.z') &&
              u.uRuleTexST
            ) {
              u.uRuleTexST.value.z = val;
            } else if (
              (field === '_ruleTexUV.height' || field === '_ruleTexUV.w' || field === '_RuleTex_ST.w' || field === '_Tex01_ST.w') &&
              u.uRuleTexST
            ) {
              u.uRuleTexST.value.w = val;
            } else if ((field === '_colorMaskUV.x' || field === '_Tex02_ST.x') && u.uColorMaskTexST) {
              u.uColorMaskTexST.value.x = val;
            } else if ((field === '_colorMaskUV.y' || field === '_Tex02_ST.y') && u.uColorMaskTexST) {
              u.uColorMaskTexST.value.y = val;
            } else if ((field === '_colorMaskUV.width' || field === '_colorMaskUV.z' || field === '_Tex02_ST.z') && u.uColorMaskTexST) {
              u.uColorMaskTexST.value.z = val;
            } else if ((field === '_colorMaskUV.height' || field === '_colorMaskUV.w' || field === '_Tex02_ST.w') && u.uColorMaskTexST) {
              u.uColorMaskTexST.value.w = val;
            } else if ((field === '_maskTexUV.x' || field === '_MaskTex_ST.x') && u.uMaskTexST) {
              u.uMaskTexST.value.x = val;
            } else if ((field === '_maskTexUV.y' || field === '_MaskTex_ST.y') && u.uMaskTexST) {
              u.uMaskTexST.value.y = val;
            } else if (
              (field === '_maskTexUV.width' || field === '_maskTexUV.z' || field === '_MaskTex_ST.z') &&
              u.uMaskTexST
            ) {
              u.uMaskTexST.value.z = val;
            } else if (
              (field === '_maskTexUV.height' || field === '_maskTexUV.w' || field === '_MaskTex_ST.w') &&
              u.uMaskTexST
            ) {
              u.uMaskTexST.value.w = val;
            } else if (
              (field === '_emissionMapUV.x' || field === '_EmissionMap_ST.x') &&
              u.uEmissionTexST
            ) {
              u.uEmissionTexST.value.x = val;
            } else if (
              (field === '_emissionMapUV.y' || field === '_EmissionMap_ST.y') &&
              u.uEmissionTexST
            ) {
              u.uEmissionTexST.value.y = val;
            } else if (
              (field === '_emissionMapUV.width' ||
                field === '_emissionMapUV.z' ||
                field === '_EmissionMap_ST.z') &&
              u.uEmissionTexST
            ) {
              u.uEmissionTexST.value.z = val;
            } else if (
              (field === '_emissionMapUV.height' ||
                field === '_emissionMapUV.w' ||
                field === '_EmissionMap_ST.w') &&
              u.uEmissionTexST
            ) {
              u.uEmissionTexST.value.w = val;
            } else if (field === '_mainTexColor.r' && u.uMainTexColor) {
              u.uMainTexColor.value.x = val;
            } else if (field === '_mainTexColor.g' && u.uMainTexColor) {
              u.uMainTexColor.value.y = val;
            } else if (field === '_mainTexColor.b' && u.uMainTexColor) {
              u.uMainTexColor.value.z = val;
            } else if (field === '_mainTexColor.a' && u.uMainTexColor) {
              u.uMainTexColor.value.w = val;
            } else if ((field === '_shineColor.r' || field === '_ShineTexColor.r') && u.uShineColor) {
              u.uShineColor.value.x = val;
            } else if ((field === '_shineColor.g' || field === '_ShineTexColor.g') && u.uShineColor) {
              u.uShineColor.value.y = val;
            } else if ((field === '_shineColor.b' || field === '_ShineTexColor.b') && u.uShineColor) {
              u.uShineColor.value.z = val;
            } else if ((field === '_shineColor.a' || field === '_ShineTexColor.a') && u.uShineColor) {
              u.uShineColor.value.w = val;
            } else if ((field === '_rampTexColor.r' || field === '_RampTexColor.r') && u.uRampColor) {
              u.uRampColor.value.x = val;
            } else if ((field === '_rampTexColor.g' || field === '_RampTexColor.g') && u.uRampColor) {
              u.uRampColor.value.y = val;
            } else if ((field === '_rampTexColor.b' || field === '_RampTexColor.b') && u.uRampColor) {
              u.uRampColor.value.z = val;
            } else if ((field === '_rampTexColor.a' || field === '_RampTexColor.a') && u.uRampColor) {
              u.uRampColor.value.w = val;
            } else if (field === '_emissionMapColor.r' && u.uEmissionColor) {
              u.uEmissionColor.value.x = val;
            } else if (field === '_emissionMapColor.g' && u.uEmissionColor) {
              u.uEmissionColor.value.y = val;
            } else if (field === '_emissionMapColor.b' && u.uEmissionColor) {
              u.uEmissionColor.value.z = val;
            } else if (field === '_emissionMapColor.a' && u.uEmissionColor) {
              u.uEmissionColor.value.w = val;
            } else if ((field === '_hue' || field === '_Hue') && u.uHsv) {
              u.uHsv.value.x = val;
            } else if ((field === '_sat' || field === '_Sat') && u.uHsv) {
              u.uHsv.value.y = val;
            } else if ((field === '_val' || field === '_Val') && u.uHsv) {
              u.uHsv.value.z = val;
            } else if ((field === '_colorMode' || field === '_ColorMode') && u.uColorMode) {
              u.uColorMode.value = val;
            }
          }
        }
      }
    }
  }

  // ==========================================================================
  // 1. DotBG & DotAsset Commands
  // ==========================================================================

  private measureFallbackFloorWidth(inst: BuiltPrefabInstance): number {
    const box = new THREE.Box3();
    let foundFloor = false;
    for (const [path, node] of inst.nodesByPath.entries()) {
      if (path && /(?:^|\/)(?:floor|ground)/i.test(path)) {
        box.expandByObject(node);
        foundFloor = true;
      }
    }
    if (!foundFloor) {
      box.setFromObject(inst.root);
    }
    if (!box.isEmpty()) {
      const spanX = box.max.x - box.min.x;
      if (Number.isFinite(spanX) && spanX > 0.1) return spanX;
    }
    return 20.0;
  }

  private updateDotBgSlotPositions(): void {
    // Replicates `NovelModelDotBGList::SetDotBgPosition` (RVA 0x4E9BDA0):
    // Slot 0 anchors at x = 0 (width w0); positive slots +1, +2... stitch edge-to-edge rightward;
    // negative slots -1, -2... stitch edge-to-edge leftward!
    const tag0 = this.shownBgSlots.get(0);
    const room0 = tag0 ? this.bgRooms.get(tag0) : undefined;
    let w0 = 0;
    if (room0 && room0.visible) {
      room0.instance.root.position.set(0, 0, 0);
      w0 = room0.floorWidth;
    }

    let rightEdge = 0.5 * w0;
    let leftEdge = -0.5 * w0;

    const posSlots = Array.from(this.shownBgSlots.keys())
      .filter((s) => s > 0)
      .sort((a, b) => a - b);
    for (const s of posSlots) {
      const t = this.shownBgSlots.get(s);
      const r = t ? this.bgRooms.get(t) : undefined;
      if (!r || !r.visible) continue;
      const wk = r.floorWidth;
      r.instance.root.position.set(rightEdge + 0.5 * wk, 0, 0);
      rightEdge += wk;
    }

    const negSlots = Array.from(this.shownBgSlots.keys())
      .filter((s) => s < 0)
      .sort((a, b) => b - a);
    for (const s of negSlots) {
      const t = this.shownBgSlots.get(s);
      const r = t ? this.bgRooms.get(t) : undefined;
      if (!r || !r.visible) continue;
      const wk = r.floorWidth;
      r.instance.root.position.set(leftEdge - 0.5 * wk, 0, 0);
      leftEdge -= wk;
    }
  }

  public async loadDotBg(tag: string, stageId: string, stageJsonUrl: string): Promise<void> {
    if (this.bgRooms.has(tag) && this.bgRooms.get(tag)!.url === stageJsonUrl) return;
    this.deleteDotBg(tag);
    const bundle = await this.fetchSceneBundle(stageJsonUrl);
    if (!bundle) return;
    const inst = this.buildPrefabInstance(bundle.doc, bundle.bin, stageJsonUrl, 1001);
    // `NovelDotBGView::OnDotBgInit` (RVA 0x4EE0630): always zero the authored Prefab root localPosition
    // (e.g. `101901001` saved `[-15, 0, 0]` in editor) so horizontal room slots control exact world X!
    const prefabRoot = inst.nodesByPath.get('');
    if (prefabRoot) {
      prefabRoot.position.set(0, 0, 0);
    }
    inst.root.position.set(0, 0, 0);
    inst.root.updateMatrixWorld(true);
    const floorWidth =
      bundle.doc.floorWidth && bundle.doc.floorWidth > 0.01
        ? bundle.doc.floorWidth
        : this.measureFallbackFloorWidth(inst);
    inst.root.visible = false;
    this.bgUnityRoot.add(inst.root);
    await this.waitForInstanceTextures(inst, 2000);
    this.bgRooms.set(tag, {
      tag,
      stageId,
      url: stageJsonUrl,
      visible: false,
      slotId: null,
      floorWidth,
      instance: inst,
    });
  }

  public showDotBg(tag: string, slotId = 0): void {
    // `NovelModelDotBGList::Show` (RVA 0x4E9C110): `slotId` (..., -1, 0, +1, +2, ...) is a horizontal
    // room slot index — only hide the previous room occupying the SAME `slotId`, preserving other slots!
    const slot = Number.isFinite(slotId) ? Math.trunc(slotId) : 0;
    for (const [s, t] of Array.from(this.shownBgSlots.entries())) {
      if (t === tag && s !== slot) {
        this.shownBgSlots.delete(s);
      }
    }
    const prevTagInSlot = this.shownBgSlots.get(slot);
    if (prevTagInSlot && prevTagInSlot !== tag) {
      const prevRoom = this.bgRooms.get(prevTagInSlot);
      if (prevRoom) {
        prevRoom.visible = false;
        prevRoom.slotId = null;
        prevRoom.instance.root.visible = false;
      }
      this.shownBgSlots.delete(slot);
    }

    const room = this.bgRooms.get(tag);
    if (room) {
      room.visible = true;
      room.slotId = slot;
      room.instance.root.visible = true;
      this.shownBgSlots.set(slot, tag);
    }
    this.activeBgTag = tag;
    this.updateDotBgSlotPositions();
  }

  public deleteDotBg(tag?: string): void {
    const targets = !tag || tag.toUpperCase() === 'ALL' ? Array.from(this.bgRooms.keys()) : [tag];
    for (const k of targets) {
      for (const [s, t] of Array.from(this.shownBgSlots.entries())) {
        if (t === k) this.shownBgSlots.delete(s);
      }
      const r = this.bgRooms.get(k);
      if (r) {
        this.bgUnityRoot.remove(r.instance.root);
        for (const p of r.instance.particles) p.dispose();
        this.bgRooms.delete(k);
      }
      if (this.activeBgTag === k) {
        this.activeBgTag = this.shownBgSlots.get(0) ?? Array.from(this.shownBgSlots.values())[0] ?? null;
      }
    }
    this.updateDotBgSlotPositions();
  }

  public setDotBgBlur(value: number, duration = 1.0): void {
    const target = Math.max(0, value);
    if (duration <= 0.005) {
      this.bgBlur = target;
      this.bgBlurTween = null;
    } else {
      this.bgBlurTween = { start: this.bgBlur, to: target, elapsed: 0, duration };
    }
  }

  public setDotBgColor(r: number, g: number, b: number, a = 255, duration = 1.0): void {
    if (duration <= 0.005) {
      this.bgColorBytes = [r, g, b, a];
      this.globalBgColorUniform.value.set(r / 255, g / 255, b / 255, a / 255);
      this.bgColorTween = null;
    } else {
      this.bgColorTween = {
        start: [...this.bgColorBytes],
        to: [r, g, b, a],
        elapsed: 0,
        duration,
      };
    }
  }

  public async loadDotAsset(tag: string, assetName: string, stageJsonUrl: string): Promise<void> {
    if (this.dotAssets.has(tag) && this.dotAssets.get(tag)!.url === stageJsonUrl) return;
    this.deleteDotAsset(tag);
    const bundle = await this.fetchSceneBundle(stageJsonUrl);
    if (!bundle) return;
    const inst = this.buildPrefabInstance(bundle.doc, bundle.bin, stageJsonUrl, 3001);
    inst.root.visible = false;
    this.bgUnityRoot.add(inst.root);
    await this.waitForInstanceTextures(inst, 2000);
    this.dotAssets.set(tag, {
      tag,
      assetName,
      url: stageJsonUrl,
      visible: false,
      stateId: '0',
      pos: [0, 0, 0],
      instance: inst,
    });
  }

  public showDotAsset(tag: string, x = 0, y = 0, z = 0): void {
    const a = this.dotAssets.get(tag);
    if (!a) return;
    a.visible = true;
    a.pos = [x, y, z];
    a.instance.root.visible = true;
    a.instance.root.position.set(x, y, z);
  }

  public changeDotAssetState(tag: string, stateId: number | string): void {
    const a = this.dotAssets.get(tag);
    if (!a) return;
    a.stateId = String(stateId);
    const st = a.instance.sceneDoc.states?.[a.stateId];
    if (st?.activePaths) {
      const set = new Set(st.activePaths);
      for (const [p, node] of a.instance.nodesByPath.entries()) {
        if (p && !p.includes('/')) node.visible = set.has(p);
      }
    }
  }

  public deleteDotAsset(tag?: string): void {
    const targets = !tag || tag.toUpperCase() === 'ALL' ? Array.from(this.dotAssets.keys()) : [tag];
    for (const k of targets) {
      const a = this.dotAssets.get(k);
      if (a) {
        this.bgUnityRoot.remove(a.instance.root);
        this.dotAssets.delete(k);
      }
    }
  }

  // ==========================================================================
  // 2. DotCamera Commands (`dotcamera*` & `dotshakeall*`)
  // ==========================================================================

  public initCamera(x = 0, y = 0, zoom = 1.0): void {
    this.camState.initX = x;
    this.camState.initY = y;
    this.camState.initZoom = Math.max(0.05, zoom);
    this.camState.x = x;
    this.camState.y = y;
    this.camState.zoom = this.camState.initZoom;
    this.camState.lensY = 0;
    this.camState.followTag = null;
    this.camMoveX = null;
    this.camMoveY = null;
    this.camZoomTween = null;
    this.camLensTween = null;
    this.syncCameraMatrix();
  }

  public moveCamera(
    x: number,
    y: number,
    easingRaw?: string,
    duration = 1.0,
    targetAxisRaw = 'NONE'
  ): void {
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    const axis = (targetAxisRaw || 'NONE').trim().toUpperCase();
    const instant = duration <= 0.001 || type === 'SET' || type === 'ADD';
    if (axis !== 'ONLYY') {
      if (instant) {
        this.camState.x = evalPosMoveScalar(type, this.camState.x, x, 0, 0).value;
        this.camMoveX = null;
      } else {
        this.camMoveX = { start: this.camState.x, param: x, elapsed: 0, duration, type };
      }
    }
    if (axis !== 'ONLYX') {
      if (instant) {
        this.camState.y = evalPosMoveScalar(type, this.camState.y, y, 0, 0).value;
        this.camMoveY = null;
      } else {
        this.camMoveY = { start: this.camState.y, param: y, elapsed: 0, duration, type };
      }
    }
    if (instant) this.syncCameraMatrix();
  }

  public moveCameraLens(lensY: number, easingRaw?: string, duration = 1.0): void {
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    this.camLensTween = { start: this.camState.lensY, param: lensY, elapsed: 0, duration, type };
  }

  public zoomCamera(zoom: number, duration = 1.0, easingRaw?: string): void {
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    this.camZoomTween = {
      start: this.camState.zoom,
      param: Math.max(0.05, zoom),
      elapsed: 0,
      duration,
      type,
    };
  }

  public resetCamera(duration = 1.0): void {
    this.camState.followTag = null;
    this.moveCamera(this.camState.initX, this.camState.initY, 'LINEARTARGET', duration, 'NONE');
    this.zoomCamera(this.camState.initZoom, duration, 'LINEARTARGET');
    this.moveCameraLens(0, 'LINEARTARGET', duration);
  }

  public setCameraFollowTarget(
    tag: string,
    isInstant = false,
    keepOffset = true,
    easingRaw?: string,
    duration = 1.0
  ): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    // `NovelDotCameraView::SetPosByFollowTransform` (RVA 0x4EDE9A0):
    // ONLY updates `_dotCameraPosition.x = targetLocalPos.x - followOffset.x`, strictly keeping camera Y and Z unchanged!
    const ox = obj.snap.position[0];
    if (keepOffset) {
      this.camState.followOffset = [ox - this.camState.x, 0];
    } else {
      this.camState.followOffset = [0, 0];
    }
    const targetX = ox - this.camState.followOffset[0];
    if (isInstant || duration <= 0.005) {
      this.camState.x = targetX;
      this.camState.followTag = tag;
      this.syncCameraMatrix();
    } else {
      this.moveCamera(targetX, this.camState.y, easingRaw || 'EASEOUTTARGET', duration, 'ONLYX');
      this.camState.followTag = tag;
    }
  }

  public clearCameraFollowTarget(offsetX = 0, offsetY = 0): void {
    this.camState.followTag = null;
    if (offsetX !== 0 || offsetY !== 0) {
      this.camState.x += offsetX;
      this.camState.y += offsetY;
      this.syncCameraMatrix();
    }
  }

  public shakeCamera(
    ampX: number,
    ampY: number,
    ampZ: number,
    count = 1,
    duration = 0.4,
    attenuation = false,
    loop = false
  ): void {
    this.camShake = {
      ampX,
      ampY,
      ampZ,
      elapsed: 0,
      duration: Math.max(0.05, duration),
      count: Math.max(1, count),
      loop,
      attenuation,
    };
  }

  public stopCameraShake(): void {
    this.camShake = null;
    this.camShakeOffset = [0, 0, 0];
    this.syncCameraMatrix();
  }

  // ==========================================================================
  // 3. Spine 4.1.23 Units & 3D StageObjects (`objectload`, `object*`, `dot*`)
  // ==========================================================================

  private async loadSpineSkeletonData(
    metaJsonUrl: string
  ): Promise<{ meta: DotUnitMetaJson; skelData: ReturnType<SkeletonBinary['readSkeletonData']> } | null> {
    let pending = this.spineSkeletonCache.get(metaJsonUrl);
    if (!pending) {
      pending = (async () => {
        try {
          const metaResp = await fetch(metaJsonUrl);
          if (!metaResp.ok) return null;
          const meta = (await metaResp.json()) as DotUnitMetaJson;
          const baseDir = metaJsonUrl.slice(0, metaJsonUrl.lastIndexOf('/') + 1);
          const resolveUrl = (u: string) =>
            u.startsWith('/') || u.startsWith('http') ? u : `${baseDir}${u}`;

          const [atlasResp, skelResp] = await Promise.all([
            fetch(resolveUrl(meta.atlasUrl)),
            fetch(resolveUrl(meta.skelUrl)),
          ]);
          if (!atlasResp.ok || !skelResp.ok) return null;
          const [atlasText, skelBuf] = await Promise.all([
            atlasResp.text(),
            skelResp.arrayBuffer(),
          ]);

          // Preload atlas PNG texture(s) into HTMLImageElement
          const imageMap = new Map<string, HTMLImageElement>();
          const pageLines = atlasText
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.toLowerCase().endsWith('.png'));
          if (pageLines.length === 0 && meta.pngUrl) {
            pageLines.push(meta.pngUrl.split('/').pop() || 'SpineSD.png');
          }

          await Promise.all(
            pageLines.map(
              (pageName) =>
                new Promise<void>((resolve) => {
                  if (typeof Image === 'undefined') {
                    resolve();
                    return;
                  }
                  const img = new Image();
                  img.crossOrigin = 'anonymous';
                  img.onload = () => {
                    imageMap.set(pageName, img);
                    resolve();
                  };
                  img.onerror = () => resolve();
                  const pUrl =
                    meta.pngUrl && pageLines.length === 1
                      ? resolveUrl(meta.pngUrl)
                      : `${baseDir}${pageName}`;
                  img.src = pUrl;
                })
            )
          );

          const fallbackCanvas =
            typeof document !== 'undefined' ? document.createElement('canvas') : null;
          if (fallbackCanvas) {
            fallbackCanvas.width = 4;
            fallbackCanvas.height = 4;
          }

          const atlas = new TextureAtlas(atlasText);
          for (const page of atlas.pages) {
            const img =
              imageMap.get(page.name) ||
              Array.from(imageMap.values())[0] ||
              (fallbackCanvas as unknown as HTMLImageElement);
            if (img) {
              const spineTex = new ThreeJsTexture(img);
              page.setTexture(spineTex);
            }
          }

          const attachmentLoader = new AtlasAttachmentLoader(atlas);
          const skelBin = new SkeletonBinary(attachmentLoader);
          skelBin.scale = meta.scale || 0.01;
          const skelData = skelBin.readSkeletonData(new Uint8Array(skelBuf));
          return { meta, skelData };
        } catch {
          return null;
        }
      })();
      this.spineSkeletonCache.set(metaJsonUrl, pending);
    }
    return pending;
  }

  private createShadowEllipse(rx = 0.42, rz = 0.18): THREE.Mesh {
    const geo = new THREE.CircleGeometry(1, 24);
    geo.rotateX(-Math.PI * 0.5);
    geo.scale(rx, 1, rz);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x05040a,
      transparent: true,
      opacity: 0.38,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const m = new THREE.Mesh(geo, mat);
    m.position.y = 0.01;
    m.renderOrder = 1950;
    return m;
  }

  public setDefaultObjectColor(r: number, g: number, b: number, a = 255): void {
    this.defaultObjectColor = [r, g, b, a];
  }

  /**
   * Resolves the loaded actor `assetId` (e.g. `'106501000G'`) from either `followTargetTag` (e.g. `'Sophia'`)
   * or `talkerIconId` / localized speaker name (e.g. `'ソフィア'`), so `dotmessage` finds its `dot_icons` atlas!
   */
  public resolveActorIconAssetId(followTargetTag: string, talkerName: string): string | null {
    if (followTargetTag && followTargetTag.toUpperCase() !== 'SCREEN') {
      const exact = this.dotObjects.get(followTargetTag);
      if (exact && exact.snap.assetId) return exact.snap.assetId;
      const lowTag = followTargetTag.trim().toLowerCase();
      for (const o of this.dotObjects.values()) {
        if (o.snap.tag.trim().toLowerCase() === lowTag && o.snap.assetId) {
          return o.snap.assetId;
        }
      }
    }
    if (talkerName) {
      const lowTalker = talkerName.trim().toLowerCase();
      for (const o of this.dotObjects.values()) {
        if (o.snap.talkerIconId.trim().toLowerCase() === lowTalker && o.snap.assetId) {
          return o.snap.assetId;
        }
      }
    }
    return null;
  }

  public async loadDotObject(
    tag: string,
    objectTypeRaw: string,
    assetId: string,
    talkerIconId: string,
    metaOrSceneUrl: string
  ): Promise<void> {
    const uType = (objectTypeRaw || 'CHARA').trim().toUpperCase();
    const objectType: DotObjectSnapshot['objectType'] =
      uType === 'BOSS' ? 'BOSS' : uType === 'ENEMY' ? 'ENEMY' : uType === 'OBJECT' ? 'OBJECT' : 'CHARA';

    // Reuse existing instance if identical asset already loaded
    const existing = this.dotObjects.get(tag);
    if (existing && existing.snap.objectType === objectType && existing.snap.metaOrSceneUrl === metaOrSceneUrl) {
      existing.snap.talkerIconId = talkerIconId || existing.snap.talkerIconId;
      return;
    }
    this.deleteDotObject(tag);

    const root = new THREE.Group();
    root.name = `DotObj_${tag}`;
    const flipGroup = new THREE.Group();
    const visualGroup = new THREE.Group();
    flipGroup.add(visualGroup);
    root.add(flipGroup);

    const spineUniforms: SpineSharedMaterialUniforms = {
      uTintColor: {
        value: new THREE.Vector4(
          this.defaultObjectColor[0] / 255,
          this.defaultObjectColor[1] / 255,
          this.defaultObjectColor[2] / 255,
          this.defaultObjectColor[3] / 255
        ),
      },
      uOpacity: { value: 0 },
      uMaterialMode: { value: 0 },
      uMaterialValue: { value: 1 },
      uTime: { value: 0 },
    };

    let spineMesh: SkeletonMesh | null = null;
    let propInstance: BuiltPrefabInstance | null = null;
    let shadowRx = objectType === 'BOSS' ? 0.95 : 0.42;
    let shadowRz = objectType === 'BOSS' ? 0.4 : 0.18;
    let centerOffset: [number, number, number] = objectType === 'BOSS' ? [0, 1.4, 0] : [0, 0.28, 0];
    let spineDataOffset: [number, number, number] = objectType === 'BOSS' ? [0, -1.4, 0] : [0, -0.28, 0];
    let emotionOffset: [number, number, number] = objectType === 'BOSS' ? [0, 0.8, 0] : [0, 0.4, 0];
    let headHeight = objectType === 'BOSS' ? 2.4 : 0.88;
    let sockets: Record<string, [number, number, number]> = {};

    if (objectType === 'OBJECT') {
      centerOffset = [0, 0, 0];
      spineDataOffset = [0, 0, 0];
      const bundle = await this.fetchSceneBundle(metaOrSceneUrl);
      if (bundle) {
        propInstance = this.buildPrefabInstance(bundle.doc, bundle.bin, metaOrSceneUrl, 5001);
        visualGroup.add(propInstance.root);
        await this.waitForInstanceTextures(propInstance, 2000);
      }
    } else {
      const loaded = await this.loadSpineSkeletonData(metaOrSceneUrl);
      if (loaded) {
        shadowRx = loaded.meta.shadowRadiusX ?? shadowRx;
        shadowRz = loaded.meta.shadowRadiusZ ?? shadowRz;
        if (loaded.meta.centerOffset) centerOffset = [...loaded.meta.centerOffset];
        if (loaded.meta.spineDataOffset) spineDataOffset = [...loaded.meta.spineDataOffset];
        if (loaded.meta.emotionOffset) {
          emotionOffset = [...loaded.meta.emotionOffset];
        } else if (loaded.meta.emoHeight !== undefined) {
          emotionOffset = [0, loaded.meta.emoHeight, 0];
        }
        if (loaded.meta.headHeight !== undefined) headHeight = loaded.meta.headHeight;
        sockets = loaded.meta.sockets ?? {};
        spineMesh = new SkeletonMesh(
          loaded.skelData,
          createSpineDotMaterialCustomizer(spineUniforms)
        );
        // Ground-truth across all 15 Spine `SkeletonDataAsset`s: `defaultMix = 0.0` (instant frame switch, zero bone interpolation ghosting!)
        if (spineMesh.state?.data) {
          spineMesh.state.data.defaultMix = loaded.meta.defaultMix ?? 0.0;
        }
        // CRITICAL: Under fgUnityRoot.scale.z = -1, negative zOffset steps slots TOWARD the camera (+Z_three)!
        spineMesh.zOffset = -0.0005;
        spineMesh.renderOrder = 2200;
        // SpineContent (visualGroup) sits at centerOffset (+0.28) while SpineData (spineMesh) offsets (-0.28) so feet stay at y=0!
        spineMesh.position.set(spineDataOffset[0], spineDataOffset[1], spineDataOffset[2]);
        if (loaded.skelData.findAnimation('C_Wait')) {
          spineMesh.state.setAnimation(0, 'C_Wait', true);
        } else if (loaded.skelData.animations.length > 0) {
          spineMesh.state.setAnimation(0, loaded.skelData.animations[0].name, true);
        }
        spineMesh.update(0);
        visualGroup.add(spineMesh);
      }
    }
    visualGroup.position.set(centerOffset[0], centerOffset[1], centerOffset[2]);

    const shadowMesh = this.createShadowEllipse(shadowRx, shadowRz);
    root.add(shadowMesh);
    root.visible = false;
    this.fgUnityRoot.add(root);

    const runtimeObj: RuntimeDotObject = {
      snap: {
        tag,
        objectType,
        assetId,
        metaOrSceneUrl,
        talkerIconId,
        visible: false,
        alpha: 0,
        position: [0, 0, 0],
        scale: [1, 1],
        rotateZ: 0,
        direction: 'RIGHT',
        shadowVisible: true,
        materialMode: 0,
        materialValue: 1,
        color: [...this.defaultObjectColor],
        motion: 'C_Wait',
        motionLoop: true,
        motionSpeed: 1.0,
        activeEmo: null,
        activeEmoUrl: null,
      },
      root,
      flipGroup,
      visualGroup,
      shadowMesh,
      spineMesh,
      spineUniforms,
      propInstance,
      centerOffset,
      emotionOffset,
      headHeight,
      sockets,
      emoGroup: null,
      emoMeta: null,
      emoElapsed: 0,
      fadeTween: null,
      moveTweens: { x: null, y: null, z: null },
      arcTween: null,
      movePoints: [],
      movePointCursor: 0,
      movePointActive: false,
      movePointLoop: false,
      scaleTween: null,
      rotTween: null,
      colorTween: null,
      matTween: null,
      jumpTween: null,
      jumpOffsetY: 0,
      shakeTween: null,
      shakeOffset: [0, 0],
      motionRemainingLoops: 0,
      nextMotion: 'None',
      nextMotionSpeed: 1.0,
    };

    this.dotObjects.set(tag, runtimeObj);
  }

  public showDotObject(tag: string, fadeDuration = 0): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    obj.snap.visible = true;
    obj.root.visible = true;
    if (fadeDuration <= 0.005) {
      obj.snap.alpha = 1;
      obj.fadeTween = null;
      this.applyObjectAlpha(obj);
    } else {
      obj.fadeTween = { start: obj.snap.alpha, to: 1, elapsed: 0, duration: fadeDuration };
    }
  }

  public hideDotObject(tag: string, fadeDuration = 0): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    if (fadeDuration <= 0.005) {
      obj.snap.alpha = 0;
      obj.snap.visible = false;
      obj.root.visible = false;
      obj.fadeTween = null;
      this.applyObjectAlpha(obj);
    } else {
      obj.fadeTween = { start: obj.snap.alpha, to: 0, elapsed: 0, duration: fadeDuration };
    }
  }

  private applyObjectAlpha(obj: RuntimeDotObject): void {
    const a = Math.max(0, Math.min(1, obj.snap.alpha));
    obj.spineUniforms.uOpacity.value = a;
    (obj.shadowMesh.material as THREE.MeshBasicMaterial).opacity = obj.snap.shadowVisible ? 0.38 * a : 0;
    if (obj.propInstance) {
      for (const m of obj.propInstance.allMaterials) {
        if (m.uniforms?.uOpacity) m.uniforms.uOpacity.value = a;
        if (m.userData?.isPureOpaque) {
          m.blending = a < 0.999 ? THREE.NormalBlending : THREE.NoBlending;
        }
      }
    }
  }

  public deleteDotObject(tag?: string): void {
    const targets = !tag || tag.toUpperCase() === 'ALL' ? Array.from(this.dotObjects.keys()) : [tag];
    for (const k of targets) {
      const obj = this.dotObjects.get(k);
      if (obj) {
        this.fgUnityRoot.remove(obj.root);
        obj.spineMesh?.dispose();
        this.dotObjects.delete(k);
      }
    }
  }

  public setObjectDirection(tag: string, directRaw: string): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    const isLeft = directRaw.trim().toUpperCase() === 'LEFT';
    obj.snap.direction = isLeft ? 'LEFT' : 'RIGHT';
    obj.flipGroup.scale.x = isLeft ? -1 : 1;
    // `emoGroup` sits on `obj.root` (outside `flipGroup`):
    // when `_isNotReverse` is true (e.g. `?!` text symbols), keep `scale.x = +1` so text NEVER mirrors!
    if (obj.emoGroup && obj.emoMeta) {
      obj.emoGroup.scale.x = obj.emoMeta.isNotReverse ? 1 : isLeft ? 1 : -1;
    }
  }

  public playObjectMotion(
    tag: string,
    motionName = 'C_Wait',
    count = 1,
    speed = 1.0,
    nextMotion = 'None',
    nextSpeed = 1.0,
    isAdd = false
  ): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    // In NovelCmdDotObjectMotionLogic: `isLoop = (count == 0)`!
    const isLoop = count === 0;
    obj.snap.motion = motionName;
    obj.snap.motionLoop = isLoop;
    obj.snap.motionSpeed = speed;
    obj.motionRemainingLoops = isLoop ? -1 : Math.max(1, count);
    obj.nextMotion = nextMotion || 'None';
    obj.nextMotionSpeed = nextSpeed;

    if (obj.spineMesh) {
      const skelData = obj.spineMesh.skeleton.data;
      const found =
        skelData.findAnimation(motionName) ||
        skelData.animations.find((a) => a.name.toLowerCase() === motionName.toLowerCase());
      if (!found) {
        obj.motionRemainingLoops = 0;
        return;
      }
      const entry = isAdd
        ? obj.spineMesh.state.addAnimation(0, found.name, isLoop, 0)
        : obj.spineMesh.state.setAnimation(0, found.name, isLoop);
      entry.mixDuration = 0;
      entry.timeScale = speed;

      if (!isLoop && count > 1) {
        for (let i = 1; i < count; i++) {
          const rep = obj.spineMesh.state.addAnimation(0, found.name, false, 0);
          rep.mixDuration = 0;
          rep.timeScale = speed;
        }
      }
      if (!isLoop && nextMotion && nextMotion !== 'None' && nextMotion !== 'NONE') {
        const nextFound =
          skelData.findAnimation(nextMotion) ||
          skelData.animations.find((a) => a.name.toLowerCase() === nextMotion.toLowerCase());
        if (nextFound) {
          const tail = obj.spineMesh.state.addAnimation(0, nextFound.name, true, 0);
          tail.mixDuration = 0;
          tail.timeScale = nextSpeed;
        }
      }
    }
  }

  public stopObjectMotion(tag: string, fallbackMotion = 'C_Wait', speed = 1.0): void {
    this.playObjectMotion(tag, fallbackMotion || 'C_Wait', 0, speed, 'None', 1.0, false);
  }

  public setObjectShadow(tag: string, visible: boolean): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    obj.snap.shadowVisible = visible;
    obj.shadowMesh.visible = visible;
    this.applyObjectAlpha(obj);
  }

  /**
   * Clears a previous-turn leftover `SdEmo_*` (`emoElapsed > minElapsedSec`, default 0.25s) on `tag`
   * when that character starts a new synchronous `dotmessage` balloon, while keeping same-turn
   * `objectemo` (`emoElapsed <= 0.25s`, e.g. `main:127` `!`) untouched.
   */
  public clearStaleObjectEmotion(tag: string, minElapsedSec = 0.25): void {
    if (!tag || tag.trim().toUpperCase() === 'SCREEN') return;
    let obj = this.dotObjects.get(tag);
    if (!obj) {
      const low = tag.trim().toLowerCase();
      for (const cand of this.dotObjects.values()) {
        if (cand.snap.tag.trim().toLowerCase() === low) {
          obj = cand;
          break;
        }
      }
    }
    if (!obj || !obj.emoGroup) return;
    if (obj.emoElapsed > minElapsedSec) {
      obj.root.remove(obj.emoGroup);
      obj.emoGroup = null;
      obj.emoMeta = null;
      obj.emoElapsed = 0;
      obj.snap.activeEmo = null;
      obj.snap.activeEmoUrl = null;
    }
  }

  public clearStaleEmotion(tag: string, minElapsedSec = 0.25): void {
    this.clearStaleObjectEmotion(tag, minElapsedSec);
  }

  public async setObjectEmotion(tag: string, emoName: string | null, emoJsonUrl: string | null): Promise<number> {
    let obj = this.dotObjects.get(tag);
    if (!obj && tag) {
      const low = tag.trim().toLowerCase();
      for (const cand of this.dotObjects.values()) {
        if (cand.snap.tag.trim().toLowerCase() === low) {
          obj = cand;
          break;
        }
      }
    }
    if (!obj) return 0;
    if (obj.emoGroup) {
      obj.root.remove(obj.emoGroup);
      obj.emoGroup = null;
      obj.emoMeta = null;
    }
    obj.snap.activeEmo = emoName;
    obj.snap.activeEmoUrl = emoJsonUrl;
    obj.emoElapsed = 0;
    if (!emoName || !emoJsonUrl) return 0;

    let pending = this.emoCache.get(emoJsonUrl);
    if (!pending) {
      pending = fetch(emoJsonUrl)
        .then((r) => (r.ok ? (r.json() as Promise<DotEmoJson>) : null))
        .catch(() => null);
      this.emoCache.set(emoJsonUrl, pending);
    }
    const meta = await pending;
    if (!meta || obj.snap.activeEmoUrl !== emoJsonUrl) return 0;

    const grp = new THREE.Group();
    const off = meta.offset ?? [0, 0.6, -0.1];
    const dirSign = obj.snap.direction === 'LEFT' ? -1 : 1;
    // Note: `obj.root` sits under `fgUnityRoot` (`scale.z = -1`), so negative local Z (`-0.1`)
    // maps to positive world Z (`+0.1`) toward `this.camera` (`Z = +14.63`)!
    const emoLocalZ = -Math.abs(obj.emotionOffset[2] + (off[2] || -0.1)) || -0.1;
    grp.position.set(
      obj.emotionOffset[0] * dirSign + off[0],
      (obj.emotionOffset[1] + off[1]) * obj.snap.scale[1] + obj.jumpOffsetY,
      emoLocalZ
    );
    grp.scale.x = meta.isNotReverse ? 1 : obj.snap.direction === 'RIGHT' ? -1 : 1;

    const hasV5Nodes = Boolean(meta.nodes && meta.nodes.length > 0);
    const nodesByPath = new Map<string, THREE.Group>();
    const meshesByPath = new Map<string, THREE.Mesh[]>();
    let topPosZeroed = false;

    if (hasV5Nodes && meta.nodes) {
      const topPosDesc = meta.nodes.find((n) => n.path === 'Pos');
      if (topPosDesc) {
        const tlp = topPosDesc.localPosition ?? [0, 0, 0];
        topPosZeroed =
          Math.abs(tlp[0]) < 1e-4 && Math.abs(tlp[1]) < 1e-4 && Math.abs(tlp[2]) < 1e-4;
      }
      for (const node of meta.nodes) {
        const ng = new THREE.Group();
        ng.name = node.path;
        let lp = node.localPosition ?? [0, 0, 0];
        // Guard against double-applying `meta.offset` if a raw `Pos` node wasn't zeroed
        if (
          node.path === 'Pos' &&
          !topPosZeroed &&
          Math.abs(lp[1] - off[1]) < 1e-3 &&
          Math.abs(off[1]) > 0.01
        ) {
          lp = [0, 0, 0];
          topPosZeroed = true;
        }
        const ls = node.localScale ?? [1, 1, 1];
        ng.position.set(lp[0], lp[1], lp[2]);
        ng.scale.set(ls[0], ls[1], ls[2]);
        ng.rotation.z = THREE.MathUtils.degToRad(node.localEulerZ ?? 0);
        ng.visible = node.active !== false;
        nodesByPath.set(node.path, ng);
      }
      for (const node of meta.nodes) {
        const ng = nodesByPath.get(node.path);
        if (!ng) continue;
        const parentGrp = (node.parentPath ? nodesByPath.get(node.parentPath) : null) ?? grp;
        parentGrp.add(ng);
      }
    }

    if (meta.parts && meta.parts.length > 0) {
      const sortedParts = [...meta.parts].sort((a, b) => {
        const sa = a.sortingOrder ?? 0;
        const sb = b.sortingOrder ?? 0;
        if (sa !== sb) return sa - sb;
        // Tie-breaker when sortingOrder is equal (e.g. Exclamation Ballon=80, Icon=80):
        // Balloon MUST always render first (idx=0), with Icon strictly in front!
        const ka = a.kind === 'balloon' ? 0 : 1;
        const kb = b.kind === 'balloon' ? 0 : 1;
        return ka - kb;
      });
      sortedParts.forEach((part, idx) => {
        const ppu = Math.max(1, part.pixelsPerUnit ?? 100);
        const w = (part.width || (part.kind === 'balloon' ? 128 : 64)) / ppu;
        const h = (part.height || (part.kind === 'balloon' ? 136 : 64)) / ppu;
        const [px, py] = part.pivot ?? [0.5, 0.0];
        const geo = new THREE.PlaneGeometry(w, h);
        // Shift plane geometry so local (0, 0) aligns strictly with Sprite pivot (e.g. bottom-tip (0.5, 0.0))!
        geo.translate((0.5 - px) * w, (0.5 - py) * h, 0);
        const pTex = this.loadTexture(part.url);
        const initAlpha = Math.max(0, Math.min(1, part.alpha ?? 1));
        const pMat = new THREE.MeshBasicMaterial({
          map: pTex ?? undefined,
          transparent: true,
          opacity: initAlpha,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(geo, pMat);
        mesh.name = part.name;
        mesh.renderOrder = 2600 + idx * 5 + (part.sortingOrder ?? 0);

        const partPath = part.path ?? part.name;
        const hostNode = hasV5Nodes && part.path ? nodesByPath.get(part.path) : undefined;
        if (hostNode) {
          // v5 hierarchical node: `hostNode` already owns the GameObject's Transform (`localPosition/Scale/EulerZ/active`)!
          mesh.userData = {
            partPath,
            flipX: part.flipX ? -1 : 1,
            flipY: part.flipY ? -1 : 1,
            zOrderOff: -idx * 0.005,
          };
          mesh.position.set(0, 0, -idx * 0.005);
          mesh.scale.set(part.flipX ? -1 : 1, part.flipY ? -1 : 1, 1);
          hostNode.add(mesh);
          const list = meshesByPath.get(part.path!) ?? [];
          list.push(mesh);
          meshesByPath.set(part.path!, list);
        } else {
          const pPos = part.position ?? [0, part.kind === 'balloon' ? 0 : 0.3, 0];
          const pScale = part.scale ?? [1, 1, 1];
          mesh.userData = {
            partPath,
            basePos: [...pPos],
            baseScale: [...pScale],
            flipX: part.flipX ? -1 : 1,
            flipY: part.flipY ? -1 : 1,
            zOrderOff: -Math.abs(pPos[2] ?? 0) - idx * 0.005,
          };
          mesh.visible = (part as { active?: boolean }).active !== false;
          // Under fgUnityRoot.scale.z = -1, more negative local Z steps strictly closer to camera (+Z_three)!
          mesh.position.set(pPos[0], pPos[1], -Math.abs(pPos[2] ?? 0) - idx * 0.005);
          mesh.scale.set(
            pScale[0] * (part.flipX ? -1 : 1),
            pScale[1] * (part.flipY ? -1 : 1),
            pScale[2]
          );
          grp.add(mesh);
          const list = meshesByPath.get(partPath) ?? [];
          list.push(mesh);
          meshesByPath.set(partPath, list);
        }
      });
    } else {
      // Fallback exact ground-truth SdEmo dimensions: Balloon 1.28x1.36 (pivot 0.5, 0), Icon 0.64x0.64 at y=+0.30
      if (meta.balloonUrl) {
        const [bw, bh] = meta.balloonSize ?? [1.28, 1.36];
        const bGeo = new THREE.PlaneGeometry(bw, bh);
        bGeo.translate(0, bh * 0.5, 0);
        const bTex = this.loadTexture(meta.balloonUrl);
        const bMat = new THREE.MeshBasicMaterial({
          map: bTex ?? undefined,
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const bMesh = new THREE.Mesh(bGeo, bMat);
        bMesh.renderOrder = 2600;
        grp.add(bMesh);
      }
      if (meta.iconUrl) {
        const [iw, ih] = meta.iconSize ?? [0.64, 0.64];
        const iGeo = new THREE.PlaneGeometry(iw, ih);
        iGeo.translate(0, ih * 0.5, 0);
        const iTex = this.loadTexture(meta.iconUrl);
        const iMat = new THREE.MeshBasicMaterial({
          map: iTex ?? undefined,
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const iMesh = new THREE.Mesh(iGeo, iMat);
        iMesh.position.set(0, meta.iconLocalY ?? 0.3, -0.01);
        iMesh.renderOrder = 2610;
        grp.add(iMesh);
      }
    }

    grp.userData = {
      hasV5Nodes,
      topPosZeroed,
      nodesByPath,
      meshesByPath,
    };

    obj.emoGroup = grp;
    obj.emoMeta = meta;
    obj.root.add(grp);
    this.evaluateObjectEmoFrame(obj, 0);
    return meta.duration || 1.25;
  }

  private evaluateObjectEmoFrame(o: RuntimeDotObject, elapsed: number): void {
    if (!o.emoGroup || !o.emoMeta) return;
    const tracks = o.emoMeta.keyframes;
    const hasTracks = Boolean(tracks && tracks.length > 0);
    const bounce = hasTracks ? 0 : Math.sin(Math.min(1, elapsed / 0.25) * Math.PI) * 0.08;
    const off = o.emoMeta.offset ?? [0, 0.6, -0.1];
    const dirSign = o.snap.direction === 'LEFT' ? -1 : 1;
    const emoLocalZ = -Math.abs(o.emotionOffset[2] + (off[2] || -0.1)) || -0.1;

    const grpUd = (o.emoGroup.userData ?? {}) as {
      hasV5Nodes?: boolean;
      topPosZeroed?: boolean;
      nodesByPath?: Map<string, THREE.Group>;
      meshesByPath?: Map<string, THREE.Mesh[]>;
    };

    let rootDx = 0;
    let rootDy = 0;
    let rootSx = 1;
    let rootSy = 1;

    if (hasTracks && tracks) {
      if (grpUd.hasV5Nodes && grpUd.nodesByPath && grpUd.nodesByPath.size > 0) {
        const nodesMap = grpUd.nodesByPath;
        const meshesMap = grpUd.meshesByPath;
        const topPosZeroed = Boolean(grpUd.topPosZeroed);

        for (const trk of tracks) {
          const v = evalKeyframeTrack(trk.keyframes, elapsed);
          const prop = trk.property;
          if (trk.path === '') {
            if (prop.endsWith('Position.x')) rootDx = v;
            else if (prop.endsWith('Position.y')) rootDy = v;
            else if (prop.endsWith('Scale.x')) rootSx = v;
            else if (prop.endsWith('Scale.y')) rootSy = v;
            else if (prop.endsWith('EulerAngles.z')) {
              o.emoGroup.rotation.z = THREE.MathUtils.degToRad(v);
            }
            continue;
          }

          const ng = nodesMap.get(trk.path);
          const isZeroedTopPos = trk.path === 'Pos' && topPosZeroed;
          if (ng) {
            if (prop.endsWith('Position.x')) ng.position.x = isZeroedTopPos ? v - off[0] : v;
            else if (prop.endsWith('Position.y')) ng.position.y = isZeroedTopPos ? v - off[1] : v;
            else if (prop.endsWith('Position.z')) ng.position.z = isZeroedTopPos ? v - off[2] : v;
            else if (prop.endsWith('Scale.x')) ng.scale.x = v;
            else if (prop.endsWith('Scale.y')) ng.scale.y = v;
            else if (prop.endsWith('Scale.z')) ng.scale.z = v;
            else if (prop.endsWith('EulerAngles.z')) ng.rotation.z = THREE.MathUtils.degToRad(v);
            else if (prop.endsWith('Rotation.x')) {
              ng.quaternion.x = v;
              ng.quaternion.normalize();
            } else if (prop.endsWith('Rotation.y')) {
              ng.quaternion.y = v;
              ng.quaternion.normalize();
            } else if (prop.endsWith('Rotation.z')) {
              ng.quaternion.z = v;
              ng.quaternion.normalize();
            } else if (prop.endsWith('Rotation.w')) {
              ng.quaternion.w = v;
              ng.quaternion.normalize();
            } else if (prop === 'active' || prop === 'm_IsActive') ng.visible = v >= 0.5;
          }

          if (meshesMap && (prop.endsWith('.a') || prop === 'alpha')) {
            const targetMeshes = meshesMap.get(trk.path);
            if (targetMeshes) {
              const clampedAlpha = Math.max(0, Math.min(1, v));
              for (const m of targetMeshes) {
                (m.material as THREE.MeshBasicMaterial).opacity = clampedAlpha;
              }
            }
          }
        }
      } else {
        // v4 compatibility fallback (flat `emoGroup.children` without `nodes`)
        for (const trk of tracks) {
          if (trk.path === '' || trk.path === 'Pos') {
            const v = evalKeyframeTrack(trk.keyframes, elapsed);
            if (trk.property.endsWith('Position.x')) rootDx = v - off[0];
            else if (trk.property.endsWith('Position.y')) rootDy = v - off[1];
            else if (trk.property.endsWith('Scale.x')) rootSx = v;
            else if (trk.property.endsWith('Scale.y')) rootSy = v;
          }
        }
        for (const ch of o.emoGroup.children) {
          const m = ch as THREE.Mesh;
          const ud = m.userData as {
            partPath?: string;
            flipX?: number;
            flipY?: number;
            zOrderOff?: number;
          };
          if (!ud?.partPath) continue;
          const pPath = ud.partPath;
          for (const trk of tracks) {
            if (trk.path === pPath || trk.path.endsWith(`/${m.name}`) || trk.path === m.name) {
              const v = evalKeyframeTrack(trk.keyframes, elapsed);
              const prop = trk.property;
              if (prop.endsWith('Position.x')) m.position.x = v;
              else if (prop.endsWith('Position.y')) m.position.y = v;
              else if (prop.endsWith('Scale.x')) m.scale.x = v * (ud.flipX ?? 1);
              else if (prop.endsWith('Scale.y')) m.scale.y = v * (ud.flipY ?? 1);
              else if (prop.endsWith('EulerAngles.z')) m.rotation.z = THREE.MathUtils.degToRad(v);
              else if (prop.endsWith('.a') || prop === 'alpha') {
                (m.material as THREE.MeshBasicMaterial).opacity = Math.max(0, Math.min(1, v));
              } else if (prop === 'active' || prop === 'm_IsActive') {
                m.visible = v >= 0.5;
              }
            }
          }
        }
      }
    }

    o.emoGroup.position.set(
      o.emotionOffset[0] * dirSign + off[0] + rootDx,
      (o.emotionOffset[1] + off[1] + rootDy) * o.snap.scale[1] + o.jumpOffsetY + bounce,
      emoLocalZ
    );
    const flipSign = o.emoMeta.isNotReverse ? 1 : o.snap.direction === 'RIGHT' ? -1 : 1;
    o.emoGroup.scale.set(flipSign * rootSx, rootSy, 1);
  }

  public moveDotObject(
    tag: string,
    x: number,
    y: number,
    z: number,
    duration = 1.0,
    easingRaw?: string
  ): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    obj.arcTween = null;
    if (duration <= 0.001 || type === 'SET' || type === 'ADD') {
      obj.snap.position[0] = evalPosMoveScalar(type, obj.snap.position[0], x, 0, 0).value;
      obj.snap.position[1] = evalPosMoveScalar(type, obj.snap.position[1], y, 0, 0).value;
      obj.snap.position[2] = evalPosMoveScalar(type, obj.snap.position[2], z, 0, 0).value;
      obj.moveTweens = { x: null, y: null, z: null };
      obj.root.position.set(
        obj.snap.position[0] + obj.shakeOffset[0],
        obj.snap.position[1] + obj.shakeOffset[1],
        obj.snap.position[2]
      );
      return;
    }
    obj.moveTweens.x = { start: obj.snap.position[0], param: x, elapsed: 0, duration, type };
    obj.moveTweens.y = { start: obj.snap.position[1], param: y, elapsed: 0, duration, type };
    obj.moveTweens.z = { start: obj.snap.position[2], param: z, elapsed: 0, duration, type };
  }

  public arcMoveDotObject(
    tag: string,
    endX: number,
    endY: number,
    endZ: number,
    arcTypeRaw: string,
    mid1: number,
    mid2: number,
    duration = 1.0,
    easingRaw?: string
  ): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    const u = (arcTypeRaw || 'XY').trim().toUpperCase();
    const arcType: DotArcMoveType = u === 'YZ' ? 'YZ' : u === 'ZX' ? 'ZX' : 'XY';
    obj.moveTweens = { x: null, y: null, z: null };
    obj.arcTween = {
      start: [...obj.snap.position],
      end: [endX, endY, endZ],
      arcType,
      mid1,
      mid2,
      elapsed: 0,
      duration: Math.max(0.001, duration),
      type: parsePosMoveType(easingRaw, 'LINEARTARGET'),
    };
  }

  public addMovePoint(tag: string, step: MovePointStep): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    const existingIdx = obj.movePoints.findIndex((p) => p.pointNo === step.pointNo);
    if (existingIdx !== -1) obj.movePoints[existingIdx] = step;
    else obj.movePoints.push(step);
    obj.movePoints.sort((a, b) => a.pointNo - b.pointNo);
  }

  public startMovePoints(tag: string, loop = false): void {
    const obj = this.dotObjects.get(tag);
    if (!obj || obj.movePoints.length === 0) return;
    obj.movePointCursor = 0;
    obj.movePointLoop = loop;
    obj.movePointActive = true;
    this.launchCurrentMovePoint(obj);
  }

  private launchCurrentMovePoint(obj: RuntimeDotObject): void {
    const step = obj.movePoints[obj.movePointCursor];
    if (!step) {
      obj.movePointActive = false;
      return;
    }
    this.setObjectDirection(obj.snap.tag, step.direction);
    if (step.motion) {
      this.playObjectMotion(obj.snap.tag, step.motion, 0, 1.0);
    }
    if (step.isArc) {
      this.arcMoveDotObject(
        obj.snap.tag,
        step.target[0],
        step.target[1],
        step.target[2],
        step.arcType,
        step.mid1,
        step.mid2,
        step.duration,
        step.easing
      );
    } else {
      this.moveDotObject(
        obj.snap.tag,
        step.target[0],
        step.target[1],
        step.target[2],
        step.duration,
        step.easing
      );
    }
  }

  public stopMovePoints(tag: string, jumpToEnd = false): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    obj.movePointActive = false;
    if (jumpToEnd && obj.movePoints.length > 0) {
      const last = obj.movePoints[obj.movePoints.length - 1];
      obj.snap.position = [...last.target];
      obj.moveTweens = { x: null, y: null, z: null };
      obj.arcTween = null;
    }
  }

  public scaleDotObject(tag: string, sx: number, sy: number, duration = 1.0, easingRaw?: string): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    obj.scaleTween = {
      sx: { start: obj.snap.scale[0], param: sx, elapsed: 0, duration, type },
      sy: { start: obj.snap.scale[1], param: sy, elapsed: 0, duration, type },
    };
  }

  public rotateDotObject(tag: string, degZ: number, duration = 1.0, easingRaw?: string): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    obj.rotTween = { start: obj.snap.rotateZ, param: degZ, elapsed: 0, duration, type };
  }

  public setDotCharaColor(
    tag: string,
    duration: number,
    r: number,
    g: number,
    b: number,
    a = 255
  ): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    if (duration <= 0.005) {
      obj.snap.color = [r, g, b, a];
      obj.spineUniforms.uTintColor.value.set(r / 255, g / 255, b / 255, a / 255);
      obj.colorTween = null;
    } else {
      obj.colorTween = {
        start: [...obj.snap.color],
        to: [r, g, b, a],
        elapsed: 0,
        duration,
      };
    }
  }

  public changeDotObjectMaterial(
    tag: string,
    matTypeRaw: number | string,
    value = 1.0,
    duration = 1.0
  ): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    let mode: 0 | 1 | 2 = 0;
    if (typeof matTypeRaw === 'number') {
      mode = matTypeRaw === 1 ? 1 : matTypeRaw === 2 ? 2 : 0;
    } else {
      const u = (matTypeRaw || 'NORMAL').trim().toUpperCase();
      // Binary enum includes `"HOLOGRAM"`, `"MOTIONBULR"` (client typo), `"MOTIONBLUR"`, `"DEFAULT"`
      mode = u.includes('HOLO') ? 1 : u.includes('BLUR') || u.includes('BULR') || u.includes('MOTION') ? 2 : 0;
    }
    obj.snap.materialMode = mode;
    obj.spineUniforms.uMaterialMode.value = mode;
    if (duration <= 0.005) {
      obj.snap.materialValue = value;
      obj.spineUniforms.uMaterialValue.value = value;
      obj.matTween = null;
    } else {
      obj.matTween = { start: obj.snap.materialValue, to: value, elapsed: 0, duration };
    }
  }

  /**
   * Implements `NovelCmdDotChangeObjectShaderLogic` (RVA 0x4E43250):
   * Updates shader uniforms (`_MainTexColor`, `_EmissionMapColor`, `_RampTexColor`, `_RuleValue`,
   * `_MainTex_ST`, `_Tex01_ST`, `_Tex04_ST`, `_Tex05_ST`) on 3D StageObjects, DotPrefabs, or DotAssets.
   */
  public changeDotObjectShader(tag: string, propName: string, values: number[]): void {
    if (!tag || !propName) return;
    const lowTag = tag.trim().toLowerCase();
    const targetMats: THREE.ShaderMaterial[] = [];

    for (const o of this.dotObjects.values()) {
      if (o.snap.tag.toLowerCase() === lowTag && o.propInstance) {
        targetMats.push(...o.propInstance.allMaterials);
      }
    }
    for (const pf of this.dotPrefabs.values()) {
      if (pf.snap.tag.toLowerCase() === lowTag && pf.instance) {
        targetMats.push(...pf.instance.allMaterials);
      }
    }
    for (const a of this.dotAssets.values()) {
      if (a.tag.toLowerCase() === lowTag) {
        targetMats.push(...a.instance.allMaterials);
      }
    }

    const p = propName.trim();
    const v0 = values[0] ?? 0;
    const v1 = values[1] ?? 0;
    const v2 = values[2] ?? 0;
    const v3 = values[3] ?? 1;

    for (const m of targetMats) {
      const u = m.uniforms;
      if (!u) continue;
      if (p === '_MainTexColor' || p === '_BaseColor' || p === '_Color') {
        if (u.uMainTexColor?.value?.set) u.uMainTexColor.value.set(v0, v1, v2, v3);
        if (u.uBaseColor?.value?.set) u.uBaseColor.value.set(v0, v1, v2, v3);
      } else if (p === '_EmissionMapColor' || p === '_EmissionColor') {
        if (u.uEmissionColor?.value?.set) u.uEmissionColor.value.set(v0, v1, v2, v3);
      } else if (p === '_RampTexColor') {
        if (u.uRampColor?.value?.set) u.uRampColor.value.set(v0, v1, v2, v3);
        if (u.uTex03Color?.value?.set) u.uTex03Color.value.set(v0, v1, v2, v3);
        m.userData.rampTexColor = [v0, v1, v2, v3];
      } else if (p === '_RuleValue') {
        if (u.uRuleValue) u.uRuleValue.value = v0;
      } else if (p === '_MainTex_ST') {
        if (u.uMainTexST?.value?.set) u.uMainTexST.value.set(v0, v1, v2, v3);
      } else if (p === '_Tex01_ST') {
        if (u.uTex01ST?.value?.set) u.uTex01ST.value.set(v0, v1, v2, v3);
        if (u.uRuleTexST?.value?.set) u.uRuleTexST.value.set(v0, v1, v2, v3);
      } else if (p === '_Tex04_ST') {
        if (u.uTex04ST?.value?.set) u.uTex04ST.value.set(v0, v1, v2, v3);
        if (u.uMaskTexST?.value?.set) u.uMaskTexST.value.set(v0, v1, v2, v3);
      } else if (p === '_Tex05_ST') {
        if (u.uTex05ST?.value?.set) u.uTex05ST.value.set(v0, v1, v2, v3);
        if (u.uEmissionTexST?.value?.set) u.uEmissionTexST.value.set(v0, v1, v2, v3);
      }
    }
  }

  public jumpDotObject(tag: string, height: number, duration = 0.5, count = 1, loop = false): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    obj.jumpTween = {
      height,
      elapsed: 0,
      duration: Math.max(0.05, duration),
      count: Math.max(1, count),
      loop,
    };
  }

  public stopDotObjectJump(tag: string): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    obj.jumpTween = null;
    obj.jumpOffsetY = 0;
  }

  public shakeDotObject(tag: string, ampX: number, ampY: number, duration = 0.4, count = 4, loop = false): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    obj.shakeTween = {
      ampX,
      ampY,
      elapsed: 0,
      duration: Math.max(0.05, duration),
      count: Math.max(1, count),
      loop,
    };
  }

  public stopDotObjectShake(tag: string): void {
    const obj = this.dotObjects.get(tag);
    if (!obj) return;
    obj.shakeTween = null;
    obj.shakeOffset = [0, 0];
  }

  // ==========================================================================
  // 4. DotPrefab 3D Effects & Projectiles (`dotprefab*`)
  // ==========================================================================

  public async loadDotPrefab(
    tag: string,
    path: string,
    sceneUrl: string,
    x = 0,
    y = 0,
    z = 0,
    targetTag = 'None',
    followType = 'None'
  ): Promise<void> {
    this.deleteDotPrefab(tag);
    const root = new THREE.Group();
    root.position.set(x, y, z);
    root.visible = false;
    this.fgUnityRoot.add(root);

    let inst: BuiltPrefabInstance | null = null;
    if (sceneUrl) {
      const bundle = await this.fetchSceneBundle(sceneUrl);
      if (bundle) {
        inst = this.buildPrefabInstance(bundle.doc, bundle.bin, sceneUrl, 7001);
        root.add(inst.root);
        await this.waitForInstanceTextures(inst, 2000);
      }
    }

    this.dotPrefabs.set(tag, {
      snap: {
        tag,
        path,
        sceneUrl,
        visible: false,
        position: [x, y, z],
        eulerDeg: [0, 0, 0],
        scale: [1, 1, 1],
        targetTag,
        followType,
      },
      instance: inst,
      root,
      moveTweens: { x: null, y: null, z: null },
      arcTween: null,
      rotTweens: { x: null, y: null, z: null },
      scaleTweens: { x: null, y: null, z: null },
      throwTween: null,
    });
  }

  public showDotPrefab(tag: string, visible = true): void {
    const pf = this.dotPrefabs.get(tag);
    if (!pf) return;
    pf.snap.visible = visible;
    pf.root.visible = visible;
    if (visible && pf.instance) {
      pf.instance.animTime = 0;
      this.evaluatePrefabAnimations(pf.instance, 0);
    }
  }

  public deleteDotPrefab(tag?: string): void {
    const targets = !tag || tag.toUpperCase() === 'ALL' ? Array.from(this.dotPrefabs.keys()) : [tag];
    for (const k of targets) {
      const pf = this.dotPrefabs.get(k);
      if (pf) {
        this.fgUnityRoot.remove(pf.root);
        if (pf.instance) {
          for (const p of pf.instance.particles) p.dispose();
        }
        this.dotPrefabs.delete(k);
      }
    }
  }

  public moveDotPrefab(tag: string, x: number, y: number, z: number, duration = 1.0, easingRaw?: string): void {
    const pf = this.dotPrefabs.get(tag);
    if (!pf) return;
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    pf.arcTween = null;
    pf.throwTween = null;
    pf.moveTweens.x = { start: pf.snap.position[0], param: x, elapsed: 0, duration, type };
    pf.moveTweens.y = { start: pf.snap.position[1], param: y, elapsed: 0, duration, type };
    pf.moveTweens.z = { start: pf.snap.position[2], param: z, elapsed: 0, duration, type };
  }

  public arcMoveDotPrefab(
    tag: string,
    endX: number,
    endY: number,
    endZ: number,
    arcTypeRaw: string,
    mid1: number,
    mid2: number,
    duration = 1.0,
    easingRaw?: string
  ): void {
    const pf = this.dotPrefabs.get(tag);
    if (!pf) return;
    const u = (arcTypeRaw || 'XY').trim().toUpperCase();
    const arcType: DotArcMoveType = u === 'YZ' ? 'YZ' : u === 'ZX' ? 'ZX' : 'XY';
    pf.moveTweens = { x: null, y: null, z: null };
    pf.throwTween = null;
    pf.arcTween = {
      start: [...pf.snap.position],
      end: [endX, endY, endZ],
      arcType,
      mid1,
      mid2,
      elapsed: 0,
      duration: Math.max(0.001, duration),
      type: parsePosMoveType(easingRaw, 'LINEARTARGET'),
    };
  }

  public moveThrowDotPrefab(
    tag: string,
    duration: number,
    endTargetOrScreen: string,
    endX: number,
    endY: number,
    endZ: number,
    launchX: number,
    launchY: number,
    launchZ: number,
    isLookAt: boolean,
    rotX = 0,
    rotY = 0,
    rotZ = 0
  ): void {
    const pf = this.dotPrefabs.get(tag);
    if (!pf) return;
    let dest: [number, number, number] = [endX, endY, endZ];
    if (endTargetOrScreen && endTargetOrScreen.toUpperCase() !== 'SCREEN') {
      const targetObj = this.dotObjects.get(endTargetOrScreen);
      if (targetObj) {
        dest = [
          targetObj.snap.position[0] + endX,
          targetObj.snap.position[1] + endY,
          targetObj.snap.position[2] + endZ,
        ];
      }
    }
    const owner = this.dotObjects.get(pf.snap.targetTag);
    const facingLeft = owner?.snap.direction === 'LEFT';
    const traj = computeMoveThrowTrajectory(
      pf.snap.position,
      dest,
      [launchX, launchY, launchZ],
      duration,
      facingLeft
    );
    pf.moveTweens = { x: null, y: null, z: null };
    pf.arcTween = null;
    pf.throwTween = {
      start: [...pf.snap.position],
      initialVel: traj.initialVelocity,
      gravity: traj.gravity,
      elapsed: 0,
      duration: Math.max(0.016, duration),
      isLookAt,
      baseRot: [rotX, rotY, rotZ],
      facingLeft,
    };
  }

  public rotateDotPrefab(
    tag: string,
    rx: number,
    ry: number,
    rz: number,
    duration = 1.0,
    easingRaw?: string
  ): void {
    const pf = this.dotPrefabs.get(tag);
    if (!pf) return;
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    pf.rotTweens.x = { start: pf.snap.eulerDeg[0], param: rx, elapsed: 0, duration, type };
    pf.rotTweens.y = { start: pf.snap.eulerDeg[1], param: ry, elapsed: 0, duration, type };
    pf.rotTweens.z = { start: pf.snap.eulerDeg[2], param: rz, elapsed: 0, duration, type };
  }

  public scaleDotPrefab(
    tag: string,
    sx: number,
    sy: number,
    sz: number,
    duration = 1.0,
    easingRaw?: string
  ): void {
    const pf = this.dotPrefabs.get(tag);
    if (!pf) return;
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    pf.scaleTweens.x = { start: pf.snap.scale[0], param: sx, elapsed: 0, duration, type };
    pf.scaleTweens.y = { start: pf.snap.scale[1], param: sy, elapsed: 0, duration, type };
    pf.scaleTweens.z = { start: pf.snap.scale[2], param: sz, elapsed: 0, duration, type };
  }

  // ==========================================================================
  // 5. 3D Character World-to-16:9 Balloon Projection (`DotNovelWorldUIBalloonComponent`)
  // ==========================================================================

  /**
   * Exact 1:1 implementation of `DotNovelWorldUIBalloonComponent::SetBalloonPositionByFollow` (RVA `0x4E69AD0`).
   * Maps the 3D actor root/foot `(wx, wy, wz)` (or `'SCREEN'` origin) onto `WorldUICanvas` (`Z = 0`, `scale = 0.01`),
   * adds `(offsetX, offsetY)` in WorldUI px + the exact 7-`TailType` `BackGround` Pivot offset, and projects
   * through the off-axis `WorldCanvasCamera` onto the `1920x1080` stage without artificial edge clamping!
   */
  public projectBalloonAnchor(
    followTargetTag: string,
    tailType: DotMessageTailType,
    offsetX = 0,
    offsetY = 0,
    balloonScale = 1.0
  ): {
    anchorXPercent: number;
    anchorYPercent: number;
    stageX: number;
    stageY: number;
    worldUiScale: number;
  } {
    const REF_W = 1920;
    const REF_H = 1080;
    const safeScale = Number.isFinite(balloonScale) && balloonScale > 0 ? balloonScale : 1.0;

    this.syncCameraMatrix();

    // SCREEN balloon (`DotNovelTextUIBalloon.prefab`) mounts directly on the 1920x1080 `UICanvas`
    const isScreen = !followTargetTag || followTargetTag.trim().toUpperCase() === 'SCREEN';
    if (isScreen) {
      const anchorXPercent = 0.5 + offsetX / REF_W;
      const anchorYPercent = 0.5 - offsetY / REF_H;
      return {
        anchorXPercent,
        anchorYPercent,
        stageX: anchorXPercent * REF_W,
        stageY: anchorYPercent * REF_H,
        worldUiScale: safeScale,
      };
    }

    // 1. Project speaker foot `(footX, footY, footZ)` through `MainCamera` (`this.camera`, which includes `zoom` & `lensY`)
    let followScaleY = 1.0;
    let footX = 0;
    let footY = 0;
    let footZ = 0;

    let obj = this.dotObjects.get(followTargetTag);
    if (!obj) {
      const low = followTargetTag.trim().toLowerCase();
      for (const cand of this.dotObjects.values()) {
        if (cand.snap.tag.trim().toLowerCase() === low) {
          obj = cand;
          break;
        }
      }
    }
    if (obj) {
      followScaleY = Math.abs(obj.snap.scale[1]) || 1.0;
      footX = obj.snap.position[0] + obj.shakeOffset[0];
      footY = obj.snap.position[1] + obj.shakeOffset[1] + obj.jumpOffsetY;
      footZ = -obj.snap.position[2];
    }

    const footNdc = new THREE.Vector3(footX, footY, footZ).project(this.camera);
    const footScreenX = footNdc.x * 0.5 + 0.5;
    const footScreenY = -footNdc.y * 0.5 + 0.5;

    // 2. Fixed-FOV `WorldCanvasCamera` span on WorldUICanvas (Z = 0, scale = 0.01):
    // `NovelDotCameraView._dotCamera` contains ONLY [MainCamera, EffectUnitCanvasCamera]; `WorldCanvasCamera`
    // translates with `TransformPos` (distance D from Z=0) while keeping fixed `fov = 26.268043518°`!
    const D = Math.max(0.5, this.camera.position.z);
    const spanHWui = 2.0 * D * Math.tan(THREE.MathUtils.degToRad(26.268043518) * 0.5) * 100.0;
    const spanWWui = spanHWui * this.aspect;

    // 3. Exact 7-TailType `BackGround` Pivot offset inside `DotNovelWorldUIBalloon.prefab` (in WorldUI px, +Y up)
    // s = followScale.y + cameraZoom - 1.0 (compensates actor head height growth when MainCamera zooms!)
    const s = followScaleY + this.camState.zoom - 1.0;
    const topAdjust = (s - 1.0) * 100.0;
    const noneAdjust = (s - 1.0) * 50.0;

    let bgPivotOffsetX = 0;
    let bgPivotOffsetY = 0;
    switch (tailType) {
      case 'TOP':
        bgPivotOffsetX = 0;
        bgPivotOffsetY = 102.5 + topAdjust;
        break;
      case 'LEFTTOP':
        bgPivotOffsetX = -8.0;
        bgPivotOffsetY = 102.5 + topAdjust;
        break;
      case 'RIGHTTOP':
        bgPivotOffsetX = 8.0;
        bgPivotOffsetY = 102.5 + topAdjust;
        break;
      case 'BOTTOM':
        bgPivotOffsetX = 0;
        bgPivotOffsetY = -13.5;
        break;
      case 'LEFTBOTTOM':
        bgPivotOffsetX = -8.0;
        bgPivotOffsetY = -13.5;
        break;
      case 'RIGHTBOTTOM':
        bgPivotOffsetX = 8.0;
        bgPivotOffsetY = -13.5;
        break;
      case 'NONE':
      default:
        bgPivotOffsetX = 0;
        bgPivotOffsetY = 52.5 + noneAdjust;
        break;
    }

    // 4. Offset from projected speaker foot in fixed-FOV `WorldCanvasCamera` screen space
    const deltaWuiX = offsetX + bgPivotOffsetX * safeScale;
    const deltaWuiY = offsetY + bgPivotOffsetY * safeScale;
    const anchorXPercent = footScreenX + deltaWuiX / spanWWui;
    const anchorYPercent = footScreenY - deltaWuiY / spanHWui;
    const stageX = anchorXPercent * REF_W;
    const stageY = anchorYPercent * REF_H;
    const worldUiScale = safeScale * (682.726 / spanHWui);

    return {
      anchorXPercent,
      anchorYPercent,
      stageX,
      stageY,
      worldUiScale,
    };
  }

  // ==========================================================================
  // 6. Frame Update, Animation Completion, Snapshot & <16ms Restore
  // ==========================================================================

  public isAnimating(): boolean {
    if (
      this.bgBlurTween ||
      this.bgColorTween ||
      this.camMoveX ||
      this.camMoveY ||
      this.camZoomTween ||
      this.camLensTween ||
      (this.camShake && !this.camShake.loop)
    ) {
      return true;
    }
    for (const o of this.dotObjects.values()) {
      if (
        o.fadeTween ||
        o.moveTweens.x ||
        o.moveTweens.y ||
        o.moveTweens.z ||
        o.arcTween ||
        (o.movePointActive && !o.movePointLoop) ||
        o.scaleTween ||
        o.rotTween ||
        o.colorTween ||
        o.matTween ||
        (o.jumpTween && !o.jumpTween.loop) ||
        (o.shakeTween && !o.shakeTween.loop)
      ) {
        return true;
      }
    }
    for (const pf of this.dotPrefabs.values()) {
      if (
        pf.moveTweens.x ||
        pf.moveTweens.y ||
        pf.moveTweens.z ||
        pf.arcTween ||
        pf.throwTween ||
        pf.rotTweens.x ||
        pf.rotTweens.y ||
        pf.rotTweens.z ||
        pf.scaleTweens.x ||
        pf.scaleTweens.y ||
        pf.scaleTweens.z
      ) {
        return true;
      }
    }
    return false;
  }

  private finishSingleObjectAnimations(o: RuntimeDotObject): void {
    if (o.fadeTween) {
      o.snap.alpha = o.fadeTween.to;
      if (o.snap.alpha <= 0) {
        o.snap.visible = false;
        o.root.visible = false;
      }
      o.fadeTween = null;
      this.applyObjectAlpha(o);
    }
    for (const [idx, axis] of [
      [0, 'x'],
      [1, 'y'],
      [2, 'z'],
    ] as const) {
      const tw = o.moveTweens[axis];
      if (tw) {
        o.snap.position[idx] = evalPosMoveScalar(tw.type, tw.start, tw.param, tw.duration, tw.duration).value;
        o.moveTweens[axis] = null;
      }
    }
    if (o.arcTween) {
      o.snap.position = [...o.arcTween.end];
      o.arcTween = null;
    }
    if (o.movePointActive && !o.movePointLoop && o.movePoints.length > 0) {
      o.snap.position = [...o.movePoints[o.movePoints.length - 1].target];
      o.movePointActive = false;
    }
    if (o.scaleTween) {
      o.snap.scale[0] = evalPosMoveScalar(
        o.scaleTween.sx.type,
        o.scaleTween.sx.start,
        o.scaleTween.sx.param,
        o.scaleTween.sx.duration,
        o.scaleTween.sx.duration
      ).value;
      o.snap.scale[1] = evalPosMoveScalar(
        o.scaleTween.sy.type,
        o.scaleTween.sy.start,
        o.scaleTween.sy.param,
        o.scaleTween.sy.duration,
        o.scaleTween.sy.duration
      ).value;
      o.scaleTween = null;
    }
    if (o.rotTween) {
      o.snap.rotateZ = evalPosMoveScalar(
        o.rotTween.type,
        o.rotTween.start,
        o.rotTween.param,
        o.rotTween.duration,
        o.rotTween.duration
      ).value;
      o.rotTween = null;
    }
    if (o.colorTween) {
      o.snap.color = [...o.colorTween.to];
      const [r, g, b, a] = o.snap.color;
      o.spineUniforms.uTintColor.value.set(r / 255, g / 255, b / 255, a / 255);
      o.colorTween = null;
    }
    if (o.matTween) {
      o.snap.materialValue = o.matTween.to;
      o.spineUniforms.uMaterialValue.value = o.matTween.to;
      o.matTween = null;
    }
    if (o.jumpTween && !o.jumpTween.loop) {
      o.jumpTween = null;
      o.jumpOffsetY = 0;
    }
    if (o.shakeTween && !o.shakeTween.loop) {
      o.shakeTween = null;
      o.shakeOffset = [0, 0];
    }
  }

  public finishAnimationsForTag(tag: string): void {
    if (!tag) return;
    const o = this.dotObjects.get(tag);
    if (o) this.finishSingleObjectAnimations(o);
    const pf = this.dotPrefabs.get(tag);
    if (pf) {
      for (const [idx, axis] of [
        [0, 'x'],
        [1, 'y'],
        [2, 'z'],
      ] as const) {
        const mtw = pf.moveTweens[axis];
        if (mtw) {
          pf.snap.position[idx] = evalPosMoveScalar(mtw.type, mtw.start, mtw.param, mtw.duration, mtw.duration).value;
          pf.moveTweens[axis] = null;
        }
        const rtw = pf.rotTweens[axis];
        if (rtw) {
          pf.snap.eulerDeg[idx] = evalPosMoveScalar(rtw.type, rtw.start, rtw.param, rtw.duration, rtw.duration).value;
          pf.rotTweens[axis] = null;
        }
        const stw = pf.scaleTweens[axis];
        if (stw) {
          pf.snap.scale[idx] = evalPosMoveScalar(stw.type, stw.start, stw.param, stw.duration, stw.duration).value;
          pf.scaleTweens[axis] = null;
        }
      }
      if (pf.arcTween) {
        pf.snap.position = [...pf.arcTween.end];
        pf.arcTween = null;
      }
      if (pf.throwTween) {
        const res = evalMoveThrowAtTime(
          pf.throwTween.start,
          pf.throwTween.initialVel,
          pf.throwTween.gravity,
          pf.throwTween.duration,
          pf.throwTween.isLookAt,
          pf.throwTween.baseRot,
          pf.throwTween.facingLeft
        );
        pf.snap.position = res.position;
        pf.snap.eulerDeg = res.eulerDeg;
        pf.throwTween = null;
      }
    }
  }

  public finishAnimations(): void {
    if (this.bgBlurTween) {
      this.bgBlur = this.bgBlurTween.to;
      this.bgBlurTween = null;
    }
    if (this.bgColorTween) {
      this.bgColorBytes = [...this.bgColorTween.to];
      const [r, g, b, a] = this.bgColorBytes;
      this.globalBgColorUniform.value.set(r / 255, g / 255, b / 255, a / 255);
      this.bgColorTween = null;
    }
    if (this.camMoveX) {
      this.camState.x = evalPosMoveScalar(
        this.camMoveX.type,
        this.camMoveX.start,
        this.camMoveX.param,
        this.camMoveX.duration,
        this.camMoveX.duration
      ).value;
      this.camMoveX = null;
    }
    if (this.camMoveY) {
      this.camState.y = evalPosMoveScalar(
        this.camMoveY.type,
        this.camMoveY.start,
        this.camMoveY.param,
        this.camMoveY.duration,
        this.camMoveY.duration
      ).value;
      this.camMoveY = null;
    }
    if (this.camZoomTween) {
      this.camState.zoom = evalPosMoveScalar(
        this.camZoomTween.type,
        this.camZoomTween.start,
        this.camZoomTween.param,
        this.camZoomTween.duration,
        this.camZoomTween.duration
      ).value;
      this.camZoomTween = null;
    }
    if (this.camLensTween) {
      this.camState.lensY = evalPosMoveScalar(
        this.camLensTween.type,
        this.camLensTween.start,
        this.camLensTween.param,
        this.camLensTween.duration,
        this.camLensTween.duration
      ).value;
      this.camLensTween = null;
    }
    if (this.camShake && !this.camShake.loop) {
      this.camShake = null;
      this.camShakeOffset = [0, 0, 0];
    }

    for (const o of this.dotObjects.values()) {
      if (o.fadeTween) {
        o.snap.alpha = o.fadeTween.to;
        if (o.snap.alpha <= 0) {
          o.snap.visible = false;
          o.root.visible = false;
        }
        o.fadeTween = null;
        this.applyObjectAlpha(o);
      }
      for (const [idx, axis] of [
        [0, 'x'],
        [1, 'y'],
        [2, 'z'],
      ] as const) {
        const tw = o.moveTweens[axis];
        if (tw) {
          o.snap.position[idx] = evalPosMoveScalar(tw.type, tw.start, tw.param, tw.duration, tw.duration).value;
          o.moveTweens[axis] = null;
        }
      }
      if (o.arcTween) {
        o.snap.position = [...o.arcTween.end];
        o.arcTween = null;
      }
      if (o.movePointActive && !o.movePointLoop && o.movePoints.length > 0) {
        o.snap.position = [...o.movePoints[o.movePoints.length - 1].target];
        o.movePointActive = false;
      }
      if (o.scaleTween) {
        o.snap.scale[0] = evalPosMoveScalar(
          o.scaleTween.sx.type,
          o.scaleTween.sx.start,
          o.scaleTween.sx.param,
          o.scaleTween.sx.duration,
          o.scaleTween.sx.duration
        ).value;
        o.snap.scale[1] = evalPosMoveScalar(
          o.scaleTween.sy.type,
          o.scaleTween.sy.start,
          o.scaleTween.sy.param,
          o.scaleTween.sy.duration,
          o.scaleTween.sy.duration
        ).value;
        o.scaleTween = null;
      }
      if (o.rotTween) {
        o.snap.rotateZ = evalPosMoveScalar(
          o.rotTween.type,
          o.rotTween.start,
          o.rotTween.param,
          o.rotTween.duration,
          o.rotTween.duration
        ).value;
        o.rotTween = null;
      }
      if (o.colorTween) {
        o.snap.color = [...o.colorTween.to];
        const [r, g, b, a] = o.snap.color;
        o.spineUniforms.uTintColor.value.set(r / 255, g / 255, b / 255, a / 255);
        o.colorTween = null;
      }
      if (o.matTween) {
        o.snap.materialValue = o.matTween.to;
        o.spineUniforms.uMaterialValue.value = o.matTween.to;
        o.matTween = null;
      }
      if (o.jumpTween && !o.jumpTween.loop) {
        o.jumpTween = null;
        o.jumpOffsetY = 0;
      }
      if (o.shakeTween && !o.shakeTween.loop) {
        o.shakeTween = null;
        o.shakeOffset = [0, 0];
      }
    }

    for (const pf of this.dotPrefabs.values()) {
      for (const [idx, axis] of [
        [0, 'x'],
        [1, 'y'],
        [2, 'z'],
      ] as const) {
        const mtw = pf.moveTweens[axis];
        if (mtw) {
          pf.snap.position[idx] = evalPosMoveScalar(mtw.type, mtw.start, mtw.param, mtw.duration, mtw.duration).value;
          pf.moveTweens[axis] = null;
        }
        const rtw = pf.rotTweens[axis];
        if (rtw) {
          pf.snap.eulerDeg[idx] = evalPosMoveScalar(rtw.type, rtw.start, rtw.param, rtw.duration, rtw.duration).value;
          pf.rotTweens[axis] = null;
        }
        const stw = pf.scaleTweens[axis];
        if (stw) {
          pf.snap.scale[idx] = evalPosMoveScalar(stw.type, stw.start, stw.param, stw.duration, stw.duration).value;
          pf.scaleTweens[axis] = null;
        }
      }
      if (pf.arcTween) {
        pf.snap.position = [...pf.arcTween.end];
        pf.arcTween = null;
      }
      if (pf.throwTween) {
        const res = evalMoveThrowAtTime(
          pf.throwTween.start,
          pf.throwTween.initialVel,
          pf.throwTween.gravity,
          pf.throwTween.duration,
          pf.throwTween.isLookAt,
          pf.throwTween.baseRot,
          pf.throwTween.facingLeft
        );
        pf.snap.position = res.position;
        pf.snap.eulerDeg = res.eulerDeg;
        pf.throwTween = null;
      }
    }
    this.syncCameraMatrix();
  }

  public update(dt: number): void {
    this.shaderClock += dt;

    // 1. Global BG blur & color tweens
    if (this.bgBlurTween) {
      this.bgBlurTween.elapsed += dt;
      const p = Math.min(1, this.bgBlurTween.elapsed / this.bgBlurTween.duration);
      this.bgBlur = this.bgBlurTween.start + (this.bgBlurTween.to - this.bgBlurTween.start) * p;
      if (p >= 1) this.bgBlurTween = null;
    }
    if (this.bgColorTween) {
      this.bgColorTween.elapsed += dt;
      const p = Math.min(1, this.bgColorTween.elapsed / this.bgColorTween.duration);
      for (let i = 0; i < 4; i++) {
        this.bgColorBytes[i] =
          this.bgColorTween.start[i] + (this.bgColorTween.to[i] - this.bgColorTween.start[i]) * p;
      }
      this.globalBgColorUniform.value.set(
        this.bgColorBytes[0] / 255,
        this.bgColorBytes[1] / 255,
        this.bgColorBytes[2] / 255,
        this.bgColorBytes[3] / 255
      );
      if (p >= 1) this.bgColorTween = null;
    }

    // 2. Active Stage room & DotAssets animations / particles
    for (const room of this.bgRooms.values()) {
      if (room.visible) {
        this.evaluatePrefabAnimations(room.instance, room.instance.animTime + dt);
      }
    }
    for (const asset of this.dotAssets.values()) {
      if (asset.visible) {
        this.evaluatePrefabAnimations(asset.instance, asset.instance.animTime + dt);
      }
    }

    // 3. DotObjects (Spine 4.1.23 characters + 3D props + SdEmo)
    for (const o of this.dotObjects.values()) {
      o.spineUniforms.uTime.value = this.shaderClock;

      if (o.fadeTween) {
        o.fadeTween.elapsed += dt;
        const p = Math.min(1, o.fadeTween.elapsed / o.fadeTween.duration);
        o.snap.alpha = o.fadeTween.start + (o.fadeTween.to - o.fadeTween.start) * p;
        this.applyObjectAlpha(o);
        if (p >= 1) {
          o.fadeTween = null;
          if (o.snap.alpha <= 0) {
            o.snap.visible = false;
            o.root.visible = false;
          }
        }
      }

      let moveJustEnded = false;
      for (const [idx, axis] of [
        [0, 'x'],
        [1, 'y'],
        [2, 'z'],
      ] as const) {
        const tw = o.moveTweens[axis];
        if (tw) {
          tw.elapsed += dt;
          const r = evalPosMoveScalar(tw.type, tw.start, tw.param, tw.elapsed, tw.duration);
          o.snap.position[idx] = r.value;
          if (r.done) {
            o.moveTweens[axis] = null;
            moveJustEnded = true;
          }
        }
      }
      if (o.arcTween) {
        o.arcTween.elapsed += dt;
        const p = Math.min(1, o.arcTween.elapsed / o.arcTween.duration);
        o.snap.position = calArcRoute3D(
          o.arcTween.start,
          o.arcTween.end,
          o.arcTween.arcType,
          o.arcTween.mid1,
          o.arcTween.mid2,
          p
        );
        if (p >= 1) {
          o.arcTween = null;
          moveJustEnded = true;
        }
      }
      if (
        o.movePointActive &&
        moveJustEnded &&
        !o.moveTweens.x &&
        !o.moveTweens.y &&
        !o.moveTweens.z &&
        !o.arcTween
      ) {
        o.movePointCursor++;
        if (o.movePointCursor >= o.movePoints.length) {
          if (o.movePointLoop) {
            o.movePointCursor = 0;
            this.launchCurrentMovePoint(o);
          } else {
            o.movePointActive = false;
          }
        } else {
          this.launchCurrentMovePoint(o);
        }
      }

      if (o.scaleTween) {
        o.scaleTween.sx.elapsed += dt;
        o.scaleTween.sy.elapsed += dt;
        const rx = evalPosMoveScalar(
          o.scaleTween.sx.type,
          o.scaleTween.sx.start,
          o.scaleTween.sx.param,
          o.scaleTween.sx.elapsed,
          o.scaleTween.sx.duration
        );
        const ry = evalPosMoveScalar(
          o.scaleTween.sy.type,
          o.scaleTween.sy.start,
          o.scaleTween.sy.param,
          o.scaleTween.sy.elapsed,
          o.scaleTween.sy.duration
        );
        o.snap.scale = [rx.value, ry.value];
        if (rx.done && ry.done) o.scaleTween = null;
      }

      if (o.rotTween) {
        o.rotTween.elapsed += dt;
        const rr = evalPosMoveScalar(
          o.rotTween.type,
          o.rotTween.start,
          o.rotTween.param,
          o.rotTween.elapsed,
          o.rotTween.duration
        );
        o.snap.rotateZ = rr.value;
        if (rr.done) o.rotTween = null;
      }

      if (o.colorTween) {
        o.colorTween.elapsed += dt;
        const p = Math.min(1, o.colorTween.elapsed / o.colorTween.duration);
        for (let i = 0; i < 4; i++) {
          o.snap.color[i] = o.colorTween.start[i] + (o.colorTween.to[i] - o.colorTween.start[i]) * p;
        }
        o.spineUniforms.uTintColor.value.set(
          o.snap.color[0] / 255,
          o.snap.color[1] / 255,
          o.snap.color[2] / 255,
          o.snap.color[3] / 255
        );
        if (p >= 1) o.colorTween = null;
      }

      if (o.matTween) {
        o.matTween.elapsed += dt;
        const p = Math.min(1, o.matTween.elapsed / o.matTween.duration);
        o.snap.materialValue = o.matTween.start + (o.matTween.to - o.matTween.start) * p;
        o.spineUniforms.uMaterialValue.value = o.snap.materialValue;
        if (p >= 1) o.matTween = null;
      }

      if (o.jumpTween) {
        o.jumpTween.elapsed += dt;
        const p = o.jumpTween.elapsed / o.jumpTween.duration;
        if (p >= 1 && !o.jumpTween.loop) {
          o.jumpTween = null;
          o.jumpOffsetY = 0;
        } else {
          o.jumpOffsetY = Math.abs(Math.sin((p % 1) * o.jumpTween.count * Math.PI)) * o.jumpTween.height;
        }
      }

      if (o.shakeTween) {
        o.shakeTween.elapsed += dt;
        const p = o.shakeTween.elapsed / o.shakeTween.duration;
        if (p >= 1 && !o.shakeTween.loop) {
          o.shakeTween = null;
          o.shakeOffset = [0, 0];
        } else {
          const lp = p % 1;
          const decay = o.shakeTween.loop ? 1 : 1 - lp;
          const ph = lp * o.shakeTween.count * Math.PI * 2;
          o.shakeOffset = [
            Math.sin(ph) * o.shakeTween.ampX * decay,
            Math.cos(ph * 1.2) * o.shakeTween.ampY * decay,
          ];
        }
      }

      o.root.position.set(
        o.snap.position[0] + o.shakeOffset[0],
        o.snap.position[1] + o.shakeOffset[1],
        o.snap.position[2]
      );
      o.visualGroup.position.set(
        o.centerOffset[0],
        o.centerOffset[1] + o.jumpOffsetY,
        o.centerOffset[2]
      );
      o.visualGroup.scale.set(o.snap.scale[0], o.snap.scale[1], 1);
      o.visualGroup.rotation.z = THREE.MathUtils.degToRad(o.snap.rotateZ);

      if (o.snap.visible) {
        if (o.spineMesh) o.spineMesh.update(dt);
        if (o.propInstance) this.evaluatePrefabAnimations(o.propInstance, o.propInstance.animTime + dt);
      }

      if (o.emoGroup && o.emoMeta) {
        o.emoElapsed += dt;
        this.evaluateObjectEmoFrame(o, o.emoElapsed);

        if (o.emoElapsed >= (o.emoMeta.duration || 1.25)) {
          o.root.remove(o.emoGroup);
          o.emoGroup = null;
          o.emoMeta = null;
          o.snap.activeEmo = null;
          o.snap.activeEmoUrl = null;
        }
      }
    }

    // 4. DotPrefabs (3D Effects, Follow Sockets, & MoveThrow Projectiles)
    for (const pf of this.dotPrefabs.values()) {
      for (const [idx, axis] of [
        [0, 'x'],
        [1, 'y'],
        [2, 'z'],
      ] as const) {
        const mtw = pf.moveTweens[axis];
        if (mtw) {
          mtw.elapsed += dt;
          const r = evalPosMoveScalar(mtw.type, mtw.start, mtw.param, mtw.elapsed, mtw.duration);
          pf.snap.position[idx] = r.value;
          if (r.done) pf.moveTweens[axis] = null;
        }
        const rtw = pf.rotTweens[axis];
        if (rtw) {
          rtw.elapsed += dt;
          const r = evalPosMoveScalar(rtw.type, rtw.start, rtw.param, rtw.elapsed, rtw.duration);
          pf.snap.eulerDeg[idx] = r.value;
          if (r.done) pf.rotTweens[axis] = null;
        }
        const stw = pf.scaleTweens[axis];
        if (stw) {
          stw.elapsed += dt;
          const r = evalPosMoveScalar(stw.type, stw.start, stw.param, stw.elapsed, stw.duration);
          pf.snap.scale[idx] = r.value;
          if (r.done) pf.scaleTweens[axis] = null;
        }
      }

      if (pf.arcTween) {
        pf.arcTween.elapsed += dt;
        const p = Math.min(1, pf.arcTween.elapsed / pf.arcTween.duration);
        pf.snap.position = calArcRoute3D(
          pf.arcTween.start,
          pf.arcTween.end,
          pf.arcTween.arcType,
          pf.arcTween.mid1,
          pf.arcTween.mid2,
          p
        );
        if (p >= 1) pf.arcTween = null;
      }

      if (pf.throwTween) {
        pf.throwTween.elapsed += dt;
        const clampedT = Math.min(pf.throwTween.duration, pf.throwTween.elapsed);
        const res = evalMoveThrowAtTime(
          pf.throwTween.start,
          pf.throwTween.initialVel,
          pf.throwTween.gravity,
          clampedT,
          pf.throwTween.isLookAt,
          pf.throwTween.baseRot,
          pf.throwTween.facingLeft
        );
        pf.snap.position = res.position;
        pf.snap.eulerDeg = res.eulerDeg;
        if (pf.throwTween.elapsed >= pf.throwTween.duration) {
          pf.throwTween = null;
        }
      }

      let baseX = 0;
      let baseY = 0;
      let baseZ = 0;
      if (pf.snap.targetTag && pf.snap.targetTag !== 'None' && !pf.throwTween) {
        const owner = this.dotObjects.get(pf.snap.targetTag);
        if (owner) {
          const sock = owner.sockets[pf.snap.followType] ?? [0, 0.35, 0];
          const dirSign = owner.snap.direction === 'LEFT' ? -1 : 1;
          baseX = owner.snap.position[0] + sock[0] * dirSign;
          baseY = owner.snap.position[1] + sock[1];
          baseZ = owner.snap.position[2] + sock[2];
        }
      }

      pf.root.position.set(
        baseX + pf.snap.position[0],
        baseY + pf.snap.position[1],
        baseZ + pf.snap.position[2]
      );
      pf.root.rotation.set(
        THREE.MathUtils.degToRad(pf.snap.eulerDeg[0]),
        THREE.MathUtils.degToRad(pf.snap.eulerDeg[1]),
        THREE.MathUtils.degToRad(pf.snap.eulerDeg[2])
      );
      pf.root.scale.set(pf.snap.scale[0], pf.snap.scale[1], pf.snap.scale[2]);

      if (pf.snap.visible && pf.instance) {
        this.evaluatePrefabAnimations(pf.instance, pf.instance.animTime + dt);
      }
    }

    // 5. Camera Tweens & Target Follow
    if (this.camMoveX) {
      this.camMoveX.elapsed += dt;
      const r = evalPosMoveScalar(
        this.camMoveX.type,
        this.camMoveX.start,
        this.camMoveX.param,
        this.camMoveX.elapsed,
        this.camMoveX.duration
      );
      this.camState.x = r.value;
      if (r.done) this.camMoveX = null;
    }
    if (this.camMoveY) {
      this.camMoveY.elapsed += dt;
      const r = evalPosMoveScalar(
        this.camMoveY.type,
        this.camMoveY.start,
        this.camMoveY.param,
        this.camMoveY.elapsed,
        this.camMoveY.duration
      );
      this.camState.y = r.value;
      if (r.done) this.camMoveY = null;
    }
    if (!this.camMoveX && this.camState.followTag) {
      const target = this.dotObjects.get(this.camState.followTag);
      if (target) {
        // Strict horizontal X-only follow (`NovelDotCameraView::SetPosByFollowTransform`)
        this.camState.x = target.snap.position[0] - this.camState.followOffset[0];
      }
    }

    if (this.camZoomTween) {
      this.camZoomTween.elapsed += dt;
      const r = evalPosMoveScalar(
        this.camZoomTween.type,
        this.camZoomTween.start,
        this.camZoomTween.param,
        this.camZoomTween.elapsed,
        this.camZoomTween.duration
      );
      this.camState.zoom = Math.max(0.05, r.value);
      if (r.done) this.camZoomTween = null;
    }
    if (this.camLensTween) {
      this.camLensTween.elapsed += dt;
      const r = evalPosMoveScalar(
        this.camLensTween.type,
        this.camLensTween.start,
        this.camLensTween.param,
        this.camLensTween.elapsed,
        this.camLensTween.duration
      );
      this.camState.lensY = r.value;
      if (r.done) this.camLensTween = null;
    }
    if (this.camShake) {
      this.camShake.elapsed += dt;
      const p = this.camShake.elapsed / this.camShake.duration;
      if (p >= 1 && !this.camShake.loop) {
        this.camShake = null;
        this.camShakeOffset = [0, 0, 0];
      } else {
        const lp = p % 1;
        const decay = this.camShake.attenuation ? 1 - lp : 1;
        const ph = lp * this.camShake.count * Math.PI * 2;
        this.camShakeOffset = [
          Math.sin(ph) * this.camShake.ampX * decay,
          Math.cos(ph * 1.25) * this.camShake.ampY * decay,
          Math.sin(ph * 0.8) * this.camShake.ampZ * decay,
        ];
      }
    }

    this.syncCameraMatrix();
    this.render();
  }

  public render(): void {
    const active = this.hasActiveContent();
    this.canvas.style.visibility = active ? 'visible' : 'hidden';
    if (!this.renderer) return;
    this.renderer.setRenderTarget(null);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear(true, true, true);

    if (!active) return;

    if (this.bgBlur > 0.02 && this.blurPass && (this.bgRooms.size > 0 || this.dotAssets.size > 0)) {
      this.blurPass.renderBlurredBackground(this.renderer, this.bgScene, this.camera, this.bgBlur);
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.clearDepth();
      this.renderer.render(this.fgScene, this.camera);
    } else {
      // Render background rooms and foreground Spine actors in shared depth buffer!
      // Note: Foreground silhouette `<StageId>_RoomClose` in bgScene sits at Z_unity = -6.0 (Z_three = +6.0),
      // while Spine characters in fgScene sit at Z_unity = 0 (Z_three = 0), so sharing the hardware
      // Z-buffer gives automatic foreground occlusion!
      this.renderer.render(this.bgScene, this.camera);
      this.renderer.render(this.fgScene, this.camera);
    }
  }

  public renderForCapture(): HTMLCanvasElement {
    this.render();
    return this.canvas;
  }

  public snapshot(): DotStageSnapshot {
    return {
      activeBgTag: this.activeBgTag,
      loadedBgs: Array.from(this.bgRooms.values()).map((r) => ({
        tag: r.tag,
        stageId: r.stageId,
        url: r.url,
        visible: r.visible,
        slotId: r.slotId,
      })),
      loadedAssets: Array.from(this.dotAssets.values()).map((a) => ({
        tag: a.tag,
        assetName: a.assetName,
        url: a.url,
        visible: a.visible,
        stateId: a.stateId,
        pos: [...a.pos],
      })),
      bgColor: [...this.bgColorBytes],
      bgBlur: this.bgBlur,
      defaultObjectColor: [...this.defaultObjectColor],
      camera: {
        ...this.camState,
        followOffset: [...this.camState.followOffset],
      },
      objects: Array.from(this.dotObjects.values()).map((o) => ({
        ...o.snap,
        position: [...o.snap.position],
        scale: [...o.snap.scale],
        color: [...o.snap.color],
      })),
      prefabs: Array.from(this.dotPrefabs.values()).map((pf) => ({
        ...pf.snap,
        position: [...pf.snap.position],
        eulerDeg: [...pf.snap.eulerDeg],
        scale: [...pf.snap.scale],
      })),
    };
  }

  /**
   * Incremental `<16ms` state diff restoration: keeps already-loaded Three.js room meshes
   * and Spine 4.1 `SkeletonMesh` instances in memory without recreating WebGL resources!
   */
  public async restore(snap: DotStageSnapshot): Promise<void> {
    this.finishAnimations();
    this.camShake = null;
    this.camShakeOffset = [0, 0, 0];

    // 1. Diff BGs & Multi-Slot Layout
    const targetBgs = new Set(snap.loadedBgs.map((b) => b.tag));
    for (const k of Array.from(this.bgRooms.keys())) {
      if (!targetBgs.has(k)) this.deleteDotBg(k);
    }
    this.shownBgSlots.clear();
    let fallbackSlotCounter = 0;
    for (const b of snap.loadedBgs) {
      await this.loadDotBg(b.tag, b.stageId, b.url);
      const r = this.bgRooms.get(b.tag);
      if (r) {
        r.visible = b.visible;
        r.instance.root.visible = b.visible;
        if (b.visible) {
          const slot = b.slotId !== undefined && b.slotId !== null ? b.slotId : fallbackSlotCounter++;
          r.slotId = slot;
          this.shownBgSlots.set(slot, r.tag);
        } else {
          r.slotId = null;
        }
      }
    }
    this.activeBgTag = snap.activeBgTag;
    this.updateDotBgSlotPositions();

    // 2. Diff DotAssets
    const targetAssets = new Set(snap.loadedAssets.map((a) => a.tag));
    for (const k of Array.from(this.dotAssets.keys())) {
      if (!targetAssets.has(k)) this.deleteDotAsset(k);
    }
    for (const a of snap.loadedAssets) {
      await this.loadDotAsset(a.tag, a.assetName, a.url);
      if (a.visible) this.showDotAsset(a.tag, a.pos[0], a.pos[1], a.pos[2]);
      this.changeDotAssetState(a.tag, a.stateId);
    }

    // 3. BG color & blur
    this.setDotBgColor(snap.bgColor[0], snap.bgColor[1], snap.bgColor[2], snap.bgColor[3], 0);
    this.setDotBgBlur(snap.bgBlur, 0);
    this.defaultObjectColor = [...snap.defaultObjectColor];

    // 4. Camera
    this.camState = {
      ...snap.camera,
      followOffset: [...snap.camera.followOffset],
    };

    // 5. Diff DotObjects (Spine & Props)
    const targetObjs = new Set(snap.objects.map((o) => o.tag));
    for (const k of Array.from(this.dotObjects.keys())) {
      if (!targetObjs.has(k)) this.deleteDotObject(k);
    }
    for (const os of snap.objects) {
      await this.loadDotObject(os.tag, os.objectType, os.assetId, os.talkerIconId, os.metaOrSceneUrl);
      const cur = this.dotObjects.get(os.tag);
      if (!cur) continue;
      cur.snap = {
        ...os,
        position: [...os.position],
        scale: [...os.scale],
        color: [...os.color],
      };
      cur.root.visible = os.visible;
      this.setObjectDirection(os.tag, os.direction);
      this.setObjectShadow(os.tag, os.shadowVisible);
      this.setDotCharaColor(os.tag, 0, os.color[0], os.color[1], os.color[2], os.color[3]);
      cur.spineUniforms.uMaterialMode.value = os.materialMode;
      cur.spineUniforms.uMaterialValue.value = os.materialValue;
      this.applyObjectAlpha(cur);
      this.playObjectMotion(os.tag, os.motion, os.motionLoop ? 0 : 1, os.motionSpeed);
      await this.setObjectEmotion(os.tag, os.activeEmo, os.activeEmoUrl);
    }

    // 6. Diff DotPrefabs
    const targetPfs = new Set(snap.prefabs.map((p) => p.tag));
    for (const k of Array.from(this.dotPrefabs.keys())) {
      if (!targetPfs.has(k)) this.deleteDotPrefab(k);
    }
    for (const ps of snap.prefabs) {
      await this.loadDotPrefab(
        ps.tag,
        ps.path,
        ps.sceneUrl,
        ps.position[0],
        ps.position[1],
        ps.position[2],
        ps.targetTag,
        ps.followType
      );
      this.showDotPrefab(ps.tag, ps.visible);
      const cur = this.dotPrefabs.get(ps.tag);
      if (cur) {
        cur.snap.eulerDeg = [...ps.eulerDeg];
        cur.snap.scale = [...ps.scale];
      }
    }

    this.syncCameraMatrix();
    this.render();
  }

  public reset(): void {
    this.deleteDotBg();
    this.deleteDotAsset();
    this.deleteDotObject();
    this.deleteDotPrefab();
    this.setDotBgBlur(0, 0);
    this.setDotBgColor(255, 255, 255, 255, 0);
    this.defaultObjectColor = [0, 0, 0, 255];
    this.initCamera(0, 0, 1);
    this.stopCameraShake();
    this.render();
  }

  public dispose(): void {
    this.reset();
    for (const tex of this.texCache.values()) {
      tex.dispose();
    }
    this.texCache.clear();
    this.texPendingPromises.clear();
    this.blurPass?.dispose();
    this.renderer?.dispose();
    this.renderer = null;
  }
}
