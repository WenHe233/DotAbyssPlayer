import type {
  AnimatorConditionDesc,
  AnimatorLayerDesc,
  AnimatorStateDesc,
  AnimatorTransitionDesc,
  CubismCoreModelLike,
  CubismWebGLRendererLike,
  Live2DCanvasInfoMeta,
  Live2DMetaJson,
  Live2DSeEventMeta,
  PixiApplicationLike,
  PixiLive2DExtra,
} from './live2dTypes';
import type {
  PixiContainerInstance,
  PixiFilterInstance,
  PixiLive2DModelInstance,
} from '../types/globals';
import { STAGE_LOGICAL_HEIGHT, type Camera2DState } from './Bg2DLayer';

/**
 * Pure GPU Zero-Copy `sortingOrder`-Layered & Deformed-Polygon-Clipped Live2D Mosaic Filter (PixiJS v6).
 *
 * Replicates Unity `Live2DMosaicMaterialSetter`:
 * - Pass 1 (`bgContainer`, with `PIXELATE_FRAG_GLSL`): draws all Live2D drawables with
 *   `renderOrder <= maxActiveMosaicRank` (hiding the `Mosaic_*` white placeholder polygons) and
 *   quantizes pixels strictly inside the deformed `Mosaic_*` triangle mesh mask (`uMaskSampler`)
 *   to an `80 x 45` screen grid (`min(Screen.width / 80, Screen.height / 45)`).
 * - Pass 2 (`fgOverlay`, ABOVE `bgContainer` with NO filter): draws all foreground Live2D drawables
 *   with `renderOrder > maxActiveMosaicRank` (hands, fingers, hair, foreground thighs) razor-sharp
 *   on top of the mosaic!
 */
const PIXELATE_FRAG_GLSL = `
precision highp float;
varying vec2 vTextureCoord;
uniform sampler2D uSampler;
uniform sampler2D uMaskSampler;
uniform vec4 inputSize;
uniform vec4 outputFrame;
uniform vec2 uScreenSize;
uniform float uEnabled;
uniform float uBlockSize;

void main(void) {
  if (uEnabled < 0.5) {
    gl_FragColor = texture2D(uSampler, vTextureCoord);
    return;
  }
  vec2 screenPx = vTextureCoord * inputSize.xy + outputFrame.xy;
  vec2 maskUv = clamp(screenPx / max(uScreenSize, vec2(1.0)), vec2(0.0), vec2(1.0));
  float maskVal = texture2D(uMaskSampler, maskUv).r;
  if (maskVal < 0.25) {
    gl_FragColor = texture2D(uSampler, vTextureCoord);
    return;
  }
  float bs = max(2.0, uBlockSize);
  vec2 qScreen = (floor(screenPx / bs) + 0.5) * bs;
  vec2 qUv = (qScreen - outputFrame.xy) * inputSize.zw;
  gl_FragColor = texture2D(uSampler, clamp(qUv, vec2(0.001), vec2(0.999)));
}
`;

interface Motion3Curve {
  Target: string;
  Id: string;
  Segments: number[];
}

interface Motion3Json {
  Meta?: { Duration?: number; Loop?: boolean };
  Curves?: Motion3Curve[];
}

export interface ParsedLive2DClip {
  name: string;
  duration: number;
  loop: boolean;
  paramCurves: Map<string, number[]>;
  partCurves: Map<string, number[]>;
  seEvents: Live2DSeEventMeta[];
}

interface RuntimeLayerTransition {
  toState: AnimatorStateDesc;
  toClip: ParsedLive2DClip | null;
  toTime: number;
  elapsed: number;
  duration: number;
}

interface RuntimeMecanimLayer {
  index: number;
  name: string;
  weight: number;
  blendingMode: 'Override' | 'Additive';
  defaultStateName: string;
  statesByLower: Map<string, AnimatorStateDesc>;
  anyStateTransitions: AnimatorTransitionDesc[];
  ownedTriggers: Set<string>;
  isRandomLayer: boolean;
  randomFloatTarget: number;
  currentState: AnimatorStateDesc | null;
  currentClip: ParsedLive2DClip | null;
  currentTime: number;
  transition: RuntimeLayerTransition | null;
}

export interface Live2DSnapshot {
  modelUrl: string | null;
  visible: boolean;
  alpha: number;
  x: number;
  y: number;
  scale: number;
  mosaicEnabled: boolean;
  lipSyncMulti: boolean;
  activeMotions: Array<{ group: string; motionName: string; elapsed?: number }>;
}

export type Live2DSeTriggerCallback = (cue: string, volume: number, url: string | null) => void;

/**
 * Exact `Novel.unity` `Live2dCamera` & `MosaicCamera` visible height ratio (`NovelLive2DObject::Initialize` RVA `0x4E86FC0`):
 * Camera sits at `z = -903.0` with perspective `fieldOfView = 67.97233581542969°`, rendering onto full-screen 16:9 `Live2DImage`,
 * while model root has `localScale = (PixelsPerUnit, PixelsPerUnit, 0) = (1696, 1696, 0)`.
 * At `z = 0`, `visibleWorldH = 2 * 903.0 * tan(67.97233581542969° * π / 360) = 1217.5439` Cubism units (`0.71789145 * ppu`).
 */
export const LIVE2D_CAMERA_VISIBLE_H_RATIO =
  (2 * 903.0 * Math.tan((67.97233581542969 * Math.PI) / 360.0)) / 1696.0;

const DISCRETE_BINARY_FORM_RE =
  /^(?:ParamBrowForm\d+|ParMouthEyeForm\w*|ParamMouthEyeForm\w*|ParamEyeForm\d+|ParamMouthForm\d+)$/i;

export function isDiscreteFormSwitchParam(paramId: string): boolean {
  return DISCRETE_BINARY_FORM_RE.test(paramId);
}

function stripMotionExt(raw: string): string {
  return raw
    .trim()
    .replace(/\.motion3\.json$/i, '')
    .replace(/\.fade(?:\.asset)?$/i, '')
    .replace(/\.anim$/i, '');
}

/**
 * Solves `B_x(s) = targetTime` for `s in [0, 1]` on a cubic Bézier time axis `(x0, cx1, cx2, x1)`.
 * Fast-paths restricted Beziers (`cx1 = x0 + dt/3, cx2 = x0 + 2*dt/3`) in O(1), and uses
 * 6 Newton/bisection iterations for unrestricted curves.
 */
function solveBezierParamS(x0: number, cx1: number, cx2: number, x1: number, targetTime: number): number {
  const dt = x1 - x0;
  if (dt <= 1e-7) return 1;
  const linearS = Math.max(0, Math.min(1, (targetTime - x0) / dt));
  if (
    Math.abs(cx1 - (x0 + dt / 3)) <= 1e-4 * Math.max(1, dt) &&
    Math.abs(cx2 - (x0 + (2 * dt) / 3)) <= 1e-4 * Math.max(1, dt)
  ) {
    return linearS;
  }
  let lo = 0;
  let hi = 1;
  let s = linearS;
  for (let iter = 0; iter < 6; iter++) {
    const u = 1 - s;
    const bx = u * u * u * x0 + 3 * u * u * s * cx1 + 3 * u * s * s * cx2 + s * s * s * x1;
    const err = bx - targetTime;
    if (Math.abs(err) <= 1e-6) break;
    if (err < 0) lo = s;
    else hi = s;
    const dbx = 3 * u * u * (cx1 - x0) + 6 * u * s * (cx2 - cx1) + 3 * s * s * (x1 - cx2);
    if (dbx > 1e-6) {
      const next = s - err / dbx;
      s = next > lo && next < hi ? next : 0.5 * (lo + hi);
    } else {
      s = 0.5 * (lo + hi);
    }
  }
  return Math.max(0, Math.min(1, s));
}

/** Evaluates Cubism 4 `.motion3.json` curve segments (Linear=0, Bezier=1, Stepped=2, InverseStepped=3) */
export function evaluateCubismMotionSegments(segments: number[], time: number): number | null {
  if (!segments || segments.length < 2) return null;
  let i = 0;
  let x0 = segments[i++];
  let y0 = segments[i++];
  if (time <= x0) return y0;

  while (i < segments.length) {
    const segType = segments[i++];
    if (segType === 0) {
      const x1 = segments[i++];
      const y1 = segments[i++];
      if (time <= x1) {
        const t = x1 > x0 ? (time - x0) / (x1 - x0) : 1;
        return y0 + (y1 - y0) * t;
      }
      x0 = x1;
      y0 = y1;
    } else if (segType === 1) {
      const cx1 = segments[i++];
      const cy1 = segments[i++];
      const cx2 = segments[i++];
      const cy2 = segments[i++];
      const x1 = segments[i++];
      const y1 = segments[i++];
      if (time <= x1) {
        const s = solveBezierParamS(x0, cx1, cx2, x1, time);
        const u = 1 - s;
        return u * u * u * y0 + 3 * u * u * s * cy1 + 3 * u * s * s * cy2 + s * s * s * y1;
      }
      x0 = x1;
      y0 = y1;
    } else if (segType === 2) {
      // Stepped: holds y0 strictly until time >= x1 (zero intermediate fractional values!)
      const x1 = segments[i++];
      const y1 = segments[i++];
      if (time < x1) return y0;
      x0 = x1;
      y0 = y1;
    } else if (segType === 3) {
      // InverseStepped: jumps immediately to y1 for x0 < time <= x1
      const x1 = segments[i++];
      const y1 = segments[i++];
      if (time <= x1) return y1;
      x0 = x1;
      y0 = y1;
    } else {
      break;
    }
  }
  return y0;
}

function classifyFallbackLayerName(motionName: string): {
  layerName: string;
  weight: number;
  fadeDur: number;
  isReset: boolean;
} {
  const low = stripMotionExt(motionName).toLowerCase();
  const isReset = low.endsWith('reset') || low === 'stay' || low === 'restempty';
  if (low.startsWith('scene')) return { layerName: 'Scene', weight: 1.0, fadeDur: 0.6, isReset: false };
  if (low.startsWith('headrandom') || /^head0\d$/i.test(low)) {
    return { layerName: 'HeadRandom', weight: 0.5, fadeDur: 0.35, isReset };
  }
  if (low.startsWith('bodyrandom') || /^body0\d$/i.test(low)) {
    return { layerName: 'BodyRandom', weight: 0.5, fadeDur: 0.35, isReset };
  }
  if (low.startsWith('faceangle')) return { layerName: 'FaceAngle', weight: 0.9, fadeDur: 0.5, isReset };
  if (low.startsWith('bodyangle')) return { layerName: 'BodyAngle', weight: 0.8, fadeDur: 0.5, isReset };
  if (low.startsWith('faceemotion')) return { layerName: 'FaceEmotion', weight: 0.95, fadeDur: 0.75, isReset };
  if (low.startsWith('eyeopen')) return { layerName: 'EyeOpen', weight: 1.0, fadeDur: 0.4, isReset };
  if (low.startsWith('eyeemotion')) return { layerName: 'EyeEmotion', weight: 1.0, fadeDur: 0.45, isReset };
  if (low.startsWith('blush') || low.startsWith('cheek')) {
    return { layerName: 'Blush', weight: 1.0, fadeDur: 0.85, isReset };
  }
  if (low.startsWith('eyebrow') || low.startsWith('brow')) {
    return { layerName: 'EyebrowEmotion', weight: 1.0, fadeDur: 0.5, isReset };
  }
  if (low.startsWith('mouthemotion') || low.startsWith('mouth')) {
    return { layerName: 'MouthEmotion', weight: 1.0, fadeDur: 0.4, isReset };
  }
  return { layerName: 'ExEmotion', weight: 1.0, fadeDur: 0.4, isReset };
}

