import type { PixiContainerInstance, PixiDisplayObject } from '../types/globals';

export interface PixiApplicationLike {
  view: HTMLCanvasElement;
  stage: PixiContainerInstance;
  renderer: {
    width: number;
    height: number;
    resize(width: number, height: number): void;
  };
  render(): void;
  destroy(removeView?: boolean): void;
}

export interface CubismCoreModelLike {
  update?(): void;
  saveParameters?(): void;
  loadParameters?(): void;
  getParameterCount?(): number;
  getParameterIds?(): string[];
  getParameterIndex?(id: string): number;
  getParameterValueById?(id: string): number;
  getParameterValueByIndex?(index: number): number;
  getParameterDefaultValue?(index: number): number;
  getParameterMinimumValue?(index: number): number;
  getParameterMaximumValue?(index: number): number;
  setParameterValueById?(id: string, value: number, weight?: number): void;
  setParameterValueByIndex?(index: number, value: number, weight?: number): void;
  getPartCount?(): number;
  getPartIndex?(partId: string): number;
  getPartOpacityById?(partId: string): number;
  getPartOpacityByIndex?(index: number): number;
  setPartOpacityById?(partId: string, opacity: number): void;
  setPartOpacityByIndex?(index: number, opacity: number): void;
  getDrawableCount?(): number;
  getDrawableIds?(): string[];
  getDrawableRenderOrders?(): Int32Array | number[];
  getDrawableDrawOrders?(): Int32Array | number[];
  getDrawableVertices?(index: number): Float32Array;
  getDrawableVertexIndices?(index: number): Uint16Array | number[];
  getDrawableDynamicFlagIsVisible?(index: number): boolean;
  getDrawableTextureIndices?(index: number): number;
  getDrawableVertexIndexCount?(index: number): number;
  getDrawableVertexCount?(index: number): number;
  getDrawableVertexUvs?(index: number): Float32Array;
  getDrawableOpacity?(index: number): number;
  getDrawableCulling?(index: number): boolean;
  getDrawableBlendMode?(index: number): number;
  getDrawableInvertedMaskBit?(index: number): boolean;
  getModel?(): {
    canvasinfo?: {
      CanvasWidth: number;
      CanvasHeight: number;
      CanvasOriginX: number;
      CanvasOriginY: number;
      PixelsPerUnit: number;
    };
    parameters?: {
      count: number;
      ids: string[];
      values: Float32Array;
      defaultValues: Float32Array;
      minimumValues: Float32Array;
      maximumValues: Float32Array;
    };
    parts?: {
      count: number;
      ids: string[];
      opacities: Float32Array;
    };
    drawables?: {
      count?: number;
      ids: string[];
      opacities?: Float32Array;
      renderOrders?: Int32Array;
      drawOrders?: Int32Array;
      indices?: Uint16Array[];
      vertexPositions?: Float32Array[];
    };
  };
  _model?: {
    canvasinfo?: {
      CanvasWidth: number;
      CanvasHeight: number;
      CanvasOriginX: number;
      CanvasOriginY: number;
      PixelsPerUnit: number;
    };
    parameters?: {
      count?: number;
      ids?: string[];
      values?: Float32Array;
      defaultValues?: Float32Array;
      minimumValues?: Float32Array;
      maximumValues?: Float32Array;
    };
    parts?: {
      count?: number;
      ids?: string[];
      opacities?: Float32Array;
    };
    drawables?: {
      ids: string[];
      opacities?: Float32Array;
      renderOrders?: Int32Array;
      drawOrders?: Int32Array;
      indices?: Uint16Array[];
      vertexPositions?: Float32Array[];
    };
  };
}

export interface CubismWebGLRendererLike {
  _sortedDrawableIndexList: number[];
  _clippingManager?: {
    setupClippingContext(model: CubismCoreModelLike, renderer: CubismWebGLRendererLike): void;
    getClippingContextListForDraw(): unknown[];
  } | null;
  __mosaicDoDrawPatched?: boolean;
  preDraw(): void;
  getModel(): CubismCoreModelLike;
  doDrawModel(): void;
  setClippingContextBufferForDraw(ctx: unknown): void;
  setIsCulling(culling: boolean): void;
  drawMesh(
    textureIndex: number,
    indexCount: number,
    vertexCount: number,
    indices: Uint16Array | number[],
    vertices: Float32Array,
    uvs: Float32Array,
    opacity: number,
    blendMode: number,
    invertedMask: boolean
  ): void;
}

