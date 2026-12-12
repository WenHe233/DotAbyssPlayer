import type {
  AudioStateSnapshot,
  BacklogEntry,
  DialogueHudState,
  DotBalloonRenderItem,
  FocusedItemPopupState,
  SelectChoice,
  UiModeType,
} from '../types/contracts';
import type { ScriptVarValue } from './expression';
import type { CompositorSnapshot } from '../stage/compositor';

export interface ActiveBalloonModel {
  id: string;
  charaIconId: string | null;
  rawTextJa: string;
  voiceId: string | null;
  voiceUrl: string | null;
  windowType: DotBalloonRenderItem['windowType'];
  fontSize: DotBalloonRenderItem['fontSize'];
  faceIcon: DotBalloonRenderItem['faceIcon'];
  faceIconUrl: string | null;
  followTargetTag: string;
  tailType: DotBalloonRenderItem['tailType'];
  viewType: DotBalloonRenderItem['viewType'];
  offsetX: number;
  offsetY: number;
  scale: number;
  isAsync: boolean;
  revealedChars: number;
  totalChars: number;
}

export interface StageStateSnapshot {
  checkpointId: number;
  partIndex: number;
  scriptId: string;
  /** Row index of the pause command (message / selectwait / inputwait) */
  rowIndex: number;
  /** Next row index to execute when advancing past this pause */
  resumeRowIndex: number;
  variables: Record<string, ScriptVarValue>;
  compositor: CompositorSnapshot;
  activeBgmKey: string | null;
  activeBgmUrl: string | null;
  audio?: AudioStateSnapshot;
  uiMode: UiModeType;
  windowAlpha: DialogueHudState['windowAlpha'];
  dialogue: DialogueHudState;
  balloons: ActiveBalloonModel[];
  choices: SelectChoice[];
  itemPopup: FocusedItemPopupState;
  sceneTitle: string | null;
  defaultCharaColor: [number, number, number, number];
  backlogLength: number;
}

function deepCloneJson<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}

/**
 * Immutable Checkpoint Manager for `<16ms` Prev/Next/Backlog jumping without reloading WebGL models.
 */
export class CheckpointManager {
  private checkpoints: StageStateSnapshot[] = [];
  private cursor = -1;
  private nextId = 1;

  public clear(): void {
    this.checkpoints = [];
    this.cursor = -1;
    this.nextId = 1;
  }

  public record(input: Omit<StageStateSnapshot, 'checkpointId'>): StageStateSnapshot {
    // If user stepped backward and then advanced along a new path, trim forward history
    if (this.cursor >= 0 && this.cursor < this.checkpoints.length - 1) {
      const nextExisting = this.checkpoints[this.cursor + 1];
      if (nextExisting.partIndex === input.partIndex && nextExisting.rowIndex === input.rowIndex) {
        this.cursor += 1;
        return deepCloneJson(this.checkpoints[this.cursor]);
      }
      this.checkpoints = this.checkpoints.slice(0, this.cursor + 1);
    }

    const snap: StageStateSnapshot = deepCloneJson({
      ...input,
      checkpointId: this.nextId++,
    });
    this.checkpoints.push(snap);
    this.cursor = this.checkpoints.length - 1;
    return deepCloneJson(snap);
  }

  public count(): number {
    return this.checkpoints.length;
  }

  public currentIndex(): number {
    return this.cursor;
  }

  public canStepBack(): boolean {
    return this.cursor > 0;
  }

  public current(): StageStateSnapshot | null {
    if (this.cursor < 0 || this.cursor >= this.checkpoints.length) return null;
    return deepCloneJson(this.checkpoints[this.cursor]);
  }

  public stepBack(): StageStateSnapshot | null {
    if (this.cursor <= 0) return null;
    this.cursor -= 1;
    return deepCloneJson(this.checkpoints[this.cursor]);
  }

  public getByCheckpointId(checkpointId: number): StageStateSnapshot | null {
    const idx = this.checkpoints.findIndex((c) => c.checkpointId === checkpointId);
    if (idx === -1) return null;
    this.cursor = idx;
    return deepCloneJson(this.checkpoints[idx]);
  }

  public truncateBacklog(fullBacklog: BacklogEntry[], snap: StageStateSnapshot): BacklogEntry[] {
    return fullBacklog.slice(0, Math.max(0, snap.backlogLength));
  }
}
