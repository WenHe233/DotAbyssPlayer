import {
  calArcRoute2D,
  evalPosMoveScalar,
  parsePosMoveType,
  type PosMoveType,
} from '../engine/easing';

export const STAGE_LOGICAL_HEIGHT = 1080;
export const STAGE_LOGICAL_WIDTH = 1920;

export interface Camera2DState {
  x: number;
  y: number;
  zoom: number;
  rotateDeg: number;
  shakeOffsetX: number;
  shakeOffsetY: number;
}

export interface Bg2DSnapshot {
  url: string | null;
  name: string | null;
  visible: boolean;
  alpha: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotateDeg: number;
  tint: [number, number, number, number]; // 0..255
  blur: number;
  grayscale: number; // 0..1
  sepia: number; // 0..1
}

interface ScalarTween {
  start: number;
  param: number;
  elapsed: number;
  duration: number;
  type: PosMoveType;
}

interface ArcTween2D {
  start: [number, number];
  end: [number, number];
  mid: [number, number];
  elapsed: number;
  duration: number;
  type: PosMoveType;
}

interface ShakeTween {
  ampX: number;
  ampY: number;
  duration: number;
  elapsed: number;
  count: number;
  loop: boolean;
  attenuation: boolean;
}

export class Bg2DLayer {
  public readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private imageCache = new Map<string, HTMLImageElement>();

  private state: Bg2DSnapshot = {
    url: null,
    name: null,
    visible: false,
    alpha: 1,
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotateDeg: 0,
    tint: [255, 255, 255, 255],
    blur: 0,
    grayscale: 0,
    sepia: 0,
  };

  private crossfadePrevUrl: string | null = null;
  private crossfadeAlpha = 1;
  private fadeTween: ScalarTween | null = null;
  private moveXTween: ScalarTween | null = null;
  private moveYTween: ScalarTween | null = null;
  private arcTween: ArcTween2D | null = null;
  private scaleXTween: ScalarTween | null = null;
  private scaleYTween: ScalarTween | null = null;
  private rotateTween: ScalarTween | null = null;
  private blurTween: ScalarTween | null = null;
  private grayTween: ScalarTween | null = null;
  private sepiaTween: ScalarTween | null = null;
  private shakeTween: ShakeTween | null = null;
  private shakeOffset: [number, number] = [0, 0];

