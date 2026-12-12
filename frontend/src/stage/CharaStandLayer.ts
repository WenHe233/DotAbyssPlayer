import type { CharaStandExpressionLayer, CharaStandManifest } from '../types/contracts';
import {
  calArcRoute2D,
  evalPosMoveScalar,
  parsePosMoveType,
  type PosMoveType,
} from '../engine/easing';
import { STAGE_LOGICAL_HEIGHT, type Camera2DState } from './Bg2DLayer';

export type CharaMaterialMode = 'NOVEL' | 'SILHOUETTE' | 'HOLOGRAM' | 'MOTIONBLUR';
export type CharaReactionKind = 'JUMP' | 'HOP' | 'SHAKE' | 'NOD';

/** Extended `CHARASTAND_SCHEMA_VERSION >= 6` fields (`extract_charastand.py` v6) */
interface RichCharaStandManifest extends CharaStandManifest {
  backLayers?: CharaStandExpressionLayer[];
  blinkFaces?: Record<string, CharaStandExpressionLayer[]>;
  poseLayers?: Record<string, CharaStandExpressionLayer[]>;
}

/** `EMOTION2D_SCHEMA_VERSION >= 2/3` (`emotion.json` from `Emo_*.prefab`) */
export interface Emotion2DPartDesc {
  name: string;
  path?: string;
  url: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  scaleX?: number;
  scaleY?: number;
  rotationZ?: number;
  alpha?: number;
  active?: boolean;
  pivotX?: number;
  pivotY?: number;
}

export interface Emotion2DAnimTrack {
  path: string;
  property: string;
  keyframes: Array<{ t: number; v: number; inTan?: number; outTan?: number }>;
}

export interface Emotion2DJson {
  schemaVersion?: number;
  id: string;
  duration: number;
  loop?: boolean;
  placeOffset?: [number, number];
  parts: Emotion2DPartDesc[];
  keyframes?: Emotion2DAnimTrack[];
}

export interface CharaInstanceSnapshot {
  tag: string;
  charaId: string;
  manifestUrl: string;
  visible: boolean;
  alpha: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotateDeg: number;
  priority: number;
  face: string;
  pose: string;
  mask: string;
  item: string;
  emotion: string | null;
  emotionUrl: string | null;
  materialMode: CharaMaterialMode;
  materialValue: number;
  focused: boolean;
  tint: [number, number, number, number];
  grayscale: number;
  sepia: number;
  blur: number;
}

interface LegacyCharaJson {
  rootRect?: { sizeDelta?: { x: number; y: number } };
  bodyRect?: {
    sizeDelta?: { x: number; y: number };
    anchoredPosition?: { x: number; y: number };
    pivot?: { x: number; y: number };
  };
  faceContentRect?: {
    sizeDelta?: { x: number; y: number };
    anchoredPosition?: { x: number; y: number };
  };
  files?: {
    body?: string;
    faces?: Record<string, string>;
  };
  faceSizes?: Record<string, { x: number; y: number }>;
}

interface CharaRuntimeItem extends CharaInstanceSnapshot {
  manifest: RichCharaStandManifest | null;
  legacy: LegacyCharaJson | null;
  baseDir: string;
  defaultHeight: number;
  hasCustomY: boolean;
  /** Last confirmed fully-decoded face key to prevent 1-frame blank-face flicker during async switch */
  displayedFace: string;
  /** Current focus brightness multiplier (`1.0` focused <-> `191/255 = 0.749` `#BFBFBF` unfocused) */
  focusMul: number;
  focusTween: { start: number; to: number; elapsed: number; duration: number } | null;
  tintTween: {
    start: [number, number, number, number];
    to: [number, number, number, number];
    elapsed: number;
    duration: number;
  } | null;
  alphaTween: { start: number; to: number; elapsed: number; duration: number } | null;
  moveX: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  moveY: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  arc: { start: [number, number]; end: [number, number]; mid: [number, number]; elapsed: number; duration: number } | null;
  scaleXTween: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  scaleYTween: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  rotateTween: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  shake: { ampX: number; ampY: number; elapsed: number; duration: number; count: number; loop: boolean } | null;
  jump: { height: number; elapsed: number; duration: number; count: number; loop: boolean } | null;
  reaction: { kind: CharaReactionKind; elapsedBase: number; baseDuration: number; speed: number } | null;
  // Auto eye-blink (`Normal` -> `Normal/Closed`, 7±2s interval, ~0.15s close duration)
  blinkTimer: number;
  nextBlinkInterval: number;
  blinkRemain: number;
  // 2D `Emo_*.prefab` head emotion state
  emoElapsed: number;
  emoData: Emotion2DJson | null;
}

const UNFOCUSED_BRIGHTNESS = 191 / 255; // Exact `#BFBFBF` (0.74902)

const SHAKE_REACTION_KEYS: ReadonlyArray<[number, number]> = [
  [0.0, 0.0],
  [0.0357, 8.96],
  [0.0876, -9.24],
  [0.1553, 8.17],
  [0.2035, -8.69],
  [0.2601, 7.14],
  [0.3162, -8.49],
  [0.3524, 5.37],
  [0.4063, -5.11],
  [0.5, 0.0],
];

const JUMP_REACTION_KEYS: ReadonlyArray<[number, number]> = [
  [0.0, 0.0],
  [0.1245, 40.0],
  [0.25, 0.0],
];

const HOP_REACTION_KEYS: ReadonlyArray<[number, number]> = [
  [0.0, 0.0],
  [0.1254, 40.0],
  [0.25, 0.0],
  [0.3749, 40.0],
  [0.5, 0.0],
];

const NOD_REACTION_KEYS: ReadonlyArray<[number, number]> = [
  [0.0, 0.0],
  [0.2506, -30.65],
  [0.5, 0.0],
];

function sampleSmoothExtremumCurve(keys: ReadonlyArray<[number, number]>, t: number): number {
  if (t <= keys[0][0]) return keys[0][1];
  const last = keys[keys.length - 1];
  if (t >= last[0]) return last[1];
  for (let i = 0; i + 1 < keys.length; i++) {
    const [t0, v0] = keys[i];
    const [t1, v1] = keys[i + 1];
    if (t <= t1) {
      const u = t1 > t0 ? (t - t0) / (t1 - t0) : 1;
      // Zero-tangent Hermite / cosine ease between serialized AnimationCurve extrema
      const s = 0.5 - 0.5 * Math.cos(u * Math.PI);
      return v0 + (v1 - v0) * s;
    }
  }
  return 0;
}

/**
 * Evaluates the exact serialized `NovelCharaReaction` curves from `TemplateCharaStand.prefab`
 * in 1920x1080 `NormalCanvas` pixels (+Y up).
 */
export function evaluateCharaReaction(
  kind: CharaReactionKind,
  baseTimeSec: number
): { dx: number; dy: number } {
  switch (kind) {
    case 'JUMP':
      return { dx: 0, dy: sampleSmoothExtremumCurve(JUMP_REACTION_KEYS, baseTimeSec) };
    case 'HOP':
      return { dx: 0, dy: sampleSmoothExtremumCurve(HOP_REACTION_KEYS, baseTimeSec) };
    case 'SHAKE':
      return { dx: sampleSmoothExtremumCurve(SHAKE_REACTION_KEYS, baseTimeSec), dy: 0 };
    case 'NOD':
      return { dx: 0, dy: sampleSmoothExtremumCurve(NOD_REACTION_KEYS, baseTimeSec) };
    default:
      return { dx: 0, dy: 0 };
  }
}

export function getCharaReactionBaseDuration(kind: CharaReactionKind): number {
  return kind === 'JUMP' ? 0.25 : 0.5;
}

