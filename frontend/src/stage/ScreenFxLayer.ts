/**
 * Full-screen post-effects and WebGL Rule-Texture (`Tra*.png`, `UnlitTransition.shader`)
 * threshold wipe transitions (`transitionfade`, `transitioncrossfade`, `transitionanimation`),
 * color fades (`fadein`, `fadeout`, `colorfade`, `popupbgfade`, `flash`), and `screeneffect`.
 */

export type ScreenEffectKind =
  | 'NONE'
  | 'STRAIN'
  | 'WARP'
  | 'BLOOM'
  | 'MOSAIC'
  | 'WAKEUP'
  | 'GRAYSCALE'
  | 'SEPIA'
  | 'BLUR';

export interface ScreenFxSnapshot {
  fadeColor: [number, number, number]; // 0..255
  fadeAlpha: number; // 0..1
  popupBgColor: [number, number, number, number]; // 0..255
  screenEffect: ScreenEffectKind;
  screenEffectIntensity: number;
  ruleUrl: string | null;
  ruleProgress: number; // 0 = uncovered, 1 = fully covered
  ruleInvert: boolean;
}

const RULE_VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  vUv.y = 1.0 - vUv.y;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const RULE_FRAG = `
precision mediump float;
varying vec2 vUv;
uniform sampler2D uRuleTex;
uniform sampler2D uPrevTex;
uniform float uHasRule;
uniform float uHasPrev;
uniform float uProgress;
uniform float uSoftness;
uniform float uInvert;
uniform vec4 uColor;

void main() {
  float prog = clamp(uProgress, 0.0, 1.0);
  float alpha = prog;
  if (prog <= 0.0001) {
    alpha = 0.0;
  } else if (prog >= 0.9999) {
    alpha = 1.0;
  } else if (uHasRule > 0.5) {
    float ruleVal = texture2D(uRuleTex, vUv).r;
    if (uInvert > 0.5) ruleVal = 1.0 - ruleVal;
    float soft = max(0.001, uSoftness);
    float edge0 = ruleVal * (1.0 - soft);
    float edge1 = edge0 + soft;
    alpha = smoothstep(edge0, edge1, prog);
  }
  if (uHasPrev > 0.5) {
    // Crossfade old captured stage frame out as progress goes 0 -> 1
    vec4 prevCol = texture2D(uPrevTex, vUv);
    gl_FragColor = vec4(prevCol.rgb, prevCol.a * (1.0 - alpha));
  } else {
    gl_FragColor = vec4(uColor.rgb, uColor.a * alpha);
  }
}
`;

export class ScreenFxLayer {
  public readonly canvas: HTMLCanvasElement;
  public readonly overlayCanvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;

  private program: WebGLProgram | null = null;
  private quadBuf: WebGLBuffer | null = null;
  private ruleTextures = new Map<string, WebGLTexture>();
  private ruleImages = new Map<string, HTMLImageElement>();
  private prevFrameTex: WebGLTexture | null = null;
  private hasPrevFrame = false;

  private state: ScreenFxSnapshot = {
    fadeColor: [0, 0, 0],
    fadeAlpha: 0,
    popupBgColor: [0, 0, 0, 0],
    screenEffect: 'NONE',
    screenEffectIntensity: 0,
    ruleUrl: null,
    ruleProgress: 0,
    ruleInvert: false,
  };

  private fadeTween: { start: number; to: number; elapsed: number; duration: number } | null = null;
  private popupTween: {
    startA: number;
    toA: number;
    rgb: [number, number, number];
    elapsed: number;
    duration: number;
  } | null = null;
  private ruleTween: {
    start: number;
    to: number;
    elapsed: number;
    duration: number;
    clearPrevOnEnd: boolean;
  } | null = null;
  private flashTween: { rgb: [number, number, number]; elapsed: number; duration: number } | null = null;
  private effectTween: {
    start: number;
    to: number;
    elapsed: number;
    duration: number;
    clearOnEnd: boolean;
  } | null = null;
  private wakeupPhase = 0;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'stage-layer stage-screenfx-gl-layer';
    this.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:45;';

    this.overlayCanvas = document.createElement('canvas');
    this.overlayCanvas.className = 'stage-layer stage-screenfx-2d-layer';
    this.overlayCanvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:46;';
    this.ctx2d = this.overlayCanvas.getContext('2d');