  private dirty = true;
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

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'stage-layer stage-bg2d-layer';
    this.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:10;';
    this.ctx = this.canvas.getContext('2d');
  }

  public resize(pixelWidth: number, pixelHeight: number): void {
    const w = Math.max(1, Math.round(pixelWidth));
    const h = Math.max(1, Math.round(pixelHeight));
    if (w === this.lastResizeW && h === this.lastResizeH) return;
    this.lastResizeW = w;
    this.lastResizeH = h;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.dirty = true;
      if (this.state.visible || this.crossfadePrevUrl) {
        this.render(this.lastCamera);
      }
    }
  }

  private loadImage(url: string): HTMLImageElement | null {
    if (!url) return null;
    const cached = this.imageCache.get(url);
    if (cached) return cached;
    if (typeof Image === 'undefined') return null;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      this.dirty = true;
    };
    img.src = url;
    this.imageCache.set(url, img);
    return img;
  }

  public reset(): void {
    this.state = {
      url: null,
      name: null,
      visible: false,
      alpha: 1,
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotateDeg: 0,
      tint: [255, 255, 255, 255],
      blur: 0,
      grayscale: 0,
      sepia: 0,
    };
    this.crossfadePrevUrl = null;
    this.fadeTween = null;
    this.moveXTween = null;
    this.moveYTween = null;
    this.arcTween = null;
    this.scaleXTween = null;
    this.scaleYTween = null;
    this.rotateTween = null;
    this.blurTween = null;
    this.grayTween = null;
    this.sepiaTween = null;
    this.shakeTween = null;
    this.shakeOffset = [0, 0];
    this.dirty = true;
  }

  public setBackground(name: string, url: string, fadeDuration = 0): void {
    if (fadeDuration > 0.01 && this.state.visible && this.state.url && this.state.url !== url) {
      this.crossfadePrevUrl = this.state.url;
      this.crossfadeAlpha = 0;
      this.fadeTween = {
        start: 0,
        param: 1,
        elapsed: 0,
        duration: fadeDuration,
        type: 'LINEARTARGET',
      };
    } else {
      this.crossfadePrevUrl = null;
      this.fadeTween = null;
      this.state.alpha = 1;
    }
    this.state.name = name;
    this.state.url = url;
    this.state.visible = Boolean(url);
    this.loadImage(url);
    this.dirty = true;
  }

  public clearBackground(fadeDuration = 0): void {
    if (fadeDuration > 0.01 && this.state.visible) {
      this.fadeTween = {
        start: this.state.alpha,
        param: 0,
        elapsed: 0,
        duration: fadeDuration,
        type: 'LINEARTARGET',
      };
    } else {
      this.state.visible = false;
      this.state.url = null;
      this.state.name = null;
      this.crossfadePrevUrl = null;
    }
    this.dirty = true;
  }

  public fade(toAlpha: number, duration: number): void {
    this.state.visible = true;
    if (duration <= 0.005) {
      this.state.alpha = Math.max(0, Math.min(1, toAlpha));
      this.fadeTween = null;
    } else {
      this.fadeTween = {
        start: this.state.alpha,
        param: Math.max(0, Math.min(1, toAlpha)),
        elapsed: 0,
        duration,
        type: 'LINEARTARGET',
      };
    }
    this.dirty = true;
  }

  public setColor(r: number, g: number, b: number, a = 255): void {
    this.state.tint = [r, g, b, a];
    this.dirty = true;
  }

  public move(x: number, y: number, duration: number, easing?: string): void {
    const type = parsePosMoveType(easing, 'LINEARTARGET');
    this.arcTween = null;
    if (duration <= 0.005 || type === 'SET' || type === 'ADD') {
      this.state.x = evalPosMoveScalar(type, this.state.x, x, 0, 0).value;
      this.state.y = evalPosMoveScalar(type, this.state.y, y, 0, 0).value;
      this.moveXTween = null;
      this.moveYTween = null;
    } else {
      this.moveXTween = { start: this.state.x, param: x, elapsed: 0, duration, type };
      this.moveYTween = { start: this.state.y, param: y, elapsed: 0, duration, type };
    }
    this.dirty = true;
  }

  public arcMove(
    endX: number,
    endY: number,
    midX: number,
    midY: number,
    duration: number,
    easing?: string
  ): void {
    this.moveXTween = null;
    this.moveYTween = null;
    if (duration <= 0.005) {
      this.state.x = endX;
      this.state.y = endY;
      this.arcTween = null;
    } else {
      this.arcTween = {
        start: [this.state.x, this.state.y],
        end: [endX, endY],
        mid: [midX, midY],
        elapsed: 0,
        duration: Math.max(0.001, duration),
        type: parsePosMoveType(easing, 'LINEARTARGET'),
      };
    }
    this.dirty = true;
  }

  public scale(sx: number, sy: number, duration: number, easing?: string): void {
    const type = parsePosMoveType(easing, 'LINEARTARGET');
    if (duration <= 0.005 || type === 'SET' || type === 'ADD') {
      this.state.scaleX = evalPosMoveScalar(type, this.state.scaleX, sx, 0, 0).value;
      this.state.scaleY = evalPosMoveScalar(type, this.state.scaleY, sy, 0, 0).value;
      this.scaleXTween = null;
      this.scaleYTween = null;
    } else {
      this.scaleXTween = { start: this.state.scaleX, param: sx, elapsed: 0, duration, type };
      this.scaleYTween = { start: this.state.scaleY, param: sy, elapsed: 0, duration, type };
    }
    this.dirty = true;
  }

  public rotate(degZ: number, duration: number, easing?: string): void {
    const type = parsePosMoveType(easing, 'LINEARTARGET');
    if (duration <= 0.005 || type === 'SET' || type === 'ADD') {
      this.state.rotateDeg = evalPosMoveScalar(type, this.state.rotateDeg, degZ, 0, 0).value;
      this.rotateTween = null;
    } else {
      this.rotateTween = { start: this.state.rotateDeg, param: degZ, elapsed: 0, duration, type };
    }
    this.dirty = true;
  }

  public setBlur(px: number, duration = 0): void {
    const target = Math.max(0, px);
    if (duration <= 0.005) {
      this.state.blur = target;
      this.blurTween = null;
    } else {
      this.blurTween = {
        start: this.state.blur,
        param: target,
        elapsed: 0,
        duration,
        type: 'LINEARTARGET',
      };
    }
    this.dirty = true;
  }

  public setTone(kind: 'SEPIATONE' | 'MONOTONE', enabled: boolean, duration = 0): void {
    const target = enabled ? 1 : 0;
    if (kind === 'SEPIATONE') {
      if (duration <= 0.005) {
        this.state.sepia = target;
        this.sepiaTween = null;
      } else {
        this.sepiaTween = {
          start: this.state.sepia,
          param: target,
          elapsed: 0,
          duration,
          type: 'LINEARTARGET',
        };
      }
    } else {
      if (duration <= 0.005) {
        this.state.grayscale = target;
        this.grayTween = null;
      } else {
        this.grayTween = {
          start: this.state.grayscale,
          param: target,
          elapsed: 0,
          duration,
          type: 'LINEARTARGET',
        };
      }
    }
    this.dirty = true;
  }

  public shake(
    ampX: number,
    ampY: number,
    duration: number,
    count = 4,
    loop = false,
    attenuation = true
  ): void {
    this.shakeTween = {
      ampX,
      ampY,
      duration: Math.max(0.05, duration),
      elapsed: 0,
      count: Math.max(1, count),
      loop,
      attenuation,
    };
    this.dirty = true;
  }

  public stopShake(): void {
    this.shakeTween = null;
    this.shakeOffset = [0, 0];
    this.dirty = true;
  }

  public isAnimating(): boolean {
    return Boolean(
      this.fadeTween ||
        this.moveXTween ||
        this.moveYTween ||
        this.arcTween ||
        this.scaleXTween ||
        this.scaleYTween ||
        this.rotateTween ||
        this.blurTween ||
        this.grayTween ||
        this.sepiaTween ||
        (this.shakeTween && !this.shakeTween.loop)
    );
  }

  public finishAnimations(): void {
    if (this.fadeTween) {
      this.state.alpha = this.fadeTween.param;
      this.crossfadePrevUrl = null;
      this.fadeTween = null;
    }
    if (this.moveXTween) {
      this.state.x = evalPosMoveScalar(
        this.moveXTween.type,
        this.moveXTween.start,
        this.moveXTween.param,
        this.moveXTween.duration,
        this.moveXTween.duration
      ).value;
      this.moveXTween = null;
    }
    if (this.moveYTween) {
      this.state.y = evalPosMoveScalar(
        this.moveYTween.type,
        this.moveYTween.start,
        this.moveYTween.param,
        this.moveYTween.duration,
        this.moveYTween.duration
      ).value;
      this.moveYTween = null;
    }
    if (this.arcTween) {
      [this.state.x, this.state.y] = this.arcTween.end;
      this.arcTween = null;
    }
    if (this.scaleXTween) {
      this.state.scaleX = evalPosMoveScalar(
        this.scaleXTween.type,
        this.scaleXTween.start,
        this.scaleXTween.param,
        this.scaleXTween.duration,
        this.scaleXTween.duration
      ).value;
      this.scaleXTween = null;
    }
    if (this.scaleYTween) {
      this.state.scaleY = evalPosMoveScalar(
        this.scaleYTween.type,
        this.scaleYTween.start,
        this.scaleYTween.param,
        this.scaleYTween.duration,
        this.scaleYTween.duration
      ).value;
      this.scaleYTween = null;
    }
    if (this.rotateTween) {
      this.state.rotateDeg = evalPosMoveScalar(
        this.rotateTween.type,
        this.rotateTween.start,
        this.rotateTween.param,
        this.rotateTween.duration,
        this.rotateTween.duration
      ).value;
      this.rotateTween = null;
    }
    if (this.blurTween) {
      this.state.blur = this.blurTween.param;
      this.blurTween = null;
    }
    if (this.grayTween) {
      this.state.grayscale = this.grayTween.param;
      this.grayTween = null;
    }
    if (this.sepiaTween) {
      this.state.sepia = this.sepiaTween.param;
      this.sepiaTween = null;
    }
    if (this.shakeTween && !this.shakeTween.loop) {
      this.shakeTween = null;
      this.shakeOffset = [0, 0];
    }
    this.dirty = true;
  }

  public snapshot(): Bg2DSnapshot {
    return {
      ...this.state,
      tint: [...this.state.tint],
    };
  }

  public restore(snap: Bg2DSnapshot): void {
    this.finishAnimations();
    this.shakeTween = null;
    this.shakeOffset = [0, 0];
    this.state = {
      ...snap,
      tint: [...snap.tint],
    };
    if (snap.url) this.loadImage(snap.url);
    this.dirty = true;
  }

  private stepScalar(tw: ScalarTween | null, dt: number, apply: (v: number) => void): ScalarTween | null {
    if (!tw) return null;
    tw.elapsed += dt;
    const res = evalPosMoveScalar(tw.type, tw.start, tw.param, tw.elapsed, tw.duration);
    apply(res.value);
    this.dirty = true;
    return res.done ? null : tw;
  }

  public update(dt: number, camera: Camera2DState): void {
    this.fadeTween = this.stepScalar(this.fadeTween, dt, (v) => {
      if (this.crossfadePrevUrl) {
        this.crossfadeAlpha = v;
      } else {
        this.state.alpha = v;
      }
    });
    if (!this.fadeTween && this.crossfadePrevUrl) {
      this.crossfadePrevUrl = null;
      this.state.alpha = 1;
      this.dirty = true;
    }

    this.moveXTween = this.stepScalar(this.moveXTween, dt, (v) => (this.state.x = v));
    this.moveYTween = this.stepScalar(this.moveYTween, dt, (v) => (this.state.y = v));

    if (this.arcTween) {
      this.arcTween.elapsed += dt;
      const p = Math.min(1, this.arcTween.elapsed / this.arcTween.duration);
      const [ax, ay] = calArcRoute2D(this.arcTween.start, this.arcTween.end, this.arcTween.mid, p);
      this.state.x = ax;
      this.state.y = ay;
      this.dirty = true;
      if (p >= 1) this.arcTween = null;
    }

    this.scaleXTween = this.stepScalar(this.scaleXTween, dt, (v) => (this.state.scaleX = v));
    this.scaleYTween = this.stepScalar(this.scaleYTween, dt, (v) => (this.state.scaleY = v));
    this.rotateTween = this.stepScalar(this.rotateTween, dt, (v) => (this.state.rotateDeg = v));
    this.blurTween = this.stepScalar(this.blurTween, dt, (v) => (this.state.blur = v));
    this.grayTween = this.stepScalar(this.grayTween, dt, (v) => (this.state.grayscale = v));
    this.sepiaTween = this.stepScalar(this.sepiaTween, dt, (v) => (this.state.sepia = v));

    if (this.shakeTween) {
      this.shakeTween.elapsed += dt;
      const p = this.shakeTween.elapsed / this.shakeTween.duration;
      if (p >= 1 && !this.shakeTween.loop) {
        this.shakeTween = null;
        this.shakeOffset = [0, 0];
      } else {
        const localP = p % 1;
        const decay = this.shakeTween.attenuation ? 1 - localP : 1;
        const phase = localP * this.shakeTween.count * Math.PI * 2;
        this.shakeOffset = [
          Math.sin(phase) * this.shakeTween.ampX * decay,
          Math.cos(phase * 1.3) * this.shakeTween.ampY * decay,
        ];
      }
      this.dirty = true;
    }

    this.render(camera);
  }

  public render(camera: Camera2DState): void {
    this.lastCamera = camera;
    const ctx = this.ctx;
    if (!ctx) return;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);

    if (!this.state.visible && !this.crossfadePrevUrl) return;

    const unit = h / STAGE_LOGICAL_HEIGHT;
    const filters: string[] = [];
    if (this.state.blur > 0.05) filters.push(`blur(${(this.state.blur * unit * 4).toFixed(1)}px)`);
    if (this.state.grayscale > 0.01) filters.push(`grayscale(${(this.state.grayscale * 100).toFixed(0)}%)`);
    if (this.state.sepia > 0.01) filters.push(`sepia(${(this.state.sepia * 100).toFixed(0)}%)`);

    const drawSingle = (url: string | null, alpha: number) => {
      if (!url || alpha <= 0.001) return;
      const img = this.loadImage(url);
      if (!img || !img.complete || img.naturalWidth <= 0) return;

      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
      if (filters.length > 0) {
        ctx.filter = filters.join(' ');
      }

      // Camera transform + background local transform around center
      ctx.translate(w * 0.5, h * 0.5);
      ctx.scale(camera.zoom, camera.zoom);
      if (camera.rotateDeg) ctx.rotate((camera.rotateDeg * Math.PI) / 180);
      ctx.translate(
        (-camera.x + camera.shakeOffsetX + this.state.x + this.shakeOffset[0]) * unit,
        (camera.y + camera.shakeOffsetY - this.state.y - this.shakeOffset[1]) * unit
      );
      if (this.state.rotateDeg) ctx.rotate((this.state.rotateDeg * Math.PI) / 180);
      ctx.scale(this.state.scaleX, this.state.scaleY);

      // Match `Novel.unity` `CenterBg/Place` (`sizeDelta = 2744x2744` on 1920x1080 reference canvas):
      // render at native logical pixel dimensions (`±412px` X / `±832px` Y pan bleed), clamping >= 16:9 cover.
      const natW = img.naturalWidth * unit;
      const natH = img.naturalHeight * unit;
      const minCover = Math.max(1.0, w / Math.max(1, natW), h / Math.max(1, natH));
      const drawW = natW * minCover;
      const drawH = natH * minCover;
      ctx.drawImage(img, -drawW * 0.5, -drawH * 0.5, drawW, drawH);

      const [tr, tg, tb, ta] = this.state.tint;
      if (tr < 254 || tg < 254 || tb < 254) {
        ctx.globalCompositeOperation = 'multiply';
        ctx.fillStyle = `rgba(${tr},${tg},${tb},${(ta / 255).toFixed(3)})`;
        ctx.fillRect(-drawW * 0.5, -drawH * 0.5, drawW, drawH);
      }
      ctx.restore();
    };

    if (this.crossfadePrevUrl) {
      drawSingle(this.crossfadePrevUrl, 1);
      drawSingle(this.state.url, this.crossfadeAlpha);
    } else {
      drawSingle(this.state.url, this.state.alpha);
    }
    this.dirty = false;
  }

  public dispose(): void {
    this.imageCache.clear();
  }
}
