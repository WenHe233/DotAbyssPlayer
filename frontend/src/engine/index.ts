import type { AdvRuntimeController } from '../types/contracts';
import { AdvRuntimeEngine } from './runtime';

export function createAdvRuntimeController(): AdvRuntimeController {
  return new AdvRuntimeEngine();
}

export { AdvRuntimeEngine } from './runtime';
export {
  ALL_283_CLIENT_COMMANDS,
  ASYNC_COMMAND_INDICES,
  AdvCommandRegistry,
  resolveSeUrl,
  resolveVoiceUrl,
} from './commandRegistry';
export { CheckpointManager, type StageStateSnapshot } from './checkpoint';
export {
  NovelArgsReader,
  NovelVariableStore,
  evaluateCondition,
  evaluateExpression,
} from './expression';
export {
  convertChineseVariant,
  escapeHtml,
  parseAdvRichText,
  sliceRichHtml,
  stripAdvRichText,
} from './richtext';
export {
  calArcRoute2D,
  calArcRoute3D,
  computeMoveThrowTrajectory,
  easeFactor,
  evalMoveThrowAtTime,
  evalPosMoveScalar,
  parsePosMoveType,
} from './easing';
export {
  DOT_CAMERA_BASE_FOV_DEG,
  DOT_CAMERA_BASE_LENS_SHIFT_Y,
  DOT_CAMERA_BASE_Y,
  DOT_CAMERA_BASE_Z_UNITY,
  computeDotCameraProjectionMatrix,
} from '../stage/DotStage3DLayer';