    this.initWebGL();
  }

  private initWebGL(): void {
    try {
      const gl = (this.canvas.getContext('webgl', {
        alpha: true,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
      }) || null) as WebGLRenderingContext | null;
      if (!gl) return;

      const vs = gl.createShader(gl.VERTEX_SHADER)!;
      gl.shaderSource(vs, RULE_VERT);
      gl.compileShader(vs);

      const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
      gl.shaderSource(fs, RULE_FRAG);
      gl.compileShader(fs);

      const prog = gl.createProgram()!;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;

      const buf = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

      this.gl = gl;
      this.program = prog;
      this.quadBuf = buf;
    } catch {
      this.gl = null;
    }
  }

  private lastResizeW = 0;
  private lastResizeH = 0;

  public resize(pixelWidth: number, pixelHeight: number): void {
    const w = Math.max(1, Math.round(pixelWidth));
    const h = Math.max(1, Math.round(pixelHeight));
    if (w === this.lastResizeW && h === this.lastResizeH) return;
    this.lastResizeW = w;
    this.lastResizeH = h;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.overlayCanvas.width = w;
      this.overlayCanvas.height = h;
      this.render();
    }
  }

  private ensureRuleTexture(url: string): WebGLTexture | null {
    if (!url || !this.gl) return null;
    const hit = this.ruleTextures.get(url);
    if (hit) return hit;
    if (typeof Image === 'undefined') return null;

    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([128, 128, 128, 255])
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (!this.gl) return;
      this.gl.bindTexture(this.gl.TEXTURE_2D, tex);
      this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.gl.RGBA, this.gl.UNSIGNED_BYTE, img);
    };
    img.src = url;
    this.ruleImages.set(url, img);
    this.ruleTextures.set(url, tex);
    return tex;
  }

  public startColorFade(
    r: number,
    g: number,
    b: number,
    fromAlpha: number | null,
    toAlpha: number,
    duration: number
  ): void {
    this.state.fadeColor = [r, g, b];
    this.state.ruleUrl = null;
    this.hasPrevFrame = false;
    if (fromAlpha !== null && Number.isFinite(fromAlpha)) {
      this.state.fadeAlpha = Math.max(0, Math.min(1, fromAlpha));
    }
    const target = Math.max(0, Math.min(1, toAlpha));
    if (duration <= 0.005) {
      this.state.fadeAlpha = target;
      this.fadeTween = null;
    } else {
      this.fadeTween = { start: this.state.fadeAlpha, to: target, elapsed: 0, duration };
    }
  }

  public startPopupBgFade(duration: number, r: number, g: number, b: number, aByte: number): void {
    if (duration <= 0.005) {
      this.state.popupBgColor = [r, g, b, aByte];
      this.popupTween = null;
    } else {
      this.popupTween = {
        startA: this.state.popupBgColor[3],
        toA: aByte,
        rgb: [r, g, b],
        elapsed: 0,
        duration,
      };
    }
  }

  public startRuleTransition(
    ruleUrl: string | null,
    fadeIn: boolean,
    duration: number,
    colorRgb: [number, number, number] = [0, 0, 0],
    invert = false
  ): void {
    this.state.ruleUrl = ruleUrl;
    this.state.fadeColor = colorRgb;
    this.state.ruleInvert = invert;
    this.hasPrevFrame = false;
    if (ruleUrl) this.ensureRuleTexture(ruleUrl);

    // fadeIn=true means unveiling the scene (rule overlay goes 1 -> 0); fadeOut goes 0 -> 1
    const from = fadeIn ? 1 : 0;
    const to = fadeIn ? 0 : 1;
    this.state.ruleProgress = from;
    if (duration <= 0.005) {
      this.state.ruleProgress = to;
      this.ruleTween = null;
    } else {
      this.ruleTween = { start: from, to, elapsed: 0, duration, clearPrevOnEnd: false };
    }
  }

  public startCrossfadeTransition(
    prevStageCanvas: HTMLCanvasElement | null,
    ruleUrl: string | null,
    duration: number,
    invert = false
  ): void {
    this.state.ruleUrl = ruleUrl;
    this.state.ruleInvert = invert;
    if (ruleUrl) this.ensureRuleTexture(ruleUrl);

    if (this.gl && prevStageCanvas && prevStageCanvas.width > 0) {
      const gl = this.gl;
      if (!this.prevFrameTex) {
        this.prevFrameTex = gl.createTexture();
      }
      if (this.prevFrameTex) {
        gl.bindTexture(gl.TEXTURE_2D, this.prevFrameTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, prevStageCanvas);
        this.hasPrevFrame = true;
      }
    }

    this.state.ruleProgress = 0;
    if (duration <= 0.005) {
      this.state.ruleProgress = 1;
      this.hasPrevFrame = false;
      this.ruleTween = null;
    } else {
      this.ruleTween = { start: 0, to: 1, elapsed: 0, duration, clearPrevOnEnd: true };
    }
  }

  public flash(r = 255, g = 255, b = 255, duration = 0.25): void {
    this.flashTween = { rgb: [r, g, b], elapsed: 0, duration: Math.max(0.05, duration) };
  }

  private static parseScreenEffectKind(raw: string): ScreenEffectKind {
    const u = (raw || '').trim().toUpperCase();
    if (!u || u === 'NONE' || u === 'OFF') return 'NONE';
    // CSV passes `"MONOTONE"` & `"SEPIATONE"` (`NovelCmdScreenEffectLogic` RVA 0x4E1D220)!
    if (u.includes('MONOTONE') || u.includes('GRAYSCALE') || u.includes('MONO')) return 'GRAYSCALE';
    if (u.includes('SEPIATONE') || u.includes('SEPIA')) return 'SEPIA';
    if (u.includes('STRAIN')) return 'STRAIN';
    if (u.includes('WARP')) return 'WARP';
    if (u.includes('BLOOM')) return 'BLOOM';
    if (u.includes('MOSAIC')) return 'MOSAIC';
    if (u.includes('WAKEUP')) return 'WAKEUP';
    if (u.includes('BLUR')) return 'BLUR';
    return 'NONE';
  }

  public setScreenEffect(
    effectRaw: string,
    enabled = true,
    intensity = 1.0,
    duration = 0.0
  ): void {
    const parsed = ScreenFxLayer.parseScreenEffectKind(effectRaw);
    const dur = Number.isFinite(duration) ? Math.max(0, duration) : 0;

    if (!enabled || parsed === 'NONE') {
      if (dur <= 0.005 || this.state.screenEffect === 'NONE') {
        this.state.screenEffect = 'NONE';
        this.state.screenEffectIntensity = 0;
        this.effectTween = null;
      } else {
        this.effectTween = {
          start: this.state.screenEffectIntensity,
          to: 0,
          elapsed: 0,
          duration: dur,
          clearOnEnd: true,
        };
      }
      return;
    }

    const fromVal = this.state.screenEffect === parsed ? this.state.screenEffectIntensity : 0;
    const target = Math.max(0, intensity);
    this.state.screenEffect = parsed;
    this.wakeupPhase = 0;

    if (dur <= 0.005) {
      this.state.screenEffectIntensity = target;
      this.effectTween = null;
    } else {
      this.state.screenEffectIntensity = fromVal;
      this.effectTween = {
        start: fromVal,
        to: target,
        elapsed: 0,
        duration: dur,
        clearOnEnd: false,
      };
    }
  }

  public getStageCssFilter(): string {
    const p = Math.max(0, Math.min(1, this.state.screenEffectIntensity));
    if (p <= 0.001 || this.state.screenEffect === 'NONE') return '';
    switch (this.state.screenEffect) {
      case 'GRAYSCALE':
        return `grayscale(${(p * 100).toFixed(0)}%)`;
      case 'SEPIA':
        return `sepia(${(p * 100).toFixed(0)}%)`;
      case 'BLUR':
        return `blur(${(p * 6).toFixed(1)}px)`;
      case 'BLOOM':
        return `brightness(${(1 + 0.18 * p).toFixed(2)}) contrast(${(1 + 0.08 * p).toFixed(2)})`;
      case 'STRAIN':
      case 'WARP':
        return `contrast(${(1 + 0.15 * p).toFixed(2)}) saturate(${(1 + 0.25 * p).toFixed(2)})`;
      default:
        return '';
    }
  }

  public isAnimating(): boolean {
    return Boolean(
      this.fadeTween || this.popupTween || this.ruleTween || this.flashTween || this.effectTween
    );
  }

  public finishAnimations(): void {
    if (this.fadeTween) {
      this.state.fadeAlpha = this.fadeTween.to;
      this.fadeTween = null;
    }
    if (this.popupTween) {
      this.state.popupBgColor = [...this.popupTween.rgb, this.popupTween.toA];
      this.popupTween = null;
    }
    if (this.ruleTween) {
      this.state.ruleProgress = this.ruleTween.to;
      if (this.ruleTween.clearPrevOnEnd) {
        this.hasPrevFrame = false;
        this.state.ruleProgress = 0;
      }
      this.ruleTween = null;
    }
    if (this.effectTween) {
      this.state.screenEffectIntensity = this.effectTween.to;
      if (this.effectTween.clearOnEnd && this.state.screenEffectIntensity <= 0.001) {
        this.state.screenEffect = 'NONE';
      }
      this.effectTween = null;
    }
    this.flashTween = null;
  }

  public reset(): void {
    this.fadeTween = null;
    this.popupTween = null;
    this.ruleTween = null;
    this.flashTween = null;
    this.effectTween = null;
    this.hasPrevFrame = false;
    this.state = {
      fadeColor: [0, 0, 0],
      fadeAlpha: 0,
      popupBgColor: [0, 0, 0, 0],
      screenEffect: 'NONE',
      screenEffectIntensity: 0,
      ruleUrl: null,
      ruleProgress: 0,
      ruleInvert: false,
    };
  }

  public snapshot(): ScreenFxSnapshot {
    return {
      ...this.state,
      fadeColor: [...this.state.fadeColor],
      popupBgColor: [...this.state.popupBgColor],
    };
  }

  public restore(snap: ScreenFxSnapshot): void {
    this.finishAnimations();
    this.hasPrevFrame = false;
    this.state = {
      ...snap,
      fadeColor: [...snap.fadeColor],
      popupBgColor: [...snap.popupBgColor],
    };
    if (snap.ruleUrl) this.ensureRuleTexture(snap.ruleUrl);
  }

  public update(dt: number): void {
    if (this.fadeTween) {
      this.fadeTween.elapsed += dt;
      const p = Math.min(1, this.fadeTween.elapsed / this.fadeTween.duration);
      this.state.fadeAlpha = this.fadeTween.start + (this.fadeTween.to - this.fadeTween.start) * p;
      if (p >= 1) this.fadeTween = null;
    }
    if (this.popupTween) {
      this.popupTween.elapsed += dt;
      const p = Math.min(1, this.popupTween.elapsed / this.popupTween.duration);
      const a = this.popupTween.startA + (this.popupTween.toA - this.popupTween.startA) * p;
      this.state.popupBgColor = [...this.popupTween.rgb, a];
      if (p >= 1) this.popupTween = null;
    }
    if (this.ruleTween) {
      this.ruleTween.elapsed += dt;
      const p = Math.min(1, this.ruleTween.elapsed / this.ruleTween.duration);
      this.state.ruleProgress = this.ruleTween.start + (this.ruleTween.to - this.ruleTween.start) * p;
      if (p >= 1) {
        if (this.ruleTween.clearPrevOnEnd) {
          this.hasPrevFrame = false;
          this.state.ruleProgress = 0;
        }
        this.ruleTween = null;
      }
    }
    if (this.flashTween) {
      this.flashTween.elapsed += dt;
      if (this.flashTween.elapsed >= this.flashTween.duration) {
        this.flashTween = null;
      }
    }
    if (this.effectTween) {
      this.effectTween.elapsed += dt;
      const p = Math.min(1, this.effectTween.elapsed / this.effectTween.duration);
      this.state.screenEffectIntensity =
        this.effectTween.start + (this.effectTween.to - this.effectTween.start) * p;
      if (p >= 1) {
        if (this.effectTween.clearOnEnd && this.state.screenEffectIntensity <= 0.001) {
          this.state.screenEffect = 'NONE';
          this.state.screenEffectIntensity = 0;
        }
        this.effectTween = null;
      }
    }
    if (this.state.screenEffect === 'WAKEUP') {
      this.wakeupPhase = Math.min(1, this.wakeupPhase + dt * 0.45);
    }

    this.render();
  }

  public render(): void {
    // 1. Render WebGL Rule-Mask transition pass
    if (this.gl && this.program && this.quadBuf) {
      const gl = this.gl;
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const activeRule =
        this.hasPrevFrame || (this.state.ruleUrl !== null && this.state.ruleProgress > 0.001);
      if (activeRule) {
        gl.useProgram(this.program);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
        const posLoc = gl.getAttribLocation(this.program, 'aPos');
        gl.enableVertexAttribArray(posLoc);
        gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

        const ruleTex = this.state.ruleUrl ? this.ensureRuleTexture(this.state.ruleUrl) : null;
        if (ruleTex) {
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, ruleTex);
          gl.uniform1i(gl.getUniformLocation(this.program, 'uRuleTex'), 0);
        }
        if (this.hasPrevFrame && this.prevFrameTex) {
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, this.prevFrameTex);
          gl.uniform1i(gl.getUniformLocation(this.program, 'uPrevTex'), 1);
        }

        gl.uniform1f(gl.getUniformLocation(this.program, 'uHasRule'), ruleTex ? 1 : 0);
        gl.uniform1f(gl.getUniformLocation(this.program, 'uHasPrev'), this.hasPrevFrame ? 1 : 0);
        gl.uniform1f(gl.getUniformLocation(this.program, 'uProgress'), this.state.ruleProgress);
        gl.uniform1f(gl.getUniformLocation(this.program, 'uSoftness'), 0.14);
        gl.uniform1f(gl.getUniformLocation(this.program, 'uInvert'), this.state.ruleInvert ? 1 : 0);
        gl.uniform4f(
          gl.getUniformLocation(this.program, 'uColor'),
          this.state.fadeColor[0] / 255,
          this.state.fadeColor[1] / 255,
          this.state.fadeColor[2] / 255,
          1.0
        );
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    }

    // 2. Render 2D color fades, popupbgfade, flash, and Wakeup eyelid vignette
    const ctx = this.ctx2d;
    if (!ctx) return;
    const w = this.overlayCanvas.width;
    const h = this.overlayCanvas.height;
    ctx.clearRect(0, 0, w, h);

    if (this.state.popupBgColor[3] > 0.5) {
      const [pr, pg, pb, pa] = this.state.popupBgColor;
      ctx.fillStyle = `rgba(${pr},${pg},${pb},${(pa / 255).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }

    // Fallback rule fade when WebGL is unavailable (e.g., jsdom)
    const fallbackRuleAlpha =
      !this.gl && this.state.ruleUrl ? this.state.ruleProgress : 0;
    const totalFadeAlpha = Math.max(this.state.fadeAlpha, fallbackRuleAlpha);
    if (totalFadeAlpha > 0.002) {
      const [fr, fg, fb] = this.state.fadeColor;
      ctx.fillStyle = `rgba(${fr},${fg},${fb},${totalFadeAlpha.toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }

    if (this.flashTween) {
      const p = 1 - Math.min(1, this.flashTween.elapsed / this.flashTween.duration);
      const [r, g, b] = this.flashTween.rgb;
      ctx.fillStyle = `rgba(${r},${g},${b},${(p * p).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }

    if (this.state.screenEffect === 'WAKEUP' && this.wakeupPhase < 1) {
      const openHeight = h * 0.5 * this.wakeupPhase;
      const lidH = Math.max(0, h * 0.5 - openHeight);
      ctx.fillStyle = 'rgba(0,0,0,0.92)';
      ctx.fillRect(0, 0, w, lidH);
      ctx.fillRect(0, h - lidH, w, lidH);
    }
  }

  public dispose(): void {
    if (this.gl) {
      for (const tex of this.ruleTextures.values()) {
        this.gl.deleteTexture(tex);
      }
      if (this.prevFrameTex) this.gl.deleteTexture(this.prevFrameTex);
      if (this.quadBuf) this.gl.deleteBuffer(this.quadBuf);
      if (this.program) this.gl.deleteProgram(this.program);
    }
    this.ruleTextures.clear();
    this.ruleImages.clear();
  }
}