export function parseCharaReactionKind(raw: string): CharaReactionKind | null {
  const u = (raw || '').trim().toUpperCase();
  if (u === 'JUMP') return 'JUMP';
  if (u === 'HOP') return 'HOP';
  if (u === 'SHAKE') return 'SHAKE';
  if (u === 'NOD') return 'NOD';
  return null;
}

function evalEmoTrack(keyframes: Array<{ t: number; v: number; inTan?: number; outTan?: number }>, t: number): number {
  if (!keyframes || keyframes.length === 0) return 0;
  if (t <= keyframes[0].t) return keyframes[0].v;
  const last = keyframes[keyframes.length - 1];
  if (t >= last.t) return last.v;
  for (let i = 0; i + 1 < keyframes.length; i++) {
    const a = keyframes[i];
    const b = keyframes[i + 1];
    if (t <= b.t) {
      const dt = b.t - a.t;
      if (dt <= 1e-6) return b.v;
      if (!Number.isFinite(a.outTan ?? 0) || !Number.isFinite(b.inTan ?? 0)) {
        return a.v;
      }
      const u = (t - a.t) / dt;
      if (a.outTan !== undefined || b.inTan !== undefined) {
        const m0 = (a.outTan ?? 0) * dt;
        const m1 = (b.inTan ?? 0) * dt;
        const u2 = u * u;
        const u3 = u2 * u;
        return (
          (2 * u3 - 3 * u2 + 1) * a.v +
          (u3 - 2 * u2 + u) * m0 +
          (-2 * u3 + 3 * u2) * b.v +
          (u3 - u2) * m1
        );
      }
      return a.v + (b.v - a.v) * u;
    }
  }
  return last.v;
}

function resolveCharaDefaultHeight(manifest: CharaStandManifest | null): number {
  if (!manifest) return 0;
  if (typeof manifest.defaultHeight === 'number' && Number.isFinite(manifest.defaultHeight)) {
    return manifest.defaultHeight;
  }
  if (manifest.heightType !== undefined) {
    const ht = String(manifest.heightType).trim().toUpperCase();
    if (ht === '0' || ht === 'TALL') return 160;
    if (ht === '1' || ht === 'MID') return 102;
    if (ht === '2' || ht === 'SHORT') return 44;
    if (ht === '3' || ht === 'TALLPLUS') return 210;
    if (ht === '4' || ht === 'TINY') return -126;
  }
  return 0;
}

export class CharaStandLayer {
  public readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private offscreenCanvas: HTMLCanvasElement | null = null;
  private offscreenCtx: CanvasRenderingContext2D | null = null;
  private tintScratchCanvas: HTMLCanvasElement | null = null;
  private tintScratchCtx: CanvasRenderingContext2D | null = null;

