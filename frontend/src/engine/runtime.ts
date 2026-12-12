import type {
  AdvRuntimeController,
  AudioSettings,
  BacklogEntry,
  CompiledScriptPayload,
  DialogueHudState,
  DotBalloonRenderItem,
  EpisodeAssetManifest,
  FocusedItemPopupState,
  HudStateListener,
  I18nDisplaySettings,
  RuntimeHudState,
  ScriptTranslationPayload,
  SelectChoice,
  UiModeType,
} from '../types/contracts';
import { AudioEngine } from '../audio/AudioEngine';
import { StageCompositor } from '../stage/compositor';
import { CheckpointManager, type ActiveBalloonModel, type StageStateSnapshot } from './checkpoint';
import {
  AdvCommandRegistry,
  resolveSeUrl,
  resolveVoiceUrl,
  type AdvExecutionContext,
  type CommandAsyncMode,
  type ScheduledAsyncTaskResult,
} from './commandRegistry';
import { NovelArgsReader, NovelVariableStore } from './expression';
import { convertChineseVariant, parseAdvRichText, replaceAdvPlaceholders, sliceRichHtml } from './richtext';

/**
 * Exact playback timing constants from unpacked `NovelCommonSetting.asset`:
 *   - DefaultSpeed: 1.0
 *   - FastSpeed: 10.0 (10x Skip / FastPlay speed!)
 *   - DefaultWordSpeedRate: 25.0 chars/sec
 *   - AutoWaitTimeMax: 1.0 sec
 */
const DEFAULT_WORD_SPEED_RATE = 25.0;
const FAST_PLAY_MULTIPLIER = 10.0;
const AUTO_WAIT_BASE_SEC = 1.0;
const SCENE_TITLE_AUTO_DISMISS_SEC = 2.4;
const SCENE_TITLE_PLACEHOLDERS = new Set(['', 'タイトル', 'タイトルを設定してください', 'title', '<title>']);
const I18N_STORAGE_KEY = 'dotabyss_i18n_settings_v2';

interface ScheduledAsyncTask {
  id: number;
  cmdName: string;
  tag: string;
  mode: CommandAsyncMode;
  delayRemaining: number;
  durationRemaining: number;
  started: boolean;
  fnSettled: boolean;
  ended: boolean;
  canceled: boolean;
  fn: () => Promise<ScheduledAsyncTaskResult | void> | ScheduledAsyncTaskResult | void;
}

const EMPTY_DIALOGUE: DialogueHudState = {
  visible: false,
  windowFadeAlpha: 0,
  lineId: 0,
  windowAlpha: 'MAX',
  uiMode: 'NORMAL',
  kind: 'none',
  fontSize: 'MID',
  speakerJa: '',
  speakerPrimary: '',
  htmlPrimary: '',
  htmlSecondary: null,
  rawTextJa: '',
  revealedChars: 0,
  totalChars: 0,
  isTyping: false,
  isAiTranslated: false,
  voiceId: null,
  voiceUrl: null,
};

export class AdvRuntimeEngine implements AdvRuntimeController {
  public readonly compositor: StageCompositor;
  public readonly audio: AudioEngine;
  public readonly registry: AdvCommandRegistry;
  public readonly vars: NovelVariableStore;
  public readonly checkpoints: CheckpointManager;

  private listeners = new Set<HudStateListener>();
  private i18nSettings: I18nDisplaySettings;

  private episodeUid = '';
  private parts: CompiledScriptPayload[] = [];
  private manifest: EpisodeAssetManifest = { episode_uid: '' };
  private translationsByScript = new Map<string, ScriptTranslationPayload>();

  private isReady = false;
  private isLoadingPart = false;
  private isEnded = false;
  private isPaused = false;
  private partIndex = 0;
  private rowIndex = 0;
  private runGeneration = 0;
  private stepping = false;

  private isAutoMode = false;
  private isSkipMode = false;
  private isUiHidden = false;
  private autoSpeedMultiplier = 1.0;
  private autoIdleTimer = 0;

  private uiMode: UiModeType = 'NORMAL';
  private windowAlpha: DialogueHudState['windowAlpha'] = 'MAX';
  private dialogue: DialogueHudState = { ...EMPTY_DIALOGUE };
  private activeDialogueRowIndex = -1;
  private nextDialogueLineId = 1;
  private dialogueLineConsumed = false;
  private windowFadeTween: {
    from: number;
    to: number;
    elapsed: number;
    duration: number;
    clearOnComplete: boolean;
  } | null = null;

  private activeBalloons: ActiveBalloonModel[] = [];
  private pendingChoices: SelectChoice[] = [];
  private activeChoices: SelectChoice[] = [];
  private itemPopup: FocusedItemPopupState = {
    visible: false,
    focused: false,
    itemId: '',
    imageUrl: null,
  };
  private sceneTitle: string | null = null;
  private sceneTitleTimerSec = 0;
  private episodeTitles = {
    fallback: '',
    ja: '',
    zhHans: '',
    zhHant: '',
  };
  private backlog: BacklogEntry[] = [];

  private asyncTasks: ScheduledAsyncTask[] = [];
  private nextAsyncId = 1;
  private timedWaitRemaining = 0;
  private timedWaitClickSkippable = false;
  private timedWaitResolver: (() => void) | null = null;
  private waitingOnAsyncTag: string | null = null;
  private asyncWaitResolver: (() => void) | null = null;

  private queuedVoiceId: string | null = null;
  private crossfadeCanvas: HTMLCanvasElement | null = null;
  private defaultCharaColor: [number, number, number, number] = [255, 255, 255, 255];

  private rafId = 0;
  private lastFrameTime = 0;
  private disposed = false;

  constructor() {
    this.compositor = new StageCompositor();
    this.audio = new AudioEngine();
    this.registry = new AdvCommandRegistry();
    this.vars = new NovelVariableStore();
    this.checkpoints = new CheckpointManager();
    this.i18nSettings = this.loadI18nSettings();
    this.bindLive2dCallbacks();
    this.startFrameLoop();
  }

  private bindLive2dCallbacks(): void {
    const l2dExt = this.compositor.live2d as typeof this.compositor.live2d & {
      setSeTriggerCallback?: (
        cb: ((cue: string, volume: number, url: string | null) => void) | null
      ) => void;
    };
    l2dExt.setSeTriggerCallback?.((cue, volume, directUrl) => {
      if (this.isSkipMode || this.disposed) return;
      const url = directUrl || resolveSeUrl(this.manifest, cue);
      if (url) {
        void this.audio.playSe(`l2d_se_${cue}`, url, false, volume ?? 1.0, 0, cue);
      }
    });
  }

  /** Deterministic frame-step hook for 60fps parity sampling and headless VM/timing tests */
  public tick(rawDtSec: number): void {
    if (this.disposed) return;
    this.tickFrame(Math.max(0, rawDtSec));
  }

  public getActiveAsyncTasks(): Array<{
    cmdName: string;
    tag: string;
    mode: CommandAsyncMode;
    delayRemaining: number;
    durationRemaining: number;
    started: boolean;
  }> {
    return this.asyncTasks
      .filter((t) => !t.ended && !t.canceled)
      .map((t) => ({
        cmdName: t.cmdName,
        tag: t.tag,
        mode: t.mode,
        delayRemaining: t.delayRemaining,
        durationRemaining: t.durationRemaining,
        started: t.started,
      }));
  }