export interface PixiLive2DExtra {
  deltaTime?: number;
  update?(dtMs: number): void;
  _render?(pixiRenderer: unknown): void;
  getLocalBounds?(): { x: number; y: number; width: number; height: number };
  toGlobal?(pt: { x: number; y: number }): { x: number; y: number };
  internalModel?: {
    width?: number;
    height?: number;
    originalWidth?: number;
    originalHeight?: number;
    pixelsPerUnit?: number;
    breath?: unknown;
    eyeBlink?: unknown;
    focusController?: { x: number; y: number };
    __mosaicSuppressed?: boolean;
    draw?: (gl: unknown) => void;
    renderer?: CubismWebGLRendererLike;
    getDrawableIDs?: () => string[];
    getDrawableVertices?: (index: number) => Float32Array;
    coreModel?: CubismCoreModelLike;
  };
}

export type AnyPixiChild = PixiDisplayObject;

// ============================================================================
// Live2D v2 Ground-Truth `live2d_meta.json` Schema (`extract_live2d.py` v2)
// ============================================================================

export interface Live2DCanvasInfoMeta {
  pixelsPerUnit: number;
  originX: number;
  originY: number;
  canvasWidth: number;
  canvasHeight: number;
}

export interface Live2DEyeBlinkMeta {
  blendMode?: 'Multiply' | 'Override' | 'Additive' | string;
  mean?: number;
  maxDeviation?: number;
  timescale?: number;
  parameterIds?: string[];
}

export interface Live2DLipSyncMeta {
  blendMode?: 'Additive' | 'Override' | string;
  gain?: number;
  smoothing?: number;
  parameters?: Array<{ id: string; isMouthForm?: boolean }>;
}

export interface Live2DPosePartMeta {
  id: string;
  groupIndex: number;
  partIndex?: number;
  link?: string[];
}

export interface Live2DMosaicRendererMeta {
  id: string;
  renderOrder?: number;
  sortingOrder?: number;
  opacity?: number;
}

export interface AnimatorConditionDesc {
  mode?: 'If' | 'IfNot' | 'Greater' | 'Less' | 'Equals' | 'NotEqual' | number | string;
  parameter: string;
  threshold?: number;
}

export interface AnimatorTransitionDesc {
  destination: string;
  duration: number;
  offset?: number;
  hasExitTime?: boolean;
  exitTime?: number;
  hasFixedDuration?: boolean;
  conditions?: AnimatorConditionDesc[];
}

export interface AnimatorStateDesc {
  name: string;
  clip?: string | null;
  speed?: number;
  loop?: boolean;
  writeDefaultValues?: boolean;
  isRandomBlend?: boolean;
  blendClips?: string[];
  blendType?: '1D' | 'Direct' | string;
  blendParameter?: string;
  blendThresholds?: number[];
  directBlendParameters?: string[];
  transitions?: AnimatorTransitionDesc[];
}

export interface AnimatorLayerDesc {
  index: number;
  name: string;
  defaultWeight: number;
  blendingMode?: 'Override' | 'Additive' | string;
  defaultState: string;
  states: AnimatorStateDesc[];
  anyStateTransitions?: AnimatorTransitionDesc[];
}

export interface Live2DSeEventMeta {
  time: number;
  cue: string;
  volume?: number;
  url?: string | null;
}

export interface Live2DClipMeta {
  name: string;
  file?: string;
  url?: string;
  duration?: number;
  loop?: boolean;
  fadeInTime?: number;
  fadeOutTime?: number;
  seEvents?: Live2DSeEventMeta[];
}

export interface Live2DMetaJson {
  schemaVersion?: number;
  id: string;
  model3Url?: string;
  canvasInfo?: Live2DCanvasInfoMeta;
  defaultParameters?: Record<string, number>;
  defaultPartOpacities?: Record<string, number>;
  eyeBlink?: Live2DEyeBlinkMeta;
  lipSync?: Live2DLipSyncMeta;
  poseParts?: Live2DPosePartMeta[];
  mosaicRenderers?: Live2DMosaicRendererMeta[];
  randomRanges?: {
    faceRandomRange?: number;
    bodyRandomRange?: number;
  };
  animator?: {
    parameters?: Array<{ name: string; type: 'Trigger' | 'Int' | 'Float' | 'Bool' | string }>;
    layers?: AnimatorLayerDesc[];
  };
  clips?: Record<string, Live2DClipMeta>;
  motions?: Array<{
    name: string;
    group?: string;
    file: string;
    duration?: number;
    loop?: boolean;
    fadeInTime?: number;
    fadeOutTime?: number;
  }>;
}
