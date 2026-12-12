import type { StillAssetJson, SubImageMeta } from '../types/contracts';
import {
  calArcRoute2D,
  evalPosMoveScalar,
  parsePosMoveType,
  type PosMoveType,
} from '../engine/easing';
import { STAGE_LOGICAL_HEIGHT, STAGE_LOGICAL_WIDTH, type Camera2DState } from './Bg2DLayer';

export type LineworkPresetKey =
  | 'BlackLight'
  | 'BlackMiddle'
  | 'BlackStrong'
  | 'WhiteLight'
  | 'WhiteMiddle'
  | 'WhiteStrong';

export interface LineworkPresetSpec {
  radialAngle?: number;
  radialScopIn: number;
  radialScopOut: number;
  radialSize: number;
  radialSpeed: number;
  radialWaveForm?: number;
  color: [number, number, number, number];
  frames?: string[];
}

const BUILTIN_LINEWORK_PRESETS: Record<LineworkPresetKey, LineworkPresetSpec> = {
  BlackLight: { radialScopIn: 0.44, radialScopOut: 0.72, radialSize: 48, radialSpeed: 14, color: [0.06, 0.05, 0.09, 0.55] },
  BlackMiddle: { radialScopIn: 0.36, radialScopOut: 0.68, radialSize: 72, radialSpeed: 20, color: [0.06, 0.05, 0.09, 0.75] },
  BlackStrong: { radialScopIn: 0.27, radialScopOut: 0.64, radialSize: 108, radialSpeed: 28, color: [0.05, 0.04, 0.08, 0.92] },
  WhiteLight: { radialScopIn: 0.44, radialScopOut: 0.72, radialSize: 48, radialSpeed: 14, color: [1.0, 1.0, 1.0, 0.55] },
  WhiteMiddle: { radialScopIn: 0.36, radialScopOut: 0.68, radialSize: 72, radialSpeed: 20, color: [1.0, 1.0, 1.0, 0.76] },
  WhiteStrong: { radialScopIn: 0.27, radialScopOut: 0.64, radialSize: 108, radialSpeed: 28, color: [1.0, 1.0, 1.0, 0.94] },
};

export function normalizeLineworkPreset(colorOrStyle = 'White', intensity = 'Middle'): LineworkPresetKey {
  const combined = `${colorOrStyle || ''}${intensity || ''}`.toLowerCase();
  const isBlack = combined.includes('black') || combined.includes('dark');
  const isLight = combined.includes('light') || combined.includes('weak');
  const isStrong = combined.includes('strong') || combined.includes('hard') || combined.includes('heavy');
  const prefix = isBlack ? 'Black' : 'White';
  const tier = isLight ? 'Light' : isStrong ? 'Strong' : 'Middle';
  return `${prefix}${tier}` as LineworkPresetKey;
}

export interface Sprite2DItemSnapshot {
  tag: string;
  kind: 'subimage' | 'still' | 'prefab' | 'linework';
  assetId: string;
  url: string;
  nativeWidth: number;
  nativeHeight: number;
  stillStateId: string;
  visible: boolean;
  alpha: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotateDeg: number;
  priority: number;
}

interface RuntimeSprite2DItem extends Sprite2DItemSnapshot {
  stillMeta: StillAssetJson | null;
  baseDir: string;
  alphaTween: { start: number; to: number; elapsed: number; duration: number } | null;
  moveX: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  moveY: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  arc: { start: [number, number]; end: [number, number]; mid: [number, number]; elapsed: number; duration: number } | null;
  scaleXTween: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  scaleYTween: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  rotateTween: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null;
  shake: { ampX: number; ampY: number; elapsed: number; duration: number; count: number; loop: boolean } | null;
  jump: { height: number; elapsed: number; duration: number; count: number; loop: boolean } | null;
}

/**
 * Renders 2D EventStills (`still*`), native-sized SubImages (`subimage*` + direct `localScale`),
 * 2D Effect Prefabs (`prefab*` / `prefabui*`), and `linework` comic speedlines.
 */