  private launchAsyncTaskBody(task: ScheduledAsyncTask, overflowDt = 0): void {
    task.started = true;
    void Promise.resolve(task.fn())
      .then((res) => {
        if (task.canceled) return;
        if (res?.tag) task.tag = res.tag;
        if (res?.durationSec !== undefined && res.durationSec > 0) {
          task.durationRemaining = Math.max(0, res.durationSec - overflowDt);
        }
      })
      .finally(() => {
        task.fnSettled = true;
        if (task.durationRemaining <= 0) {
          task.ended = true;
        }
      });
  }

  private loadI18nSettings(): I18nDisplaySettings {
    const defaults: I18nDisplaySettings = {
      language: 'zh-Hans',
      bilingualMode: 'zh_with_ja_sub',
      showRuby: true,
      enableAiFallback: false,
    };
    if (typeof window === 'undefined' || !window.localStorage) return defaults;
    try {
      const raw = window.localStorage.getItem(I18N_STORAGE_KEY);
      if (!raw) return defaults;
      return { ...defaults, ...(JSON.parse(raw) as Partial<I18nDisplaySettings>) };
    } catch {
      return defaults;
    }
  }

  private persistI18nSettings(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.setItem(I18N_STORAGE_KEY, JSON.stringify(this.i18nSettings));
    } catch {}
  }

  public mount(stageContainer: HTMLElement): void {
    this.compositor.mount(stageContainer);
    this.emitState();
  }

  public dispose(): void {
    this.disposed = true;
    this.runGeneration++;
    if (this.rafId && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.compositor.dispose();
    this.audio.dispose();
    this.listeners.clear();
  }

  private startFrameLoop(): void {
    if (typeof requestAnimationFrame === 'undefined') return;
    this.lastFrameTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const loop = (now: number) => {
      if (this.disposed) return;
      const rawDt = Math.min(0.1, Math.max(0, (now - this.lastFrameTime) / 1000));
      this.lastFrameTime = now;
      this.tickFrame(rawDt);
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private tickFrame(rawDt: number): void {
    const speedScale = this.isSkipMode ? FAST_PLAY_MULTIPLIER : 1.0;
    const dt = rawDt * speedScale;

    // 1. Tick scheduled async command delays & active tween durations
    if (this.asyncTasks.length > 0) {
      for (const task of [...this.asyncTasks]) {
        if (task.canceled || task.ended) continue;
        if (!task.started) {
          task.delayRemaining -= dt;
          if (task.delayRemaining <= 0) {
            const overflow = Math.max(0, -task.delayRemaining);
            task.delayRemaining = 0;
            this.launchAsyncTaskBody(task, overflow);
          }
        } else if (task.durationRemaining > 0) {
          task.durationRemaining -= dt;
          if (task.durationRemaining <= 0) {
            task.durationRemaining = 0;
            if (task.fnSettled) {
              task.ended = true;
            }
          }
        } else if (task.fnSettled) {
          task.ended = true;
        }
      }
      this.asyncTasks = this.asyncTasks.filter((t) => !t.canceled && !t.ended);
    }

    if (this.asyncWaitResolver !== null) {
      const tag = (this.waitingOnAsyncTag || '').toLowerCase();
      const stillRunning = this.asyncTasks.some(
        (t) => !t.ended && !t.canceled && (!tag || t.tag.toLowerCase() === tag)
      );
      const layerBusy = !tag && this.compositor.isAnyLayerAnimating();
      if (!stillRunning && !layerBusy) {
        const res = this.asyncWaitResolver;
        this.asyncWaitResolver = null;
        this.waitingOnAsyncTag = null;
        res();
      }
    }

    // 1b. Tick MessageArea CanvasGroup fade (`window, on/off, dur`) BEFORE resolving timedWaitResolver
    // so `window, off` clears stale text on the exact frame `windowFadeAlpha` reaches 0!
    let hudDirty = false;
    if (this.windowFadeTween !== null) {
      this.windowFadeTween.elapsed += dt;
      const dur = Math.max(1e-5, this.windowFadeTween.duration);
      const t = Math.min(1, Math.max(0, this.windowFadeTween.elapsed / dur));
      this.dialogue.windowFadeAlpha =
        this.windowFadeTween.from + (this.windowFadeTween.to - this.windowFadeTween.from) * t;
      hudDirty = true;
      if (t >= 1) {
        this.completeWindowFadeTween();
      }
    }

    // 2. Tick active timed wait (`wait` / `waitorclick` / sync animation duration)
    if (this.timedWaitResolver !== null) {
      this.timedWaitRemaining -= dt;
      if (this.timedWaitRemaining <= 0) {
        const res = this.timedWaitResolver;
        this.timedWaitResolver = null;
        this.timedWaitRemaining = 0;
        this.timedWaitClickSkippable = false;
        res();
      }
    }

    // 3. Advance stage compositor + WebAudio lip-sync + final 0.30s remainingSec mouth blend
    const voiceLip = this.audio.getVoiceLipLevel();
    const voiceRemaining = this.audio.getVoiceRemainingSec();
    const voicePlaying = this.audio.isVoicePlaying();
    const l2dExt = this.compositor.live2d as typeof this.compositor.live2d & {
      setVoicePlaybackProgress?: (remainingSec: number | null, isPlaying?: boolean) => void;
    };
    l2dExt.setVoicePlaybackProgress?.(voiceRemaining, voicePlaying);
    (
      this.compositor.update as (
        stepDt: number,
        lipLevel: number,
        remainingSec?: number | null
      ) => void
    )(dt, voiceLip, voiceRemaining);

    // 4. Advance typewriter character reveal on dialogue & world balloons + auto-dismiss NovelTitle banner (~2.4s)
    if (this.sceneTitle !== null && this.sceneTitleTimerSec > 0) {
      this.sceneTitleTimerSec -= dt;
      if (this.sceneTitleTimerSec <= 0) {
        this.sceneTitle = null;
        this.sceneTitleTimerSec = 0;
        hudDirty = true;
      }
    }
    if (this.dialogue.visible && this.dialogue.isTyping) {
      if (this.isSkipMode) {
        this.dialogue.revealedChars = this.dialogue.totalChars;
        this.dialogue.isTyping = false;
      } else {
        this.dialogue.revealedChars = Math.min(
          this.dialogue.totalChars,
          this.dialogue.revealedChars + rawDt * DEFAULT_WORD_SPEED_RATE
        );
        if (this.dialogue.revealedChars >= this.dialogue.totalChars) {
          this.dialogue.isTyping = false;
        }
      }
      hudDirty = true;
    }

    for (const b of this.activeBalloons) {
      if (b.revealedChars < b.totalChars) {
        b.revealedChars = this.isSkipMode
          ? b.totalChars
          : Math.min(b.totalChars, b.revealedChars + rawDt * DEFAULT_WORD_SPEED_RATE);
        hudDirty = true;
      }
    }

    // If 3D balloons follow moving Spine actors or zooming camera, keep projection coordinates fresh
    if (this.activeBalloons.length > 0 && this.compositor.dot3d.hasActiveContent()) {
      hudDirty = true;
    }

    // 5. Auto-advance & 10x Skip progression
    if (
      this.isReady &&
      !this.isEnded &&
      !this.stepping &&
      this.activeChoices.length === 0 &&
      this.timedWaitResolver === null &&
      this.asyncWaitResolver === null
    ) {
      if (this.isSkipMode) {
        this.autoIdleTimer += rawDt;
        if (this.autoIdleTimer >= 0.055) {
          this.autoIdleTimer = 0;
          void this.next();
        }
      } else if (this.isAutoMode) {
        const typingDone = !this.dialogue.isTyping && this.activeBalloons.every((b) => b.revealedChars >= b.totalChars);
        const voiceDone = !this.audio.getSettings().autoWaitVoice || !this.audio.isVoicePlaying();
        if (typingDone && voiceDone) {
          this.autoIdleTimer += rawDt * Math.max(0.25, this.autoSpeedMultiplier);
          if (this.autoIdleTimer >= AUTO_WAIT_BASE_SEC) {
            this.autoIdleTimer = 0;
            void this.next();
          }
        } else {
          this.autoIdleTimer = 0;
        }
      }
    }

    if (hudDirty) {
      this.emitState();
    }
  }

  private clearDialogueContent(bumpLineId = true): void {
    this.dialogue = {
      ...this.dialogue,
      speakerJa: '',
      speakerPrimary: '',
      htmlPrimary: '',
      htmlSecondary: null,
      rawTextJa: '',
      revealedChars: 0,
      totalChars: 0,
      isTyping: false,
      isAiTranslated: false,
      voiceId: null,
      voiceUrl: null,
      lineId: bumpLineId ? this.nextDialogueLineId++ : this.dialogue.lineId,
    };
  }

  private completeWindowFadeTween(): void {
    if (!this.windowFadeTween) return;
    const { to, clearOnComplete } = this.windowFadeTween;
    this.windowFadeTween = null;
    this.dialogue.windowFadeAlpha = to;
    if (clearOnComplete || to <= 0.001) {
      this.dialogue.visible = false;
      this.dialogue.windowFadeAlpha = 0;
      this.clearDialogueContent(true);
    } else {
      this.dialogue.visible = true;
    }
  }

  public setWindowAlpha(alpha: DialogueHudState['windowAlpha']): void {
    this.windowAlpha = alpha;
    this.dialogue = { ...this.dialogue, windowAlpha: alpha };
    this.emitState();
  }

  private resolveEpisodeTitleForCurrentLang(): string {
    const lang = this.i18nSettings.language;
    const { fallback, ja, zhHans, zhHant } = this.episodeTitles;
    if (lang === 'ja') {
      return (ja || fallback).trim();
    }
    if (lang === 'zh-Hant') {
      return (
        zhHant ||
        (zhHans ? convertChineseVariant(zhHans, 'zh-Hant') : '') ||
        fallback ||
        ja
      ).trim();
    }
    return (
      zhHans ||
      (zhHant ? convertChineseVariant(zhHant, 'zh-Hans') : '') ||
      fallback ||
      ja
    ).trim();
  }

  public async loadEpisode(
    episodeUid: string,
    parts: CompiledScriptPayload[],
    manifest: EpisodeAssetManifest,
    options?: {
      startPartIndex?: number;
      startCheckpointIndex?: number;
      episodeTitle?: string;
      episodeTitleJa?: string | null;
      episodeTitleZhHans?: string | null;
      episodeTitleZhHant?: string | null;
    }
  ): Promise<void> {
    const gen = ++this.runGeneration;
    this.cancelPendingWaits();
    this.isReady = false;
    this.isLoadingPart = true;
    this.isEnded = false;
    this.isSkipMode = false;

    this.episodeUid = episodeUid;
    this.parts = [...parts].sort((a, b) => a.part_index - b.part_index);
    this.manifest = manifest;
    this.episodeTitles = {
      fallback: (options?.episodeTitle ?? '').trim(),
      ja: (options?.episodeTitleJa ?? manifest.episode_title_ja ?? '').trim(),
      zhHans: (options?.episodeTitleZhHans ?? manifest.episode_title_zh_hans ?? '').trim(),
      zhHant: (options?.episodeTitleZhHant ?? manifest.episode_title_zh_hant ?? '').trim(),
    };
    this.translationsByScript.clear();
    for (const p of this.parts) {
      if (p.translations) {
        this.translationsByScript.set(p.script_id, p.translations);
      }
    }

    this.vars.clear();
    this.checkpoints.clear();
    this.backlog = [];
    this.activeBalloons = [];
    this.pendingChoices = [];
    this.activeChoices = [];
    this.dialogue = { ...EMPTY_DIALOGUE, windowAlpha: this.windowAlpha };
    this.dialogueLineConsumed = false;
    this.windowFadeTween = null;
    this.itemPopup = { visible: false, focused: false, itemId: '', imageUrl: null };
    this.sceneTitle = null;
    this.sceneTitleTimerSec = 0;
    this.uiMode = 'NORMAL';
    this.defaultCharaColor = [255, 255, 255, 255];
    this.asyncTasks = [];
    this.compositor.resetAll();
    this.audio.stopBgm(0);
    this.audio.stopBgv(undefined, 0);
    this.audio.stopSe(undefined, 0);
    this.audio.stopVoice();

    const startPart = Math.max(0, Math.min(Math.max(0, this.parts.length - 1), options?.startPartIndex ?? 0));
    this.partIndex = startPart;
    this.rowIndex = 0;
    this.isLoadingPart = false;
    this.isReady = this.parts.length > 0;
    this.emitState();

    if (this.isReady && gen === this.runGeneration) {
      await this.advanceVmUntilPause(gen, false);
    }
  }

  private cancelPendingWaits(): void {
    if (this.timedWaitResolver) {
      const r = this.timedWaitResolver;
      this.timedWaitResolver = null;
      this.timedWaitRemaining = 0;
      this.timedWaitClickSkippable = false;
      r();
    }
    if (this.asyncWaitResolver) {
      const r = this.asyncWaitResolver;
      this.asyncWaitResolver = null;
      this.waitingOnAsyncTag = null;
      r();
    }
  }

  private waitSeconds(sec: number, gen: number, clickSkippable = false): Promise<void> {
    if (sec <= 0.002 || gen !== this.runGeneration) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.timedWaitRemaining = sec;
      this.timedWaitClickSkippable = clickSkippable;
      this.timedWaitResolver = resolve;
    });
  }

  private waitAsyncTasks(tag: string, gen: number): Promise<void> {
    if (gen !== this.runGeneration) return Promise.resolve();
    const key = tag.toLowerCase();
    const active = this.asyncTasks.some(
      (t) => !t.ended && !t.canceled && (!key || t.tag.toLowerCase() === key)
    );
    const layerBusy = !key && this.compositor.isAnyLayerAnimating();
    if (!active && !layerBusy) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waitingOnAsyncTag = tag;
      this.asyncWaitResolver = resolve;
    });
  }

  private async flushStopModeAsyncTasks(): Promise<void> {
    // NovelCommandAsyncBase: ONLY `CommandAsyncCode.Stop` ('STOP') tasks finish when user advances dialogue!
    // `CommandAsyncCode.Continue` ('CONT') tasks MUST keep running smoothly across dialogue pauses!
    const hasContRunning = this.asyncTasks.some((t) => !t.canceled && !t.ended && t.mode === 'CONT');
    const stopTags = new Set<string>();

    for (const task of [...this.asyncTasks]) {
      if (task.canceled || task.ended) continue;
      if (task.mode === 'STOP') {
        if (!task.started) {
          task.started = true;
          const res = await Promise.resolve(task.fn());
          if (res?.tag) task.tag = res.tag;
        }
        task.durationRemaining = 0;
        task.fnSettled = true;
        task.ended = true;
        if (task.tag) stopTags.add(task.tag);
      }
    }
    this.asyncTasks = this.asyncTasks.filter((t) => !t.ended && !t.canceled);

    const compExt = this.compositor as StageCompositor & {
      finishAnimationsForTag?: (tag?: string) => void;
    };
    if (!hasContRunning) {
      this.completeWindowFadeTween();
      this.compositor.finishAllAnimations();
    } else {
      if (stopTags.has('__window__')) {
        this.completeWindowFadeTween();
      }
      if (typeof compExt.finishAnimationsForTag === 'function') {
        for (const tag of stopTags) {
          compExt.finishAnimationsForTag(tag);
        }
      }
    }
  }

  public async next(): Promise<void> {
    if (!this.isReady || this.isEnded) return;
    if (this.activeChoices.length > 0) return; // Blocked on selectwait

    // 1. First click while typewriter is still revealing finishes the current line immediately
    const balloonsTyping = this.activeBalloons.some((b) => b.revealedChars < b.totalChars);
    if (!this.isSkipMode && ((this.dialogue.visible && this.dialogue.isTyping) || balloonsTyping)) {
      this.dialogue.revealedChars = this.dialogue.totalChars;
      this.dialogue.isTyping = false;
      for (const b of this.activeBalloons) b.revealedChars = b.totalChars;
      this.emitState();
      return;
    }

    // 2. If currently stepping inside a wait command:
    //    - `wait` (NovelCmdWait, timedWaitClickSkippable === false) MUST NOT be skipped by normal click!
    //    - `waitorclick` (NovelCmdWaitOrClick, timedWaitClickSkippable === true) ends ONLY the wait timer
    //      without snapping ongoing `CONT` animations!
    if (this.stepping) {
      if (this.timedWaitResolver !== null && (this.timedWaitClickSkippable || this.isSkipMode)) {
        const r = this.timedWaitResolver;
        this.timedWaitResolver = null;
        this.timedWaitRemaining = 0;
        this.timedWaitClickSkippable = false;
        r();
      }
      return;
    }

    this.autoIdleTimer = 0;
    this.dialogueLineConsumed = true;

    // [R1-6] Dismiss confirmed sync world balloons, full-screen center/under narration, and opening title banner
    // BEFORE running subsequent wait/asyncwait 3D cutscenes so stale overlays never occlude stage choreography!
    let dismissedHud = false;
    if (this.activeBalloons.some((b) => !b.isAsync)) {
      this.activeBalloons = this.activeBalloons.filter((b) => b.isAsync);
      dismissedHud = true;
    }
    if (
      this.dialogue.visible &&
      (this.dialogue.kind === 'narration_center' || this.dialogue.kind === 'narration_under')
    ) {
      this.windowFadeTween = null;
      this.clearDialogueContent(true);
      this.dialogue = { ...this.dialogue, visible: false, windowFadeAlpha: 0 };
      dismissedHud = true;
    }
    if (this.sceneTitle !== null) {
      this.sceneTitle = null;
      this.sceneTitleTimerSec = 0;
      dismissedHud = true;
    }
    if (dismissedHud) {
      this.emitState();
    }

    await this.flushStopModeAsyncTasks();
    await this.advanceVmUntilPause(this.runGeneration, false);
  }

  public async prev(): Promise<void> {
    if (!this.checkpoints.canStepBack()) return;
    const snap = this.checkpoints.stepBack();
    if (snap) {
      await this.applyCheckpointSnapshot(snap);
    }
  }

  public async jumpToCheckpoint(checkpointId: number): Promise<void> {
    const snap = this.checkpoints.getByCheckpointId(checkpointId);
    if (snap) {
      await this.applyCheckpointSnapshot(snap);
    }
  }

  private async applyCheckpointSnapshot(snap: StageStateSnapshot): Promise<void> {
    this.runGeneration++;
    this.cancelPendingWaits();
    this.stepping = false;
    this.isSkipMode = false;
    this.isEnded = false;
    this.asyncTasks = [];

    this.partIndex = snap.partIndex;
    this.rowIndex = snap.resumeRowIndex;
    this.activeDialogueRowIndex = snap.rowIndex;
    this.vars.restore(snap.variables);
    this.uiMode = snap.uiMode;
    this.windowAlpha = snap.windowAlpha;
    this.windowFadeTween = null;
    this.dialogueLineConsumed = false;
    this.dialogue = {
      ...snap.dialogue,
      windowAlpha: snap.windowAlpha,
      windowFadeAlpha: snap.dialogue.visible ? (snap.dialogue.windowFadeAlpha ?? 1) : 0,
      lineId: this.nextDialogueLineId++,
      revealedChars: snap.dialogue.totalChars,
      isTyping: false,
    };
    this.activeBalloons = snap.balloons.map((b) => ({
      ...b,
      revealedChars: b.totalChars,
    }));
    this.activeChoices = [...snap.choices];
    this.pendingChoices = [];
    this.itemPopup = { ...snap.itemPopup };
    this.sceneTitle = snap.sceneTitle;
    this.sceneTitleTimerSec = snap.sceneTitle ? SCENE_TITLE_AUTO_DISMISS_SEC : 0;
    this.defaultCharaColor = [...snap.defaultCharaColor];
    this.backlog = this.checkpoints.truncateBacklog(this.backlog, snap);

    await this.compositor.restore(snap.compositor);

    if (snap.audio) {
      const resolvedBgm =
        snap.audio.activeBgmKey && this.manifest.bgm?.[snap.audio.activeBgmKey]
          ? this.manifest.bgm[snap.audio.activeBgmKey]
          : snap.audio.activeBgmUrl;
      this.audio.restore({
        ...snap.audio,
        activeBgmUrl: resolvedBgm ?? null,
      });
    } else {
      this.audio.stopVoice();
      this.audio.stopBgv(undefined, 0.1);
      this.audio.stopSe(undefined, 0.05);
      if (snap.activeBgmKey) {
        const bgmMeta = this.manifest.bgm?.[snap.activeBgmKey] ?? snap.activeBgmUrl;
        if (bgmMeta) void this.audio.playBgm(snap.activeBgmKey, bgmMeta, 0.15);
      } else {
        this.audio.stopBgm(0.15);
      }
    }

    this.rerenderTranslatedTexts();
    this.emitState();
  }

  public async jumpToPart(partIndex: number): Promise<void> {
    if (partIndex < 0 || partIndex >= this.parts.length) return;
    const gen = ++this.runGeneration;
    this.cancelPendingWaits();
    this.stepping = false;
    this.isSkipMode = false;
    this.isEnded = false;
    this.asyncTasks = [];
    this.activeBalloons = [];
    this.pendingChoices = [];
    this.activeChoices = [];
    this.dialogue = { ...EMPTY_DIALOGUE, windowAlpha: this.windowAlpha };
    this.windowFadeTween = null;
    this.dialogueLineConsumed = false;
    this.sceneTitle = null;
    this.sceneTitleTimerSec = 0;
    this.compositor.resetAll();
    this.audio.stopVoice();

    this.partIndex = partIndex;
    this.rowIndex = 0;
    this.emitState();
    await this.advanceVmUntilPause(gen, false);
  }

  public async selectChoice(label: string): Promise<void> {
    if (this.activeChoices.length === 0) return;
    const clean = label.replace(/^\*/, '');
    const curPart = this.parts[this.partIndex];
    if (!curPart) return;

    const jumpIdx =
      curPart.labels[clean] ??
      curPart.labels[clean.toLowerCase()] ??
      Object.entries(curPart.labels).find(([k]) => k.toLowerCase() === clean.toLowerCase())?.[1];

    this.activeChoices = [];
    this.pendingChoices = [];
    if (jumpIdx !== undefined) {
      this.rowIndex = jumpIdx;
    }
    this.emitState();
    await this.advanceVmUntilPause(this.runGeneration, false);
  }

  private translateLine(
    scriptId: string,
    rowIdx: number,
    speakerJa: string,
    rawTextJa: string
  ): {
    speakerPrimary: string;
    htmlPrimary: string;
    htmlSecondary: string | null;
    plainTextJa: string;
    totalChars: number;
    isAi: boolean;
  } {
    const lang = this.i18nSettings.language;
    const showRuby = this.i18nSettings.showRuby;
    const normSpeakerJa = replaceAdvPlaceholders(speakerJa);
    const jaParsed = parseAdvRichText(rawTextJa, { showRuby });

    if (lang === 'ja') {
      return {
        speakerPrimary: normSpeakerJa,
        htmlPrimary: jaParsed.html,
        htmlSecondary: null,
        plainTextJa: jaParsed.backlogText,
        totalChars: jaParsed.charCount,
        isAi: false,
      };
    }

    const pack = this.translationsByScript.get(scriptId);
    const lineEntry = pack?.lines?.[String(rowIdx)] ?? pack?.lines?.[rawTextJa];
    const spkEntry = speakerJa
      ? pack?.speakers?.[speakerJa] ?? pack?.speakers?.[normSpeakerJa]
      : undefined;

    let zhText =
      lang === 'zh-Hant'
        ? lineEntry?.text_zh_hant || (lineEntry?.text_zh_hans ? convertChineseVariant(lineEntry.text_zh_hans, 'zh-Hant') : '')
        : lineEntry?.text_zh_hans || (lineEntry?.text_zh_hant ? convertChineseVariant(lineEntry.text_zh_hant, 'zh-Hans') : '');

    let zhSpeaker =
      lang === 'zh-Hant'
        ? lineEntry?.speaker_zh_hant ||
          spkEntry?.zh_hant ||
          (lineEntry?.speaker_zh_hans || spkEntry?.zh_hans
            ? convertChineseVariant(lineEntry?.speaker_zh_hans || spkEntry?.zh_hans || '', 'zh-Hant')
            : '')
        : lineEntry?.speaker_zh_hans ||
          spkEntry?.zh_hans ||
          (lineEntry?.speaker_zh_hant || spkEntry?.zh_hant
            ? convertChineseVariant(lineEntry?.speaker_zh_hant || spkEntry?.zh_hant || '', 'zh-Hans')
            : '');

    zhSpeaker = replaceAdvPlaceholders(zhSpeaker || normSpeakerJa);

    if (!zhText) {
      return {
        speakerPrimary: zhSpeaker,
        htmlPrimary: jaParsed.html,
        htmlSecondary: null,
        plainTextJa: jaParsed.backlogText,
        totalChars: jaParsed.charCount,
        isAi: false,
      };
    }

    const zhParsed = parseAdvRichText(zhText, { showRuby });
    const secondary =
      this.i18nSettings.bilingualMode === 'zh_with_ja_sub' ? jaParsed.html : null;

    return {
      speakerPrimary: zhSpeaker,
      htmlPrimary: zhParsed.html,
      htmlSecondary: secondary,
      plainTextJa: jaParsed.backlogText,
      totalChars: zhParsed.charCount,
      isAi: Boolean(lineEntry?.is_ai || pack?.source === 'ai'),
    };
  }

  private rerenderTranslatedTexts(): void {
    const curPart = this.parts[this.partIndex];
    if (!curPart) return;
    if (this.dialogue.visible && this.dialogue.rawTextJa) {
      const tr = this.translateLine(
        curPart.script_id,
        this.activeDialogueRowIndex,
        this.dialogue.speakerJa,
        this.dialogue.rawTextJa
      );
      const wasDone = !this.dialogue.isTyping;
      this.dialogue = {
        ...this.dialogue,
        speakerPrimary: tr.speakerPrimary,
        htmlPrimary: tr.htmlPrimary,
        htmlSecondary: tr.htmlSecondary,
        totalChars: tr.totalChars,
        revealedChars: wasDone ? tr.totalChars : Math.min(this.dialogue.revealedChars, tr.totalChars),
        isAiTranslated: tr.isAi,
      };
    }
  }

  private buildExecutionContext(part: CompiledScriptPayload, replaying: boolean): AdvExecutionContext {
    return {
      compositor: this.compositor,
      audio: this.audio,
      vars: this.vars,
      manifest: this.manifest,
      labels: part.labels || {},
      currentRowIndex: this.rowIndex,
      totalRows: part.rows.length,
      replaying,
      skipping: this.isSkipMode,
      queuedVoiceId: this.queuedVoiceId,
      crossfadeSnapshotCanvas: this.crossfadeCanvas,
      defaultCharaColor: this.defaultCharaColor,

      setUiMode: (mode) => {
        this.uiMode = mode;
        this.dialogue.uiMode = mode;
      },
      setWindowVisible: (visible, alpha) => {
        this.windowFadeTween = null;
        this.dialogueLineConsumed = false;
        if (!visible) {
          this.clearDialogueContent(true);
        }
        this.dialogue.visible = visible;
        this.dialogue.windowFadeAlpha = visible ? 1 : 0;
        if (alpha) {
          this.windowAlpha = alpha;
          this.dialogue.windowAlpha = alpha;
        }
      },
      fadeWindow: (visible, durationSec) => {
        this.dialogueLineConsumed = false;
        this.dialogue.windowAlpha = this.windowAlpha;
        if (!visible) {
          // `window, off, dur`: keep current text fading down with CanvasGroup.alpha, then wipe cleanly at alpha=0!
          if (
            replaying ||
            this.isSkipMode ||
            durationSec <= 0.002 ||
            (!this.dialogue.visible && this.dialogue.windowFadeAlpha <= 0.001)
          ) {
            this.windowFadeTween = null;
            this.clearDialogueContent(true);
            this.dialogue.visible = false;
            this.dialogue.windowFadeAlpha = 0;
            return;
          }
          const from = this.dialogue.windowFadeAlpha > 0 ? this.dialogue.windowFadeAlpha : 1;
          this.dialogue.visible = false;
          this.dialogue.isTyping = false;
          this.dialogue.windowFadeAlpha = from;
          this.windowFadeTween = {
            from,
            to: 0,
            elapsed: 0,
            duration: durationSec,
            clearOnComplete: true,
          };
          return;
        }

        // `window, on, dur`: ALWAYS ensure previous line text was wiped if window was closed or fading out!
        if (
          !this.dialogue.visible ||
          this.dialogue.windowFadeAlpha <= 0.001 ||
          this.windowFadeTween?.clearOnComplete
        ) {
          this.clearDialogueContent(true);
        }
        if (
          this.dialogue.kind === 'none' ||
          this.dialogue.kind === 'dotmessage' ||
          this.dialogue.kind === 'narration_center' ||
          this.dialogue.kind === 'narration_under'
        ) {
          this.dialogue.kind = 'message';
        }
        this.dialogue.uiMode = this.uiMode;
        if (replaying || this.isSkipMode || durationSec <= 0.002) {
          this.windowFadeTween = null;
          this.dialogue.visible = true;
          this.dialogue.windowFadeAlpha = 1;
          return;
        }
        const from = this.windowFadeTween?.clearOnComplete ? 0 : this.dialogue.windowFadeAlpha;
        this.dialogue.visible = true;
        this.dialogue.windowFadeAlpha = from;
        this.windowFadeTween = {
          from,
          to: 1,
          elapsed: 0,
          duration: durationSec,
          clearOnComplete: false,
        };
      },
      finishWindowFade: () => {
        this.completeWindowFadeTween();
      },
      clearDialogueText: () => {
        this.dialogueLineConsumed = false;
        this.clearDialogueContent(true);
      },
      resetDialogueWindow: () => {
        this.windowFadeTween = null;
        this.dialogueLineConsumed = false;
        this.clearDialogueContent(true);
        this.dialogue.visible = false;
        this.dialogue.windowFadeAlpha = 0;
      },
      onSceneCurtainOut: () => {
        // When a scene curtain (`fade, Out` / `transitionfade, Out`) closes after user consumed the last line
        // without an explicit `window, off`, wipe & hide the stale window so it never floats above the black fade
        // or flashes on the new scene background!
        if (this.dialogueLineConsumed && !this.windowFadeTween) {
          this.clearDialogueContent(true);
          this.dialogue.visible = false;
          this.dialogue.windowFadeAlpha = 0;
          this.dialogueLineConsumed = false;
        }
      },
      setGlobalUiVisible: (visible) => {
        this.isUiHidden = !visible;
      },
      showDialogue: (kind, speakerJa, rawTextJa, voiceId, fontSize) => {
        this.windowFadeTween = null;
        this.dialogueLineConsumed = false;
        this.sceneTitle = null;
        this.sceneTitleTimerSec = 0;
        this.activeDialogueRowIndex = this.rowIndex;
        const cleanSpeakerJa = replaceAdvPlaceholders(speakerJa);
        const voiceUrl = resolveVoiceUrl(this.manifest, voiceId);
        const tr = this.translateLine(part.script_id, this.rowIndex, speakerJa, rawTextJa);
        const resolvedFont =
          fontSize ?? (this.uiMode === 'ADULT' ? 'R18MID' : 'MID');
        this.dialogue = {
          visible: true,
          windowFadeAlpha: 1,
          lineId: this.nextDialogueLineId++,
          windowAlpha: this.windowAlpha,
          uiMode: this.uiMode,
          kind,
          fontSize: resolvedFont,
          speakerJa: cleanSpeakerJa,
          speakerPrimary: tr.speakerPrimary,
          htmlPrimary: tr.htmlPrimary,
          htmlSecondary: tr.htmlSecondary,
          rawTextJa,
          revealedChars: replaying || this.isSkipMode ? tr.totalChars : 0,
          totalChars: tr.totalChars,
          isTyping: !replaying && !this.isSkipMode && tr.totalChars > 0,
          isAiTranslated: tr.isAi,
          voiceId,
          voiceUrl,
        };
        this.compositor.live2d.setActiveVoiceCue(voiceUrl ? voiceId : null);
        if (!replaying && !this.isSkipMode) {
          if (voiceUrl) {
            void this.audio.playVoice(voiceUrl);
          } else {
            this.audio.stopVoice();
          }
        }
      },
      showDotBalloon: (input) => {
        this.sceneTitle = null;
        this.sceneTitleTimerSec = 0;
        this.activeDialogueRowIndex = this.rowIndex;
        // Hide bottom standard dialogue box & clear previous-turn stale SdEmo (>0.25s) when a sync balloon takes focus
        if (!input.isAsync) {
          this.windowFadeTween = null;
          this.dialogueLineConsumed = false;
          this.clearDialogueContent(true);
          this.dialogue.visible = false;
          this.dialogue.windowFadeAlpha = 0;
          this.compositor.dot3d.clearStaleObjectEmotion(input.followTargetTag, 0.25);
        }
        const tr = this.translateLine(part.script_id, this.rowIndex, input.charaIconId || '', input.rawTextJa);
        const model: ActiveBalloonModel = {
          ...input,
          id: `balloon_${this.partIndex}_${this.rowIndex}_${this.activeBalloons.length}`,
          revealedChars: replaying || this.isSkipMode ? tr.totalChars : 0,
          totalChars: tr.totalChars,
        };
        this.activeBalloons.push(model);
        if (!replaying && !this.isSkipMode && !input.isAsync) {
          this.compositor.live2d.setActiveVoiceCue(input.voiceUrl ? input.voiceId : null);
          if (input.voiceUrl) {
            void this.audio.playVoice(input.voiceUrl);
          } else {
            this.audio.stopVoice();
          }
        } else if (!replaying && !this.isSkipMode && input.voiceUrl) {
          void this.audio.playVoice(input.voiceUrl);
        }
      },
      clearSyncBalloons: () => {
        this.activeBalloons = this.activeBalloons.filter((b) => b.isAsync);
      },
      clearAllBalloons: () => {
        this.activeBalloons = [];
      },
      showTitleBanner: (titleJa) => {
        if (replaying) return;
        const trimmed = (titleJa || '').trim();
        const isPlaceholder =
          SCENE_TITLE_PLACEHOLDERS.has(trimmed) || SCENE_TITLE_PLACEHOLDERS.has(trimmed.toLowerCase());
        const candidate = isPlaceholder ? this.resolveEpisodeTitleForCurrentLang() : trimmed;
        if (!candidate) {
          this.sceneTitle = null;
          this.sceneTitleTimerSec = 0;
          return;
        }
        this.sceneTitle = replaceAdvPlaceholders(candidate);
        this.sceneTitleTimerSec = SCENE_TITLE_AUTO_DISMISS_SEC;
      },
      addSelectOption: (label, textJa) => {
        const tr = this.translateLine(part.script_id, this.rowIndex, '', textJa);
        this.pendingChoices.push({
          index: this.pendingChoices.length,
          label,
          textJa,
          textPrimary: parseAdvRichText(textJa, { showRuby: false }).plainText !== tr.plainTextJa
            ? tr.plainTextJa
            : textJa,
        });
      },
      activateSelectWait: () => {
        if (this.pendingChoices.length === 0) return false;
        this.activeChoices = [...this.pendingChoices];
        this.pendingChoices = [];
        // Auto-stop 10x Skip mode when hitting a branching choice!
        this.isSkipMode = false;
        return true;
      },
      setItemPopup: (visible, itemId, focused) => {
        let resolvedUrl = this.itemPopup.imageUrl;
        if (itemId) {
          const itemKey = `Icon/Item/Item_${itemId}`;
          const subMap = this.manifest.subimages;
          let hitUrl: string | null = null;
          if (subMap) {
            const direct = subMap[itemKey] || subMap[itemId];
            if (direct?.url) {
              hitUrl = direct.url;
            } else {
              const targetLow = itemKey.toLowerCase();
              const idLow = `item_${itemId.toLowerCase()}`;
              for (const [k, v] of Object.entries(subMap)) {
                const kl = k.toLowerCase();
                if (kl === targetLow || kl.endsWith(`/${idLow}`) || kl === idLow) {
                  hitUrl = v.url;
                  break;
                }
              }
            }
          }
          resolvedUrl =
            hitUrl ||
            `${this.manifest.base_data_url || '/data'}/shared/subimages/icon__item__item_${itemId.toLowerCase()}.png`;
        }
        this.itemPopup = {
          visible,
          focused: focused ?? this.itemPopup.focused,
          itemId: itemId ?? this.itemPopup.itemId,
          imageUrl: resolvedUrl,
        };
      },
      scheduleAsyncTask: (cmdName, tag, mode, delaySec, durSec, fn) => {
        const task: ScheduledAsyncTask = {
          id: this.nextAsyncId++,
          cmdName,
          tag,
          mode,
          delayRemaining: Math.max(0, delaySec),
          durationRemaining: Math.max(0, durSec),
          started: false,
          fnSettled: false,
          ended: false,
          canceled: false,
          fn,
        };
        this.asyncTasks.push(task);
        if (delaySec <= 0) {
          this.launchAsyncTaskBody(task, 0);
        }
      },
      cancelAsyncTasks: (tag, finishImmediately) => {
        const key = tag.toLowerCase();
        const canceledTags = new Set<string>();
        for (const t of [...this.asyncTasks]) {
          if (!key || t.tag.toLowerCase() === key) {
            if (finishImmediately && !t.started && !t.ended) {
              t.started = true;
              void Promise.resolve(t.fn());
            }
            if (t.tag) canceledTags.add(t.tag);
            t.durationRemaining = 0;
            t.canceled = true;
            t.ended = true;
          }
        }
        this.asyncTasks = this.asyncTasks.filter((t) => !t.canceled && !t.ended);
        if (finishImmediately) {
          const compExt = this.compositor as StageCompositor & {
            finishAnimationsForTag?: (targetTag?: string) => void;
          };
          if (!key) {
            this.compositor.finishAllAnimations();
          } else if (typeof compExt.finishAnimationsForTag === 'function') {
            compExt.finishAnimationsForTag(tag);
            for (const ct of canceledTags) compExt.finishAnimationsForTag(ct);
          }
        }
      },
      findMatchingBlockRow: (fromRow, targets) => {
        let depth = 0;
        const tSet = new Set(targets.map((t) => t.toLowerCase()));
        for (let r = fromRow + 1; r < part.rows.length; r++) {
          const c = (part.rows[r].cmd || '').toLowerCase();
          if (c === 'if') {
            depth++;
          } else if (c === 'endif') {
            if (depth === 0 && tSet.has('endif')) return r;
            depth = Math.max(0, depth - 1);
          } else if (depth === 0 && tSet.has(c)) {
            return r;
          }
        }
        return -1;
      },
    };
  }

  private recordPauseCheckpoint(part: CompiledScriptPayload, pauseRow: number, resumeRow: number): void {
    const audioSnap = this.audio.snapshot();
    const bgmKey = audioSnap.activeBgmKey;
    const bgmEntry = bgmKey ? this.manifest.bgm?.[bgmKey] : null;
    const bgmUrl =
      typeof bgmEntry === 'string'
        ? bgmEntry
        : bgmEntry?.url ??
          (typeof audioSnap.activeBgmUrl === 'string'
            ? audioSnap.activeBgmUrl
            : audioSnap.activeBgmUrl?.url ?? null);

    // Append backlog entry if this pause produced dialogue or a dotmessage balloon
    const latestSyncBalloon = [...this.activeBalloons].reverse().find((b) => !b.isAsync);
    const hasDialogueText = this.dialogue.visible && this.dialogue.rawTextJa.trim().length > 0;
    const nextBacklogLen =
      hasDialogueText || latestSyncBalloon ? this.backlog.length + 1 : this.backlog.length;

    const snap = this.checkpoints.record({
      partIndex: this.partIndex,
      scriptId: part.script_id,
      rowIndex: pauseRow,
      resumeRowIndex: resumeRow,
      variables: this.vars.snapshot(),
      compositor: this.compositor.snapshot(),
      activeBgmKey: bgmKey,
      activeBgmUrl: bgmUrl,
      audio: audioSnap,
      uiMode: this.uiMode,
      windowAlpha: this.windowAlpha,
      dialogue: { ...this.dialogue },
      balloons: this.activeBalloons.map((b) => ({ ...b })),
      choices: [...this.activeChoices],
      itemPopup: { ...this.itemPopup },
      sceneTitle: this.sceneTitle,
      defaultCharaColor: [...this.defaultCharaColor],
      backlogLength: nextBacklogLen,
    });

    if (hasDialogueText) {
      const tr = this.translateLine(part.script_id, pauseRow, this.dialogue.speakerJa, this.dialogue.rawTextJa);
      this.backlog.push({
        id: `bl_${snap.checkpointId}`,
        checkpointId: snap.checkpointId,
        partIndex: this.partIndex,
        scriptId: part.script_id,
        rowIndex: pauseRow,
        speakerJa: this.dialogue.speakerJa,
        speakerPrimary: tr.speakerPrimary,
        htmlPrimary: tr.htmlPrimary,
        htmlSecondary: tr.htmlSecondary,
        plainTextJa: tr.plainTextJa,
        voiceId: this.dialogue.voiceId,
        voiceUrl: this.dialogue.voiceUrl,
        isAiTranslated: tr.isAi,
      });
    } else if (latestSyncBalloon) {
      const spk = latestSyncBalloon.charaIconId || '';
      const tr = this.translateLine(part.script_id, pauseRow, spk, latestSyncBalloon.rawTextJa);
      this.backlog.push({
        id: `bl_${snap.checkpointId}`,
        checkpointId: snap.checkpointId,
        partIndex: this.partIndex,
        scriptId: part.script_id,
        rowIndex: pauseRow,
        speakerJa: spk,
        speakerPrimary: tr.speakerPrimary,
        htmlPrimary: tr.htmlPrimary,
        htmlSecondary: tr.htmlSecondary,
        plainTextJa: tr.plainTextJa,
        voiceId: latestSyncBalloon.voiceId,
        voiceUrl: latestSyncBalloon.voiceUrl,
        isAiTranslated: tr.isAi,
      });
    }
  }

  private async advanceVmUntilPause(gen: number, replaying: boolean): Promise<void> {
    if (this.stepping) return;
    this.stepping = true;

    try {
      let loopGuard = 0;
      const MAX_STEPS_WITHOUT_PAUSE = 20000;

      while (gen === this.runGeneration && this.partIndex < this.parts.length) {
        const part = this.parts[this.partIndex];
        if (!part || this.rowIndex >= part.rows.length) {
          // Multi-part seamless continuation (e.g. R18 Part 1 -> Part 2 Live2D H -> Part 3)
          if (this.partIndex + 1 < this.parts.length) {
            this.partIndex += 1;
            this.rowIndex = 0;
            this.activeBalloons = [];
            this.windowFadeTween = null;
            this.dialogueLineConsumed = false;
            this.clearDialogueContent(true);
            this.dialogue.visible = false;
            this.dialogue.windowFadeAlpha = 0;
            this.compositor.live2d.hide();
            this.emitState();
            continue;
          } else {
            this.isEnded = true;
            this.isSkipMode = false;
            this.isAutoMode = false;
            this.emitState();
            return;
          }
        }

        if (++loopGuard > MAX_STEPS_WITHOUT_PAUSE) {
          // Break infinite labeljump cycles safely
          this.isEnded = true;
          this.isSkipMode = false;
          this.emitState();
          return;
        }

        const row = part.rows[this.rowIndex];
        const execRow = this.rowIndex;
        const ctx = this.buildExecutionContext(part, replaying);
        const argsReader = new NovelArgsReader(row.args || [row.cmd], this.vars);
        const cmdName = (row.cmd || argsReader.getCommand()).toLowerCase();

        const outcome = await this.registry.execute(cmdName, argsReader, ctx);
        this.queuedVoiceId = ctx.queuedVoiceId;
        this.crossfadeCanvas = ctx.crossfadeSnapshotCanvas;
        this.defaultCharaColor = ctx.defaultCharaColor;

        if (gen !== this.runGeneration) return;

        // 1. Chain to external script part if `file` matched one of our loaded parts
        if (outcome?.chainScriptId) {
          const targetPartIdx = this.parts.findIndex(
            (p) => p.script_id.toLowerCase() === outcome.chainScriptId!.toLowerCase()
          );
          if (targetPartIdx !== -1) {
            this.partIndex = targetPartIdx;
            this.rowIndex = 0;
            continue;
          }
        }

        // 2. Branching / unconditional `labeljump` — ALWAYS honored even during `replaying`!
        if (outcome?.jumpRowIndex !== undefined) {
          this.rowIndex = outcome.jumpRowIndex;
          continue;
        }

        // 3. Timed waits & async barriers
        if (!replaying) {
          if (outcome?.waitForAsyncTag !== undefined && outcome.waitForAsyncTag !== null) {
            this.emitState();
            await this.waitAsyncTasks(outcome.waitForAsyncTag, gen);
            if (gen !== this.runGeneration) return;
          }
          if (outcome?.waitDurationSec && outcome.waitDurationSec > 0) {
            this.emitState();
            await this.waitSeconds(outcome.waitDurationSec, gen, Boolean(outcome.waitClickSkippable));
            if (gen !== this.runGeneration) return;
            if (outcome.onWaitFinished) {
              await outcome.onWaitFinished();
              if (gen !== this.runGeneration) return;
            }
          }
        }

        this.rowIndex = execRow + 1;

        // 4. Dialogue / world balloon / choice pause point -> record `<16ms` checkpoint & yield!
        if (outcome?.pauseForChoice || outcome?.pauseForInput) {
          this.recordPauseCheckpoint(part, execRow, this.rowIndex);
          this.emitState();
          return;
        }
      }
    } finally {
      this.stepping = false;
    }
  }

  // --- Controls & Settings ---

  public setAutoMode(enabled: boolean): void {
    this.isAutoMode = enabled;
    if (enabled) this.isSkipMode = false;
    this.autoIdleTimer = 0;
    this.emitState();
  }

  public setAutoSpeed(multiplier: number): void {
    this.autoSpeedMultiplier = Math.max(0.25, Math.min(4.0, multiplier));
    this.emitState();
  }

  public setSkipMode(enabled: boolean): void {
    if (enabled && this.activeChoices.length > 0) return;
    this.isSkipMode = enabled;
    if (enabled) {
      this.isAutoMode = false;
      this.audio.stopVoice();
      this.completeWindowFadeTween();
      this.cancelPendingWaits();
      this.compositor.finishAllAnimations();
    }
    this.autoIdleTimer = 0;
    this.emitState();
  }

  public setUiHidden(hidden: boolean): void {
    this.isUiHidden = hidden;
    this.emitState();
  }

  public setLive2dMosaic(enabled: boolean): void {
    this.compositor.live2d.setMosaicEnabled(enabled);
    this.emitState();
  }

  public async replayVoice(voiceUrl: string): Promise<void> {
    await this.audio.replayVoice(voiceUrl);
  }

  public setAudioSettings(settings: Partial<AudioSettings>): void {
    this.audio.setSettings(settings);
    this.emitState();
  }

  public getAudioSettings(): AudioSettings {
    return this.audio.getSettings();
  }

  public setI18nSettings(patch: Partial<I18nDisplaySettings>): void {
    this.i18nSettings = { ...this.i18nSettings, ...patch };
    this.persistI18nSettings();
    this.rerenderTranslatedTexts();
    this.emitState();
  }

  public getI18nSettings(): I18nDisplaySettings {
    return { ...this.i18nSettings };
  }

  public applyScriptTranslations(scriptId: string, payload: ScriptTranslationPayload): void {
    this.translationsByScript.set(scriptId, payload);
    const part = this.parts.find((p) => p.script_id === scriptId);
    if (part) part.translations = payload;
    this.rerenderTranslatedTexts();
    this.emitState();
  }

  public async captureScreenshot(): Promise<Blob> {
    return this.compositor.captureScreenshot();
  }

  private buildBalloonRenderItems(): DotBalloonRenderItem[] {
    const curPart = this.parts[this.partIndex];
    const scriptId = curPart?.script_id || '';

    return this.activeBalloons.map((b) => {
      const proj = this.compositor.dot3d.projectBalloonAnchor(
        b.followTargetTag,
        b.tailType,
        b.offsetX,
        b.offsetY,
        b.scale
      );
      const tr = this.translateLine(scriptId, this.activeDialogueRowIndex, b.charaIconId || '', b.rawTextJa);
      const isComplete = b.revealedChars >= tr.totalChars;
      return {
        id: b.id,
        anchorXPercent: proj.anchorXPercent,
        anchorYPercent: proj.anchorYPercent,
        stageX: proj.stageX,
        stageY: proj.stageY,
        followTargetTag: b.followTargetTag,
        windowType: b.windowType,
        tailType: b.tailType,
        fontSize: b.fontSize,
        viewType: b.viewType,
        charaIconId: b.charaIconId,
        faceIcon: b.faceIcon,
        faceIconUrl: b.faceIconUrl,
        htmlPrimary: isComplete ? tr.htmlPrimary : sliceRichHtml(tr.htmlPrimary, Math.floor(b.revealedChars)),
        fullHtmlPrimary: tr.htmlPrimary,
        htmlSecondary: tr.htmlSecondary,
        rawTextJa: b.rawTextJa,
        revealedChars: Math.floor(b.revealedChars),
        isComplete,
        isAsync: b.isAsync,
        isAiTranslated: tr.isAi,
        scale: proj.worldUiScale,
        worldUiScale: proj.worldUiScale,
        voiceUrl: b.voiceUrl,
      };
    });
  }

  public getState(): RuntimeHudState {
    const curPart = this.parts[this.partIndex];
    const dlg = this.dialogue;
    const slicedDialogueHtml =
      !dlg.isTyping || dlg.revealedChars >= dlg.totalChars
        ? dlg.htmlPrimary
        : sliceRichHtml(dlg.htmlPrimary, Math.floor(dlg.revealedChars));

    return {
      episodeUid: this.episodeUid,
      isReady: this.isReady,
      isLoadingPart: this.isLoadingPart,
      isEnded: this.isEnded,
      isPaused: this.isPaused,
      partIndex: this.partIndex,
      totalParts: this.parts.length,
      partScriptIds: this.parts.map((p) => p.script_id),
      rowIndex: this.rowIndex,
      totalRowsInPart: curPart ? curPart.rows.length : 0,
      checkpointCount: this.checkpoints.count(),
      currentCheckpointIndex: this.checkpoints.currentIndex(),
      canStepBack: this.checkpoints.canStepBack(),
      isAutoMode: this.isAutoMode,
      isSkipMode: this.isSkipMode,
      isUiHidden: this.isUiHidden,
      autoSpeedMultiplier: this.autoSpeedMultiplier,
      dialogue: {
        ...dlg,
        htmlPrimary: slicedDialogueHtml,
        revealedChars: Math.floor(dlg.revealedChars),
      },
      balloons: this.buildBalloonRenderItems(),
      choices: [...this.activeChoices],
      itemPopup: { ...this.itemPopup },
      sceneTitle: this.sceneTitle,
      activeBgm: this.audio.getActiveBgmKey(),
      live2dMosaicEnabled: this.compositor.live2d.isMosaicEnabled(),
      backlog: [...this.backlog],
    };
  }

  public subscribe(listener: HudStateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(): void {
    if (this.listeners.size === 0) return;
    const st = this.getState();
    for (const fn of this.listeners) {
      fn(st);
    }
  }
}
