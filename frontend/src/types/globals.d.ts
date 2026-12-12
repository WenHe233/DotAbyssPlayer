/// <reference types="vite/client" />

export interface PixiDisplayObject {
  x: number;
  y: number;
  alpha: number;
  visible: boolean;
  rotation: number;
  angle?: number;
  zIndex?: number;
  scale: { x: number; y: number; set(x: number, y?: number): void };
  pivot?: { x: number; y: number; set(x: number, y?: number): void };
  anchor?: { x: number; y: number; set(x: number, y?: number): void };
  filters: PixiFilterInstance[] | null;
  filterArea?: PixiRectangleInstance | null;
  width: number;
  height: number;
  destroy(options?: boolean | Record<string, boolean>): void;
}

export interface PixiContainerInstance extends PixiDisplayObject {
  children: PixiDisplayObject[];
  sortableChildren: boolean;
  addChild<T extends PixiDisplayObject>(...children: T[]): T;
  removeChild<T extends PixiDisplayObject>(...children: T[]): T;
  removeChildren(): PixiDisplayObject[];
  getBounds(): { x: number; y: number; width: number; height: number };
}

export interface PixiRectangleInstance {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PixiFilterInstance {
  enabled: boolean;
  padding: number;
  uniforms: Record<string, unknown>;
  destroy(): void;
}

export interface Live2DCoreModel {
  setParameterValueById?(id: string, value: number, weight?: number): void;
  getParameterValueById?(id: string): number;
  getDrawableCount?(): number;
  getDrawableIds?(): string[];
  getDrawableVertices?(index: number): Float32Array;
  _model?: {
    drawables?: {
      count: number;
      ids: string[];
      vertexPositions: Float32Array[];
      opacities?: Float32Array;
    };
  };
}

export interface PixiLive2DModelInstance extends PixiContainerInstance {
  internalModel?: {
    coreModel?: Live2DCoreModel;
    motionManager?: {
      stopAllMotions?(): void;
      startMotion?(group: string, index: number, priority?: number): Promise<boolean>;
      definitions?: Record<string, Array<{ File?: string; FadeInTime?: number; FadeOutTime?: number }>>;
    };
    focusController?: {
      focus?(x: number, y: number, instant?: boolean): void;
    };
    width?: number;
    height?: number;
  };
  motion(group: string, index?: number, priority?: number): Promise<boolean>;
  expression(id?: string | number): Promise<boolean>;
  speak?(audioUrl: string, options?: Record<string, unknown>): void;
}

export interface GlobalPixiNamespace {
  Application: new (options?: Record<string, unknown>) => {
    view: HTMLCanvasElement;
    stage: PixiContainerInstance;
    renderer: {
      width: number;
      height: number;
      resolution: number;
      gl?: WebGLRenderingContext | WebGL2RenderingContext;
      resize(width: number, height: number): void;
      render(displayObject: PixiDisplayObject, options?: Record<string, unknown>): void;
    };
    ticker: {
      add(fn: (delta: number) => void): void;
      remove(fn: (delta: number) => void): void;
      stop(): void;
      start(): void;
    };
    render(): void;
    destroy(removeView?: boolean, stageOptions?: boolean | Record<string, boolean>): void;
  };
  Container: new () => PixiContainerInstance;
  Sprite: {
    new (texture?: unknown): PixiDisplayObject & { tint: number; texture: unknown };
    from(source: string | HTMLImageElement | HTMLCanvasElement): PixiDisplayObject & { tint: number; texture: unknown };
  };
  Graphics: new () => PixiContainerInstance & {
    clear(): unknown;
    beginFill(color?: number, alpha?: number): unknown;
    drawRect(x: number, y: number, w: number, h: number): unknown;
    endFill(): unknown;
  };
  Filter: new (vertexSrc?: string | null, fragmentSrc?: string | null, uniforms?: Record<string, unknown>) => PixiFilterInstance;
  Rectangle: new (x?: number, y?: number, width?: number, height?: number) => PixiRectangleInstance;
  Texture: {
    WHITE: unknown;
    EMPTY: unknown;
    from(source: string | HTMLImageElement | HTMLCanvasElement): {
      width: number;
      height: number;
      baseTexture?: { width: number; height: number; valid: boolean };
      destroy( destroyBase?: boolean ): void;
    };
  };
  Ticker?: {
    shared: { autoStart: boolean; stop(): void; start(): void };
  };
  utils?: {
    skipHello?(): void;
    clearTextureCache?(): void;
  };
  live2d?: {
    Live2DModel: {
      from(source: string | Record<string, unknown>, options?: Record<string, unknown>): Promise<PixiLive2DModelInstance>;
      registerTicker?(ticker: unknown): void;
    };
    MotionPriority?: {
      NONE: number;
      IDLE: number;
      NORMAL: number;
      FORCE: number;
    };
    config?: {
      sound?: boolean;
      motionFadingDuration?: number;
      idleMotionFadingDuration?: number;
      expressionFadingDuration?: number;
    };
  };
}

export interface OpenCCGlobal {
  Converter(options: { from: string; to: string }): (input: string) => string;
}

declare global {
  interface Window {
    PIXI?: GlobalPixiNamespace;
    Live2DCubismCore?: unknown;
    OpenCC?: OpenCCGlobal;
    __TAURI__?: unknown;
    __TAURI_INTERNALS__?: unknown;
  }
}