const FALLBACK_LAYER_ORDER = [
  'Scene',
  'HeadRandom',
  'BodyRandom',
  'FaceAngle',
  'BodyAngle',
  'FaceEmotion',
  'EyeOpen',
  'EyeEmotion',
  'Blush',
  'EyebrowEmotion',
  'MouthEmotion',
  'ExEmotion',
];

export class Live2DLayer {
  public readonly canvas: HTMLCanvasElement;
  private app: PixiApplicationLike | null = null;
  private bgContainer: PixiContainerInstance | null = null;
  private fgOverlay: PixiContainerInstance | null = null;
  private model: (PixiLive2DModelInstance & PixiLive2DExtra) | null = null;
  private pixelateFilter: PixiFilterInstance | null = null;

  private maskCanvas: HTMLCanvasElement | null = null;
  private maskCtx: CanvasRenderingContext2D | null = null;
  private maskPixiTexture: { baseTexture?: { update?: () => void }; destroy?: (destroyBase?: boolean) => void } | null = null;

  private currentModelUrl: string | null = null;
  private visible = false;
  private alpha = 1;
  private posX = 0;
  private posY = 0;
  private userScale = 1;
  private baseFitScale = 1;
  private canvasInfo: Live2DCanvasInfoMeta = {
    pixelsPerUnit: 1696,
    originX: 1088,
    originY: 848,
    canvasWidth: 2176,
    canvasHeight: 1696,
  };

  // Mosaic pass state
  private mosaicEnabled = true;
  private mosaicDrawableIndices: number[] = [];
  private mosaicIndexSet = new Set<number>();
  private mosaicActiveThisFrame = false;
  private maxActiveMosaicRank = -1;
  private currentDrawPass: 'bg' | 'fg' = 'bg';

  // Lip-sync & voice state (`lipSyncMulti` MUST default to `false` per NovelLive2DLipSync!)
  private lipSyncMulti = false;
  private activeLipSuffix = '';
  private smoothedLip = 0;
  private voiceRemainingSec: number | null = null;
  private voiceIsPlaying = false;

  // EyeBlink (`CubismAutoEyeBlinkInput`: Mean=7.0, MaxDev=2.0, Timescale=6.0, Multiply)
  private blinkTimer = 0;
  private nextBlinkInterval = 6.5;
  private blinkPhaseElapsed = -1; // < 0 means eyes open (1.0)
  private rngSeed = 0x51f3a9d7;

  // Mecanim 10-12 Layer Animator & clips
  private meta: Live2DMetaJson | null = null;
  private clipsByLower = new Map<string, ParsedLive2DClip>();
  private layers: RuntimeMecanimLayer[] = [];
  private triggers = new Set<string>();
  private intParams = new Map<string, number>();
  private floatParams = new Map<string, number>();
  private boolParams = new Map<string, boolean>();

  // Base `.moc3` defaults & working evaluation tables
  private defaultParamValues = new Map<string, number>();
  private paramBounds = new Map<string, { min: number; max: number }>();
  private defaultPartOpacities = new Map<string, number>();
  private workingParams = new Map<string, number>();
  private workingParts = new Map<string, number>();
  private poseStateOpacities = new Map<string, number>();

