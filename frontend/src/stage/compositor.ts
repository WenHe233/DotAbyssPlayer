import { evalPosMoveScalar, parsePosMoveType, type PosMoveType } from '../engine/easing';
import { Bg2DLayer, type Bg2DSnapshot, type Camera2DState } from './Bg2DLayer';
import { CharaStandLayer, type CharaInstanceSnapshot } from './CharaStandLayer';
import { DotStage3DLayer, type DotStageSnapshot } from './DotStage3DLayer';
import { Live2DLayer, type Live2DSnapshot } from './Live2DLayer';
import { ScreenFxLayer, type ScreenFxSnapshot } from './ScreenFxLayer';
import { StillUiLayer, type Sprite2DItemSnapshot } from './StillUiLayer';

export interface CompositorSnapshot {
  camera2d: {
    x: number;
    y: number;
    zoom: number;
    rotateDeg: number;
  };
  bg2d: Bg2DSnapshot;
  dot3d: DotStageSnapshot;
  live2d: Live2DSnapshot;
  charaStand: CharaInstanceSnapshot[];
  stillUi: Sprite2DItemSnapshot[];
  screenFx: ScreenFxSnapshot;
}

/**
 * Unified 16:9 Hybrid Stage Compositor (2048 logical height reference).
 * Stacks:
 *   1. Bg2DLayer (z=10)
 *   2. DotStage3DLayer — Three.js + Spine 4.1.23 shared WebGL2 depth stage (z=18)
 *   3. Live2DLayer — PixiJS v6 + Cubism 4 + pure GPU CustomPixelateFilter (z=22)
 *   4. CharaStandLayer — 2D multi-layer character portraits & poses/filters (z=25)
 *   5. StillUiLayer — Multi-state EventStills, native-size SubImages, 2D Effects & Linework (z=35)
 *   6. ScreenFxLayer — WebGL `Tra*.png` Rule-Mask transitions, fades, flash & screen effects (z=45..46)
 */
export class StageCompositor {
  public readonly rootEl: HTMLDivElement;
  public readonly viewportEl: HTMLDivElement;

  public readonly bg2d: Bg2DLayer;
  public readonly dot3d: DotStage3DLayer;
  public readonly live2d: Live2DLayer;
  public readonly charaStand: CharaStandLayer;
  public readonly stillUi: StillUiLayer;
  public readonly screenFx: ScreenFxLayer;

  private hostEl: HTMLElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private pixelWidth = 1280;
  private pixelHeight = 720;
  private lastAppliedViewW = 0;
  private lastAppliedViewH = 0;
  private lastAppliedPixelW = 0;
  private lastAppliedPixelH = 0;

  private cam2d: Camera2DState = {
    x: 0,
    y: 0,
    zoom: 1,
    rotateDeg: 0,
    shakeOffsetX: 0,
    shakeOffsetY: 0,
  };
  private cam2dMoveX: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null = null;
  private cam2dMoveY: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null = null;
  private cam2dZoom: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null = null;
  private cam2dRot: { start: number; param: number; elapsed: number; duration: number; type: PosMoveType } | null = null;
  private cam2dShake: {
    ampX: number;
    ampY: number;
    elapsed: number;
    duration: number;
    count: number;
    loop: boolean;
    attenuation: boolean;
  } | null = null;

  constructor() {
    this.rootEl = document.createElement('div');
    this.rootEl.className = 'adv-stage-compositor-root';
    this.rootEl.style.cssText =
      'position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#06050a;overflow:hidden;user-select:none;';

    this.viewportEl = document.createElement('div');
    this.viewportEl.className = 'adv-stage-viewport-16x9';
    this.viewportEl.style.cssText =
      'position:relative;aspect-ratio:16/9;width:100%;max-width:100%;max-height:100%;overflow:hidden;background:#000;';

    this.bg2d = new Bg2DLayer();
    this.dot3d = new DotStage3DLayer();
    this.live2d = new Live2DLayer();
    this.charaStand = new CharaStandLayer();
    this.stillUi = new StillUiLayer();
    this.screenFx = new ScreenFxLayer();

    this.viewportEl.appendChild(this.bg2d.canvas);
    this.viewportEl.appendChild(this.dot3d.canvas);
    this.viewportEl.appendChild(this.live2d.canvas);
    this.viewportEl.appendChild(this.charaStand.canvas);
    this.viewportEl.appendChild(this.stillUi.canvas);
    this.viewportEl.appendChild(this.screenFx.canvas);
    this.viewportEl.appendChild(this.screenFx.overlayCanvas);
    this.rootEl.appendChild(this.viewportEl);
  }