  private chars = new Map<string, CharaRuntimeItem>();
  private manifestCache = new Map<
    string,
    Promise<{ manifest: RichCharaStandManifest | null; legacy: LegacyCharaJson | null }>
  >();
  private emotionJsonCache = new Map<string, Promise<Emotion2DJson | null>>();
  private imageCache = new Map<string, HTMLImageElement>();
  private blinkSeed = 0x2468ace1;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'stage-layer stage-charastand-layer';
    this.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:25;';
    this.ctx = this.canvas.getContext('2d');
  }

  private nextBlinkIntervalSec(): number {
    let x = this.blinkSeed >>> 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.blinkSeed = x >>> 0;
    const r = (this.blinkSeed >>> 0) / 4294967295;
    return 5.0 + r * 4.0; // 7.0 ± 2.0s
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
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      if (this.chars.size > 0) {
        this.render(this.lastCamera);
      }
    }
  }

  private ensureOffscreenCtx(w: number, h: number): CanvasRenderingContext2D | null {
    if (typeof document === 'undefined') return this.offscreenCtx;
    if (!this.offscreenCanvas) {
      this.offscreenCanvas = document.createElement('canvas');
      this.offscreenCanvas.width = w;
      this.offscreenCanvas.height = h;
      this.offscreenCtx = this.offscreenCanvas.getContext('2d');
    } else if (this.offscreenCanvas.width !== w || this.offscreenCanvas.height !== h) {
      this.offscreenCanvas.width = w;
      this.offscreenCanvas.height = h;
    }
    return this.offscreenCtx;
  }

  private ensureTintScratchCtx(w: number, h: number): CanvasRenderingContext2D | null {
    if (typeof document === 'undefined') return this.tintScratchCtx;
    if (!this.tintScratchCanvas) {
      this.tintScratchCanvas = document.createElement('canvas');
      this.tintScratchCanvas.width = w;
      this.tintScratchCanvas.height = h;
      this.tintScratchCtx = this.tintScratchCanvas.getContext('2d');
    } else if (this.tintScratchCanvas.width !== w || this.tintScratchCanvas.height !== h) {
      this.tintScratchCanvas.width = w;
      this.tintScratchCanvas.height = h;
    }
    return this.tintScratchCtx;
  }

  private getImage(url: string): HTMLImageElement | null {
    if (!url) return null;
    const hit = this.imageCache.get(url);
    if (hit) return hit;
    if (typeof Image === 'undefined') return null;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = url;
    this.imageCache.set(url, img);
    return img;
  }

  private resolveRelativeUrl(baseDir: string, relOrAbs: string): string {
    if (!relOrAbs) return '';
    if (relOrAbs.startsWith('/') || relOrAbs.startsWith('http://') || relOrAbs.startsWith('https://')) {
      return relOrAbs;
    }
    return `${baseDir}${relOrAbs}`;
  }

  private preloadLayers(baseDir: string, layers: CharaStandExpressionLayer[] | undefined): void {
    if (!layers) return;
    for (const l of layers) {
      if (l?.url) this.getImage(this.resolveRelativeUrl(baseDir, l.url));
    }
  }

  private areLayersReady(baseDir: string, layers: CharaStandExpressionLayer[] | undefined): boolean {
    if (!layers || layers.length === 0) return false;
    for (const l of layers) {
      const img = this.getImage(this.resolveRelativeUrl(baseDir, l.url));
      if (!img || !img.complete || img.naturalWidth <= 0) return false;
    }
    return true;
  }

  private findFaceKey(manifest: RichCharaStandManifest, requestedFace: string): string | undefined {
    const faces = manifest.faces || {};
    const keys = Object.keys(faces);
    if (keys.length === 0) return undefined;
    const up = (requestedFace || 'NORMAL').toUpperCase();
    return (
      keys.find((k) => k.toUpperCase() === up) ||
      keys.find((k) => k.toUpperCase() === 'NORMAL') ||
      keys[0]
    );
  }

  private preloadFaceForChar(c: CharaRuntimeItem, faceName: string): void {
    if (c.manifest) {
      const fKey = this.findFaceKey(c.manifest, faceName);
      if (fKey) this.preloadLayers(c.baseDir, c.manifest.faces[fKey]);
    } else if (c.legacy?.files?.faces) {
      const faces = c.legacy.files.faces;
      const fKey = Object.keys(faces).find((k) => k.toUpperCase() === faceName.toUpperCase());
      if (fKey) this.getImage(this.resolveRelativeUrl(c.baseDir, faces[fKey]));
    }
  }

  public async loadCharacter(tag: string, charaId: string, manifestUrl: string): Promise<void> {
    const idx = manifestUrl.lastIndexOf('/');
    const baseDir = idx !== -1 ? manifestUrl.slice(0, idx + 1) : '';
    let item = this.chars.get(tag);
    if (!item) {
      item = {
        tag,
        charaId,
        manifestUrl,
        visible: false,
        alpha: 0,
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotateDeg: 0,
        priority: this.chars.size,
        face: 'NORMAL',
        pose: 'POSE00',
        mask: '',
        item: '',
        emotion: null,
        emotionUrl: null,
        materialMode: 'NOVEL',
        materialValue: 1,
        focused: true,
        tint: [255, 255, 255, 255],
        grayscale: 0,
        sepia: 0,
        blur: 0,
        manifest: null,
        legacy: null,
        baseDir,
        defaultHeight: 0,
        hasCustomY: false,
        displayedFace: 'NORMAL',
        focusMul: 1,
        focusTween: null,
        tintTween: null,
        alphaTween: null,
        moveX: null,
        moveY: null,
        arc: null,
        scaleXTween: null,
        scaleYTween: null,
        rotateTween: null,
        shake: null,
        jump: null,
        reaction: null,
        blinkTimer: 0,
        nextBlinkInterval: this.nextBlinkIntervalSec(),
        blinkRemain: 0,
        emoElapsed: 0,
        emoData: null,
      };
      this.chars.set(tag, item);
    } else {
      item.charaId = charaId;
      item.manifestUrl = manifestUrl;
      item.baseDir = baseDir;
    }

    if (!manifestUrl) return;
    let pending = this.manifestCache.get(manifestUrl);
    if (!pending) {
      pending = fetch(manifestUrl)
        .then(async (r) => {
          if (!r.ok) return { manifest: null, legacy: null };
          const json = await r.json();
          if (Array.isArray(json.baseLayers)) {
            return { manifest: json as RichCharaStandManifest, legacy: null };
          }
          return { manifest: null, legacy: json as LegacyCharaJson };
        })
        .catch(() => ({ manifest: null, legacy: null }));
      this.manifestCache.set(manifestUrl, pending);
    }
    const loaded = await pending;
    const current = this.chars.get(tag);
    if (current && current.manifestUrl === manifestUrl) {
      current.manifest = loaded.manifest;
      current.legacy = loaded.legacy;
      current.defaultHeight = resolveCharaDefaultHeight(loaded.manifest);
      if (!current.hasCustomY && !current.moveY) {
        current.y = current.defaultHeight;
      }
      // Eagerly preload body, backLayers, ALL faces, and blink layers so expression switches have 0 loading lag!
      if (loaded.manifest) {
        this.preloadLayers(baseDir, loaded.manifest.backLayers);
        this.preloadLayers(baseDir, loaded.manifest.baseLayers);
        for (const fLayers of Object.values(loaded.manifest.faces || {})) {
          this.preloadLayers(baseDir, fLayers);
        }
        for (const bLayers of Object.values(loaded.manifest.blinkFaces || {})) {
          this.preloadLayers(baseDir, bLayers);
        }
      } else if (loaded.legacy?.files) {
        if (loaded.legacy.files.body) {
          this.getImage(this.resolveRelativeUrl(baseDir, loaded.legacy.files.body));
        }
        for (const fFile of Object.values(loaded.legacy.files.faces || {})) {
          this.getImage(this.resolveRelativeUrl(baseDir, fFile));
        }
      }
    }
  }

  public show(tag: string, x?: number, y?: number, face?: string, fadeTime = 0.25): void {
    const c = this.chars.get(tag);
    if (!c) return;
    if (x !== undefined && Number.isFinite(x)) c.x = x;
    if (y !== undefined && Number.isFinite(y)) {
      c.y = y;
      c.hasCustomY = true;
    }
    if (face) {
      c.face = face.toUpperCase();
      this.preloadFaceForChar(c, c.face);
    }
    c.visible = true;
    if (fadeTime <= 0.005) {
      c.alpha = 1;
      c.alphaTween = null;
    } else {
      c.alphaTween = { start: c.alpha, to: 1, elapsed: 0, duration: fadeTime };
    }
  }

  public hide(tag: string, fadeTime = 0.25): void {
    const c = this.chars.get(tag);
    if (!c) return;
    if (fadeTime <= 0.005) {
      c.alpha = 0;
      c.visible = false;
      c.alphaTween = null;
    } else {
      c.alphaTween = { start: c.alpha, to: 0, elapsed: 0, duration: fadeTime };
    }
  }

  public fade(tag: string, toAlpha: number, fadeTime = 0.25): void {
    const c = this.chars.get(tag);
    if (!c) return;
    const target = Math.max(0, Math.min(1, toAlpha));
    c.visible = true;
    if (fadeTime <= 0.005) {
      c.alpha = target;
      if (target <= 0) c.visible = false;
      c.alphaTween = null;
    } else {
      c.alphaTween = { start: c.alpha, to: target, elapsed: 0, duration: fadeTime };
    }
  }

  public deleteCharacter(tag?: string): void {
    if (!tag || tag.toUpperCase() === 'ALL') {
      this.chars.clear();
      return;
    }
    this.chars.delete(tag);
  }

  public setFace(tag: string, face: string): void {
    const c = this.chars.get(tag);
    if (c && face) {
      c.face = face.toUpperCase();
      c.blinkRemain = 0;
      this.preloadFaceForChar(c, c.face);
    }
  }

  public setPose(tag: string, pose: string): void {
    const c = this.chars.get(tag);
    if (!c || !pose) return;
    c.pose = pose.toUpperCase();
    const pLayers = this.resolvePoseLayers(c);
    this.preloadLayers(c.baseDir, pLayers);
  }

  public setMask(tag: string, mask: string): void {
    const c = this.chars.get(tag);
    if (!c) return;
    c.mask = mask;
    if (mask && c.manifest?.masks?.[mask]) {
      this.preloadLayers(c.baseDir, c.manifest.masks[mask]);
    }
  }

  public setItem(tag: string, itemId: string): void {
    const c = this.chars.get(tag);
    if (!c) return;
    c.item = itemId;
    if (itemId && c.manifest?.items?.[itemId]) {
      this.preloadLayers(c.baseDir, c.manifest.items[itemId]);
    }
  }

  /**
   * Triggers `Emo_*.prefab` 2D head emotion (`emotion.json` or direct sprite URL) at `EmotionPos`,
   * resolving to the non-looping clip duration in seconds (`0` when cleared, missing, or `loop === true`)
   * so synchronous `charaemo` (`NovelCmdCharaEmotion` RVA `0x4E36C30`) can block via `NovelWaitWhile`.
   */
  public async setEmotion(
    tag: string,
    emoName: string | null,
    emoUrl: string | null = null
  ): Promise<number> {
    let c = this.chars.get(tag);
    if (!c && tag) {
      const low = tag.trim().toLowerCase();
      for (const cand of this.chars.values()) {
        if (cand.tag.trim().toLowerCase() === low) {
          c = cand;
          break;
        }
      }
    }
    if (!c) return 0;
    const targetTag = c.tag;
    c.emotion = emoName;
    c.emotionUrl = emoUrl;
    c.emoElapsed = 0;
    c.emoData = null;

    if (!emoName || !emoUrl) return 0;
    if (emoUrl.toLowerCase().endsWith('.json')) {
      let pending = this.emotionJsonCache.get(emoUrl);
      if (!pending) {
        pending = fetch(emoUrl)
          .then((r) => (r.ok ? (r.json() as Promise<Emotion2DJson>) : null))
          .catch(() => null);
        this.emotionJsonCache.set(emoUrl, pending);
      }
      const doc = await pending;
      const cur = this.chars.get(targetTag);
      if (!cur || cur.emotionUrl !== emoUrl || !doc) return 0;
      cur.emoData = doc;
      const slash = emoUrl.lastIndexOf('/');
      const emoBase = slash !== -1 ? emoUrl.slice(0, slash + 1) : '';
      for (const p of doc.parts || []) {
        if (p.url) this.getImage(this.resolveRelativeUrl(emoBase, p.url));
      }
      return !doc.loop ? doc.duration || 1.2 : 0;
    }
    this.getImage(emoUrl);
    return 1.2;
  }

  public setPriority(tag: string, priority: number): void {
    const c = this.chars.get(tag);
    if (c) c.priority = priority;
  }

  public setColor(tag: string, r: number, g: number, b: number, a = 255, duration = 0): void {
    const c = this.chars.get(tag);
    if (!c) return;
    const target: [number, number, number, number] = [r, g, b, a];
    if (duration <= 0.005) {
      c.tint = target;
      c.tintTween = null;
    } else {
      c.tintTween = {
        start: [...c.tint],
        to: target,
        elapsed: 0,
        duration,
      };
    }
  }

  public setSilhouette(tag: string, enabled: boolean, value = 1): void {
    const c = this.chars.get(tag);
    if (!c) return;
    c.materialMode = enabled ? 'SILHOUETTE' : 'NOVEL';
    c.materialValue = value;
  }

  public changeMaterial(tag: string, modeRaw: string, value = 1): void {
    const c = this.chars.get(tag);
    if (!c) return;
    const m = modeRaw.trim().toUpperCase();
    if (m.includes('SILHOUETTE')) c.materialMode = 'SILHOUETTE';
    else if (m.includes('HOLO')) c.materialMode = 'HOLOGRAM';
    else if (m.includes('MOTION') || m.includes('BLUR') || m.includes('BULR')) c.materialMode = 'MOTIONBLUR';
    else c.materialMode = 'NOVEL';
    c.materialValue = c.materialMode !== 'NOVEL' && value <= 0 ? 1 : value;
  }

  private applyFocusTarget(c: CharaRuntimeItem, focused: boolean, fadeSec = 0.25): void {
    c.focused = focused;
    const target = focused ? 1.0 : UNFOCUSED_BRIGHTNESS;
    if (fadeSec <= 0.005) {
      c.focusMul = target;
      c.focusTween = null;
    } else if (Math.abs(c.focusMul - target) > 1e-4) {
      c.focusTween = { start: c.focusMul, to: target, elapsed: 0, duration: fadeSec };
    }
  }

  public setCharacterFocus(tag: string, focused: boolean, fadeSec = 0.25): void {
    const c = this.chars.get(tag);
    if (c) this.applyFocusTarget(c, focused, fadeSec);
  }

  public setAllCharacterFocus(focused: boolean, fadeSec = 0.25): void {
    for (const c of this.chars.values()) {
      this.applyFocusTarget(c, focused, fadeSec);
    }
  }

  public setFocusSpeaker(activeTagOrName: string, fadeSec = 0.25): void {
    if (!activeTagOrName) {
      for (const c of this.chars.values()) this.applyFocusTarget(c, true, fadeSec);
      return;
    }
    const key = activeTagOrName.toLowerCase();
    let matchedAny = false;
    for (const c of this.chars.values()) {
      if (c.tag.toLowerCase() === key || c.charaId.toLowerCase() === key) {
        matchedAny = true;
      }
    }
    for (const c of this.chars.values()) {
      const isMatch = !matchedAny || c.tag.toLowerCase() === key || c.charaId.toLowerCase() === key;
      this.applyFocusTarget(c, isMatch, fadeSec);
    }
  }

  public setTone(tagOrAll: string, kind: 'SEPIATONE' | 'MONOTONE', enabled: boolean): void {
    const targets =
      !tagOrAll || tagOrAll.toUpperCase() === 'ALL'
        ? Array.from(this.chars.values())
        : this.chars.has(tagOrAll)
          ? [this.chars.get(tagOrAll)!]
          : [];
    for (const c of targets) {
      if (kind === 'SEPIATONE') c.sepia = enabled ? 1 : 0;
      else c.grayscale = enabled ? 1 : 0;
    }
  }

  /**
   * Plays one of the 4 `TemplateCharaStand.prefab` `NovelCharaReaction` curves (`Jump`, `Hop`, `Shake`, `Nod`),
   * where the 3rd CSV parameter is a **`speed` multiplier** (default `1.0`, actual duration `= baseTime / speed`).
   */
  public react(tag: string, reactionTypeRaw: string, speed = 1.0): number {
    const c = this.chars.get(tag);
    const kind = parseCharaReactionKind(reactionTypeRaw);
    if (!c || !kind) return 0;
    const safeSpeed = Number.isFinite(speed) && speed > 0.01 ? speed : 1.0;
    const baseDur = getCharaReactionBaseDuration(kind);
    c.reaction = {
      kind,
      elapsedBase: 0,
      baseDuration: baseDur,
      speed: safeSpeed,
    };
    return baseDur / safeSpeed;
  }

  public move(tag: string, x: number, y: number, duration: number, easing?: string): void {
    const c = this.chars.get(tag);
    if (!c) return;
    const type = parsePosMoveType(easing, 'LINEARTARGET');
    c.hasCustomY = true;
    c.arc = null;
    c.moveX = { start: c.x, param: x, elapsed: 0, duration, type };
    c.moveY = { start: c.y, param: y, elapsed: 0, duration, type };
  }

  public moveAxis(tag: string, axisRaw: string, val: number, duration: number, easing?: string): void {
    const c = this.chars.get(tag);
    if (!c) return;
    const type = parsePosMoveType(easing, 'SET');
    const dur = type === 'SET' || type === 'ADD' ? 0 : duration;
    const ax = (axisRaw || 'X').trim().toUpperCase();
    const isRel =
      type === 'ADD' || type === 'LINEAR' || type === 'EASEIN' || type === 'EASEOUT' || type === 'EASEINOUT';
    c.arc = null;

    if (ax === 'X' || ax === 'XY' || ax === 'LEFTD' || ax === 'RIGHTD' || ax === 'LEFTT' || ax === 'RIGHTT') {
      let paramX = val;
      if (ax === 'LEFTD') paramX = val - 200.0;
      else if (ax === 'RIGHTD') paramX = val + 200.0;
      else if (ax === 'LEFTT') paramX = val - 300.0;
      else if (ax === 'RIGHTT') paramX = val + 300.0;

      c.moveX = { start: c.x, param: paramX, elapsed: 0, duration: dur, type };
      if (dur <= 0) {
        c.x = evalPosMoveScalar(type, c.x, paramX, 0, 0).value;
        c.moveX = null;
      }
    }

    if (ax === 'Y' || ax === 'XY' || ax === 'CHARAHEIGHT') {
      c.hasCustomY = true;
      const paramY = ax === 'CHARAHEIGHT' && !isRel ? val + c.defaultHeight : val;
      c.moveY = { start: c.y, param: paramY, elapsed: 0, duration: dur, type };
      if (dur <= 0) {
        c.y = evalPosMoveScalar(type, c.y, paramY, 0, 0).value;
        c.moveY = null;
      }
    }
  }

  public arcMove(tag: string, endX: number, endY: number, midX: number, midY: number, duration: number): void {
    const c = this.chars.get(tag);
    if (!c) return;
    c.moveX = null;
    c.moveY = null;
    c.arc = {
      start: [c.x, c.y],
      end: [endX, endY],
      mid: [midX, midY],
      elapsed: 0,
      duration: Math.max(0.001, duration),
    };
  }

  public scale(tag: string, sx: number, sy: number, duration: number, easing?: string): void {
    const c = this.chars.get(tag);
    if (!c) return;
    const type = parsePosMoveType(easing, 'LINEARTARGET');
    c.scaleXTween = { start: c.scaleX, param: sx, elapsed: 0, duration, type };
    c.scaleYTween = { start: c.scaleY, param: sy, elapsed: 0, duration, type };
  }

  public rotate(tag: string, degZ: number, duration: number, easing?: string): void {
    const c = this.chars.get(tag);
    if (!c) return;
    const type = parsePosMoveType(easing, 'LINEARTARGET');
    c.rotateTween = { start: c.rotateDeg, param: degZ, elapsed: 0, duration, type };
  }

  public shake(tag: string, ampX: number, ampY: number, duration: number, count = 4, loop = false): void {
    const c = this.chars.get(tag);
    if (!c) return;
    c.shake = { ampX, ampY, elapsed: 0, duration: Math.max(0.05, duration), count: Math.max(1, count), loop };
  }

  public stopShake(tag?: string): void {
    if (!tag) {
      for (const c of this.chars.values()) c.shake = null;
      return;
    }
    const c = this.chars.get(tag);
    if (c) c.shake = null;
  }

  public jump(tag: string, height: number, duration: number, count = 1, loop = false): void {
    const c = this.chars.get(tag);
    if (!c) return;
    c.jump = { height, elapsed: 0, duration: Math.max(0.05, duration), count: Math.max(1, count), loop };
  }

  public stopJump(tag?: string): void {
    if (!tag) {
      for (const c of this.chars.values()) c.jump = null;
      return;
    }
    const c = this.chars.get(tag);
    if (c) c.jump = null;
  }

  public reset(): void {
    this.chars.clear();
  }

  public isAnimating(): boolean {
    for (const c of this.chars.values()) {
      if (
        c.alphaTween ||
        c.focusTween ||
        c.tintTween ||
        c.moveX ||
        c.moveY ||
        c.arc ||
        c.scaleXTween ||
        c.scaleYTween ||
        c.rotateTween ||
        c.reaction ||
        (c.shake && !c.shake.loop) ||
        (c.jump && !c.jump.loop)
      ) {
        return true;
      }
    }
    return false;
  }

  private finishCharAnimations(c: CharaRuntimeItem): void {
    if (c.alphaTween) {
      c.alpha = c.alphaTween.to;
      if (c.alpha <= 0) c.visible = false;
      c.alphaTween = null;
    }
    if (c.focusTween) {
      c.focusMul = c.focusTween.to;
      c.focusTween = null;
    }
    if (c.tintTween) {
      c.tint = [...c.tintTween.to];
      c.tintTween = null;
    }
    if (c.moveX) {
      c.x = evalPosMoveScalar(c.moveX.type, c.moveX.start, c.moveX.param, c.moveX.duration, c.moveX.duration).value;
      c.moveX = null;
    }
    if (c.moveY) {
      c.y = evalPosMoveScalar(c.moveY.type, c.moveY.start, c.moveY.param, c.moveY.duration, c.moveY.duration).value;
      c.moveY = null;
    }
    if (c.arc) {
      [c.x, c.y] = c.arc.end;
      c.arc = null;
    }
    if (c.scaleXTween) {
      c.scaleX = evalPosMoveScalar(
        c.scaleXTween.type,
        c.scaleXTween.start,
        c.scaleXTween.param,
        c.scaleXTween.duration,
        c.scaleXTween.duration
      ).value;
      c.scaleXTween = null;
    }
    if (c.scaleYTween) {
      c.scaleY = evalPosMoveScalar(
        c.scaleYTween.type,
        c.scaleYTween.start,
        c.scaleYTween.param,
        c.scaleYTween.duration,
        c.scaleYTween.duration
      ).value;
      c.scaleYTween = null;
    }
    if (c.rotateTween) {
      c.rotateDeg = evalPosMoveScalar(
        c.rotateTween.type,
        c.rotateTween.start,
        c.rotateTween.param,
        c.rotateTween.duration,
        c.rotateTween.duration
      ).value;
      c.rotateTween = null;
    }
    c.reaction = null;
    if (c.shake && !c.shake.loop) c.shake = null;
    if (c.jump && !c.jump.loop) c.jump = null;
  }

  public finishAnimationsForTag(tag: string): void {
    const c = this.chars.get(tag);
    if (c) this.finishCharAnimations(c);
  }

  public finishAnimations(): void {
    for (const c of this.chars.values()) {
      this.finishCharAnimations(c);
    }
  }

  public snapshot(): CharaInstanceSnapshot[] {
    return Array.from(this.chars.values()).map((c) => ({
      tag: c.tag,
      charaId: c.charaId,
      manifestUrl: c.manifestUrl,
      visible: c.visible,
      alpha: c.alpha,
      x: c.x,
      y: c.y,
      scaleX: c.scaleX,
      scaleY: c.scaleY,
      rotateDeg: c.rotateDeg,
      priority: c.priority,
      face: c.face,
      pose: c.pose,
      mask: c.mask,
      item: c.item,
      emotion: c.emotion,
      emotionUrl: c.emotionUrl,
      materialMode: c.materialMode,
      materialValue: c.materialValue,
      focused: c.focused,
      tint: [...c.tint],
      grayscale: c.grayscale,
      sepia: c.sepia,
      blur: c.blur,
    }));
  }

  public async restore(snaps: CharaInstanceSnapshot[]): Promise<void> {
    const nextTags = new Set(snaps.map((s) => s.tag));
    for (const key of Array.from(this.chars.keys())) {
      if (!nextTags.has(key)) this.chars.delete(key);
    }
    await Promise.all(
      snaps.map(async (s) => {
        await this.loadCharacter(s.tag, s.charaId, s.manifestUrl);
        const cur = this.chars.get(s.tag);
        if (cur) {
          Object.assign(cur, {
            ...s,
            displayedFace: s.face,
            focusMul: s.focused ? 1.0 : UNFOCUSED_BRIGHTNESS,
            focusTween: null,
            tintTween: null,
            tint: [...s.tint],
            alphaTween: null,
            moveX: null,
            moveY: null,
            arc: null,
            scaleXTween: null,
            scaleYTween: null,
            rotateTween: null,
            shake: null,
            jump: null,
            reaction: null,
            blinkRemain: 0,
          });
          if (s.emotion && s.emotionUrl) {
            await this.setEmotion(s.tag, s.emotion, s.emotionUrl);
          }
        }
      })
    );
  }

  public update(dt: number, camera: Camera2DState): void {
    for (const c of this.chars.values()) {
      if (c.alphaTween) {
        c.alphaTween.elapsed += dt;
        const p = Math.min(1, c.alphaTween.elapsed / c.alphaTween.duration);
        c.alpha = c.alphaTween.start + (c.alphaTween.to - c.alphaTween.start) * p;
        if (p >= 1) {
          c.alphaTween = null;
          if (c.alpha <= 0) c.visible = false;
        }
      }
      if (c.focusTween) {
        c.focusTween.elapsed += dt;
        const p = Math.min(1, c.focusTween.elapsed / c.focusTween.duration);
        c.focusMul = c.focusTween.start + (c.focusTween.to - c.focusTween.start) * p;
        if (p >= 1) c.focusTween = null;
      }
      if (c.tintTween) {
        c.tintTween.elapsed += dt;
        const p = Math.min(1, c.tintTween.elapsed / c.tintTween.duration);
        c.tint = [
          c.tintTween.start[0] + (c.tintTween.to[0] - c.tintTween.start[0]) * p,
          c.tintTween.start[1] + (c.tintTween.to[1] - c.tintTween.start[1]) * p,
          c.tintTween.start[2] + (c.tintTween.to[2] - c.tintTween.start[2]) * p,
          c.tintTween.start[3] + (c.tintTween.to[3] - c.tintTween.start[3]) * p,
        ];
        if (p >= 1) c.tintTween = null;
      }
      if (c.moveX) {
        c.moveX.elapsed += dt;
        const r = evalPosMoveScalar(c.moveX.type, c.moveX.start, c.moveX.param, c.moveX.elapsed, c.moveX.duration);
        c.x = r.value;
        if (r.done) c.moveX = null;
      }
      if (c.moveY) {
        c.moveY.elapsed += dt;
        const r = evalPosMoveScalar(c.moveY.type, c.moveY.start, c.moveY.param, c.moveY.elapsed, c.moveY.duration);
        c.y = r.value;
        if (r.done) c.moveY = null;
      }
      if (c.arc) {
        c.arc.elapsed += dt;
        const p = Math.min(1, c.arc.elapsed / c.arc.duration);
        [c.x, c.y] = calArcRoute2D(c.arc.start, c.arc.end, c.arc.mid, p);
        if (p >= 1) c.arc = null;
      }
      if (c.scaleXTween) {
        c.scaleXTween.elapsed += dt;
        const r = evalPosMoveScalar(
          c.scaleXTween.type,
          c.scaleXTween.start,
          c.scaleXTween.param,
          c.scaleXTween.elapsed,
          c.scaleXTween.duration
        );
        c.scaleX = r.value;
        if (r.done) c.scaleXTween = null;
      }
      if (c.scaleYTween) {
        c.scaleYTween.elapsed += dt;
        const r = evalPosMoveScalar(
          c.scaleYTween.type,
          c.scaleYTween.start,
          c.scaleYTween.param,
          c.scaleYTween.elapsed,
          c.scaleYTween.duration
        );
        c.scaleY = r.value;
        if (r.done) c.scaleYTween = null;
      }
      if (c.rotateTween) {
        c.rotateTween.elapsed += dt;
        const r = evalPosMoveScalar(
          c.rotateTween.type,
          c.rotateTween.start,
          c.rotateTween.param,
          c.rotateTween.elapsed,
          c.rotateTween.duration
        );
        c.rotateDeg = r.value;
        if (r.done) c.rotateTween = null;
      }
      if (c.reaction) {
        c.reaction.elapsedBase += dt * c.reaction.speed;
        if (c.reaction.elapsedBase >= c.reaction.baseDuration) {
          c.reaction = null;
        }
      }
      if (c.shake) {
        c.shake.elapsed += dt;
        if (!c.shake.loop && c.shake.elapsed >= c.shake.duration) c.shake = null;
      }
      if (c.jump) {
        c.jump.elapsed += dt;
        if (!c.jump.loop && c.jump.elapsed >= c.jump.duration) c.jump = null;
      }

      // Natural auto eye-blink (`Normal` -> `Normal/Closed`, 7±2s period, 0.15s close)
      if (c.visible && c.face === 'NORMAL' && dt > 0) {
        if (c.blinkRemain > 0) {
          c.blinkRemain = Math.max(0, c.blinkRemain - dt);
        } else {
          c.blinkTimer += dt;
          if (c.blinkTimer >= c.nextBlinkInterval) {
            c.blinkTimer = 0;
            c.nextBlinkInterval = this.nextBlinkIntervalSec();
            c.blinkRemain = 0.15;
          }
        }
      } else if (c.face !== 'NORMAL') {
        c.blinkRemain = 0;
      }

      if (c.emotion) {
        c.emoElapsed += dt;
        if (c.emoData && !c.emoData.loop && c.emoElapsed >= Math.max(0.1, c.emoData.duration || 1.0)) {
          c.emotion = null;
          c.emotionUrl = null;
          c.emoData = null;
          c.emoElapsed = 0;
        }
      }
    }
    this.render(camera);
  }

  private resolvePoseTransform(c: CharaRuntimeItem): {
    dx: number;
    dy: number;
    sx: number;
    sy: number;
    rot: number;
  } {
    // Ground-truth `PoseChangeAnimator`: NEVER fabricate ±2.2° tilt; use only real extracted pose offsets (default identity)
    const poses = c.manifest?.poses;
    if (!poses) return { dx: 0, dy: 0, sx: 1, sy: 1, rot: 0 };
    const pKey = c.pose.toUpperCase();
    const numKey = pKey.replace(/^POSE0?/, '') || '0';
    const entry = poses[pKey] ?? poses[numKey];
    if (!entry) return { dx: 0, dy: 0, sx: 1, sy: 1, rot: 0 };
    return {
      dx: entry.offsetX ?? 0,
      dy: entry.offsetY ?? 0,
      sx: entry.scaleX ?? 1,
      sy: entry.scaleY ?? 1,
      rot: entry.rotateZ ?? 0,
    };
  }

  private resolvePoseLayers(c: CharaRuntimeItem): CharaStandExpressionLayer[] | undefined {
    const m = c.manifest;
    if (!m) return undefined;
    const pKey = (c.pose || 'POSE00').toUpperCase();
    const numKey = pKey.replace(/^POSE0?/, '') || '0';
    if (m.poseLayers) {
      const hit = m.poseLayers[pKey] ?? m.poseLayers[numKey];
      if (hit && hit.length > 0) return hit;
    }
    const fromPoses = m.poses?.[pKey]?.layers ?? m.poses?.[numKey]?.layers;
    if (fromPoses && fromPoses.length > 0) return fromPoses;
    return undefined;
  }

  private resolveBlinkOverlayLayers(c: CharaRuntimeItem): CharaStandExpressionLayer[] | undefined {
    const m = c.manifest;
    if (!m || c.blinkRemain <= 0 || c.face !== 'NORMAL') return undefined;
    const cand =
      m.blinkFaces?.NORMAL ??
      m.faces?.CLOSED ??
      m.faces?.EYECLOSE;
    if (cand && this.areLayersReady(c.baseDir, cand)) {
      return cand;
    }
    return undefined;
  }

  private drawLayerList(
    ctx: CanvasRenderingContext2D,
    baseDir: string,
    layers: CharaStandExpressionLayer[] | undefined,
    unit: number,
    useExplicitLayerSize: boolean,
    defaultPivotX = 0.5,
    defaultPivotY = 0.5
  ): void {
    if (!layers) return;
    for (const layer of layers) {
      const url = this.resolveRelativeUrl(baseDir, layer.url);
      const img = this.getImage(url);
      if (!img || !img.complete || img.naturalWidth <= 0) continue;
      const px = layer.pivotX ?? defaultPivotX;
      const py = layer.pivotY ?? defaultPivotY;
      const lw = (useExplicitLayerSize ? layer.width || img.naturalWidth : img.naturalWidth) * unit;
      const lh = (useExplicitLayerSize ? layer.height || img.naturalHeight : img.naturalHeight) * unit;
      const cx = (layer.x ?? 0) * unit;
      const cy = -(layer.y ?? 0) * unit;
      ctx.drawImage(img, cx - lw * px, cy - lh * (1 - py), lw, lh);
    }
  }

  private drawCharacterBodyAndFace(
    targetCtx: CanvasRenderingContext2D,
    c: CharaRuntimeItem,
    unit: number
  ): void {
    if (c.manifest) {
      const defPx = c.manifest.pivotX ?? 0.5;
      const defPy = c.manifest.pivotY ?? 0.5;
      const isPreScaledV4 = Boolean((c.manifest.schemaVersion ?? 0) >= 4 || c.manifest.layerCoordsScaled);

      // 1. BackContent (`backLayers`)
      this.drawLayerList(targetCtx, c.baseDir, c.manifest.backLayers, unit, true, defPx, defPy);

      // 2. Body (`baseLayers`)
      this.drawLayerList(targetCtx, c.baseDir, c.manifest.baseLayers, unit, true, defPx, defPy);

      // 3. FaceContent with zero-flicker fallback to `displayedFace` until target face images finish decoding
      const desiredKey = this.findFaceKey(c.manifest, c.face);
      let activeFaceKey = desiredKey;
      if (desiredKey && this.areLayersReady(c.baseDir, c.manifest.faces[desiredKey])) {
        c.displayedFace = desiredKey.toUpperCase();
      } else {
        const prevKey = this.findFaceKey(c.manifest, c.displayedFace);
        if (prevKey && this.areLayersReady(c.baseDir, c.manifest.faces[prevKey])) {
          activeFaceKey = prevKey;
        }
      }

      if (activeFaceKey) {
        this.drawLayerList(targetCtx, c.baseDir, c.manifest.faces[activeFaceKey], unit, isPreScaledV4, 0.5, 0.5);
      }

      // 4. Natural 7±2s `Normal/Closed` blink overlay
      const blinkLayers = this.resolveBlinkOverlayLayers(c);
      if (blinkLayers) {
        this.drawLayerList(targetCtx, c.baseDir, blinkLayers, unit, isPreScaledV4, 0.5, 0.5);
      }

      // 5. Mask, Item, & FrontContent (`Pose01..03`)
      if (c.mask && c.manifest.masks?.[c.mask]) {
        this.drawLayerList(targetCtx, c.baseDir, c.manifest.masks[c.mask], unit, isPreScaledV4, 0.5, 0.5);
      }
      if (c.item && c.manifest.items?.[c.item]) {
        this.drawLayerList(targetCtx, c.baseDir, c.manifest.items[c.item], unit, isPreScaledV4, 0.5, 0.5);
      }
      const poseLayers = this.resolvePoseLayers(c);
      if (poseLayers) {
        this.drawLayerList(targetCtx, c.baseDir, poseLayers, unit, isPreScaledV4, defPx, defPy);
      }
    } else if (c.legacy?.files?.body) {
      const bodyImg = this.getImage(this.resolveRelativeUrl(c.baseDir, c.legacy.files.body));
      if (bodyImg && bodyImg.complete && bodyImg.naturalWidth > 0) {
        const bw = (c.legacy.bodyRect?.sizeDelta?.x ?? bodyImg.naturalWidth) * unit;
        const bh = (c.legacy.bodyRect?.sizeDelta?.y ?? bodyImg.naturalHeight) * unit;
        const bx = (c.legacy.bodyRect?.anchoredPosition?.x ?? 0) * unit;
        const by = -(c.legacy.bodyRect?.anchoredPosition?.y ?? 0) * unit;
        const px = c.legacy.bodyRect?.pivot?.x ?? 0.5;
        const py = c.legacy.bodyRect?.pivot?.y ?? 0.5;
        targetCtx.drawImage(bodyImg, bx - bw * px, by - bh * (1 - py), bw, bh);

        const faces = c.legacy.files.faces || {};
        let fKey = Object.keys(faces).find((k) => k.toUpperCase() === c.face) || Object.keys(faces)[0];
        if (fKey) {
          let faceFile = faces[fKey];
          let faceImg = this.getImage(this.resolveRelativeUrl(c.baseDir, faceFile));
          if (!faceImg || !faceImg.complete || faceImg.naturalWidth <= 0) {
            const fbKey = Object.keys(faces).find((k) => k.toUpperCase() === c.displayedFace);
            if (fbKey) {
              fKey = fbKey;
              faceFile = faces[fbKey];
              faceImg = this.getImage(this.resolveRelativeUrl(c.baseDir, faceFile));
            }
          } else {
            c.displayedFace = fKey.toUpperCase();
          }
          if (faceImg && faceImg.complete && faceImg.naturalWidth > 0) {
            const fSize = c.legacy.faceSizes?.[faceFile] ?? {
              x: faceImg.naturalWidth,
              y: faceImg.naturalHeight,
            };
            const fw = fSize.x * unit;
            const fh = fSize.y * unit;
            const fx = (c.legacy.faceContentRect?.anchoredPosition?.x ?? 0) * unit;
            const fy = -(c.legacy.faceContentRect?.anchoredPosition?.y ?? 0) * unit;
            targetCtx.drawImage(faceImg, fx - fw * 0.5, fy - fh * 0.5, fw, fh);
          }
        }
      }
    }
  }

  private drawEmotion2D(
    ctx: CanvasRenderingContext2D,
    c: CharaRuntimeItem,
    unit: number
  ): void {
    if (!c.emotion || !c.emotionUrl) return;
    const emoAnchor = c.manifest?.anchors?.emotion;
    const baseAnchorX = emoAnchor?.x ?? 120;
    const baseAnchorY = emoAnchor?.y ?? 340;

    if (c.emoData && c.emoData.parts && c.emoData.parts.length > 0) {
      const doc = c.emoData;
      const slash = c.emotionUrl.lastIndexOf('/');
      const emoBase = slash !== -1 ? c.emotionUrl.slice(0, slash + 1) : '';
      const dur = Math.max(0.05, doc.duration || 1.0);
      const t = doc.loop ? c.emoElapsed % dur : Math.min(c.emoElapsed, dur);
      const placeOff = doc.placeOffset ?? [0, 0];

      // Evaluate Place container animation tracks if present
      let placeX = placeOff[0];
      let placeY = placeOff[1];
      let placeSx = 1;
      let placeSy = 1;
      let placeRot = 0;
      let placeAlpha = 1;

      for (const trk of doc.keyframes || []) {
        if (trk.path === 'Place' || trk.path === '') {
          const v = evalEmoTrack(trk.keyframes, t);
          if (trk.property.endsWith('Position.x')) placeX = v;
          else if (trk.property.endsWith('Position.y')) placeY = v;
          else if (trk.property.endsWith('Scale.x')) placeSx = v;
          else if (trk.property.endsWith('Scale.y')) placeSy = v;
          else if (trk.property.endsWith('EulerAngles.z') || trk.property === 'rotationZ') placeRot = v;
          else if (trk.property.endsWith('.a') || trk.property === 'alpha') placeAlpha = v;
        }
      }

      ctx.save();
      ctx.filter = 'none';
      ctx.translate((baseAnchorX + placeX) * unit, -(baseAnchorY + placeY) * unit);
      if (placeRot) ctx.rotate((-placeRot * Math.PI) / 180);
      ctx.scale(placeSx, placeSy);

      for (const part of doc.parts) {
        const imgUrl = this.resolveRelativeUrl(emoBase, part.url);
        const img = this.getImage(imgUrl);
        if (!img || !img.complete || img.naturalWidth <= 0) continue;

        let px = part.x ?? 0;
        let py = part.y ?? 0;
        let sx = part.scaleX ?? 1;
        let sy = part.scaleY ?? 1;
        let rot = part.rotationZ ?? 0;
        let alpha = part.alpha ?? 1;
        let active = part.active !== false;

        const pPath = part.path ?? part.name;
        for (const trk of doc.keyframes || []) {
          if (trk.path === pPath || trk.path.endsWith(`/${part.name}`) || trk.path === part.name) {
            const v = evalEmoTrack(trk.keyframes, t);
            const prop = trk.property;
            if (prop.endsWith('Position.x')) px = v;
            else if (prop.endsWith('Position.y')) py = v;
            else if (prop.endsWith('Scale.x')) sx = v;
            else if (prop.endsWith('Scale.y')) sy = v;
            else if (prop.endsWith('EulerAngles.z') || prop === 'rotationZ') rot = v;
            else if (prop.endsWith('.a') || prop === 'alpha') alpha = v;
            else if (prop === 'active' || prop === 'm_IsActive') active = v >= 0.5;
          }
        }

        if (!active || alpha * placeAlpha <= 0.004) continue;
        // Subtle entrance pop when no keyframes exist in the prefab
        const defaultPop =
          !doc.keyframes || doc.keyframes.length === 0
            ? Math.sin(Math.min(1, c.emoElapsed / 0.25) * Math.PI) * 14
            : 0;

        const w = (part.width || img.naturalWidth) * unit;
        const h = (part.height || img.naturalHeight) * unit;
        const pivX = part.pivotX ?? 0.5;
        const pivY = part.pivotY ?? 0.5;

        ctx.save();
        ctx.globalAlpha *= Math.max(0, Math.min(1, alpha * placeAlpha));
        ctx.translate(px * unit, -(py + defaultPop) * unit);
        if (rot) ctx.rotate((-rot * Math.PI) / 180);
        ctx.scale(sx, sy);
        ctx.drawImage(img, -w * pivX, -h * (1 - pivY), w, h);
        ctx.restore();
      }

      ctx.restore();
      return;
    }

    if (!c.emotionUrl.toLowerCase().endsWith('.json')) {
      const emoImg = this.getImage(c.emotionUrl);
      if (emoImg && emoImg.complete && emoImg.naturalWidth > 0) {
        const bounce = Math.sin(Math.min(1, c.emoElapsed / 0.3) * Math.PI) * 16 * unit;
        const ew = emoImg.naturalWidth * unit;
        const eh = emoImg.naturalHeight * unit;
        ctx.save();
        ctx.filter = 'none';
        ctx.drawImage(
          emoImg,
          baseAnchorX * unit - ew * 0.5,
          -baseAnchorY * unit - eh * 0.5 - bounce,
          ew,
          eh
        );
        ctx.restore();
      }
    }
  }

  public render(camera: Camera2DState): void {
    this.lastCamera = camera;
    const ctx = this.ctx;
    if (!ctx) return;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);

    const visibleChars = Array.from(this.chars.values())
      .filter((c) => c.visible && c.alpha > 0.002)
      .sort((a, b) => a.priority - b.priority);

    if (visibleChars.length === 0) return;
    const unit = h / STAGE_LOGICAL_HEIGHT;

    for (const c of visibleChars) {
      let shakeX = 0;
      let shakeY = 0;
      if (c.shake) {
        const p = (c.shake.elapsed / c.shake.duration) % 1;
        const decay = c.shake.loop ? 1 : 1 - p;
        const phase = p * c.shake.count * Math.PI * 2;
        shakeX = Math.sin(phase) * c.shake.ampX * decay;
        shakeY = Math.cos(phase * 1.2) * c.shake.ampY * decay;
      }
      let jumpY = 0;
      if (c.jump) {
        const p = (c.jump.elapsed / c.jump.duration) % 1;
        jumpY = Math.abs(Math.sin(p * c.jump.count * Math.PI)) * c.jump.height;
      }

      let reactX = 0;
      let reactY = 0;
      if (c.reaction) {
        const rd = evaluateCharaReaction(c.reaction.kind, c.reaction.elapsedBase);
        reactX = rd.dx;
        reactY = rd.dy;
      }

      const poseMod = this.resolvePoseTransform(c);
      const rMul = (c.tint[0] / 255) * c.focusMul;
      const gMul = (c.tint[1] / 255) * c.focusMul;
      const bMul = (c.tint[2] / 255) * c.focusMul;
      const effAlpha = Math.max(0, Math.min(1, c.alpha * (c.tint[3] / 255)));

      const isNonUniformRgbTint =
        Math.abs(rMul - gMul) > 0.004 || Math.abs(gMul - bMul) > 0.004;
      const needsOffscreenComposite = effAlpha < 0.998 || isNonUniformRgbTint;
      const offCtx = needsOffscreenComposite ? this.ensureOffscreenCtx(w, h) : null;

      const filters: string[] = [];
      if (!isNonUniformRgbTint && rMul < 0.998) {
        filters.push(`brightness(${(rMul * 100).toFixed(2)}%)`);
      }
      if (c.materialMode === 'SILHOUETTE') filters.push('brightness(0%)');
      else if (c.materialMode === 'HOLOGRAM') filters.push('hue-rotate(165deg) saturate(180%) opacity(82%)');
      else if (c.materialMode === 'MOTIONBLUR') filters.push(`blur(${(2.5 * c.materialValue).toFixed(1)}px)`);
      if (c.blur > 0.05) filters.push(`blur(${(c.blur * unit * 3).toFixed(1)}px)`);
      if (c.grayscale > 0.01) filters.push(`grayscale(${(c.grayscale * 100).toFixed(0)}%)`);
      if (c.sepia > 0.01) filters.push(`sepia(${(c.sepia * 100).toFixed(0)}%)`);
      const filterStr = filters.join(' ');

      const applyCharTransform = (tCtx: CanvasRenderingContext2D): void => {
        tCtx.translate(w * 0.5, h * 0.5);
        tCtx.scale(camera.zoom, camera.zoom);
        if (camera.rotateDeg) tCtx.rotate((camera.rotateDeg * Math.PI) / 180);
        tCtx.translate(
          (-camera.x + camera.shakeOffsetX + c.x + poseMod.dx + shakeX + reactX) * unit,
          (camera.y + camera.shakeOffsetY - (c.y + jumpY + poseMod.dy + reactY) - shakeY) * unit
        );
        const totalRot = c.rotateDeg + poseMod.rot;
        if (totalRot) tCtx.rotate((totalRot * Math.PI) / 180);
        tCtx.scale(c.scaleX * poseMod.sx, c.scaleY * poseMod.sy);
      };

      if (offCtx && this.offscreenCanvas) {
        // Offscreen `alpha = 1.0` full-character composite prevents Body-through-Face double-feature ghosting!
        offCtx.clearRect(0, 0, w, h);
        offCtx.save();
        offCtx.globalAlpha = 1.0;
        applyCharTransform(offCtx);
        this.drawCharacterBodyAndFace(offCtx, c, unit);
        offCtx.restore();

        if (isNonUniformRgbTint) {
          const scratchCtx = this.ensureTintScratchCtx(w, h);
          if (scratchCtx && this.tintScratchCanvas) {
            scratchCtx.clearRect(0, 0, w, h);
            scratchCtx.drawImage(this.offscreenCanvas, 0, 0);
            offCtx.save();
            offCtx.globalCompositeOperation = 'multiply';
            offCtx.fillStyle = `rgb(${Math.round(rMul * 255)}, ${Math.round(gMul * 255)}, ${Math.round(bMul * 255)})`;
            offCtx.fillRect(0, 0, w, h);
            offCtx.globalCompositeOperation = 'destination-in';
            offCtx.drawImage(this.tintScratchCanvas, 0, 0);
            offCtx.restore();
          }
        }

        ctx.save();
        ctx.globalAlpha = effAlpha;
        if (filterStr) ctx.filter = filterStr;
        ctx.drawImage(this.offscreenCanvas, 0, 0);
        ctx.restore();

        if (c.emotion && c.emotionUrl) {
          ctx.save();
          ctx.globalAlpha = Math.max(0, Math.min(1, c.alpha));
          applyCharTransform(ctx);
          this.drawEmotion2D(ctx, c, unit);
          ctx.restore();
        }
      } else {
        ctx.save();
        ctx.globalAlpha = effAlpha;
        if (filterStr) ctx.filter = filterStr;
        applyCharTransform(ctx);
        this.drawCharacterBodyAndFace(ctx, c, unit);
        this.drawEmotion2D(ctx, c, unit);
        ctx.restore();
      }
    }
  }

  public dispose(): void {
    this.chars.clear();
    this.imageCache.clear();
    this.manifestCache.clear();
    this.emotionJsonCache.clear();
    this.offscreenCanvas = null;
    this.offscreenCtx = null;
    this.tintScratchCanvas = null;
    this.tintScratchCtx = null;
  }
}