  // Motion-synced `EffectObject/<cue>` rising-edge SE callback (`adult_se.acb`)
  private onSeTrigger: Live2DSeTriggerCallback | null = null;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'stage-layer stage-live2d-layer';
    this.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:22;';
  }

  private nextRand01(): number {
    let x = this.rngSeed >>> 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngSeed = x >>> 0;
    return (this.rngSeed >>> 0) / 4294967295;
  }

  public setSeTriggerCallback(cb: Live2DSeTriggerCallback | null): void {
    this.onSeTrigger = cb;
  }

  public onSeEvent(cb: Live2DSeTriggerCallback | null): void {
    this.onSeTrigger = cb;
  }

  public setVoicePlaybackProgress(remainingSec: number | null, isPlaying = true): void {
    this.voiceRemainingSec = remainingSec;
    this.voiceIsPlaying = Boolean(isPlaying && (remainingSec === null || remainingSec > 0));
  }

  private ensureMaskTexture(screenW: number, screenH: number): void {
    if (typeof document === 'undefined') return;
    const mw = Math.max(64, Math.round(screenW * 0.5));
    const mh = Math.max(36, Math.round(screenH * 0.5));
    if (!this.maskCanvas) {
      this.maskCanvas = document.createElement('canvas');
      this.maskCanvas.width = mw;
      this.maskCanvas.height = mh;
      this.maskCtx = this.maskCanvas.getContext('2d');
      const pixiAny = (typeof window !== 'undefined' ? window.PIXI : undefined) as unknown as {
        Texture?: { from?: (src: HTMLCanvasElement) => Live2DLayer['maskPixiTexture'] };
      };
      if (pixiAny?.Texture?.from) {
        this.maskPixiTexture = pixiAny.Texture.from(this.maskCanvas);
      }
    } else if (this.maskCanvas.width !== mw || this.maskCanvas.height !== mh) {
      this.maskCanvas.width = mw;
      this.maskCanvas.height = mh;
    }
    if (this.pixelateFilter) {
      this.pixelateFilter.uniforms.uScreenSize = [Math.max(1, screenW), Math.max(1, screenH)];
      if (this.maskPixiTexture) {
        this.pixelateFilter.uniforms.uMaskSampler = this.maskPixiTexture;
      }
    }
  }

  private ensurePixi(width: number, height: number): boolean {
    if (this.app) return true;
    if (typeof window === 'undefined' || !window.PIXI?.Application) return false;

    try {
      window.PIXI.utils?.skipHello?.();
      const w = Math.max(1, width);
      const h = Math.max(1, height);
      const pixiApp = new window.PIXI.Application({
        view: this.canvas,
        width: w,
        height: h,
        backgroundAlpha: 0,
        antialias: true,
        preserveDrawingBuffer: false,
        autoStart: false,
      });
      pixiApp.ticker.stop();

      const PixiCtor = window.PIXI as unknown as {
        Container: new () => PixiContainerInstance & { _render?: (r: unknown) => void };
      };
      const bg = new PixiCtor.Container();
      const fg = new PixiCtor.Container();
      fg._render = (pixiRenderer: unknown) => {
        if (!this.mosaicActiveThisFrame || !this.model || !this.visible) return;
        this.currentDrawPass = 'fg';
        try {
          this.model._render?.(pixiRenderer);
        } finally {
          this.currentDrawPass = 'bg';
        }
      };

      this.ensureMaskTexture(w, h);
      if (window.PIXI.Filter) {
        this.pixelateFilter = new window.PIXI.Filter(null, PIXELATE_FRAG_GLSL, {
          uEnabled: 0.0,
          uBlockSize: Math.max(2.0, Math.min(w / 80.0, h / 45.0)),
          uScreenSize: [w, h],
          uMaskSampler: this.maskPixiTexture,
        });
        bg.filters = [this.pixelateFilter];
        if (window.PIXI.Rectangle) {
          bg.filterArea = new window.PIXI.Rectangle(0, 0, w, h);
        }
      }

      pixiApp.stage.addChild(bg as unknown as PixiLive2DModelInstance);
      pixiApp.stage.addChild(fg as unknown as PixiLive2DModelInstance);
      this.bgContainer = bg;
      this.fgOverlay = fg;
      this.app = pixiApp as unknown as PixiApplicationLike;
      return true;
    } catch {
      this.app = null;
      return false;
    }
  }

  private lastResizeW = 0;
  private lastResizeH = 0;
  private lastCamera: Camera2DState = {
    x: 0,
    y: 0,
    zoom: 1,
    rotateDeg: 0,
    shakeOffsetX: 0,
    shakeOffsetY: 0,
  };

  public resize(pixelWidth: number, pixelHeight: number): void {
    const w = Math.max(1, Math.round(pixelWidth));
    const h = Math.max(1, Math.round(pixelHeight));
    if (w === this.lastResizeW && h === this.lastResizeH) return;
    this.lastResizeW = w;
    this.lastResizeH = h;
    if (this.app) {
      this.app.renderer.resize(w, h);
      if (this.bgContainer?.filterArea) {
        this.bgContainer.filterArea.width = w;
        this.bgContainer.filterArea.height = h;
      }
      this.ensureMaskTexture(w, h);
      this.computeBaseFit();
      if (this.model && this.visible) {
        this.update(0, this.lastCamera, 0);
      }
    } else if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  public async loadModel(model3Url: string): Promise<void> {
    if (!model3Url) return;
    if (this.currentModelUrl === model3Url && this.model) return;

    this.unloadModel();
    this.currentModelUrl = model3Url;
    this.lipSyncMulti = false;
    this.activeLipSuffix = '';
    this.smoothedLip = 0;

    const hasPixi =
      this.ensurePixi(this.canvas.width || 1920, this.canvas.height || 1080) &&
      Boolean(window.PIXI?.live2d?.Live2DModel);

    try {
      const baseDir = model3Url.slice(0, model3Url.lastIndexOf('/') + 1);
      const [metaResp, modelJsonResp] = await Promise.all([
        fetch(`${baseDir}live2d_meta.json`).catch(() => null),
        fetch(model3Url).catch(() => null),
      ]);

      if (this.currentModelUrl !== model3Url) return;

      const metaJson =
        metaResp && metaResp.ok ? ((await metaResp.json()) as Live2DMetaJson) : null;
      const modelJson =
        modelJsonResp && modelJsonResp.ok
          ? ((await modelJsonResp.json()) as {
              FileReferences?: { Motions?: Record<string, Array<{ File?: string; Name?: string }>> };
            })
          : null;

      this.meta = metaJson;
      if (metaJson?.canvasInfo) {
        this.canvasInfo = { ...metaJson.canvasInfo };
      }

      await this.loadClipsAndBuildAnimator(metaJson, modelJson, baseDir);
      if (this.currentModelUrl !== model3Url) return;

      if (!hasPixi) return;

      const loaded = (await window.PIXI!.live2d!.Live2DModel.from(model3Url, {
        autoInteract: false,
        autoUpdate: false,
      })) as PixiLive2DModelInstance & PixiLive2DExtra;

      if (this.currentModelUrl !== model3Url) {
        loaded.destroy();
        return;
      }

      // Disable ALL internal pixi-live2d-display CubismBreath / EyeBlink / Focus jitter!
      if (loaded.internalModel) {
        loaded.internalModel.breath = null;
        loaded.internalModel.eyeBlink = null;
        if (loaded.internalModel.focusController) {
          loaded.internalModel.focusController.x = 0;
          loaded.internalModel.focusController.y = 0;
        }
      }
      loaded.deltaTime = 0;
      loaded.visible = this.visible;
      this.model = loaded;
      (this.bgContainer ?? this.app!.stage).addChild(loaded);

      this.captureCoreDefaults(loaded);
      this.discoverAndPatchMosaicRenderer(loaded);
      this.computeBaseFit();
      this.resetBlinkSchedule();
      this.evaluateAndApplyToCore(0, 0, false);
    } catch {
      // Headless or missing WebGL context fallback
    }
  }

  private parseClipData(
    rawName: string,
    data: Motion3Json | null,
    explicitDuration?: number,
    explicitLoop?: boolean,
    seEvents?: Live2DSeEventMeta[]
  ): ParsedLive2DClip {
    const cleanName = stripMotionExt(rawName);
    const paramCurves = new Map<string, number[]>();
    const partCurves = new Map<string, number[]>();
    for (const c of data?.Curves ?? []) {
      if (!c?.Id || !Array.isArray(c.Segments) || c.Segments.length < 2) continue;
      if (c.Target === 'PartOpacity' || c.Target === 'Part') {
        partCurves.set(c.Id, c.Segments);
      } else if (!c.Target || c.Target === 'Parameter') {
        paramCurves.set(c.Id, c.Segments);
      }
    }
    const dur = Math.max(0.016, Number(explicitDuration ?? data?.Meta?.Duration ?? 1.0));
    const loop = Boolean(
      explicitLoop ?? data?.Meta?.Loop ?? cleanName.toLowerCase().endsWith('_loop')
    );
    const sortedSe = [...(seEvents ?? [])].sort((a, b) => a.time - b.time);
    return {
      name: cleanName,
      duration: dur,
      loop,
      paramCurves,
      partCurves,
      seEvents: sortedSe,
    };
  }

  private async loadClipsAndBuildAnimator(
    meta: Live2DMetaJson | null,
    modelJson: {
      FileReferences?: { Motions?: Record<string, Array<{ File?: string; Name?: string }>> };
    } | null,
    baseDir: string
  ): Promise<void> {
    this.clipsByLower.clear();
    const pendingFetches: Promise<void>[] = [];
    const seenUrls = new Map<string, Promise<Motion3Json | null>>();

    const fetchMotionJson = (url: string): Promise<Motion3Json | null> => {
      let p = seenUrls.get(url);
      if (!p) {
        p = fetch(url)
          .then((r) => (r.ok ? (r.json() as Promise<Motion3Json>) : null))
          .catch(() => null);
        seenUrls.set(url, p);
      }
      return p;
    };

    if (meta?.clips) {
      for (const [clipKey, clipMeta] of Object.entries(meta.clips)) {
        const cleanName = stripMotionExt(clipMeta.name || clipKey);
        const rel = clipMeta.url || clipMeta.file || '';
        if (!rel) continue;
        const fullUrl = rel.startsWith('/') || rel.startsWith('http') ? rel : `${baseDir}${rel}`;
        pendingFetches.push(
          fetchMotionJson(fullUrl).then((m3) => {
            const parsed = this.parseClipData(
              cleanName,
              m3,
              clipMeta.duration,
              clipMeta.loop,
              clipMeta.seEvents
            );
            this.clipsByLower.set(cleanName.toLowerCase(), parsed);
            this.clipsByLower.set(stripMotionExt(clipKey).toLowerCase(), parsed);
          })
        );
      }
    }

    const motionsObj = modelJson?.FileReferences?.Motions ?? {};
    for (const list of Object.values(motionsObj)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item?.File) continue;
        const fileStem = stripMotionExt(item.Name || item.File.split('/').pop() || item.File);
        if (this.clipsByLower.has(fileStem.toLowerCase())) continue;
        const fullUrl =
          item.File.startsWith('/') || item.File.startsWith('http')
            ? item.File
            : `${baseDir}${item.File}`;
        pendingFetches.push(
          fetchMotionJson(fullUrl).then((m3) => {
            if (!this.clipsByLower.has(fileStem.toLowerCase())) {
              this.clipsByLower.set(fileStem.toLowerCase(), this.parseClipData(fileStem, m3));
            }
          })
        );
      }
    }

    await Promise.all(pendingFetches);
    this.buildAnimatorLayers(meta);
  }

  /**
   * Initializes the 10-12 Layer Unity Mecanim state machine from `live2d_meta.json.animator.layers`
   * (or synthesizes an equivalent multi-layer controller when running against legacy/mock assets).
   */
  public buildAnimatorLayers(meta: Live2DMetaJson | null): void {
    this.layers = [];
    this.triggers.clear();
    this.intParams.clear();
    this.floatParams.clear();
    this.boolParams.clear();

    if (meta?.defaultParameters) {
      for (const [k, v] of Object.entries(meta.defaultParameters)) {
        if (Number.isFinite(v)) this.defaultParamValues.set(k, v);
      }
    }
    if (meta?.defaultPartOpacities) {
      for (const [k, v] of Object.entries(meta.defaultPartOpacities)) {
        if (Number.isFinite(v)) this.defaultPartOpacities.set(k, v);
      }
    }

    let layerDescs: AnimatorLayerDesc[] | undefined = meta?.animator?.layers;
    if (!layerDescs || layerDescs.length === 0) {
      layerDescs = this.synthesizeFallbackAnimatorLayers();
    }

    layerDescs.forEach((lDesc, idx) => {
      const statesMap = new Map<string, AnimatorStateDesc>();
      for (const st of lDesc.states || []) {
        statesMap.set(stripMotionExt(st.name).toLowerCase(), st);
      }
      const defKey = stripMotionExt(lDesc.defaultState || '').toLowerCase();
      const initialState =
        statesMap.get(defKey) ||
        (lDesc.states && lDesc.states.length > 0 ? lDesc.states[0] : null);
      const initialClip = initialState?.clip
        ? this.clipsByLower.get(stripMotionExt(initialState.clip).toLowerCase()) ?? null
        : null;

      const ownedTriggers = new Set<string>();
      for (const tr of lDesc.anyStateTransitions ?? []) {
        for (const c of tr.conditions ?? []) {
          const pKey = c.parameter.trim().toLowerCase();
          if (pKey) ownedTriggers.add(pKey);
        }
      }
      for (const st of lDesc.states ?? []) {
        for (const tr of st.transitions ?? []) {
          for (const c of tr.conditions ?? []) {
            const pKey = c.parameter.trim().toLowerCase();
            if (pKey) ownedTriggers.add(pKey);
          }
        }
      }

      const rtLayer: RuntimeMecanimLayer = {
        index: idx,
        name: lDesc.name,
        // Unity Base Layer (index 0) ALWAYS has effective weight 1.0 even if serialized m_DefaultWeight == 0!
        weight: idx === 0 ? 1.0 : Math.max(0, Math.min(1, lDesc.defaultWeight ?? 1.0)),
        blendingMode:
          String(lDesc.blendingMode || 'Override').toLowerCase() === 'additive'
            ? 'Additive'
            : 'Override',
        defaultStateName: initialState?.name ?? '',
        statesByLower: statesMap,
        anyStateTransitions: lDesc.anyStateTransitions ?? [],
        ownedTriggers,
        isRandomLayer: /random/i.test(lDesc.name),
        randomFloatTarget: 0,
        currentState: initialState,
        currentClip: initialClip,
        currentTime: 0,
        transition: null,
      };
      this.layers.push(rtLayer);
      if (rtLayer.isRandomLayer) {
        this.rollRandomLayerParams(rtLayer, true);
      }
      this.handleRandomBlendStateEntry(rtLayer);
    });
  }

  private synthesizeFallbackAnimatorLayers(): AnimatorLayerDesc[] {
    const grouped = new Map<string, { weight: number; clips: ParsedLive2DClip[] }>();
    for (const clip of new Set(this.clipsByLower.values())) {
      const cls = classifyFallbackLayerName(clip.name);
      const bucket = grouped.get(cls.layerName) ?? { weight: cls.weight, clips: [] };
      bucket.clips.push(clip);
      grouped.set(cls.layerName, bucket);
    }
    if (!grouped.has('Scene')) {
      grouped.set('Scene', { weight: 1.0, clips: [] });
    }

    const out: AnimatorLayerDesc[] = [];
    for (const layerName of FALLBACK_LAYER_ORDER) {
      const bucket = grouped.get(layerName);
      if (!bucket && layerName !== 'Scene') continue;
      const clips = bucket?.clips ?? [];
      const states: AnimatorStateDesc[] = [];
      const anyTrans: AnimatorTransitionDesc[] = [];

      if (layerName === 'Scene') {
        const defaultLoop =
          clips.find((c) => c.name.toLowerCase() === 'scene01_loop') ||
          clips.find((c) => c.loop) ||
          clips[0];
        for (const c of clips) {
          const low = c.name.toLowerCase();
          const transitions: AnimatorTransitionDesc[] = [];
          if (!c.loop && !low.endsWith('_loop')) {
            const loopPeer = this.clipsByLower.get(`${low}_loop`);
            if (loopPeer) {
              transitions.push({
                destination: loopPeer.name,
                duration: Math.min(0.55, c.duration * 0.25),
                hasExitTime: true,
                exitTime: 0.9,
                hasFixedDuration: true,
                conditions: [],
              });
            }
          }
          states.push({ name: c.name, clip: c.name, speed: 1.0, loop: c.loop, transitions });
          anyTrans.push({
            destination: c.name,
            duration: 0.6,
            hasExitTime: false,
            hasFixedDuration: true,
            conditions: [{ mode: 'If', parameter: c.name }],
          });
        }
        if (states.length === 0) {
          states.push({ name: 'Stay', clip: null, transitions: [] });
        }
        out.push({
          index: out.length,
          name: 'Scene',
          defaultWeight: 1.0,
          blendingMode: 'Override',
          defaultState: defaultLoop?.name ?? states[0].name,
          states,
          anyStateTransitions: anyTrans,
        });
      } else {
        const cls = classifyFallbackLayerName(`${layerName}00`);
        const resetName = `${layerName}Reset`;
        states.push({ name: 'Stay', clip: null, transitions: [] });
        states.push({ name: resetName, clip: null, transitions: [] });
        anyTrans.push({
          destination: resetName,
          duration: cls.fadeDur,
          hasExitTime: false,
          hasFixedDuration: true,
          conditions: [{ mode: 'If', parameter: resetName }],
        });

        for (const c of clips) {
          const transitions: AnimatorTransitionDesc[] = [];
          if (layerName === 'FaceEmotion' && !c.loop) {
            transitions.push({
              destination: resetName,
              duration: 0.8,
              hasExitTime: true,
              exitTime: 0.72,
              hasFixedDuration: true,
              conditions: [],
            });
          }
          states.push({ name: c.name, clip: c.name, speed: 1.0, loop: c.loop, transitions });
          anyTrans.push({
            destination: c.name,
            duration: cls.fadeDur,
            hasExitTime: false,
            hasFixedDuration: true,
            conditions: [{ mode: 'If', parameter: c.name }],
          });
        }

        const isAdditiveFallback =
          layerName === 'FaceAngle' ||
          layerName === 'BodyAngle' ||
          layerName === 'HeadRandom' ||
          layerName === 'BodyRandom';
        out.push({
          index: out.length,
          name: layerName,
          defaultWeight: bucket?.weight ?? cls.weight,
          blendingMode: isAdditiveFallback ? 'Additive' : 'Override',
          defaultState: 'Stay',
          states,
          anyStateTransitions: anyTrans,
        });
      }
    }
    return out;
  }

  private captureCoreDefaults(model: PixiLive2DModelInstance & PixiLive2DExtra): void {
    const core = model.internalModel?.coreModel;
    if (!core) return;

    const rawModel = core.getModel?.() ?? core._model;
    const pCount = core.getParameterCount?.() ?? rawModel?.parameters?.count ?? 0;
    const pIds = core.getParameterIds?.() ?? rawModel?.parameters?.ids ?? [];
    for (let i = 0; i < pCount; i++) {
      const id = pIds[i];
      if (!id) continue;
      const defVal =
        this.meta?.defaultParameters?.[id] ??
        core.getParameterDefaultValue?.(i) ??
        rawModel?.parameters?.defaultValues?.[i] ??
        core.getParameterValueByIndex?.(i) ??
        0;
      const minVal =
        core.getParameterMinimumValue?.(i) ?? rawModel?.parameters?.minimumValues?.[i] ?? -100;
      const maxVal =
        core.getParameterMaximumValue?.(i) ?? rawModel?.parameters?.maximumValues?.[i] ?? 100;
      this.defaultParamValues.set(id, defVal);
      this.paramBounds.set(id, { min: minVal, max: maxVal });
    }

    const partCount = core.getPartCount?.() ?? rawModel?.parts?.count ?? 0;
    const partIds = rawModel?.parts?.ids ?? [];
    for (let i = 0; i < partCount; i++) {
      const pid = partIds[i];
      if (!pid) continue;
      const defOp =
        this.meta?.defaultPartOpacities?.[pid] ??
        core.getPartOpacityByIndex?.(i) ??
        rawModel?.parts?.opacities?.[i] ??
        1;
      this.defaultPartOpacities.set(pid, defOp);
    }

    const ci = rawModel?.canvasinfo;
    if (ci && !this.meta?.canvasInfo && ci.CanvasHeight > 0) {
      this.canvasInfo = {
        pixelsPerUnit: ci.PixelsPerUnit || ci.CanvasHeight,
        originX: ci.CanvasOriginX ?? ci.CanvasWidth * 0.5,
        originY: ci.CanvasOriginY ?? ci.CanvasHeight * 0.5,
        canvasWidth: ci.CanvasWidth,
        canvasHeight: ci.CanvasHeight,
      };
    }
  }

  private discoverAndPatchMosaicRenderer(model: PixiLive2DModelInstance & PixiLive2DExtra): void {
    this.mosaicDrawableIndices = [];
    this.mosaicIndexSet.clear();
    const internal = model.internalModel;
    const core = internal?.coreModel;
    const ids =
      internal?.getDrawableIDs?.() ||
      core?.getDrawableIds?.() ||
      core?._model?.drawables?.ids ||
      [];

    // Map Prefab `CubismRenderer._opacity` from `live2d_meta.json` (`mosaicRenderers`):
    // e.g. `l2d_10310100112` has `MosaicInsted_01` with `_opacity = 0.0` (inactive fallback mesh)
    // even though `.moc3` drawable opacity is `1.0`!
    const metaMosaicOpacity = new Map<string, number>();
    if (this.meta?.mosaicRenderers && this.meta.mosaicRenderers.length > 0) {
      for (const mr of this.meta.mosaicRenderers) {
        if (!mr?.id) continue;
        const op = mr.opacity ?? 1.0;
        metaMosaicOpacity.set(mr.id, op);
        metaMosaicOpacity.set(mr.id.toLowerCase(), op);
      }
    }

    const candidates: Array<{ index: number; isInsted: boolean; prefabOpacity: number }> = [];
    ids.forEach((id, index) => {
      const s = String(id);
      const low = s.toLowerCase();
      if (s.startsWith('Mosaic_') || s.startsWith('MosaicInsted_') || low.startsWith('mosaic')) {
        // Always keep ALL `Mosaic_*` and `MosaicInsted_*` in `mosaicIndexSet` so regular draw passes
        // never render their white placeholder sprites!
        this.mosaicIndexSet.add(index);
        const isInsted = low.startsWith('mosaicinsted');
        const prefabOpacity =
          metaMosaicOpacity.size > 0
            ? (metaMosaicOpacity.get(s) ?? metaMosaicOpacity.get(low) ?? 0.0)
            : 1.0;
        candidates.push({ index, isInsted, prefabOpacity });
      }
    });

    const hasActivePrimaryMosaic = candidates.some((c) => !c.isInsted && c.prefabOpacity > 0.01);
    for (const c of candidates) {
      if (c.prefabOpacity <= 0.01) continue;
      if (hasActivePrimaryMosaic && c.isInsted) continue;
      this.mosaicDrawableIndices.push(c.index);
    }

    const cubismRenderer: CubismWebGLRendererLike | undefined = internal?.renderer;
    if (cubismRenderer && !cubismRenderer.__mosaicDoDrawPatched) {
      cubismRenderer.__mosaicDoDrawPatched = true;
      cubismRenderer.doDrawModel = () => {
        cubismRenderer.preDraw();
        const m = cubismRenderer.getModel();
        if (cubismRenderer._clippingManager != null) {
          cubismRenderer._clippingManager.setupClippingContext(m, cubismRenderer);
        }
        const count = m.getDrawableCount?.() ?? 0;
        const renderOrders = m.getDrawableRenderOrders?.();
        if (!renderOrders) return;
        for (let i = 0; i < count; ++i) {
          const ord = renderOrders[i];
          cubismRenderer._sortedDrawableIndexList[ord] = i;
        }
        const splitActive = this.mosaicActiveThisFrame && this.maxActiveMosaicRank >= 0;
        const pass = this.currentDrawPass;
        const clipList =
          cubismRenderer._clippingManager != null
            ? cubismRenderer._clippingManager.getClippingContextListForDraw()
            : null;

        for (let ord = 0; ord < count; ++ord) {
          if (splitActive) {
            if (pass === 'bg' && ord > this.maxActiveMosaicRank) continue;
            if (pass === 'fg' && ord <= this.maxActiveMosaicRank) continue;
          }
          const dIdx = cubismRenderer._sortedDrawableIndexList[ord];
          // Always suppress the white placeholder texture on Mosaic_* / MosaicInsted_* drawables!
          if (this.mosaicIndexSet.has(dIdx)) continue;
          if (!m.getDrawableDynamicFlagIsVisible?.(dIdx)) continue;

          cubismRenderer.setClippingContextBufferForDraw(clipList ? clipList[dIdx] : null);
          cubismRenderer.setIsCulling(Boolean(m.getDrawableCulling?.(dIdx)));
          cubismRenderer.drawMesh(
            m.getDrawableTextureIndices!(dIdx),
            m.getDrawableVertexIndexCount!(dIdx),
            m.getDrawableVertexCount!(dIdx),
            m.getDrawableVertexIndices!(dIdx),
            m.getDrawableVertices!(dIdx),
            m.getDrawableVertexUvs!(dIdx),
            m.getDrawableOpacity!(dIdx),
            m.getDrawableBlendMode!(dIdx),
            Boolean(m.getDrawableInvertedMaskBit?.(dIdx))
          );
        }
      };
    }
  }

  /**
   * Aligns `.moc3` `CanvasInfo` 1:1 with `Novel.unity` `Live2dCamera` (`z = -903.0, fov = 67.97233581542969°`):
   * visible vertical height at `z = 0` is `ppu * LIVE2D_CAMERA_VISIBLE_H_RATIO = 1217.5439` Cubism units
   * (leaving `±239` top/bottom bleed for camera shake & motions while filling full 16:9 width with zero side black bars).
   */
  private computeBaseFit(): void {
    if (!this.app) return;
    const w = this.app.renderer.width || 1920;
    const h = this.app.renderer.height || 1080;
    const internal = this.model?.internalModel;
    const ppu =
      this.meta?.canvasInfo?.pixelsPerUnit ||
      internal?.pixelsPerUnit ||
      this.meta?.canvasInfo?.canvasHeight ||
      internal?.originalHeight ||
      this.canvasInfo.pixelsPerUnit ||
      1696;
    const origW =
      internal?.originalWidth ||
      this.meta?.canvasInfo?.canvasWidth ||
      this.canvasInfo.canvasWidth ||
      2176;
    const visibleUnitsH = ppu * LIVE2D_CAMERA_VISIBLE_H_RATIO;
    this.baseFitScale = Math.max(h / Math.max(1, visibleUnitsH), w / Math.max(1, origW));
  }

  private resetBlinkSchedule(): void {
    const mean = this.meta?.eyeBlink?.mean ?? 7.0;
    const dev = this.meta?.eyeBlink?.maxDeviation ?? 2.0;
    this.blinkTimer = 0;
    this.blinkPhaseElapsed = -1;
    this.nextBlinkInterval = Math.max(1.5, mean + (this.nextRand01() * 2 - 1) * dev);
  }

  public show(): void {
    this.visible = true;
    if (this.model) {
      this.model.visible = true;
    }
  }

  public hide(): void {
    this.visible = false;
    if (this.model) this.model.visible = false;
  }

  public setMosaicEnabled(enabled: boolean): void {
    this.mosaicEnabled = enabled;
    if (!enabled && this.pixelateFilter) {
      this.pixelateFilter.uniforms.uEnabled = 0.0;
      this.pixelateFilter.enabled = false;
    }
  }

  public isMosaicEnabled(): boolean {
    return this.mosaicEnabled;
  }

  public setLipSyncMode(multi: boolean): void {
    this.lipSyncMulti = multi;
  }

  public isLipSyncMulti(): boolean {
    return this.lipSyncMulti;
  }

  public setActiveVoiceCue(voiceId: string | null): void {
    if (!voiceId || voiceId.trim().toUpperCase() === 'NONE') {
      this.activeLipSuffix = '';
      this.voiceIsPlaying = false;
      this.voiceRemainingSec = null;
      return;
    }
    const clean = voiceId.trim().replace(/\.[a-z0-9]+$/i, '');
    const m = /(_[a-z0-9]+)$/i.exec(clean);
    this.activeLipSuffix = m ? m[1] : '';
    this.voiceIsPlaying = true;
  }

  public setOpacity(alpha: number): void {
    this.alpha = Math.max(0, Math.min(1, alpha));
  }

  public setTransform(x: number, y: number, scale?: number): void {
    this.posX = x;
    this.posY = y;
    if (scale !== undefined && Number.isFinite(scale)) {
      this.userScale = Math.max(0.05, scale);
    }
  }

  /**
   * Replicates `NovelLive2DAnimator::Playing(tag)` (RVA `0x4E84340`):
   * Sets `Trigger(motionName)` while clearing stale unconsumed triggers ONLY on the same target layer
   * (preserving latched triggers on other layers during in-flight `m_InterruptionSource = 0` transitions!).
   */
  public playMotion(motionName: string, _arg2?: string): number {
    if (!motionName) return 0;
    const clean = stripMotionExt(motionName);
    const low = clean.toLowerCase();

    // 1. Locate all layers owning `low` across anyStateTransitions and state transitions
    const matchedLayers: RuntimeMecanimLayer[] = [];
    let matchedTriggerDur = -1;

    for (const layer of this.layers) {
      let layerMatches = false;
      const allLayerTransitions: AnimatorTransitionDesc[] = [...layer.anyStateTransitions];
      for (const st of layer.statesByLower.values()) {
        if (st.transitions) allLayerTransitions.push(...st.transitions);
      }
      for (const tr of allLayerTransitions) {
        if (
          tr.conditions &&
          tr.conditions.some((c) => c.parameter.trim().toLowerCase() === low)
        ) {
          layerMatches = true;
          const destState = layer.statesByLower.get(stripMotionExt(tr.destination).toLowerCase());
          const destClip = destState?.clip
            ? this.clipsByLower.get(stripMotionExt(destState.clip).toLowerCase())
            : null;
          matchedTriggerDur = Math.max(matchedTriggerDur, destClip?.duration ?? tr.duration ?? 0.4);
        }
      }
      if (layerMatches) {
        matchedLayers.push(layer);
      }
    }

    if (matchedLayers.length > 0) {
      const matchedSet = new Set(matchedLayers);
      // Clear stale unconsumed triggers belonging ONLY to the target layer(s), never touching other layers!
      for (const targetLayer of matchedLayers) {
        for (const oldTrig of targetLayer.ownedTriggers) {
          const sharedWithOtherLayer = this.layers.some(
            (other) => !matchedSet.has(other) && other.ownedTriggers.has(oldTrig)
          );
          if (!sharedWithOtherLayer) {
            this.triggers.delete(oldTrig);
          }
        }
      }
      this.triggers.add(low);
      this.stepAnimatorStateMachine(0, false);
      return matchedTriggerDur;
    }

    // 2. Direct state/clip lookup fallback (e.g. `scene02_loop` or `*Reset` without explicit trigger condition)
    for (const layer of this.layers) {
      const targetState = layer.statesByLower.get(low);
      if (targetState) {
        for (const oldTrig of layer.ownedTriggers) {
          this.triggers.delete(oldTrig);
        }
        const cls = classifyFallbackLayerName(clean);
        this.startLayerTransition(layer, targetState, cls.fadeDur, 0);
        const clip = targetState.clip
          ? this.clipsByLower.get(stripMotionExt(targetState.clip).toLowerCase())
          : null;
        return clip?.duration ?? cls.fadeDur;
      }
    }

    const directClip = this.clipsByLower.get(low);
    if (directClip) {
      const cls = classifyFallbackLayerName(clean);
      let layer = this.layers.find((l) => l.name.toLowerCase() === cls.layerName.toLowerCase());
      if (!layer && this.layers.length > 0) layer = this.layers[0];
      if (layer) {
        for (const oldTrig of layer.ownedTriggers) {
          this.triggers.delete(oldTrig);
        }
        const adhocState: AnimatorStateDesc = {
          name: directClip.name,
          clip: directClip.name,
          speed: 1.0,
          loop: directClip.loop,
          transitions: [],
        };
        layer.statesByLower.set(low, adhocState);
        this.startLayerTransition(layer, adhocState, cls.fadeDur, 0);
        return directClip.duration;
      }
    }

    return 0;
  }

  private rollRandomLayerParams(layer: RuntimeMecanimLayer, snapFloat = false): number {
    const st = layer.currentState;
    const isHead = layer.name.toLowerCase().includes('head') || layer.name.toLowerCase().includes('face');
    const range = Math.max(
      1,
      isHead
        ? (this.meta?.randomRanges?.faceRandomRange ?? (st?.blendClips?.length || 3))
        : (this.meta?.randomRanges?.bodyRandomRange ?? (st?.blendClips?.length || 3))
    );
    const rolled = Math.floor(this.nextRand01() * range);
    layer.randomFloatTarget = rolled;
    const keys = new Set<string>([
      layer.name.toLowerCase(),
      isHead ? 'headrandom' : 'bodyrandom',
      isHead ? 'facerandom' : 'bodyrandom',
    ]);
    if (st?.blendParameter) {
      keys.add(st.blendParameter.trim().toLowerCase());
    }
    for (const stCand of layer.statesByLower.values()) {
      if (stCand.blendParameter) keys.add(stCand.blendParameter.trim().toLowerCase());
      for (const tr of stCand.transitions ?? []) {
        for (const c of tr.conditions ?? []) {
          const m = String(c.mode ?? '');
          if (m === 'Equals' || m === '6' || m === 'NotEqual' || m === '7' || m === 'Greater' || m === 'Less') {
            keys.add(c.parameter.trim().toLowerCase());
          }
        }
      }
    }
    for (const k of keys) {
      this.intParams.set(k, rolled);
      if (snapFloat || !this.floatParams.has(k)) {
        this.floatParams.set(k, rolled);
      }
    }
    return rolled;
  }

  private handleRandomBlendStateEntry(layer: RuntimeMecanimLayer): void {
    const st = layer.currentState;
    if (!st) return;
    const isBlend = Boolean(st.isRandomBlend || st.name.toLowerCase() === 'blend');
    if (!isBlend && !layer.isRandomLayer) return;

    const rolled = this.rollRandomLayerParams(layer, false);
    if (!isBlend) return;

    // If this `Blend` dispatcher state has no outgoing `Equals` transitions and no multi-node BlendTree
    // thresholds, transition directly to the rolled child clip state if one exists on the layer.
    const hasOutgoingTransitions = Boolean(st.transitions && st.transitions.length > 0);
    if (!hasOutgoingTransitions && !st.blendParameter && st.blendClips && st.blendClips.length > 0) {
      const chosenClipName = stripMotionExt(st.blendClips[rolled % st.blendClips.length]);
      const dest = layer.statesByLower.get(chosenClipName.toLowerCase());
      if (dest && dest !== st) {
        this.startLayerTransition(layer, dest, 0.25, 0);
      }
    }
  }

  private checkTransitionConditions(
    layer: RuntimeMecanimLayer,
    tr: AnimatorTransitionDesc,
    normTime: number
  ): boolean {
    const conds = tr.conditions ?? [];
    if (conds.length === 0) {
      if (!tr.hasExitTime) return false;
      return normTime >= (tr.exitTime ?? 1.0);
    }

    if (tr.hasExitTime && normTime < (tr.exitTime ?? 1.0)) {
      return false;
    }

    for (const c of conds) {
      if (!this.evalSingleCondition(c)) return false;
    }
    return true;
  }

  private evalSingleCondition(c: AnimatorConditionDesc): boolean {
    const key = c.parameter.trim().toLowerCase();
    const mode = String(c.mode ?? 'If');
    const thresh = c.threshold ?? 0;

    if (this.triggers.has(key)) {
      return mode !== 'IfNot' && mode !== '2';
    }
    if (this.intParams.has(key)) {
      const v = this.intParams.get(key)!;
      if (mode === 'Equals' || mode === '6') return v === Math.round(thresh);
      if (mode === 'NotEqual' || mode === '7') return v !== Math.round(thresh);
      if (mode === 'Greater' || mode === '3') return v > thresh;
      if (mode === 'Less' || mode === '4') return v < thresh;
      return v !== 0;
    }
    if (this.floatParams.has(key)) {
      const v = this.floatParams.get(key)!;
      if (mode === 'Greater' || mode === '3') return v > thresh;
      if (mode === 'Less' || mode === '4') return v < thresh;
      return Math.abs(v - thresh) < 1e-4;
    }
    if (this.boolParams.has(key)) {
      const v = this.boolParams.get(key)!;
      return mode === 'IfNot' || mode === '2' ? !v : v;
    }
    return false;
  }

  private startLayerTransition(
    layer: RuntimeMecanimLayer,
    destState: AnimatorStateDesc,
    rawDuration: number,
    offsetNorm = 0
  ): void {
    const destClip = destState.clip
      ? this.clipsByLower.get(stripMotionExt(destState.clip).toLowerCase()) ?? null
      : null;
    const offsetSec = destClip ? Math.max(0, offsetNorm) * destClip.duration : 0;

    if (rawDuration <= 0.001) {
      layer.currentState = destState;
      layer.currentClip = destClip;
      layer.currentTime = offsetSec;
      layer.transition = null;
      this.handleRandomBlendStateEntry(layer);
      return;
    }

    // If already mid-transition, snap current primary state to the furthest state or blend cleanly from current point
    if (layer.transition && layer.transition.elapsed >= layer.transition.duration * 0.5) {
      layer.currentState = layer.transition.toState;
      layer.currentClip = layer.transition.toClip;
      layer.currentTime = layer.transition.toTime;
    }

    layer.transition = {
      toState: destState,
      toClip: destClip,
      toTime: offsetSec,
      elapsed: 0,
      duration: Math.max(0.001, rawDuration),
    };
  }

  private fireClipSeEvents(clip: ParsedLive2DClip | null, prevTime: number, curTime: number): void {
    if (!clip || !this.onSeTrigger || clip.seEvents.length === 0 || curTime <= prevTime) return;
    const dur = Math.max(0.016, clip.duration);

    if (!clip.loop) {
      for (const ev of clip.seEvents) {
        if ((prevTime === 0 && ev.time === 0) || (ev.time > prevTime && ev.time <= curTime)) {
          this.onSeTrigger(ev.cue, ev.volume ?? 1.0, ev.url ?? null);
        }
      }
      return;
    }

    // Looping clip: support wrap-around across clip boundary
    const prevCycle = Math.floor(prevTime / dur);
    const curCycle = Math.floor(curTime / dur);
    const prevMod = prevTime - prevCycle * dur;
    const curMod = curTime - curCycle * dur;

    if (curCycle === prevCycle) {
      for (const ev of clip.seEvents) {
        if (ev.time > prevMod && ev.time <= curMod) {
          this.onSeTrigger(ev.cue, ev.volume ?? 1.0, ev.url ?? null);
        }
      }
    } else {
      for (const ev of clip.seEvents) {
        if (ev.time > prevMod || ev.time <= curMod) {
          this.onSeTrigger(ev.cue, ev.volume ?? 1.0, ev.url ?? null);
        }
      }
    }
  }

  private stepAnimatorStateMachine(dt: number, fireSe: boolean): void {
    for (const layer of this.layers) {
      const curSpeed = layer.currentState?.speed ?? 1.0;
      const prevCurTime = layer.currentTime;
      layer.currentTime += dt * curSpeed;
      if (fireSe && dt > 0) {
        this.fireClipSeEvents(layer.currentClip, prevCurTime, layer.currentTime);
      }

      // Periodically re-roll & smoothly drift `1:HeadRandom` / `2:BodyRandom` BlendTree parameters on cycle wrap
      if (layer.isRandomLayer && dt > 0 && layer.currentClip) {
        const cDur = Math.max(0.2, layer.currentClip.duration);
        if (Math.floor(layer.currentTime / cDur) > Math.floor(prevCurTime / cDur)) {
          this.rollRandomLayerParams(layer, false);
        }
        const bKey = layer.currentState?.blendParameter?.trim().toLowerCase();
        if (bKey) {
          const curF = this.floatParams.get(bKey) ?? 0;
          const stepF = Math.min(1, dt * 1.8);
          this.floatParams.set(bKey, curF + (layer.randomFloatTarget - curF) * stepF);
        }
      }

      if (layer.transition) {
        const nextSpeed = layer.transition.toState.speed ?? 1.0;
        const prevNextTime = layer.transition.toTime;
        layer.transition.toTime += dt * nextSpeed;
        layer.transition.elapsed += dt;
        if (fireSe && dt > 0) {
          this.fireClipSeEvents(layer.transition.toClip, prevNextTime, layer.transition.toTime);
        }

        if (layer.transition.elapsed >= layer.transition.duration) {
          layer.currentState = layer.transition.toState;
          layer.currentClip = layer.transition.toClip;
          layer.currentTime = layer.transition.toTime;
          layer.transition = null;
          this.handleRandomBlendStateEntry(layer);
        }
      }

      if (!layer.transition && layer.currentState) {
        const clipDur = layer.currentClip?.duration ?? 1.0;
        const normTime = clipDur > 1e-4 ? layer.currentTime / clipDur : 1.0;

        let chosen: AnimatorTransitionDesc | null = null;
        let isAnyState = false;
        for (const tr of layer.anyStateTransitions) {
          if (this.checkTransitionConditions(layer, tr, normTime)) {
            chosen = tr;
            isAnyState = true;
            break;
          }
        }
        if (!chosen && layer.currentState.transitions) {
          for (const tr of layer.currentState.transitions) {
            if (this.checkTransitionConditions(layer, tr, normTime)) {
              chosen = tr;
              break;
            }
          }
        }

        if (chosen) {
          const destKey = stripMotionExt(chosen.destination).toLowerCase();
          const destState = layer.statesByLower.get(destKey);
          if (destState && (!isAnyState || destState !== layer.currentState || !layer.currentClip?.loop)) {
            for (const c of chosen.conditions ?? []) {
              this.triggers.delete(c.parameter.trim().toLowerCase());
            }
            const effDur =
              chosen.hasFixedDuration === false ? chosen.duration * clipDur : chosen.duration;
            this.startLayerTransition(layer, destState, effDur, chosen.offset ?? 0);
          }
        }
      }
    }
  }

  private evalClipCurveAt(
    curves: Map<string, number[]>,
    clip: ParsedLive2DClip,
    id: string,
    rawTime: number
  ): number | null {
    const segs = curves.get(id);
    if (!segs) return null;
    const t = clip.loop ? rawTime % clip.duration : Math.min(rawTime, clip.duration);
    return evaluateCubismMotionSegments(segs, t);
  }

  private evaluateStateCurves(
    layer: RuntimeMecanimLayer,
    state: AnimatorStateDesc | null,
    clip: ParsedLive2DClip | null,
    rawTime: number
  ): { params: Map<string, number>; parts: Map<string, number> } {
    const params = new Map<string, number>();
    const parts = new Map<string, number>();
    if (!state) return { params, parts };

    // Multi-node 1D / Direct BlendTree evaluation (`blendClips.length > 1`)
    if (state.blendClips && state.blendClips.length > 1) {
      const childClips = state.blendClips.map(
        (cn) => this.clipsByLower.get(stripMotionExt(cn).toLowerCase()) ?? null
      );
      const n = childClips.length;
      const weights = new Array<number>(n).fill(0);

      if (state.blendType === 'Direct' && state.directBlendParameters) {
        for (let i = 0; i < n; i++) {
          const pk = (state.directBlendParameters[i] || '').trim().toLowerCase();
          weights[i] = pk ? Math.max(0, this.floatParams.get(pk) ?? 0) : i === 0 ? 1 : 0;
        }
      } else {
        const bKey = (state.blendParameter || layer.name).trim().toLowerCase();
        const bVal = this.floatParams.get(bKey) ?? this.intParams.get(bKey) ?? 0;
        const thresholds =
          state.blendThresholds && state.blendThresholds.length === n
            ? state.blendThresholds
            : childClips.map((_, i) => i);

        if (bVal <= thresholds[0]) {
          weights[0] = 1;
        } else if (bVal >= thresholds[n - 1]) {
          weights[n - 1] = 1;
        } else {
          for (let i = 0; i + 1 < n; i++) {
            const t0 = thresholds[i];
            const t1 = thresholds[i + 1];
            if (bVal >= t0 && bVal <= t1) {
              const f = t1 - t0 > 1e-5 ? (bVal - t0) / (t1 - t0) : 0;
              weights[i] = 1 - f;
              weights[i + 1] = f;
              break;
            }
          }
        }
      }

      const paramKeys = new Set<string>();
      const partKeys = new Set<string>();
      for (let i = 0; i < n; i++) {
        const cc = childClips[i];
        if (!cc || weights[i] <= 1e-5) continue;
        for (const k of cc.paramCurves.keys()) paramKeys.add(k);
        for (const k of cc.partCurves.keys()) partKeys.add(k);
      }

      for (const p of paramKeys) {
        const def = this.defaultParamValues.get(p) ?? 0;
        let acc = 0;
        let wSum = 0;
        for (let i = 0; i < n; i++) {
          const wChild = weights[i];
          if (wChild <= 1e-5) continue;
          const cc = childClips[i];
          const v = cc ? (this.evalClipCurveAt(cc.paramCurves, cc, p, rawTime) ?? def) : def;
          acc += v * wChild;
          wSum += wChild;
        }
        if (wSum > 1e-5) params.set(p, state.blendType === 'Direct' ? acc : acc / wSum);
      }

      for (const pid of partKeys) {
        const defOp = this.defaultPartOpacities.get(pid) ?? 1;
        let acc = 0;
        let wSum = 0;
        for (let i = 0; i < n; i++) {
          const wChild = weights[i];
          if (wChild <= 1e-5) continue;
          const cc = childClips[i];
          const v = cc ? (this.evalClipCurveAt(cc.partCurves, cc, pid, rawTime) ?? defOp) : defOp;
          acc += v * wChild;
          wSum += wChild;
        }
        if (wSum > 1e-5) parts.set(pid, state.blendType === 'Direct' ? acc : acc / wSum);
      }
      return { params, parts };
    }

    if (!clip) return { params, parts };
    for (const p of clip.paramCurves.keys()) {
      const v = this.evalClipCurveAt(clip.paramCurves, clip, p, rawTime);
      if (v !== null) params.set(p, v);
    }
    for (const pid of clip.partCurves.keys()) {
      const v = this.evalClipCurveAt(clip.partCurves, clip, pid, rawTime);
      if (v !== null) parts.set(pid, v);
    }
    return { params, parts };
  }

  /**
   * Evaluates the full Unity Cubism `LateUpdate` pipeline:
   *   1. Reset to `.moc3` defaults (`writeDefaultValues = true`)
   *   2. 10-12 Layer Mecanim `Override` & `Additive` (`delta = v - defVal`, `0` on unbound transition states)
   *   3. Order 200: `CubismPoseController`
   *   4. Order 400: `CubismEyeBlinkController` (`BlendMode = Multiply`, `7±2s`, `Timescale = 6.0`)
   *   5. Order 500: `CubismMouthController` (`single` vs `multi` suffix + final `0.30s` `Override -> Additive`)
   *   6. Discrete binary Form switch snapping (`0` intermediate fractional frames!)
   */
  public evaluateAndApplyToCore(dt: number, voiceLipLevel: number, fireSe = true): Map<string, number> {
    this.stepAnimatorStateMachine(dt, fireSe);

    // 1. Initialize working tables to `.moc3` defaults (`writeDefaultValues = true`)
    this.workingParams.clear();
    for (const [id, defVal] of this.defaultParamValues.entries()) {
      this.workingParams.set(id, defVal);
    }
    this.workingParts.clear();
    for (const [pid, defOp] of this.defaultPartOpacities.entries()) {
      this.workingParts.set(pid, defOp);
    }

    // 2. Layer-by-layer Mecanim evaluation (`Override`: `base + (v - base) * w`; `Additive`: `base + (v - def) * w`)
    for (const layer of this.layers) {
      const w = layer.weight;
      if (w <= 1e-5) continue;
      const isAdd = layer.blendingMode === 'Additive';

      if (!layer.transition) {
        const { params: evalP, parts: evalParts } = this.evaluateStateCurves(
          layer,
          layer.currentState,
          layer.currentClip,
          layer.currentTime
        );
        for (const [p, v] of evalP) {
          const base = this.workingParams.get(p) ?? this.defaultParamValues.get(p) ?? 0;
          if (isAdd) {
            const def = this.defaultParamValues.get(p) ?? 0;
            this.workingParams.set(p, base + (v - def) * w);
          } else {
            this.workingParams.set(p, base + (v - base) * w);
          }
        }
        for (const [partId, v] of evalParts) {
          const base = this.workingParts.get(partId) ?? this.defaultPartOpacities.get(partId) ?? 1;
          const nextOp = isAdd
            ? base + (v - (this.defaultPartOpacities.get(partId) ?? 1)) * w
            : base + (v - base) * w;
          this.workingParts.set(partId, Math.max(0, Math.min(1, nextOp)));
        }
      } else {
        const alpha = Math.max(
          0,
          Math.min(1, layer.transition.elapsed / Math.max(1e-5, layer.transition.duration))
        );
        const { params: evalA, parts: partsA } = this.evaluateStateCurves(
          layer,
          layer.currentState,
          layer.currentClip,
          layer.currentTime
        );
        const { params: evalB, parts: partsB } = this.evaluateStateCurves(
          layer,
          layer.transition.toState,
          layer.transition.toClip,
          layer.transition.toTime
        );

        const boundParams = new Set<string>([...evalA.keys(), ...evalB.keys()]);
        for (const p of boundParams) {
          const base = this.workingParams.get(p) ?? this.defaultParamValues.get(p) ?? 0;
          if (isAdd) {
            const def = this.defaultParamValues.get(p) ?? 0;
            // Spec 4 Bug 4-A: Unbound state (`Stay` / `*Reset`) has Additive delta strictly 0 — NEVER `base`!
            const dA = evalA.has(p) ? evalA.get(p)! - def : 0;
            const dB = evalB.has(p) ? evalB.get(p)! - def : 0;
            const dLayer = dA + (dB - dA) * alpha;
            this.workingParams.set(p, base + dLayer * w);
          } else {
            const vA = evalA.has(p) ? evalA.get(p)! : base;
            const vB = evalB.has(p) ? evalB.get(p)! : base;
            const vLayer = vA + (vB - vA) * alpha;
            this.workingParams.set(p, base + (vLayer - base) * w);
          }
        }

        const boundParts = new Set<string>([...partsA.keys(), ...partsB.keys()]);
        for (const partId of boundParts) {
          const base = this.workingParts.get(partId) ?? this.defaultPartOpacities.get(partId) ?? 1;
          if (isAdd) {
            const defOp = this.defaultPartOpacities.get(partId) ?? 1;
            const dA = partsA.has(partId) ? partsA.get(partId)! - defOp : 0;
            const dB = partsB.has(partId) ? partsB.get(partId)! - defOp : 0;
            const dLayer = dA + (dB - dA) * alpha;
            this.workingParts.set(partId, Math.max(0, Math.min(1, base + dLayer * w)));
          } else {
            const vA = partsA.has(partId) ? partsA.get(partId)! : base;
            const vB = partsB.has(partId) ? partsB.get(partId)! : base;
            const vLayer = vA + (vB - vA) * alpha;
            this.workingParts.set(partId, Math.max(0, Math.min(1, base + (vLayer - base) * w)));
          }
        }
      }
    }

    // 3. Order 200: `CubismPoseController` mutual-exclusion part groups
    if (this.meta?.poseParts && this.meta.poseParts.length > 0) {
      const byGroup = new Map<number, typeof this.meta.poseParts>();
      for (const pp of this.meta.poseParts) {
        const list = byGroup.get(pp.groupIndex) ?? [];
        list.push(pp);
        byGroup.set(pp.groupIndex, list);
      }
      const fadeSpeed = dt > 0 ? Math.min(1, dt / 0.2) : 1;
      for (const group of byGroup.values()) {
        let activeId = group[0].id;
        let bestVal = -1;
        for (const pp of group) {
          const cur = this.workingParts.get(pp.id) ?? 0;
          if (cur > bestVal) {
            bestVal = cur;
            activeId = pp.id;
          }
        }
        for (const pp of group) {
          const prev = this.poseStateOpacities.get(pp.id) ?? (pp.id === activeId ? 1 : 0);
          const target = pp.id === activeId ? 1 : 0;
          const next = prev + (target - prev) * fadeSpeed;
          this.poseStateOpacities.set(pp.id, next);
          this.workingParts.set(pp.id, next);
          for (const linked of pp.link ?? []) {
            this.workingParts.set(linked, next);
          }
        }
      }
    }

    // 4. Order 400: `CubismEyeBlinkController` (`BlendMode = Multiply`, `Mean = 7.0`, `Dev = 2.0`, `Timescale = 6.0`)
    const eyeOpening = this.stepAutoEyeBlink(dt);
    const blinkParams = this.meta?.eyeBlink?.parameterIds ?? ['ParamEyeLOpen', 'ParamEyeROpen'];
    for (const pid of blinkParams) {
      if (this.workingParams.has(pid) || this.defaultParamValues.has(pid)) {
        const cur = this.workingParams.get(pid) ?? this.defaultParamValues.get(pid) ?? 1;
        // Multiplicative blend: if Scene/EyeOpen00 already closed eyes (0), 0 * eyeOpening === 0!
        this.workingParams.set(pid, cur * eyeOpening);
      }
    }

    // 5. Order 500: `CubismMouthController` (`NovelLive2DLipSync` + `NovelLive2DLipSyncByVoiceSuffix`)
    const smoothing = Math.max(0.05, Math.min(0.95, this.meta?.lipSync?.smoothing ?? 0.45));
    const smoothFactor = dt > 0 ? 1 - Math.pow(smoothing, dt * 30) : 1;
    this.smoothedLip += (Math.max(0, Math.min(1, voiceLipLevel)) - this.smoothedLip) * smoothFactor;

    const targetMouthIds: string[] = [];
    if (this.lipSyncMulti) {
      // Multi-speaker mode: ONLY drive `ParamMouthOpenY<suffix>` (never unsuffixed `ParamMouthOpenY`!), and stop on `_non`!
      const suf = this.activeLipSuffix;
      if (suf && suf.toLowerCase() !== '_non') {
        targetMouthIds.push(`ParamMouthOpenY${suf}`);
      }
    } else {
      const configured = (this.meta?.lipSync?.parameters ?? [])
        .filter((p) => !p.isMouthForm)
        .map((p) => p.id);
      if (configured.length > 0) targetMouthIds.push(...configured);
      else targetMouthIds.push('ParamMouthOpenY');
    }

    // Dynamic Override -> Additive transition in final 0.30s (`NovelLive2DLipSync::PlayUpdate` RVA 0x4DF9AA0)
    const useOverrideMouth =
      this.voiceIsPlaying &&
      this.smoothedLip > 0.005 &&
      (this.voiceRemainingSec === null || this.voiceRemainingSec > 0.3);

    for (const mid of targetMouthIds) {
      const cur = this.workingParams.get(mid) ?? this.defaultParamValues.get(mid) ?? 0;
      if (useOverrideMouth) {
        this.workingParams.set(mid, this.smoothedLip);
      } else if (this.smoothedLip > 0.002) {
        this.workingParams.set(mid, Math.min(1, cur + this.smoothedLip));
      }
    }

    // 6. Snap discrete binary Form switch parameters (`ParamBrowForm4..12`, `ParMouthEyeForm*`)
    // so intermediate fractional values across transitions or partial weights are strictly 0 frames!
    for (const [id, val] of this.workingParams.entries()) {
      if (isDiscreteFormSwitchParam(id)) {
        this.workingParams.set(id, val >= 0.5 ? 1.0 : 0.0);
      } else {
        const b = this.paramBounds.get(id);
        if (b) {
          this.workingParams.set(id, Math.max(b.min, Math.min(b.max, val)));
        }
      }
    }

    // 7. Commit to Cubism Core
    const core: CubismCoreModelLike | undefined = this.model?.internalModel?.coreModel;
    if (core) {
      for (const [id, val] of this.workingParams.entries()) {
        core.setParameterValueById?.(id, val);
      }
      for (const [partId, op] of this.workingParts.entries()) {
        core.setPartOpacityById?.(partId, op);
      }
      core.update?.();
    }

    return this.workingParams;
  }

  private stepAutoEyeBlink(dt: number): number {
    if (dt <= 0 && this.blinkPhaseElapsed < 0) return 1.0;
    const timescale = Math.max(1, this.meta?.eyeBlink?.timescale ?? 6.0);
    // Closing: 1.0 / timescale (0.1667s), Hold: 0.5 / timescale (0.0833s), Opening: 1.5 / timescale (0.25s)
    const tClose = 1.0 / timescale;
    const tHold = 0.5 / timescale;
    const tOpen = 1.5 / timescale;
    const tTotal = tClose + tHold + tOpen;

    if (this.blinkPhaseElapsed < 0) {
      this.blinkTimer += dt;
      if (this.blinkTimer >= this.nextBlinkInterval) {
        this.blinkTimer = 0;
        this.blinkPhaseElapsed = 0;
        const mean = this.meta?.eyeBlink?.mean ?? 7.0;
        const dev = this.meta?.eyeBlink?.maxDeviation ?? 2.0;
        this.nextBlinkInterval = Math.max(1.5, mean + (this.nextRand01() * 2 - 1) * dev);
      } else {
        return 1.0;
      }
    }

    this.blinkPhaseElapsed += dt;
    if (this.blinkPhaseElapsed < tClose) {
      return Math.max(0, 1 - this.blinkPhaseElapsed / tClose);
    }
    if (this.blinkPhaseElapsed < tClose + tHold) {
      return 0.0;
    }
    if (this.blinkPhaseElapsed < tTotal) {
      return Math.min(1, (this.blinkPhaseElapsed - tClose - tHold) / tOpen);
    }
    this.blinkPhaseElapsed = -1;
    return 1.0;
  }

  /**
   * Rasterizes deformed `Mosaic_*` triangle meshes into `maskCanvas` (`uMaskSampler`)
   * and computes `maxActiveMosaicRank` so foreground hands/hair (`order > maxActiveMosaicRank`)
   * render unpixelated in Pass 2 (`fgOverlay`)!
   */
  private updateGpuMosaicMaskAndRank(): void {
    this.mosaicActiveThisFrame = false;
    this.maxActiveMosaicRank = -1;

    if (!this.pixelateFilter || !this.app || !this.model) return;
    const w = this.app.renderer.width || 1920;
    const h = this.app.renderer.height || 1080;

    if (!this.mosaicEnabled || !this.visible || this.mosaicDrawableIndices.length === 0) {
      this.pixelateFilter.uniforms.uEnabled = 0.0;
      this.pixelateFilter.enabled = false;
      return;
    }

    this.ensureMaskTexture(w, h);
    const ctx = this.maskCtx;
    const mc = this.maskCanvas;
    if (!ctx || !mc) return;

    const mw = mc.width;
    const mh = mc.height;
    const sx = mw / Math.max(1, w);
    const sy = mh / Math.max(1, h);

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, mw, mh);
    ctx.fillStyle = '#ffffff';

    const internal = this.model.internalModel;
    const core = internal?.coreModel;
    const rawDrawables = core?.getModel?.()?.drawables ?? core?._model?.drawables;
    const curOpacities = rawDrawables?.opacities;
    const renderOrders = core?.getDrawableRenderOrders?.() ?? rawDrawables?.renderOrders;

    let activePolygonCount = 0;
    let maxRank = -1;

    for (const dIdx of this.mosaicDrawableIndices) {
      const op =
        curOpacities && dIdx >= 0 && dIdx < curOpacities.length
          ? curOpacities[dIdx]
          : (core?.getDrawableOpacity?.(dIdx) ?? 1);
      if (op <= 0.01) continue;
      if (core?.getDrawableDynamicFlagIsVisible && !core.getDrawableDynamicFlagIsVisible(dIdx)) {
        continue;
      }

      const verts = internal?.getDrawableVertices?.(dIdx) ?? core?.getDrawableVertices?.(dIdx);
      if (!verts || verts.length < 6) continue;

      const rank =
        renderOrders && dIdx >= 0 && dIdx < renderOrders.length ? renderOrders[dIdx] : dIdx;
      if (rank > maxRank) maxRank = rank;

      const indices =
        core?.getDrawableVertexIndices?.(dIdx) ?? rawDrawables?.indices?.[dIdx];

      const mapPt = (vIndex: number): [number, number] => {
        const vx = verts[vIndex * 2];
        const vy = verts[vIndex * 2 + 1];
        const pt = this.model!.toGlobal
          ? this.model!.toGlobal({ x: vx, y: vy })
          : {
              x: this.model!.x + vx * this.model!.scale.x,
              y: this.model!.y + vy * this.model!.scale.y,
            };
        return [pt.x * sx, pt.y * sy];
      };

      if (indices && indices.length >= 3) {
        ctx.beginPath();
        for (let t = 0; t + 2 < indices.length; t += 3) {
          const [x0, y0] = mapPt(indices[t]);
          const [x1, y1] = mapPt(indices[t + 1]);
          const [x2, y2] = mapPt(indices[t + 2]);
          ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.closePath();
        }
        ctx.fill();
        activePolygonCount++;
      } else {
        const vCount = Math.floor(verts.length / 2);
        ctx.beginPath();
        for (let vi = 0; vi < vCount; vi++) {
          const [px, py] = mapPt(vi);
          if (vi === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fill();
        activePolygonCount++;
      }
    }

    if (activePolygonCount <= 0) {
      this.pixelateFilter.uniforms.uEnabled = 0.0;
      this.pixelateFilter.enabled = false;
      return;
    }

    this.maskPixiTexture?.baseTexture?.update?.();
    const blockSize = Math.max(2.0, Math.min(w / 80.0, h / 45.0));
    this.pixelateFilter.enabled = true;
    this.pixelateFilter.uniforms.uBlockSize = blockSize;
    this.pixelateFilter.uniforms.uScreenSize = [w, h];
    this.pixelateFilter.uniforms.uEnabled = 1.0;
    this.mosaicActiveThisFrame = true;
    this.maxActiveMosaicRank = maxRank;
  }

  public update(
    dt: number,
    camera: Camera2DState,
    voiceLipLevel: number,
    voiceRemainingSec?: number | null
  ): void {
    this.lastCamera = camera;
    if (voiceRemainingSec !== undefined) {
      this.voiceRemainingSec = voiceRemainingSec;
      this.voiceIsPlaying = voiceRemainingSec === null ? voiceLipLevel > 0.005 : voiceRemainingSec > 0;
    }

    if (!this.app) {
      // Headless unit-test evaluation support without WebGL Pixi Application
      if (this.visible && this.layers.length > 0) {
        this.evaluateAndApplyToCore(dt, voiceLipLevel, true);
      }
      return;
    }

    if (this.model && this.visible) {
      const w = this.app.renderer.width;
      const h = this.app.renderer.height;
      const unit = h / STAGE_LOGICAL_HEIGHT;
      const effScale = this.baseFitScale * this.userScale * camera.zoom;

      const internal = this.model.internalModel;
      const origW = internal?.originalWidth || this.meta?.canvasInfo?.canvasWidth || this.canvasInfo.canvasWidth;
      const origH = internal?.originalHeight || this.meta?.canvasInfo?.canvasHeight || this.canvasInfo.canvasHeight;

      this.model.visible = true;
      this.model.alpha = this.alpha;
      this.model.deltaTime = 0; // Strictly block internal `pixi-live2d-display` natural movements!
      this.model.scale.set(effScale, effScale);
      // Center Cubism CanvasOrigin `(origW * 0.5, origH * 0.5)` strictly at stage center `(w * 0.5, h * 0.5)`!
      this.model.x =
        w * 0.5 -
        origW * 0.5 * effScale +
        (-camera.x + camera.shakeOffsetX + this.posX) * unit;
      this.model.y =
        h * 0.5 -
        origH * 0.5 * effScale +
        (camera.y + camera.shakeOffsetY - this.posY) * unit;

      this.evaluateAndApplyToCore(dt, voiceLipLevel, true);
      this.updateGpuMosaicMaskAndRank();
    } else if (this.model) {
      this.model.visible = false;
      this.mosaicActiveThisFrame = false;
      if (this.pixelateFilter) {
        this.pixelateFilter.enabled = false;
      }
    }

    this.currentDrawPass = 'bg';
    this.app.render();
  }

  /** Renders synchronously right before `ctx.drawImage(this.canvas)` for screenshots without `preserveDrawingBuffer` */
  public renderForCapture(): HTMLCanvasElement {
    if (this.app) {
      this.currentDrawPass = 'bg';
      this.app.render();
    }
    return this.canvas;
  }

  public snapshot(): Live2DSnapshot {
    const activeMotions: Array<{ group: string; motionName: string; elapsed?: number }> = [];
    for (const l of this.layers) {
      const targetSt = l.transition ? l.transition.toState : l.currentState;
      const targetTime = l.transition ? l.transition.toTime : l.currentTime;
      if (targetSt && targetSt.clip) {
        activeMotions.push({
          group: l.name,
          motionName: targetSt.name,
          elapsed: targetTime,
        });
      }
    }
    return {
      modelUrl: this.currentModelUrl,
      visible: this.visible,
      alpha: this.alpha,
      x: this.posX,
      y: this.posY,
      scale: this.userScale,
      mosaicEnabled: this.mosaicEnabled,
      lipSyncMulti: this.lipSyncMulti,
      activeMotions,
    };
  }

  public async restore(snap: Live2DSnapshot): Promise<void> {
    if (!snap.modelUrl) {
      this.unloadModel();
      this.visible = false;
      return;
    }
    await this.loadModel(snap.modelUrl);
    this.visible = snap.visible;
    this.alpha = snap.alpha;
    this.posX = snap.x;
    this.posY = snap.y;
    this.userScale = snap.scale;
    this.setMosaicEnabled(snap.mosaicEnabled);
    this.lipSyncMulti = snap.lipSyncMulti;

    // Reset all layers to default state first, then snap active layer states instantaneously
    for (const l of this.layers) {
      const def = l.statesByLower.get(stripMotionExt(l.defaultStateName).toLowerCase()) ?? null;
      l.currentState = def;
      l.currentClip = def?.clip
        ? this.clipsByLower.get(stripMotionExt(def.clip).toLowerCase()) ?? null
        : null;
      l.currentTime = 0;
      l.transition = null;
      this.handleRandomBlendStateEntry(l);
    }

    for (const m of snap.activeMotions) {
      const layer = this.layers.find((l) => l.name.toLowerCase() === m.group.toLowerCase());
      const stKey = stripMotionExt(m.motionName).toLowerCase();
      if (layer && layer.statesByLower.has(stKey)) {
        const st = layer.statesByLower.get(stKey)!;
        this.startLayerTransition(layer, st, 0, 0);
        if (m.elapsed !== undefined && Number.isFinite(m.elapsed)) {
          layer.currentTime = m.elapsed;
        }
      } else {
        this.playMotion(m.motionName);
        for (const l of this.layers) {
          if (l.transition && stripMotionExt(l.transition.toState.name).toLowerCase() === stKey) {
            l.currentState = l.transition.toState;
            l.currentClip = l.transition.toClip;
            l.currentTime = m.elapsed ?? 0;
            l.transition = null;
          }
        }
      }
    }

    if (this.model) {
      this.model.visible = this.visible;
    }
    this.evaluateAndApplyToCore(0, 0, false);
  }

  public unloadModel(): void {
    if (this.model && this.app) {
      (this.bgContainer ?? this.app.stage)?.removeChild?.(this.model);
      this.model.destroy?.();
      this.model = null;
    }
    this.currentModelUrl = null;
    this.meta = null;
    this.clipsByLower.clear();
    this.layers = [];
    this.triggers.clear();
    this.intParams.clear();
    this.floatParams.clear();
    this.boolParams.clear();
    this.defaultParamValues.clear();
    this.paramBounds.clear();
    this.defaultPartOpacities.clear();
    this.workingParams.clear();
    this.workingParts.clear();
    this.poseStateOpacities.clear();
    this.mosaicDrawableIndices = [];
    this.mosaicIndexSet.clear();
    this.mosaicActiveThisFrame = false;
    this.maxActiveMosaicRank = -1;
  }

  public reset(): void {
    this.unloadModel();
    this.visible = false;
    this.alpha = 1;
    this.posX = 0;
    this.posY = 0;
    this.userScale = 1;
    this.lipSyncMulti = false;
    this.activeLipSuffix = '';
    this.smoothedLip = 0;
    this.voiceRemainingSec = null;
    this.voiceIsPlaying = false;
    if (this.app) {
      this.app.render?.();
    }
  }

  public dispose(): void {
    this.unloadModel();
    this.maskPixiTexture?.destroy?.(true);
    this.maskPixiTexture = null;
    this.maskCanvas = null;
    this.maskCtx = null;
    if (this.app) {
      this.app.destroy?.(false);
      this.app = null;
    }
    this.bgContainer = null;
    this.fgOverlay = null;
    this.pixelateFilter = null;
  }
}