  public mount(container: HTMLElement): void {
    this.unmount();
    this.hostEl = container;
    container.appendChild(this.rootEl);
    this.measureAndResize();

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.measureAndResize());
      this.resizeObserver.observe(container);
    }
  }

  public unmount(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.rootEl.parentElement) {
      this.rootEl.parentElement.removeChild(this.rootEl);
    }
    this.hostEl = null;
  }

  private measureAndResize(): void {
    const hostW = this.hostEl?.clientWidth || 1280;
    const hostH = this.hostEl?.clientHeight || 720;

    // Fit strict 16:9 letterbox/pillarbox inside host
    let viewW = hostW;
    let viewH = Math.round((hostW * 9) / 16);
    if (viewH > hostH) {
      viewH = hostH;
      viewW = Math.round((hostH * 16) / 9);
    }
    viewW = Math.max(16, viewW);
    viewH = Math.max(9, viewH);

    if (viewW !== this.lastAppliedViewW || viewH !== this.lastAppliedViewH) {
      this.lastAppliedViewW = viewW;
      this.lastAppliedViewH = viewH;
      this.viewportEl.style.width = `${viewW}px`;
      this.viewportEl.style.height = `${viewH}px`;
    }

    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    const nextPixelW = Math.max(320, Math.round(viewW * dpr));
    const nextPixelH = Math.max(180, Math.round(viewH * dpr));
    if (nextPixelW === this.lastAppliedPixelW && nextPixelH === this.lastAppliedPixelH) {
      return;
    }
    this.lastAppliedPixelW = nextPixelW;
    this.lastAppliedPixelH = nextPixelH;
    this.pixelWidth = nextPixelW;
    this.pixelHeight = nextPixelH;

    this.bg2d.resize(this.pixelWidth, this.pixelHeight);
    this.dot3d.resize(this.pixelWidth, this.pixelHeight);
    this.live2d.resize(this.pixelWidth, this.pixelHeight);
    this.charaStand.resize(this.pixelWidth, this.pixelHeight);
    this.stillUi.resize(this.pixelWidth, this.pixelHeight);
    this.screenFx.resize(this.pixelWidth, this.pixelHeight);
    // Re-paint all layers synchronously on genuine dimension change so resized canvases never flash blank
    this.update(0, 0);
  }

  // --- 2D Camera Controls (`cameramove`, `camerazoom`, `camerarotate`, `camerashake`, `camerareset`, `shakeall`) ---

  public moveCamera2D(axisRaw: string, value: number, duration: number, easingRaw?: string): void {
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    const axis = (axisRaw || 'XY').trim().toUpperCase();
    if (axis === 'X' || axis === 'HORIZONTAL' || axis === 'LEFT' || axis === 'RIGHT') {
      this.cam2dMoveX = { start: this.cam2d.x, param: value, elapsed: 0, duration, type };
    } else if (axis === 'Y' || axis === 'VERTICAL' || axis === 'UP' || axis === 'DOWN') {
      this.cam2dMoveY = { start: this.cam2d.y, param: value, elapsed: 0, duration, type };
    } else {
      this.cam2dMoveX = { start: this.cam2d.x, param: value, elapsed: 0, duration, type };
      this.cam2dMoveY = { start: this.cam2d.y, param: value, elapsed: 0, duration, type };
    }
  }

  public moveCamera2DXY(x: number, y: number, duration: number, easingRaw?: string): void {
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    this.cam2dMoveX = { start: this.cam2d.x, param: x, elapsed: 0, duration, type };
    this.cam2dMoveY = { start: this.cam2d.y, param: y, elapsed: 0, duration, type };
  }

  public zoomCamera2D(zoom: number, duration: number, easingRaw?: string): void {
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    this.cam2dZoom = { start: this.cam2d.zoom, param: Math.max(0.05, zoom), elapsed: 0, duration, type };
  }

  public rotateCamera2D(deg: number, duration: number, easingRaw?: string): void {
    const type = parsePosMoveType(easingRaw, 'LINEARTARGET');
    this.cam2dRot = { start: this.cam2d.rotateDeg, param: deg, elapsed: 0, duration, type };
  }

  public resetCamera2D(duration = 0): void {
    this.moveCamera2DXY(0, 0, duration, 'LINEARTARGET');
    this.zoomCamera2D(1, duration, 'LINEARTARGET');
    this.rotateCamera2D(0, duration, 'LINEARTARGET');
  }

  public shakeStage2D(
    ampX: number,
    ampY: number,
    duration: number,
    count = 4,
    loop = false,
    attenuation = true
  ): void {
    this.cam2dShake = {
      ampX,
      ampY,
      elapsed: 0,
      duration: Math.max(0.05, duration),
      count: Math.max(1, count),
      loop,
      attenuation,
    };
  }

  public stopShakeStage2D(): void {
    this.cam2dShake = null;
    this.cam2d.shakeOffsetX = 0;
    this.cam2d.shakeOffsetY = 0;
  }

  public isCamera2DAnimating(): boolean {
    return Boolean(
      this.cam2dMoveX ||
        this.cam2dMoveY ||
        this.cam2dZoom ||
        this.cam2dRot ||
        (this.cam2dShake && !this.cam2dShake.loop)
    );
  }

  public isAnyLayerAnimating(): boolean {
    return (
      this.isCamera2DAnimating() ||
      this.bg2d.isAnimating() ||
      this.dot3d.isAnimating() ||
      this.charaStand.isAnimating() ||
      this.stillUi.isAnimating() ||
      this.screenFx.isAnimating()
    );
  }

  public finishAllAnimations(): void {
    if (this.cam2dMoveX) {
      this.cam2d.x = evalPosMoveScalar(
        this.cam2dMoveX.type,
        this.cam2dMoveX.start,
        this.cam2dMoveX.param,
        this.cam2dMoveX.duration,
        this.cam2dMoveX.duration
      ).value;
      this.cam2dMoveX = null;
    }
    if (this.cam2dMoveY) {
      this.cam2d.y = evalPosMoveScalar(
        this.cam2dMoveY.type,
        this.cam2dMoveY.start,
        this.cam2dMoveY.param,
        this.cam2dMoveY.duration,
        this.cam2dMoveY.duration
      ).value;
      this.cam2dMoveY = null;
    }
    if (this.cam2dZoom) {
      this.cam2d.zoom = evalPosMoveScalar(
        this.cam2dZoom.type,
        this.cam2dZoom.start,
        this.cam2dZoom.param,
        this.cam2dZoom.duration,
        this.cam2dZoom.duration
      ).value;
      this.cam2dZoom = null;
    }
    if (this.cam2dRot) {
      this.cam2d.rotateDeg = evalPosMoveScalar(
        this.cam2dRot.type,
        this.cam2dRot.start,
        this.cam2dRot.param,
        this.cam2dRot.duration,
        this.cam2dRot.duration
      ).value;
      this.cam2dRot = null;
    }
    if (this.cam2dShake && !this.cam2dShake.loop) {
      this.stopShakeStage2D();
    }
    this.bg2d.finishAnimations();
    this.dot3d.finishAnimations();
    this.charaStand.finishAnimations();
    this.stillUi.finishAnimations();
    this.screenFx.finishAnimations();
  }

  /**
   * Finishes active tweens ONLY for a specific `tag` (`STOP`-mode async command flush)
   * so ongoing `CONT`-mode background camera pans, loops, and other actors are NEVER snapped early!
   */
  public finishAnimationsForTag(tag?: string): void {
    if (!tag) return;
    this.dot3d.finishAnimationsForTag(tag);
    this.charaStand.finishAnimationsForTag(tag);
    this.stillUi.finishAnimationsForTag(tag);
  }

  public update(dt: number, voiceLipLevel = 0, voiceRemainingSec?: number | null): void {
    if (this.cam2dMoveX) {
      this.cam2dMoveX.elapsed += dt;
      const r = evalPosMoveScalar(
        this.cam2dMoveX.type,
        this.cam2dMoveX.start,
        this.cam2dMoveX.param,
        this.cam2dMoveX.elapsed,
        this.cam2dMoveX.duration
      );
      this.cam2d.x = r.value;
      if (r.done) this.cam2dMoveX = null;
    }
    if (this.cam2dMoveY) {
      this.cam2dMoveY.elapsed += dt;
      const r = evalPosMoveScalar(
        this.cam2dMoveY.type,
        this.cam2dMoveY.start,
        this.cam2dMoveY.param,
        this.cam2dMoveY.elapsed,
        this.cam2dMoveY.duration
      );
      this.cam2d.y = r.value;
      if (r.done) this.cam2dMoveY = null;
    }
    if (this.cam2dZoom) {
      this.cam2dZoom.elapsed += dt;
      const r = evalPosMoveScalar(
        this.cam2dZoom.type,
        this.cam2dZoom.start,
        this.cam2dZoom.param,
        this.cam2dZoom.elapsed,
        this.cam2dZoom.duration
      );
      this.cam2d.zoom = Math.max(0.05, r.value);
      if (r.done) this.cam2dZoom = null;
    }
    if (this.cam2dRot) {
      this.cam2dRot.elapsed += dt;
      const r = evalPosMoveScalar(
        this.cam2dRot.type,
        this.cam2dRot.start,
        this.cam2dRot.param,
        this.cam2dRot.elapsed,
        this.cam2dRot.duration
      );
      this.cam2d.rotateDeg = r.value;
      if (r.done) this.cam2dRot = null;
    }
    if (this.cam2dShake) {
      this.cam2dShake.elapsed += dt;
      const p = this.cam2dShake.elapsed / this.cam2dShake.duration;
      if (p >= 1 && !this.cam2dShake.loop) {
        this.stopShakeStage2D();
      } else {
        const lp = p % 1;
        const decay = this.cam2dShake.attenuation ? 1 - lp : 1;
        const ph = lp * this.cam2dShake.count * Math.PI * 2;
        this.cam2d.shakeOffsetX = Math.sin(ph) * this.cam2dShake.ampX * decay;
        this.cam2d.shakeOffsetY = Math.cos(ph * 1.2) * this.cam2dShake.ampY * decay;
      }
    }

    this.bg2d.update(dt, this.cam2d);
    this.dot3d.update(dt);
    this.live2d.update(dt, this.cam2d, voiceLipLevel, voiceRemainingSec);
    this.charaStand.update(dt, this.cam2d);
    this.stillUi.update(dt, this.cam2d);
    this.screenFx.update(dt);

    const cssFilter = this.screenFx.getStageCssFilter();
    if (this.viewportEl.style.filter !== cssFilter) {
      this.viewportEl.style.filter = cssFilter;
    }
  }

  /** Composites a scratch canvas synchronously for crossfade snapshots or PNG export */
  public renderCompositeCanvas(): HTMLCanvasElement {
    const out = document.createElement('canvas');
    out.width = Math.max(2, this.pixelWidth);
    out.height = Math.max(2, this.pixelHeight);
    const ctx = out.getContext('2d');
    if (!ctx) return out;

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, out.width, out.height);

    // Force synchronous render on WebGL layers (`preserveDrawingBuffer: false`) right before copy
    this.bg2d.render(this.cam2d);
    ctx.drawImage(this.bg2d.canvas, 0, 0, out.width, out.height);

    if (this.dot3d.hasActiveContent()) {
      const c3d = this.dot3d.renderForCapture();
      ctx.drawImage(c3d, 0, 0, out.width, out.height);
    }

    const cl2d = this.live2d.renderForCapture();
    ctx.drawImage(cl2d, 0, 0, out.width, out.height);

    this.charaStand.render(this.cam2d);
    ctx.drawImage(this.charaStand.canvas, 0, 0, out.width, out.height);

    this.stillUi.render(this.cam2d);
    ctx.drawImage(this.stillUi.canvas, 0, 0, out.width, out.height);

    this.screenFx.render();
    ctx.drawImage(this.screenFx.canvas, 0, 0, out.width, out.height);
    ctx.drawImage(this.screenFx.overlayCanvas, 0, 0, out.width, out.height);

    return out;
  }

  public async captureScreenshot(): Promise<Blob> {
    const composite = this.renderCompositeCanvas();
    return new Promise<Blob>((resolve, reject) => {
      composite.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to encode stage screenshot PNG'));
      }, 'image/png');
    });
  }

  public snapshot(): CompositorSnapshot {
    return {
      camera2d: {
        x: this.cam2d.x,
        y: this.cam2d.y,
        zoom: this.cam2d.zoom,
        rotateDeg: this.cam2d.rotateDeg,
      },
      bg2d: this.bg2d.snapshot(),
      dot3d: this.dot3d.snapshot(),
      live2d: this.live2d.snapshot(),
      charaStand: this.charaStand.snapshot(),
      stillUi: this.stillUi.snapshot(),
      screenFx: this.screenFx.snapshot(),
    };
  }

  public async restore(snap: CompositorSnapshot): Promise<void> {
    this.finishAllAnimations();
    this.stopShakeStage2D();
    this.cam2d.x = snap.camera2d.x;
    this.cam2d.y = snap.camera2d.y;
    this.cam2d.zoom = snap.camera2d.zoom;
    this.cam2d.rotateDeg = snap.camera2d.rotateDeg;

    this.bg2d.restore(snap.bg2d);
    await Promise.all([
      this.dot3d.restore(snap.dot3d),
      this.live2d.restore(snap.live2d),
      this.charaStand.restore(snap.charaStand),
      this.stillUi.restore(snap.stillUi),
    ]);
    this.screenFx.restore(snap.screenFx);
    this.update(0, 0);
  }

  public resetAll(): void {
    this.resetCamera2D(0);
    this.stopShakeStage2D();
    this.bg2d.reset();
    this.dot3d.reset();
    this.live2d.reset();
    this.charaStand.reset();
    this.stillUi.reset();
    this.screenFx.reset();
    this.update(0, 0);
  }

  public dispose(): void {
    this.unmount();
    this.bg2d.dispose();
    this.dot3d.dispose();
    this.live2d.dispose();
    this.charaStand.dispose();
    this.stillUi.dispose();
    this.screenFx.dispose();
  }
}