export class StillUiLayer {
  public readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private items = new Map<string, RuntimeSprite2DItem>();
  private imageCache = new Map<string, HTMLImageElement>();
  private stillJsonCache = new Map<string, Promise<StillAssetJson | null>>();
  private lineworkPresets: Record<string, LineworkPresetSpec> | null = null;
  private lineworkJsonLoaded = false;
  private animClock = 0;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'stage-layer stage-still-ui-layer';
    this.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:35;';
    this.ctx = this.canvas.getContext('2d');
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
      if (this.items.size > 0) {
        this.render(this.lastCamera);
      }
    }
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

  /**
   * Creates a `subimage` strictly at its native pixel dimensions (`SubImageBase.prefab` `SetNativeSize()`)
   * so `scale,SUBIMAGE,tag,0,150,150` on a 20x20 color swatch renders at `3000x3000` logical units!
   */
  public createSubImage(
    tag: string,
    assetPath: string,
    metaOrUrl: SubImageMeta | string,
    initialAlpha = 1,
    priority = 10
  ): void {
    const meta: SubImageMeta =
      typeof metaOrUrl === 'string' ? { url: metaOrUrl, width: 0, height: 0 } : metaOrUrl;
    if (meta.url) this.getImage(meta.url);
    this.items.set(tag, {
      tag,
      kind: 'subimage',
      assetId: assetPath,
      url: meta.url,
      nativeWidth: meta.width || 0,
      nativeHeight: meta.height || 0,
      stillStateId: '1',
      visible: true,
      alpha: Math.max(0, Math.min(1, initialAlpha)),
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotateDeg: 0,
      priority,
      stillMeta: null,
      baseDir: '',
      alphaTween: null,
      moveX: null,
      moveY: null,
      arc: null,
      scaleXTween: null,
      scaleYTween: null,
      rotateTween: null,
      shake: null,
      jump: null,
    });
  }

  public async loadStill(tag: string, stillId: string, stillUrlOrJson: string): Promise<void> {
    const slash = stillUrlOrJson.lastIndexOf('/');
    const baseDir = slash !== -1 ? stillUrlOrJson.slice(0, slash + 1) : '';
    const isJson = stillUrlOrJson.endsWith('.json');
    const entry: RuntimeSprite2DItem = {
      tag,
      kind: 'still',
      assetId: stillId,
      url: isJson ? '' : stillUrlOrJson,
      nativeWidth: STAGE_LOGICAL_WIDTH,
      nativeHeight: STAGE_LOGICAL_HEIGHT,
      stillStateId: '0',
      visible: false,
      alpha: 0,
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotateDeg: 0,
      priority: 30,
      stillMeta: null,
      baseDir,
      alphaTween: null,
      moveX: null,
      moveY: null,
      arc: null,
      scaleXTween: null,
      scaleYTween: null,
      rotateTween: null,
      shake: null,
      jump: null,
    };
    this.items.set(tag, entry);

    if (isJson) {
      let pending = this.stillJsonCache.get(stillUrlOrJson);
      if (!pending) {
        pending = fetch(stillUrlOrJson)
          .then((r) => (r.ok ? (r.json() as Promise<StillAssetJson>) : null))
          .catch(() => null);
        this.stillJsonCache.set(stillUrlOrJson, pending);
      }
      const meta = await pending;
      const cur = this.items.get(tag);
      if (cur && meta) {
        cur.stillMeta = meta;
        cur.nativeWidth = meta.width || STAGE_LOGICAL_WIDTH;
        cur.nativeHeight = meta.height || STAGE_LOGICAL_HEIGHT;
        for (const layer of meta.layers || []) {
          const lUrl = layer.url.startsWith('/') ? layer.url : `${baseDir}${layer.url}`;
          this.getImage(lUrl);
        }
      }
    } else if (stillUrlOrJson) {
      this.getImage(stillUrlOrJson);
    }
  }

  public changeStillState(tag: string, stateId: string | number): void {
    const item = this.items.get(tag);
    if (item) item.stillStateId = String(stateId);
  }

  public createPrefabEffect(tag: string, effectName: string, url = '', x = 0, y = 0, priority = 50): void {
    if (url) this.getImage(url);
    this.items.set(tag, {
      tag,
      kind: 'prefab',
      assetId: effectName,
      url,
      nativeWidth: STAGE_LOGICAL_WIDTH,
      nativeHeight: STAGE_LOGICAL_HEIGHT,
      stillStateId: '0',
      visible: false,
      alpha: 0,
      x,
      y,
      scaleX: 1,
      scaleY: 1,
      rotateDeg: 0,
      priority,
      stillMeta: null,
      baseDir: '',
      alphaTween: null,
      moveX: null,
      moveY: null,
      arc: null,
      scaleXTween: null,
      scaleYTween: null,
      rotateTween: null,
      shake: null,
      jump: null,
    });
  }

  public setLinework(
    enabled: boolean,
    colorOrStyle = 'White',
    intensity = '',
    baseDataUrl = '/data'
  ): void {
    const tag = '__linework__';
    if (!enabled) {
      this.items.delete(tag);
      return;
    }
    const hasExplicitCombined = /(?:light|middle|strong)/i.test(colorOrStyle);
    const presetKey = normalizeLineworkPreset(
      colorOrStyle,
      hasExplicitCombined ? '' : intensity || 'Middle'
    );

    if (!this.lineworkJsonLoaded && typeof fetch !== 'undefined') {
      this.lineworkJsonLoaded = true;
      const lwUrl = `${baseDataUrl.replace(/\/+$/, '')}/shared/ui/linework.json`;
      void fetch(lwUrl)
        .then((r) => (r.ok ? r.json() : null))
        .then((doc) => {
          const map = (doc?.presets ?? doc) as Record<string, LineworkPresetSpec> | null;
          if (map && typeof map === 'object') {
            this.lineworkPresets = map;
            for (const spec of Object.values(map)) {
              for (const fUrl of spec?.frames ?? []) {
                if (fUrl) this.getImage(fUrl);
              }
            }
          }
        })
        .catch(() => {});
    }

    this.items.set(tag, {
      tag,
      kind: 'linework',
      assetId: presetKey,
      url: '',
      nativeWidth: STAGE_LOGICAL_WIDTH,
      nativeHeight: STAGE_LOGICAL_HEIGHT,
      stillStateId: '1',
      visible: true,
      alpha: 1.0,
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotateDeg: 0,
      priority: 65,
      stillMeta: null,
      baseDir: '',
      alphaTween: null,
      moveX: null,
      moveY: null,
      arc: null,
      scaleXTween: null,
      scaleYTween: null,
      rotateTween: null,
      shake: null,
      jump: null,
    });
  }

  public fadeItem(tag: string, fromAlpha: number | null, toAlpha: number, duration = 0): void {
    const item = this.items.get(tag);
    if (!item) return;
    if (fromAlpha !== null && Number.isFinite(fromAlpha)) {
      item.alpha = Math.max(0, Math.min(1, fromAlpha));
    }
    item.visible = true;
    const target = Math.max(0, Math.min(1, toAlpha));
    if (duration <= 0.005) {
      item.alpha = target;
      item.alphaTween = null;
      if (target <= 0) item.visible = false;
    } else {
      item.alphaTween = { start: item.alpha, to: target, elapsed: 0, duration };
    }
  }

  public deleteItem(tag?: string, kindFilter?: Sprite2DItemSnapshot['kind']): void {
    if (!tag || tag.toUpperCase() === 'ALL') {
      if (!kindFilter) {
        this.items.clear();
      } else {
        for (const [k, v] of Array.from(this.items.entries())) {
          if (v.kind === kindFilter) this.items.delete(k);
        }
      }
      return;
    }
    this.items.delete(tag);
  }

  public move(tag: string, x: number, y: number, duration: number, easing?: string): void {
    const item = this.items.get(tag);
    if (!item) return;
    const type = parsePosMoveType(easing, 'LINEARTARGET');
    item.arc = null;
    item.moveX = { start: item.x, param: x, elapsed: 0, duration, type };
    item.moveY = { start: item.y, param: y, elapsed: 0, duration, type };
  }

  public arcMove(tag: string, endX: number, endY: number, midX: number, midY: number, duration: number): void {
    const item = this.items.get(tag);
    if (!item) return;
    item.moveX = null;
    item.moveY = null;
    item.arc = {
      start: [item.x, item.y],
      end: [endX, endY],
      mid: [midX, midY],
      elapsed: 0,
      duration: Math.max(0.001, duration),
    };
  }

  public scale(tag: string, sx: number, sy: number, duration: number, easing?: string): void {
    const item = this.items.get(tag);
    if (!item) return;
    const type = parsePosMoveType(easing, 'LINEARTARGET');
    // Direct localScale multiplier — NEVER divide by 100 or clamp to 4!
    item.scaleXTween = { start: item.scaleX, param: sx, elapsed: 0, duration, type };
    item.scaleYTween = { start: item.scaleY, param: sy, elapsed: 0, duration, type };
  }

  public rotate(tag: string, degZ: number, duration: number, easing?: string): void {
    const item = this.items.get(tag);
    if (!item) return;
    const type = parsePosMoveType(easing, 'LINEARTARGET');
    item.rotateTween = { start: item.rotateDeg, param: degZ, elapsed: 0, duration, type };
  }

  public setPriority(tag: string, priority: number): void {
    const item = this.items.get(tag);
    if (item) item.priority = priority;
  }

  public shake(tag: string, ampX: number, ampY: number, duration: number, count = 4, loop = false): void {
    const item = this.items.get(tag);
    if (!item) return;
    item.shake = { ampX, ampY, elapsed: 0, duration: Math.max(0.05, duration), count: Math.max(1, count), loop };
  }

  public stopShake(tag?: string): void {
    if (!tag) {
      for (const item of this.items.values()) item.shake = null;
      return;
    }
    const item = this.items.get(tag);
    if (item) item.shake = null;
  }

  public jump(tag: string, height: number, duration: number, count = 1, loop = false): void {
    const item = this.items.get(tag);
    if (!item) return;
    item.jump = { height, elapsed: 0, duration: Math.max(0.05, duration), count: Math.max(1, count), loop };
  }

  public reset(): void {
    this.items.clear();
  }

  public isAnimating(): boolean {
    for (const it of this.items.values()) {
      if (
        it.alphaTween ||
        it.moveX ||
        it.moveY ||
        it.arc ||
        it.scaleXTween ||
        it.scaleYTween ||
        it.rotateTween ||
        (it.shake && !it.shake.loop) ||
        (it.jump && !it.jump.loop)
      ) {
        return true;
      }
    }
    return false;
  }

  private finishItemAnimations(it: RuntimeSprite2DItem): void {
    if (it.alphaTween) {
      it.alpha = it.alphaTween.to;
      if (it.alpha <= 0) it.visible = false;
      it.alphaTween = null;
    }
    if (it.moveX) {
      it.x = evalPosMoveScalar(it.moveX.type, it.moveX.start, it.moveX.param, it.moveX.duration, it.moveX.duration).value;
      it.moveX = null;
    }
    if (it.moveY) {
      it.y = evalPosMoveScalar(it.moveY.type, it.moveY.start, it.moveY.param, it.moveY.duration, it.moveY.duration).value;
      it.moveY = null;
    }
    if (it.arc) {
      [it.x, it.y] = it.arc.end;
      it.arc = null;
    }
    if (it.scaleXTween) {
      it.scaleX = evalPosMoveScalar(
        it.scaleXTween.type,
        it.scaleXTween.start,
        it.scaleXTween.param,
        it.scaleXTween.duration,
        it.scaleXTween.duration
      ).value;
      it.scaleXTween = null;
    }
    if (it.scaleYTween) {
      it.scaleY = evalPosMoveScalar(
        it.scaleYTween.type,
        it.scaleYTween.start,
        it.scaleYTween.param,
        it.scaleYTween.duration,
        it.scaleYTween.duration
      ).value;
      it.scaleYTween = null;
    }
    if (it.rotateTween) {
      it.rotateDeg = evalPosMoveScalar(
        it.rotateTween.type,
        it.rotateTween.start,
        it.rotateTween.param,
        it.rotateTween.duration,
        it.rotateTween.duration
      ).value;
      it.rotateTween = null;
    }
    if (it.shake && !it.shake.loop) it.shake = null;
    if (it.jump && !it.jump.loop) it.jump = null;
  }

  public finishAnimationsForTag(tag: string): void {
    const it = this.items.get(tag);
    if (it) this.finishItemAnimations(it);
  }

  public finishAnimations(): void {
    for (const it of this.items.values()) {
      this.finishItemAnimations(it);
    }
  }

  public snapshot(): Sprite2DItemSnapshot[] {
    return Array.from(this.items.values()).map((it) => ({
      tag: it.tag,
      kind: it.kind,
      assetId: it.assetId,
      url: it.url,
      nativeWidth: it.nativeWidth,
      nativeHeight: it.nativeHeight,
      stillStateId: it.stillStateId,
      visible: it.visible,
      alpha: it.alpha,
      x: it.x,
      y: it.y,
      scaleX: it.scaleX,
      scaleY: it.scaleY,
      rotateDeg: it.rotateDeg,
      priority: it.priority,
    }));
  }

  public async restore(snaps: Sprite2DItemSnapshot[]): Promise<void> {
    this.items.clear();
    for (const s of snaps) {
      if (s.kind === 'still') {
        await this.loadStill(s.tag, s.assetId, s.url);
      } else if (s.kind === 'subimage') {
        this.createSubImage(s.tag, s.assetId, { url: s.url, width: s.nativeWidth, height: s.nativeHeight }, s.alpha, s.priority);
      } else if (s.kind === 'linework') {
        this.setLinework(true, s.assetId);
      } else {
        this.createPrefabEffect(s.tag, s.assetId, s.url, s.x, s.y, s.priority);
      }
      const cur = this.items.get(s.tag);
      if (cur) {
        Object.assign(cur, s);
      }
    }
  }

  public update(dt: number, camera: Camera2DState): void {
    this.animClock += dt;
    for (const it of this.items.values()) {
      if (it.alphaTween) {
        it.alphaTween.elapsed += dt;
        const p = Math.min(1, it.alphaTween.elapsed / it.alphaTween.duration);
        it.alpha = it.alphaTween.start + (it.alphaTween.to - it.alphaTween.start) * p;
        if (p >= 1) {
          it.alphaTween = null;
          if (it.alpha <= 0) it.visible = false;
        }
      }
      if (it.moveX) {
        it.moveX.elapsed += dt;
        const r = evalPosMoveScalar(it.moveX.type, it.moveX.start, it.moveX.param, it.moveX.elapsed, it.moveX.duration);
        it.x = r.value;
        if (r.done) it.moveX = null;
      }
      if (it.moveY) {
        it.moveY.elapsed += dt;
        const r = evalPosMoveScalar(it.moveY.type, it.moveY.start, it.moveY.param, it.moveY.elapsed, it.moveY.duration);
        it.y = r.value;
        if (r.done) it.moveY = null;
      }
      if (it.arc) {
        it.arc.elapsed += dt;
        const p = Math.min(1, it.arc.elapsed / it.arc.duration);
        [it.x, it.y] = calArcRoute2D(it.arc.start, it.arc.end, it.arc.mid, p);
        if (p >= 1) it.arc = null;
      }
      if (it.scaleXTween) {
        it.scaleXTween.elapsed += dt;
        const r = evalPosMoveScalar(
          it.scaleXTween.type,
          it.scaleXTween.start,
          it.scaleXTween.param,
          it.scaleXTween.elapsed,
          it.scaleXTween.duration
        );
        it.scaleX = r.value;
        if (r.done) it.scaleXTween = null;
      }
      if (it.scaleYTween) {
        it.scaleYTween.elapsed += dt;
        const r = evalPosMoveScalar(
          it.scaleYTween.type,
          it.scaleYTween.start,
          it.scaleYTween.param,
          it.scaleYTween.elapsed,
          it.scaleYTween.duration
        );
        it.scaleY = r.value;
        if (r.done) it.scaleYTween = null;
      }
      if (it.rotateTween) {
        it.rotateTween.elapsed += dt;
        const r = evalPosMoveScalar(
          it.rotateTween.type,
          it.rotateTween.start,
          it.rotateTween.param,
          it.rotateTween.elapsed,
          it.rotateTween.duration
        );
        it.rotateDeg = r.value;
        if (r.done) it.rotateTween = null;
      }
      if (it.shake && !it.shake.loop && (it.shake.elapsed += dt) >= it.shake.duration) it.shake = null;
      else if (it.shake?.loop) it.shake.elapsed += dt;
      if (it.jump && !it.jump.loop && (it.jump.elapsed += dt) >= it.jump.duration) it.jump = null;
      else if (it.jump?.loop) it.jump.elapsed += dt;
    }
    this.render(camera);
  }

  private drawProceduralSpeedLines(ctx: CanvasRenderingContext2D, w: number, h: number, assetName: string): void {
    const presetKey = normalizeLineworkPreset(assetName, '');
    const spec = this.lineworkPresets?.[presetKey] ?? BUILTIN_LINEWORK_PRESETS[presetKey];

    // If extracted LineWorkUI sprite sequence frames are available, render them directly in 1920x1080 screen space!
    if (spec.frames && spec.frames.length > 0) {
      const fps = Math.max(8, spec.radialSpeed || 18);
      const frameUrl = spec.frames[Math.floor(this.animClock * fps) % spec.frames.length];
      const img = this.getImage(frameUrl);
      if (img && img.complete && img.naturalWidth > 0) {
        ctx.drawImage(img, -w * 0.5, -h * 0.5, w, h);
        return;
      }
    }

    const [cr, cg, cb, ca] = spec.color;
    const rByte = cr <= 1.01 ? Math.round(cr * 255) : Math.round(cr);
    const gByte = cg <= 1.01 ? Math.round(cg * 255) : Math.round(cg);
    const bByte = cb <= 1.01 ? Math.round(cb * 255) : Math.round(cb);
    const aNorm = ca <= 1.01 ? ca : ca / 255;

    ctx.fillStyle = `rgba(${rByte}, ${gByte}, ${bByte}, ${aNorm.toFixed(3)})`;
    const rays = Math.max(24, Math.min(180, Math.round(spec.radialSize || 72)));
    const maxR = Math.hypot(w, h) * 0.62;
    const baseInner = Math.min(w, h) * Math.max(0.16, Math.min(0.48, spec.radialScopIn || 0.36));
    const speed = Math.max(4, Math.min(60, spec.radialSpeed || 20));
    const phaseShift = Math.floor(this.animClock * speed);
    const uiScale = h / 1080;

    for (let i = 0; i < rays; i++) {
      const seed = ((i * 193 + phaseShift * 37) * 2654435761) >>> 0;
      const angle = (i / rays) * Math.PI * 2 + ((seed % 100) / 100 - 0.5) * 0.035;
      const r0 = baseInner * (0.82 + ((seed >> 8) % 38) / 100);
      const halfAngle = (0.004 + ((seed >> 16) % 14) * 0.0009) * (0.85 + 0.15 * uiScale);
      ctx.beginPath();
      ctx.moveTo(Math.cos(angle) * r0, Math.sin(angle) * r0);
      ctx.lineTo(Math.cos(angle - halfAngle) * maxR, Math.sin(angle - halfAngle) * maxR);
      ctx.lineTo(Math.cos(angle + halfAngle) * maxR, Math.sin(angle + halfAngle) * maxR);
      ctx.closePath();
      ctx.fill();
    }
  }

  public render(camera: Camera2DState): void {
    this.lastCamera = camera;
    const ctx = this.ctx;
    if (!ctx) return;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);

    const active = Array.from(this.items.values())
      .filter((it) => it.visible && it.alpha > 0.002)
      .sort((a, b) => a.priority - b.priority);

    if (active.length === 0) return;
    const unit = h / STAGE_LOGICAL_HEIGHT;

    for (const it of active) {
      if (it.kind === 'linework') {
        // `NovelLineWork.prefab` mounts on `UICanvas (1920x1080)` screen space:
        // MUST NEVER inherit 2D stage `camera.zoom / camera.x / camera.y / camera.rotateDeg`!
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, it.alpha));
        ctx.translate(w * 0.5, h * 0.5);
        this.drawProceduralSpeedLines(ctx, w, h, it.assetId);
        ctx.restore();
        continue;
      }
      let shakeX = 0;
      let shakeY = 0;
      if (it.shake) {
        const p = (it.shake.elapsed / it.shake.duration) % 1;
        const decay = it.shake.loop ? 1 : 1 - p;
        const phase = p * it.shake.count * Math.PI * 2;
        shakeX = Math.sin(phase) * it.shake.ampX * decay;
        shakeY = Math.cos(phase * 1.3) * it.shake.ampY * decay;
      }
      let jumpY = 0;
      if (it.jump) {
        const p = (it.jump.elapsed / it.jump.duration) % 1;
        jumpY = Math.abs(Math.sin(p * it.jump.count * Math.PI)) * it.jump.height;
      }

      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, it.alpha));
      ctx.translate(w * 0.5, h * 0.5);
      ctx.scale(camera.zoom, camera.zoom);
      if (camera.rotateDeg) ctx.rotate((camera.rotateDeg * Math.PI) / 180);
      ctx.translate(
        (-camera.x + camera.shakeOffsetX + it.x + shakeX) * unit,
        (camera.y + camera.shakeOffsetY - (it.y + jumpY) - shakeY) * unit
      );
      if (it.rotateDeg) ctx.rotate((it.rotateDeg * Math.PI) / 180);
      ctx.scale(it.scaleX, it.scaleY);

      if (it.kind === 'still' && it.stillMeta) {
        const states = it.stillMeta.states;
        const normNumKey = /^\d+$/.test(it.stillStateId) ? String(parseInt(it.stillStateId, 10)) : it.stillStateId;
        const rawList = states?.[it.stillStateId] ?? states?.[normNumKey] ?? null;
        const baseList = states?.['0'] ?? null;
        let activeLayerNames: string[] | null = null;
        if (rawList && rawList.length > 0) {
          const layerByName = new Map(it.stillMeta.layers.map((l) => [l.name, l]));
          const hasFullBg = rawList.some((n) => (layerByName.get(n)?.width ?? 0) >= 1900);
          activeLayerNames =
            !hasFullBg && baseList && baseList.length > 0
              ? Array.from(new Set([...baseList, ...rawList]))
              : rawList;
        } else if (baseList && baseList.length > 0) {
          activeLayerNames = baseList;
        }
        const uiUnit = h / 1080;
        for (const layer of it.stillMeta.layers) {
          if (activeLayerNames && !activeLayerNames.includes(layer.name)) continue;
          if (!activeLayerNames && layer.visible === false) continue;
          const layerAlpha = layer.alpha ?? 1;
          if (layerAlpha <= 0.002) continue;
          const lUrl = layer.url.startsWith('/') ? layer.url : `${it.baseDir}${layer.url}`;
          const img = this.getImage(lUrl);
          if (!img || !img.complete || img.naturalWidth <= 0) continue;
          const lw = (layer.width && layer.width > 16 ? layer.width : img.naturalWidth) * uiUnit;
          const lh = (layer.height && layer.height > 16 ? layer.height : img.naturalHeight) * uiUnit;
          const cx = (layer.x ?? 0) * uiUnit;
          const cy = -(layer.y ?? 0) * uiUnit;
          ctx.save();
          ctx.globalAlpha *= Math.max(0, Math.min(1, layerAlpha));
          ctx.drawImage(img, cx - lw * 0.5, cy - lh * 0.5, lw, lh);
          ctx.restore();
        }
      } else if (it.url) {
        const img = this.getImage(it.url);
        if (img && img.complete && img.naturalWidth > 0) {
          // Strict SetNativeSize() in logical coordinates before scaleX/scaleY!
          // Note: Unity UI Novel Canvas reference height is 1080 (scaled to 2048 logical stage: * (2048/1080)),
          // or direct native pixels * unit; for 20x20 * 150 = 3000 -> 3000 * (2048/1080) = 5688 covers 3641x2048!
          const uiToLogical = STAGE_LOGICAL_HEIGHT / 1080;
          const baseW = (it.nativeWidth > 0 ? it.nativeWidth : img.naturalWidth) * uiToLogical * unit;
          const baseH = (it.nativeHeight > 0 ? it.nativeHeight : img.naturalHeight) * uiToLogical * unit;
          ctx.drawImage(img, -baseW * 0.5, -baseH * 0.5, baseW, baseH);
        }
      } else if (it.kind === 'prefab' && /speedline/i.test(it.assetId)) {
        this.drawProceduralSpeedLines(ctx, w, h, it.assetId);
      }

      ctx.restore();
    }
  }

  public dispose(): void {
    this.items.clear();
    this.imageCache.clear();
    this.stillJsonCache.clear();
  }
}
