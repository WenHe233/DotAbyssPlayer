import type {
  DotMessageFaceIcon,
  DotMessageFontSize,
  DotMessageTailType,
  DotMessageViewType,
  DotMessageWindowType,
  EpisodeAssetManifest,
  UiModeType,
} from '../types/contracts';
import type { AudioEngine } from '../audio/AudioEngine';
import type { StageCompositor } from '../stage/compositor';
import { NovelArgsReader, NovelVariableStore, evaluateCondition } from './expression';
import type { ActiveBalloonModel } from './checkpoint';

/**
 * Exact 283 valid runtime ADV commands extracted from latest Unity 6000.3.8f1 `GameAssembly.dll`
 * (`Project.Novel.NovelCmd*` & `Absf.Novel.*`, excluding the 2 unused dummy template classes).
 */
export const ALL_283_CLIENT_COMMANDS = [
  'adultui',
  'arcmove',
  'asyncarcmove',
  'asyncbg',
  'asyncbgcolor',
  'asyncbgmfade',
  'asyncbgmplay',
  'asyncbgmplayworkunit',
  'asyncbgmstop',
  'asyncblur',
  'asynccameramove',
  'asynccamerazoom',
  'asyncchangematerial',
  'asynccharacolor',
  'asynccharadelete',
  'asynccharaemo',
  'asynccharaface',
  'asynccharafocuson',
  'asynccharafocusonall',
  'asynccharafocusout',
  'asynccharafocusoutall',
  'asynccharahide',
  'asynccharaitem',
  'asynccharamask',
  'asynccharamove',
  'asynccharapose',
  'asynccharareaction',
  'asynccharascale',
  'asynccharashow',
  'asynccharashowalpha',
  'asynccolorfade',
  'asynccrossfade',
  'asynccrossfadeready',
  'asyncdotarcmove',
  'asyncdotassetchange',
  'asyncdotassetdelete',
  'asyncdotassetshow',
  'asyncdotbgblur',
  'asyncdotbgcolor',
  'asyncdotbgdelete',
  'asyncdotbgshow',
  'asyncdotcameralensmove',
  'asyncdotcameramove',
  'asyncdotcamerareset',
  'asyncdotcameratargetobject',
  'asyncdotcameratargetoff',
  'asyncdotcamerazoom',
  'asyncdotchangematerial',
  'asyncdotchangeobjectshader',
  'asyncdotcharacolor',
  'asyncdotjump',
  'asyncdotmessage',
  'asyncdotmove',
  'asyncdotmoveend',
  'asyncdotmovestart',
  'asyncdotmovestop',
  'asyncdotobjectrotate',
  'asyncdotobjectskilltrigger',
  'asyncdotprefabarcmove',
  'asyncdotprefabdelete',
  'asyncdotprefabmove',
  'asyncdotprefabmovethrow',
  'asyncdotprefabrotate',
  'asyncdotprefabscale',
  'asyncdotprefabshow',
  'asyncdotscale',
  'asyncdotshake',
  'asyncdotshakeall',
  'asyncdotshakeallstop',
  'asyncemodelete',
  'asyncfade',
  'asyncfocuson',
  'asyncfocusout',
  'asyncjump',
  'asyncl2dhide',
  'asyncl2dmotion',
  'asyncmove',
  'asyncobjectdirect',
  'asyncobjectemo',
  'asyncobjecthide',
  'asyncobjectmotion',
  'asyncobjectmotionadd',
  'asyncobjectmotionstop',
  'asyncobjectshadow',
  'asyncobjectshow',
  'asyncpopupbgfade',
  'asyncprefabhideall',
  'asyncprefabshow',
  'asyncprefabshowall',
  'asyncprefabshowui',
  'asyncpriority',
  'asyncrotate',
  'asyncscale',
  'asyncscreeneffect',
  'asyncsefade',
  'asyncseplay',
  'asyncseplayingame',
  'asyncsestop',
  'asyncsevolumeadjust',
  'asyncshake',
  'asyncshakeall',
  'asyncsilhouette',
  'asyncskipwait',
  'asyncstillchange',
  'asyncstilldelete',
  'asyncstillhide',
  'asyncstillshow',
  'asyncstopwait',
  'asyncsubimagedelete',
  'asyncsubimagefade',
  'asynctonecover',
  'asynctransitioncrossfade',
  'asynctransitioncrossfadeready',
  'asynctransitionfade',
  'asyncwait',
  'asyncwindow',
  'balloonload',
  'bg',
  'bgcolor',
  'bgmfade',
  'bgmplay',
  'bgmplayworkunit',
  'bgmstop',
  'bgvfade',
  'bgvplay',
  'bgvstop',
  'blur',
  'cameramove',
  'camerazoom',
  'changematerial',
  'characolor',
  'charadelete',
  'charaemo',
  'charaface',
  'charafocuson',
  'charafocusonall',
  'charafocusout',
  'charafocusoutall',
  'charahide',
  'charaitem',
  'charaload',
  'charamask',
  'charamove',
  'charapose',
  'charareaction',
  'charascale',
  'charashow',
  'charashowalpha',
  'cleanall',
  'cleanskip',
  'colorfade',
  'crossfade',
  'crossfadeready',
  'defaultcharacolor',
  'dotarcmove',
  'dotarcmovepoint',
  'dotassetchange',
  'dotassetdelete',
  'dotassetload',
  'dotassetshow',
  'dotbgblur',
  'dotbgcolor',
  'dotbgdelete',
  'dotbgload',
  'dotbgshow',
  'dotcamerainit',
  'dotcameralensmove',
  'dotcameramove',
  'dotcamerareset',
  'dotcameratargetobject',
  'dotcameratargetoff',
  'dotcamerazoom',
  'dotchangematerial',
  'dotchangeobjectshader',
  'dotcharacolor',
  'dotdefaultobjectcolor',
  'dotjump',
  'dotjumpstop',
  'dotmessage',
  'dotmove',
  'dotmovepoint',
  'dotobjectrotate',
  'dotobjectskilltrigger',
  'dotprefabarcmove',
  'dotprefabdelete',
  'dotprefabload',
  'dotprefabmove',
  'dotprefabmovethrow',
  'dotprefabrotate',
  'dotprefabscale',
  'dotprefabshow',
  'dotscale',
  'dotshake',
  'dotshakeall',
  'dotshakeallstop',
  'dotshakestop',
  'dottoolmanager',
  'emodelete',
  'fade',
  'fastplaycheck',
  'fastplaystart',
  'file',
  'focuson',
  'focusout',
  'initend',
  'inputwait',
  'item',
  'jump',
  'jumpstop',
  'l2dhide',
  'l2dlipsyncmode',
  'l2dmessage',
  'l2dmotion',
  'l2dshow',
  'labeljump',
  'linework',
  'live2dinit',
  'loadinit',
  'loadvoice',
  'message',
  'messagetextcenter',
  'messagetextunder',
  'messagetextwindow',
  'messagetextwindowasync',
  'move',
  'objectdelete',
  'objectdirect',
  'objectemo',
  'objecthide',
  'objectload',
  'objectmotion',
  'objectmotionstop',
  'objectshadow',
  'objectshow',
  'plot',
  'popupbgfade',
  'prefabdelete',
  'prefabdeleteall',
  'prefabdeleteui',
  'prefabhideall',
  'prefabload',
  'prefabloadui',
  'prefabshow',
  'prefabshowall',
  'prefabshowui',
  'priority',
  'rotate',
  'scale',
  'screeneffect',
  'sectionbreak',
  'sefade',
  'select',
  'selectwait',
  'seplay',
  'seplayingame',
  'sestop',
  'setval',
  'sevolumeadjust',
  'shake',
  'shakeall',
  'shakeallstop',
  'shakestop',
  'silhouette',
  'stillchange',
  'stilldelete',
  'stillhide',
  'stillload',
  'stillshow',
  'subimage',
  'subimagedelete',
  'subimagefade',
  'title',
  'tonecover',
  'transitioncrossfade',
  'transitioncrossfadeready',
  'transitionfade',
  'uimode',
  'uivisible',
  'voice',
  'voicestop',
  'wait',
  'waitorclick',
  'window',
] as const;

/**
 * Exact `[asyncCodeIndex, delayIndex]` extracted directly from `NovelCommandAsyncBase::OnAsyncCommandStart`
 * vtable+792 call sites across all 112 async wrapper classes in `GameAssembly.dll`.
 */
export const ASYNC_COMMAND_INDICES: Record<string, [number, number]> = {
  asyncarcmove: [9, 10],
  asyncbg: [3, 4],
  asyncbgcolor: [6, 7],
  asyncbgmfade: [5, 6],
  asyncbgmplay: [6, 7],
  asyncbgmplayworkunit: [8, 9],
  asyncbgmstop: [4, 5],
  asyncblur: [4, 5],
  asynccameramove: [5, 6],
  asynccamerazoom: [4, 5],
  asyncchangematerial: [5, 6],
  asynccharacolor: [7, 8],
  asynccharadelete: [2, 3],
  asynccharaemo: [3, 4],
  asynccharaface: [3, 4],
  asynccharafocusonall: [2, 3],
  asynccharafocuson: [2, 3],
  asynccharafocusoutall: [2, 3],
  asynccharafocusout: [3, 4],
  asynccharahide: [3, 4],
  asynccharaitem: [6, 7],
  asynccharamask: [5, 6],
  asynccharamove: [6, 7],
  asynccharapose: [3, 4],
  asynccharareaction: [4, 5],
  asynccharascale: [4, 5],
  asynccharashowalpha: [4, 5],
  asynccharashow: [3, 4],
  asynccolorfade: [7, 8],
  asynccrossfade: [6, 7],
  asynccrossfadeready: [1, 2],
  asyncdotarcmove: [10, 11],
  asyncdotassetchange: [3, 4],
  asyncdotassetdelete: [2, 3],
  asyncdotassetshow: [8, 9],
  asyncdotbgblur: [3, 4],
  asyncdotbgcolor: [6, 7],
  asyncdotbgdelete: [2, 3],
  asyncdotbgshow: [3, 4],
  asyncdotcameralensmove: [4, 5],
  asyncdotcameramove: [6, 7],
  asyncdotcamerareset: [2, 3],
  asyncdotcameratargetobject: [6, 7],
  asyncdotcameratargetoff: [3, 4],
  asyncdotcamerazoom: [4, 5],
  asyncdotchangematerial: [5, 6],
  asyncdotchangeobjectshader: [7, 8],
  asyncdotcharacolor: [7, 8],
  asyncdotjump: [6, 7],
  asyncdotmessage: [14, 15],
  asyncdotmove: [7, 8],
  asyncdotmoveend: [8, 9],
  asyncdotmovestart: [2, 3],
  asyncdotmovestop: [2, 3],
  asyncobjectdirect: [3, 4],
  asyncobjectemo: [3, 4],
  asyncobjecthide: [3, 4],
  asyncobjectmotionadd: [7, 8],
  asyncobjectmotion: [7, 8],
  asyncobjectmotionstop: [4, 5],
  asyncdotobjectrotate: [5, 6],
  asyncobjectshadow: [3, 4],
  asyncobjectshow: [3, 4],
  asyncdotobjectskilltrigger: [3, 4],
  asyncdotprefabarcmove: [10, 11],
  asyncdotprefabdelete: [2, 3],
  asyncdotprefabmove: [7, 8],
  asyncdotprefabmovethrow: [14, 15],
  asyncdotprefabrotate: [7, 8],
  asyncdotprefabscale: [7, 8],
  asyncdotprefabshow: [2, 3],
  asyncdotscale: [6, 7],
  asyncdotshakeall: [9, 10],
  asyncdotshakeallstop: [3, 4],
  asyncdotshake: [9, 10],
  asyncemodelete: [4, 5],
  asyncfade: [4, 5],
  asyncfocuson: [3, 4],
  asyncfocusout: [3, 4],
  asyncjump: [8, 7],
  asyncl2dhide: [1, 2],
  asyncl2dmotion: [3, 4],
  messagetextwindowasync: [3, 4],
  asyncmove: [7, 8],
  asyncpopupbgfade: [6, 7],
  asyncprefabhideall: [2, 3],
  asyncprefabshowall: [4, 5],
  asyncprefabshow: [2, 3],
  asyncprefabshowui: [4, 5],
  asyncpriority: [6, 7],
  asyncrotate: [9, 10],
  asyncscale: [7, 8],
  asyncscreeneffect: [5, 6],
  asyncsefade: [5, 6],
  asyncseplay: [5, 6],
  asyncseplayingame: [6, 7],
  asyncsestop: [4, 5],
  asyncsevolumeadjust: [3, 4],
  asyncshakeall: [9, 10],
  asyncshake: [11, 12],
  asyncsilhouette: [4, 5],
  asyncstillchange: [3, 4],
  asyncstilldelete: [2, 3],
  asyncstillhide: [3, 4],
  asyncstillshow: [3, 4],
  asyncsubimagedelete: [2, 3],
  asyncsubimagefade: [5, 6],
  asynctonecover: [6, 7],
  asynctransitioncrossfade: [3, 4],
  asynctransitioncrossfadeready: [1, 2],
  asynctransitionfade: [5, 6],
  asyncwindow: [3, 4],
};

export type CommandAsyncMode = 'STOP' | 'CONT';

export interface CommandExecutionOutcome {
  /** Wait for user click/tap (`message`, `dotmessage`, `l2dmessage`, `inputwait`, `title`) */
  pauseForInput?: boolean;
  /** Wait for user to pick a choice (`selectwait`) */
  pauseForChoice?: boolean;
  /** Jump to target row index in current part (`labeljump`, `if`, etc.) — ALWAYS honored even during replay! */
  jumpRowIndex?: number;
  /** Chain to external script ID (`file` command) */
  chainScriptId?: string;
  /** Timed wait duration in seconds (`wait`, `waitorclick`, or sync tween duration) */
  waitDurationSec?: number;
  /** True ONLY for `waitorclick` and sync `objectemo`/`charaemo` (`NovelWaitWhile` allows click-skip; `wait` ignores clicks!) */
  waitClickSkippable?: boolean;
  /** Post-wait cleanup hook (e.g. `EmotionDestroy` after sync `objectemo`/`charaemo` finishes or is click-skipped) */
  onWaitFinished?: () => Promise<void> | void;
  /** Wait for background async tasks (`asyncwait`) */
  waitForAsyncTag?: string | null;
}

export interface ScheduledAsyncTaskResult {
  durationSec?: number;
  tag?: string;
}

export interface AdvExecutionContext {
  compositor: StageCompositor;
  audio: AudioEngine;
  vars: NovelVariableStore;
  manifest: EpisodeAssetManifest;
  labels: Record<string, number>;
  currentRowIndex: number;
  totalRows: number;
  /** True when fast-forwarding through commands during seek/checkpoint rebuild */
  replaying: boolean;
  /** True when 10x FastPlay / Skip mode is active */
  skipping: boolean;
  // Mutable VM state hooks managed by runtime.ts
  queuedVoiceId: string | null;
  crossfadeSnapshotCanvas: HTMLCanvasElement | null;
  defaultCharaColor: [number, number, number, number];
  setUiMode(mode: UiModeType): void;
  setWindowVisible(visible: boolean, alpha?: 'ZERO' | 'HALF' | 'MAX'): void;
  fadeWindow(visible: boolean, durationSec: number): void;
  finishWindowFade(): void;
  clearDialogueText(): void;
  resetDialogueWindow(): void;
  onSceneCurtainOut(): void;
  setGlobalUiVisible(visible: boolean): void;
  showDialogue(
    kind: 'message' | 'l2dmessage' | 'narration_center' | 'narration_under',
    speakerJa: string,
    rawTextJa: string,
    voiceId: string | null,
    fontSize?: 'SMALL' | 'R18MID' | 'MID' | 'BIG'
  ): void;
  showDotBalloon(balloon: Omit<ActiveBalloonModel, 'id' | 'revealedChars' | 'totalChars'>): void;
  clearSyncBalloons(): void;
  clearAllBalloons(): void;
  showTitleBanner(titleJa: string): void;
  addSelectOption(label: string, textJa: string): void;
  activateSelectWait(): boolean;
  setItemPopup(visible: boolean, itemId?: string, focused?: boolean): void;
  scheduleAsyncTask(
    cmdName: string,
    tag: string,
    mode: CommandAsyncMode,
    delaySec: number,
    durationSec: number,
    fn: () => Promise<ScheduledAsyncTaskResult | void> | ScheduledAsyncTaskResult | void
  ): void;
  cancelAsyncTasks(tag: string, finishImmediately: boolean): void;
  findMatchingBlockRow(fromRow: number, targets: string[]): number;
}

export type AdvCommandHandler = (
  ctx: AdvExecutionContext,
  args: NovelArgsReader
) => Promise<CommandExecutionOutcome | void> | CommandExecutionOutcome | void;

// --- Asset URL Resolution Helpers against `EpisodeAssetManifest` ---

function cleanKey(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
}

function lookupMapInsensitive<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  if (!map || !key) return undefined;
  if (map[key] !== undefined) return map[key];
  const low = key.toLowerCase();
  const base = low.split('/').pop()?.replace(/\.[a-z0-9]+$/i, '') || low;
  for (const [k, v] of Object.entries(map)) {
    const kl = k.toLowerCase();
    if (kl === low || kl.split('/').pop()?.replace(/\.[a-z0-9]+$/i, '') === base) {
      return v;
    }
  }
  return undefined;
}

function resolveBgUrl(manifest: EpisodeAssetManifest, name: string): string {
  const hit = lookupMapInsensitive(manifest.backgrounds, name);
  if (hit) return hit;
  const base = cleanKey(name).split('/').pop()?.replace(/\.[a-z0-9]+$/i, '') || cleanKey(name);
  return `${manifest.base_data_url || '/data'}/shared/bg/${base}.webp`;
}

function resolveSubImage(manifest: EpisodeAssetManifest, path: string): { url: string; width: number; height: number } {
  const hit = lookupMapInsensitive(manifest.subimages, path);
  if (hit) return hit;
  const slug = cleanKey(path)
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/\//g, '__')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .toLowerCase();
  return { url: `${manifest.base_data_url || '/data'}/shared/subimages/${slug}.png`, width: 0, height: 0 };
}

function resolveStillUrl(manifest: EpisodeAssetManifest, id: string): string {
  const hit = lookupMapInsensitive(manifest.stills, id);
  if (hit) return hit;
  const slug = cleanKey(id).replace(/[^A-Za-z0-9._-]+/g, '_');
  return `${manifest.base_data_url || '/data'}/shared/stills/${slug}/still.json`;
}

function resolveTransitionRuleUrl(manifest: EpisodeAssetManifest, ruleName: string): string | null {
  if (!ruleName || ruleName.toUpperCase() === 'NONE') return null;
  const hit = lookupMapInsensitive(manifest.transitions, ruleName);
  if (hit) return hit;
  const base = cleanKey(ruleName).split('/').pop()?.replace(/\.[a-z0-9]+$/i, '') || cleanKey(ruleName);
  return `${manifest.base_data_url || '/data'}/shared/transitions/${base}.png`;
}

function resolveCharaStandUrl(manifest: EpisodeAssetManifest, charaId: string): string {
  const hit = lookupMapInsensitive(manifest.charastands, charaId);
  if (hit) return hit;
  const slug = cleanKey(charaId).replace(/[^A-Za-z0-9._-]+/g, '_');
  return `${manifest.base_data_url || '/data'}/shared/charastands/${slug}/manifest.json`;
}

function resolveLive2DUrl(manifest: EpisodeAssetManifest, modelId: string): string {
  const hit = lookupMapInsensitive(manifest.live2d, modelId);
  if (hit) return hit;
  const first = manifest.live2d ? Object.values(manifest.live2d)[0] : undefined;
  if (first && !modelId) return first;
  const clean = cleanKey(modelId).replace(/^hmr_/i, 'l2d_');
  const l2dId = clean.startsWith('l2d_') ? clean : `l2d_${clean}`;
  return `${manifest.base_data_url || '/data'}/shared/live2d/${l2dId}/${l2dId}.model3.json`;
}

function resolveDotStageUrl(manifest: EpisodeAssetManifest, folder: string, path: string): { stageId: string; url: string } {
  const f = folder.trim();
  const p = path.trim();
  const stageId = p ? (p.startsWith(f) ? p : `${f}${p}`) : f;
  const hit = lookupMapInsensitive(manifest.dot_stages, stageId);
  if (hit) return { stageId, url: hit };
  return { stageId, url: `${manifest.base_data_url || '/data'}/shared/dot_stages/${stageId}/stage.json` };
}

function resolveDotUnitUrl(manifest: EpisodeAssetManifest, objectType: string, assetId: string): string {
  const ut = (objectType || 'CHARA').trim().toUpperCase();
  const cleanId = assetId.trim().replace(/^(?:Unit|Chara|Enemy|Boss)(?=\d)/i, '');
  const compositeKey = `${ut}_${cleanId}`;
  const hit =
    lookupMapInsensitive(manifest.dot_units, compositeKey) ||
    lookupMapInsensitive(manifest.dot_units, assetId);
  if (hit) return hit;
  return `${manifest.base_data_url || '/data'}/shared/dot_units/${compositeKey}/meta.json`;
}

function resolveDotObjectPropUrl(manifest: EpisodeAssetManifest, objectId: string): string {
  const hit = lookupMapInsensitive(manifest.dot_objects, objectId);
  if (hit) return hit;
  const slug = cleanKey(objectId).replace(/[^A-Za-z0-9._-]+/g, '_');
  return `${manifest.base_data_url || '/data'}/shared/dot_objects/${slug}/stage.json`;
}

function resolveDotAssetUrl(manifest: EpisodeAssetManifest, assetName: string): string {
  const hit = lookupMapInsensitive(manifest.dot_assets, assetName);
  if (hit) return hit;
  const slug = cleanKey(assetName).replace(/[^A-Za-z0-9._-]+/g, '_');
  return `${manifest.base_data_url || '/data'}/shared/dot_assets/${slug}/stage.json`;
}

function resolveDotPrefabUrl(manifest: EpisodeAssetManifest, prefabPath: string): string {
  const hit = lookupMapInsensitive(manifest.dot_prefabs, prefabPath);
  if (hit) return hit;
  const slug = cleanKey(prefabPath).replace(/\.prefab$/i, '').replace(/\//g, '__').replace(/[^A-Za-z0-9._-]+/g, '_');
  return `${manifest.base_data_url || '/data'}/shared/dot_prefabs/${slug}/stage.json`;
}

function resolveDotEmoUrl(manifest: EpisodeAssetManifest, emoName: string): string {
  const clean = emoName.trim().replace(/^SdEmo_/i, '');
  const hit = lookupMapInsensitive(manifest.dot_emos, clean) || lookupMapInsensitive(manifest.dot_emos, emoName);
  if (hit) return hit;
  return `${manifest.base_data_url || '/data'}/shared/dot_emos/${clean.toLowerCase()}/emo.json`;
}

function resolveDotFaceIconUrl(manifest: EpisodeAssetManifest, iconId: string, face: string): string | null {
  if (!iconId || iconId.toUpperCase() === 'NONE') return null;
  const cleanId = iconId.trim().replace(/^DotNovelCharaIcon/i, '');
  const faceUp = (face || 'NORMAL').trim().toUpperCase();
  const iconMap = lookupMapInsensitive(manifest.dot_icons, cleanId);
  if (iconMap) {
    return iconMap[faceUp] || iconMap.NORMAL || Object.values(iconMap)[0] || null;
  }
  // Protagonist (`300101000` / `<user>`) and unnamed props/NPCs have no `DotNovelCharaIcon` prefab;
  // never synthesize unextracted `/data/shared/dot_icons/...` URLs that would trigger HTTP 404s.
  return null;
}

export function resolveVoiceUrl(manifest: EpisodeAssetManifest, voiceId: string | null): string | null {
  if (!voiceId || voiceId.toUpperCase() === 'NONE') return null;
  const hit = lookupMapInsensitive(manifest.voices, voiceId);
  if (hit) return hit;
  return null;
}

export function resolveSeUrl(
  manifest: EpisodeAssetManifest,
  cue: string | null,
  sheet?: string
): string | null {
  if (!cue || cue.toUpperCase() === 'NONE') return null;
  if (sheet) {
    const withSheet = lookupMapInsensitive(manifest.se, `${sheet}/${cue}`);
    if (withSheet) return withSheet;
  }
  const direct = lookupMapInsensitive(manifest.se, cue);
  if (direct) return direct;
  if (sheet) {
    const sheetHit = lookupMapInsensitive(manifest.se, sheet);
    if (sheetHit) return sheetHit;
  }
  if (/^adult_/i.test(cue.trim())) {
    return `${manifest.base_data_url || '/data'}/shared/se/${cue.trim().toLowerCase()}.ogg`;
  }
  return null;
}

function resolveBgvUrl(manifest: EpisodeAssetManifest, cue: string): string | null {
  if (!cue || cue.toUpperCase() === 'NONE') return null;
  return (
    lookupMapInsensitive(manifest.voices, cue) ||
    lookupMapInsensitive(manifest.se, cue) ||
    resolveVoiceUrl(manifest, cue)
  );
}

export class AdvCommandRegistry {
  private handlers = new Map<string, AdvCommandHandler>();

  constructor() {
    this.registerAll();
  }

  public register(name: string, handler: AdvCommandHandler): void {
    this.handlers.set(name.toLowerCase(), handler);
  }

  public has(name: string): boolean {
    return this.handlers.has(name.toLowerCase());
  }

  public getRegisteredNames(): string[] {
    return Array.from(this.handlers.keys()).sort();
  }

  public async execute(
    cmdRaw: string,
    args: NovelArgsReader,
    ctx: AdvExecutionContext
  ): Promise<CommandExecutionOutcome | void> {
    const cmd = cmdRaw.trim().toLowerCase();
    const handler = this.handlers.get(cmd);
    if (!handler) return;
    return handler(ctx, args);
  }

  private registerSyncAndAsync(
    syncName: string,
    asyncName: string | null,
    coreFn: (
      ctx: AdvExecutionContext,
      args: NovelArgsReader,
      isAsync: boolean
    ) => Promise<{ durationSec?: number; tag?: string; outcome?: CommandExecutionOutcome } | void>
  ): void {
    this.register(syncName, async (ctx, args) => {
      const res = await coreFn(ctx, args, false);
      if (res?.outcome) return res.outcome;
      if (res?.durationSec && res.durationSec > 0 && !ctx.replaying) {
        return { waitDurationSec: res.durationSec };
      }
    });

    if (asyncName) {
      this.register(asyncName, async (ctx, args) => {
        const pair = ASYNC_COMMAND_INDICES[asyncName.toLowerCase()];
        let codeIdx = pair ? pair[0] : args.count() - 1;
        let delayIdx = pair ? pair[1] : args.count();
        let modeRaw = args.getString(codeIdx, '').toUpperCase();
        // Handle CSV rows where optional sync params before STOP/CONT were omitted (e.g. asyncprefabshowUI)
        if (modeRaw !== 'STOP' && !modeRaw.startsWith('CONT')) {
          for (let idx = args.count(); idx >= 1; idx--) {
            const tok = args.getString(idx, '').toUpperCase();
            if (tok === 'STOP' || tok.startsWith('CONT')) {
              codeIdx = idx;
              delayIdx = pair && pair[1] < pair[0] ? idx - 1 : idx + 1;
              modeRaw = tok;
              break;
            }
          }
        }
        const mode: CommandAsyncMode = modeRaw.startsWith('CONT') ? 'CONT' : 'STOP';
        const delaySec = Math.max(0, args.getFloat(delayIdx, 0));

        if (ctx.replaying) {
          await coreFn(ctx, args, true);
          return;
        }

        const tagGuess = args.getString(1, '');
        ctx.scheduleAsyncTask(asyncName, tagGuess, mode, delaySec, 0, async () => {
          const res = await coreFn(ctx, args, true);
          if (res) {
            return { durationSec: res.durationSec, tag: res.tag };
          }
        });
      });
    }
  }

  private registerAll(): void {
    // ------------------------------------------------------------------------
    // 0. Script Directives, Flow Control, Variables, & Select Branching
    // ------------------------------------------------------------------------
    const noop: AdvCommandHandler = () => {};
    for (const n of [
      'label',
      'plot',
      'initend',
      'loadinit',
      'sectionbreak',
      'dottoolmanager',
      'fastplaycheck',
      'fastplaystart',
      'templatescriptcommandname',
      'asynctemplatescriptcommandname',
      'balloonload',
      'loadvoice',
    ]) {
      this.register(n, noop);
    }

    // CRITICAL FIX: `labeljump` MUST execute during `replaying` too so Seek/Prev never falls into dead branches!
    this.register('labeljump', (ctx, args) => {
      const target = args.getString(1, '').replace(/^\*/, '');
      if (!target) return;
      const idx =
        ctx.labels[target] ??
        ctx.labels[target.toLowerCase()] ??
        Object.entries(ctx.labels).find(([k]) => k.toLowerCase() === target.toLowerCase())?.[1];
      if (idx !== undefined) {
        return { jumpRowIndex: idx };
      }
    });

    this.register('if', (ctx, args) => {
      const expr = args.getString(1, '');
      if (!evaluateCondition(expr, ctx.vars)) {
        const nextBranch = ctx.findMatchingBlockRow(ctx.currentRowIndex, ['elif', 'else', 'endif']);
        if (nextBranch !== -1) return { jumpRowIndex: nextBranch };
      }
    });
    this.register('elif', (ctx) => {
      // Reached sequentially from taken previous branch -> jump to endif
      const endRow = ctx.findMatchingBlockRow(ctx.currentRowIndex, ['endif']);
      if (endRow !== -1) return { jumpRowIndex: endRow + 1 };
    });
    this.register('else', (ctx) => {
      const endRow = ctx.findMatchingBlockRow(ctx.currentRowIndex, ['endif']);
      if (endRow !== -1) return { jumpRowIndex: endRow + 1 };
    });
    this.register('endif', noop);

    this.register('setval', (ctx, args) => {
      const name = args.getString(1, '');
      if (!name) return;
      if (args.count() >= 3) {
        ctx.vars.applyMutation(name, args.getString(2, '='), args.getString(3, '0'));
      } else {
        ctx.vars.applyMutation(name, '=', args.getString(2, '0'));
      }
    });

    this.register('file', (_ctx, args) => {
      const nextScript = args.getString(1, '');
      if (nextScript) return { chainScriptId: nextScript };
    });

    this.register('select', (ctx, args) => {
      const label = args.getString(1, '').replace(/^\*/, '');
      const text = args.getString(2, label);
      if (label) ctx.addSelectOption(label, text);
    });

    this.register('selectwait', (ctx) => {
      if (ctx.activateSelectWait()) {
        return { pauseForChoice: true };
      }
    });

    this.register('inputwait', () => ({ pauseForInput: true }));

    this.register('wait', (ctx, args) => {
      const sec = Math.max(0, args.getFloat(1, 0));
      if (!ctx.replaying && sec > 0) return { waitDurationSec: sec, waitClickSkippable: false };
    });

    this.register('waitorclick', (ctx, args) => {
      const sec = Math.max(0, args.getFloat(1, 0));
      if (!ctx.replaying && sec > 0) return { waitDurationSec: sec, waitClickSkippable: true };
    });

    this.register('asyncwait', (ctx, args) => {
      if (ctx.replaying) return;
      return { waitForAsyncTag: args.getString(1, '') };
    });

    this.register('asyncskipwait', (ctx, args) => {
      ctx.cancelAsyncTasks(args.getString(1, ''), true);
    });

    this.register('asyncstopwait', (ctx, args) => {
      ctx.cancelAsyncTasks(args.getString(1, ''), false);
    });

    this.register('cleanall', (ctx, args) => {
      // NovelCmdCleanAll (RVA 0x4E340A0): 19-branch target dispatch (defaults to 'ALL')
      const target = (args.getString(1, 'ALL').trim() || 'ALL').toUpperCase();
      switch (target) {
        case 'CHARA':
          ctx.compositor.charaStand.reset();
          break;
        case 'BG':
        case '2DBG':
          ctx.compositor.bg2d.reset();
          break;
        case 'STILL':
          ctx.compositor.stillUi.deleteItem('ALL', 'still');
          break;
        case 'SUBIMAGE':
          ctx.compositor.stillUi.deleteItem('ALL', 'subimage');
          break;
        case 'EFFECT':
          ctx.compositor.stillUi.deleteItem('ALL', 'prefab');
          ctx.compositor.stillUi.setLinework(false);
          break;
        case 'ITEM':
          ctx.setItemPopup(false, '', false);
          break;
        case 'DOTBG':
          ctx.clearSyncBalloons();
          for (const bg of ctx.compositor.dot3d.snapshot().loadedBgs) {
            ctx.compositor.dot3d.deleteDotBg(bg.tag);
          }
          break;
        case 'DOTOBJECT':
          ctx.clearSyncBalloons();
          for (const obj of ctx.compositor.dot3d.snapshot().objects) {
            ctx.compositor.dot3d.deleteDotObject(obj.tag);
          }
          break;
        case 'DOTEFFECT':
          for (const pf of ctx.compositor.dot3d.snapshot().prefabs) {
            ctx.compositor.dot3d.deleteDotPrefab(pf.tag);
          }
          break;
        case 'CAMERA_2D':
          ctx.compositor.resetCamera2D(0);
          break;
        case 'CAMERA_3D':
          ctx.compositor.dot3d.resetCamera(0);
          break;
        case 'SCREEN_EFFECT':
          ctx.compositor.screenFx.setScreenEffect('NONE', false, 0);
          break;
        case 'SHAKE':
          ctx.compositor.stopShakeStage2D();
          ctx.compositor.bg2d.stopShake();
          ctx.compositor.dot3d.stopCameraShake();
          break;
        case 'SOUND':
          ctx.audio.stopBgm(0);
          ctx.audio.stopBgv(undefined, 0);
          ctx.audio.stopSe(undefined, 0);
          ctx.audio.stopVoice();
          break;
        case 'VAL':
          ctx.vars.clear();
          break;
        case 'MESSAGE_TEXT':
          ctx.clearDialogueText();
          ctx.clearSyncBalloons();
          break;
        case 'NOTBGM':
          ctx.cancelAsyncTasks('', false);
          ctx.compositor.resetAll();
          ctx.clearAllBalloons();
          ctx.setItemPopup(false, '', false);
          ctx.resetDialogueWindow();
          ctx.audio.stopBgv(undefined, 0);
          ctx.audio.stopSe(undefined, 0);
          ctx.audio.stopVoice();
          break;
        case 'ALL':
        default:
          ctx.cancelAsyncTasks('', false);
          ctx.compositor.resetAll();
          ctx.clearAllBalloons();
          ctx.setItemPopup(false, '', false);
          ctx.resetDialogueWindow();
          ctx.audio.stopBgm(0);
          ctx.audio.stopBgv(undefined, 0);
          ctx.audio.stopSe(undefined, 0);
          ctx.audio.stopVoice();
          break;
      }
    });

    this.register('cleanskip', (ctx) => {
      ctx.finishWindowFade();
      ctx.compositor.finishAllAnimations();
      ctx.clearSyncBalloons();
    });

    // ------------------------------------------------------------------------
    // 1. Dialogue, Narration, 13-Arg World Balloons (`dotmessage`), & UI Mode
    // ------------------------------------------------------------------------
    this.register('voice', (ctx, args) => {
      const cue = args.getString(1, '');
      ctx.queuedVoiceId = cue || null;
    });

    this.register('voicestop', (ctx) => {
      ctx.queuedVoiceId = null;
      ctx.audio.stopVoice();
      ctx.compositor.live2d.setActiveVoiceCue(null);
    });

    this.register('message', (ctx, args) => {
      const speaker = args.getString(1, '');
      const text = args.getString(2, '');
      const voiceId = args.getString(4, '') || ctx.queuedVoiceId;
      ctx.queuedVoiceId = null;
      ctx.clearSyncBalloons();
      ctx.compositor.charaStand.setFocusSpeaker(speaker);
      ctx.showDialogue('message', speaker, text, voiceId);
      return { pauseForInput: true };
    });

    this.register('l2dmessage', (ctx, args) => {
      const speaker = args.getString(1, '');
      const text = args.getString(2, '');
      const voiceId = args.getString(4, '') || ctx.queuedVoiceId;
      ctx.queuedVoiceId = null;
      ctx.clearSyncBalloons();
      ctx.compositor.live2d.setActiveVoiceCue(voiceId);
      ctx.showDialogue('l2dmessage', speaker, text, voiceId);
      return { pauseForInput: true };
    });

    this.register('messagetextcenter', (ctx, args) => {
      const text = args.getString(2, '') || args.getString(1, '');
      const voiceId = args.getString(4, '') || ctx.queuedVoiceId;
      ctx.queuedVoiceId = null;
      ctx.clearSyncBalloons();
      ctx.showDialogue('narration_center', '', text, voiceId);
      return { pauseForInput: true };
    });

    this.register('messagetextunder', (ctx, args) => {
      const text = args.getString(2, '') || args.getString(1, '');
      const voiceId = args.getString(4, '') || ctx.queuedVoiceId;
      ctx.queuedVoiceId = null;
      ctx.clearSyncBalloons();
      ctx.showDialogue('narration_under', '', text, voiceId);
      return { pauseForInput: true };
    });

    // Exact 13-parameter `NovelCmdDotMessageLogic` handler (`dotmessage` & `asyncdotmessage`)
    const execDotMessage = (ctx: AdvExecutionContext, args: NovelArgsReader, isAsync: boolean) => {
      const charaIconId = args.getString(1, '');
      const rawTextJa = args.getString(2, '');
      const rawV4 = args.getString(4, '');
      const v4 =
        rawV4 && !['ON', 'OFF', 'TRUE', 'FALSE', 'NONE'].includes(rawV4.toUpperCase()) ? rawV4 : '';
      const rawV3 = args.getString(3, '');
      const v3 =
        rawV3 && !['ON', 'OFF', 'TRUE', 'FALSE', 'NONE'].includes(rawV3.toUpperCase()) ? rawV3 : '';
      const voiceId = v4 || v3 || ctx.queuedVoiceId;
      ctx.queuedVoiceId = null;
      const winRaw = args.getString(5, 'NORMAL').toUpperCase();
      const fontRaw = args.getString(6, 'MID').toUpperCase();
      const faceRaw = args.getString(7, 'NORMAL').toUpperCase();
      const followTargetTag = args.getString(8, 'SCREEN');
      const tailRaw = args.getString(9, 'NONE').toUpperCase();
      const viewRaw = args.getString(10, 'NORMAL').toUpperCase();
      const offsetX = args.getFloat(11, 0);
      const offsetY = args.getFloat(12, 0);
      const scale = args.getFloat(13, 1.0);

      if (!isAsync) {
        ctx.clearSyncBalloons();
        if (followTargetTag && followTargetTag.toUpperCase() !== 'SCREEN') {
          const dot3dStaleHook = ctx.compositor.dot3d as unknown as {
            clearStaleObjectEmotion?: (tag: string, minAgeSec?: number) => void;
            clearStaleEmotion?: (tag: string, minAgeSec?: number) => void;
          };
          dot3dStaleHook.clearStaleObjectEmotion?.(followTargetTag, 0.25);
          dot3dStaleHook.clearStaleEmotion?.(followTargetTag, 0.25);
        }
      }

      const windowType = (
        ['NORMAL', 'NORMAL_B', 'FEELING', 'FEELING_B', 'SHOUT', 'SHOUT_B'].includes(winRaw)
          ? winRaw
          : 'NORMAL'
      ) as DotMessageWindowType;
      const fontSize = (['SMALL', 'MID', 'BIG'].includes(fontRaw) ? fontRaw : 'MID') as DotMessageFontSize;
      const tailType = (
        ['NONE', 'TOP', 'BOTTOM', 'RIGHTTOP', 'LEFTTOP', 'RIGHTBOTTOM', 'LEFTBOTTOM'].includes(tailRaw)
          ? tailRaw
          : 'NONE'
      ) as DotMessageTailType;
      const viewType = (viewRaw === 'SHAKE' ? 'SHAKE' : 'NORMAL') as DotMessageViewType;
      const faceIcon = faceRaw as DotMessageFaceIcon;

      // Resolve actor assetId (e.g. '106501000G') from loaded 3D objects when arg[1] is a display name ('ソフィア')
      const resolvedActorAssetId =
        ctx.compositor.dot3d.resolveActorIconAssetId(followTargetTag, charaIconId) || charaIconId;

      ctx.showDotBalloon({
        charaIconId: charaIconId || null,
        rawTextJa,
        voiceId: voiceId || null,
        voiceUrl: resolveVoiceUrl(ctx.manifest, voiceId),
        windowType,
        fontSize,
        faceIcon,
        faceIconUrl:
          resolveDotFaceIconUrl(ctx.manifest, resolvedActorAssetId, faceRaw) ||
          resolveDotFaceIconUrl(ctx.manifest, charaIconId, faceRaw),
        followTargetTag,
        tailType,
        viewType,
        offsetX,
        offsetY,
        scale: scale > 0 ? scale : 1.0,
        isAsync,
      });
    };

    this.register('dotmessage', (ctx, args) => {
      execDotMessage(ctx, args, false);
      return { pauseForInput: true };
    });

    this.register('asyncdotmessage', (ctx, args) => {
      const [codeIdx, delayIdx] = ASYNC_COMMAND_INDICES.asyncdotmessage;
      const mode: CommandAsyncMode = args.getString(codeIdx, 'STOP').toUpperCase().startsWith('CONT')
        ? 'CONT'
        : 'STOP';
      const delaySec = Math.max(0, args.getFloat(delayIdx, 0));
      if (ctx.replaying) {
        execDotMessage(ctx, args, true);
        return;
      }
      ctx.scheduleAsyncTask('asyncdotmessage', args.getString(8, ''), mode, delaySec, 0, () => {
        execDotMessage(ctx, args, true);
      });
    });

    this.registerSyncAndAsync('window', 'asyncwindow', async (ctx, args, isAsync) => {
      // NovelCmdWindowLogic: default fade duration = 0.5s; drives CanvasGroup.alpha ONLY (never mutates user windowAlpha!)
      const on = args.getOn(1, false);
      const rawDur = args.getString(2, '').trim().toUpperCase();
      const hasExplicitDur = rawDur !== '' && rawDur !== 'STOP' && !rawDur.startsWith('CONT');
      const dur = ctx.replaying ? 0 : hasExplicitDur ? Math.max(0, args.getFloat(2, 0.5)) : 0.5;
      ctx.fadeWindow(on, dur);
      if (!isAsync && dur > 0 && !ctx.replaying) {
        return {
          outcome: {
            waitDurationSec: dur,
            waitClickSkippable: false,
            onWaitFinished: () => ctx.finishWindowFade(),
          },
        };
      }
      return { durationSec: dur, tag: '__window__' };
    });

    this.registerSyncAndAsync('messagetextwindow', 'messagetextwindowasync', async (ctx, args, isAsync) => {
      const on = args.getOn(1, false);
      const rawDur = args.getString(2, '').trim().toUpperCase();
      const hasExplicitDur = rawDur !== '' && rawDur !== 'STOP' && !rawDur.startsWith('CONT');
      const dur = ctx.replaying ? 0 : hasExplicitDur ? Math.max(0, args.getFloat(2, 0.5)) : 0.5;
      ctx.fadeWindow(on, dur);
      if (!isAsync && dur > 0 && !ctx.replaying) {
        return {
          outcome: {
            waitDurationSec: dur,
            waitClickSkippable: false,
            onWaitFinished: () => ctx.finishWindowFade(),
          },
        };
      }
      return { durationSec: dur, tag: '__window__' };
    });

    this.register('uimode', (ctx, args) => {
      const m = args.getString(1, 'NORMAL').toUpperCase();
      ctx.setUiMode(m === 'ADULT' ? 'ADULT' : 'NORMAL');
    });

    this.register('adultui', (ctx, args) => {
      ctx.setUiMode(args.getOn(1, true) ? 'ADULT' : 'NORMAL');
    });

    this.register('uivisible', (ctx, args) => {
      ctx.setGlobalUiVisible(args.getOn(1, true));
    });

    this.register('title', (ctx, args) => {
      const t = args.getString(1, '').trim();
      ctx.showTitleBanner(t);
    });

    this.register('item', (ctx, args) => {
      const on = args.getOn(1, true);
      const itemId = args.getString(2, '');
      ctx.setItemPopup(on, itemId, false);
    });

    this.registerSyncAndAsync('focuson', 'asyncfocuson', async (ctx, args) => {
      const target = args.getString(1, '').toUpperCase();
      if (target === 'ITEM') ctx.setItemPopup(true, undefined, true);
    });

    this.registerSyncAndAsync('focusout', 'asyncfocusout', async (ctx, args) => {
      const target = args.getString(1, '').toUpperCase();
      if (target === 'ITEM') ctx.setItemPopup(true, undefined, false);
    });

    // ------------------------------------------------------------------------
    // 2. WebAudio 4-Channel Commands (BGM, BGV, SE) — all take `1:tag` first!
    // ------------------------------------------------------------------------
    this.registerSyncAndAsync('bgmplay', 'asyncbgmplay', async (ctx, args) => {
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, '');
      const hasTag = args.count() >= 2 && a2 !== '' && !/^[0-9.+-]+$/.test(a2);
      const cue = hasTag ? a2 : a1;
      const fade = hasTag ? args.getFloat(3, 0.75) : args.getFloat(3, 0.4);
      const vol = hasTag ? args.getFloat(4, 1.0) : args.getFloat(2, 1.0);
      if (ctx.replaying && hasTag && !args.getOn(5, true)) return;
      if (!cue) {
        if (!ctx.replaying) ctx.audio.stopBgm(0);
        return;
      }
      if (!ctx.replaying) {
        const entry = lookupMapInsensitive(ctx.manifest.bgm, cue);
        if (entry) void ctx.audio.playBgm(cue, entry, fade, vol);
      }
    });

    this.registerSyncAndAsync('bgmplayworkunit', 'asyncbgmplayworkunit', async (ctx, args) => {
      // Real CSV: ['bgmplayworkunit', tag, workUnit, acbSheet, cue, fade, vol, endActionOn]
      const workUnit = args.getString(2, '');
      const acbSheet = args.getString(3, '');
      const cue = args.getString(4, '') || acbSheet || workUnit;
      const fade = args.getFloat(5, 0.75);
      const vol = args.getFloat(6, 1.0);
      if (ctx.replaying && !args.getOn(7, true)) return;
      if (!ctx.replaying && cue) {
        const entry =
          lookupMapInsensitive(ctx.manifest.bgm, `${workUnit}/${cue}`) ||
          lookupMapInsensitive(ctx.manifest.bgm, cue) ||
          lookupMapInsensitive(ctx.manifest.bgm, acbSheet);
        if (entry) void ctx.audio.playBgm(cue, entry, fade, vol);
      }
    });

    this.registerSyncAndAsync('bgmstop', 'asyncbgmstop', async (ctx, args) => {
      // Real CSV: ['bgmstop', tag, fade, endActionOn]
      const a1 = args.getString(1, '');
      const isLegacySingleNum = args.count() === 1 && /^[0-9.+-]+$/.test(a1);
      const fade = isLegacySingleNum ? args.getFloat(1, 0.75) : args.getFloat(2, 0.75);
      if (ctx.replaying && !isLegacySingleNum && !args.getOn(3, true)) return;
      if (!ctx.replaying) ctx.audio.stopBgm(fade);
      return { durationSec: fade };
    });

    this.registerSyncAndAsync('bgmfade', 'asyncbgmfade', async (ctx, args) => {
      // Real CSV: ['bgmfade', tag, seconds, volume, endActionOn]
      const fade = args.getFloat(2, 0.75);
      const vol = args.count() >= 3 ? args.getFloat(3, 1.0) : args.getFloat(1, 1.0);
      if (ctx.replaying && !args.getOn(4, true)) return;
      if (!ctx.replaying) ctx.audio.setBgmScriptVolume(vol, fade);
      return { durationSec: fade };
    });

    this.register('bgvplay', (ctx, args) => {
      // NovelCmdBGVPlay (RVA 0x4E221F0): ['bgvplay', tag, cue, vol, isVoiceHighlight ('on' -> true)]
      const tag = args.getString(1, 'bgv');
      const cue = args.getString(2, '') || tag;
      const vol = args.count() >= 3 ? args.getFloat(3, 1.0) : 1.0;
      const isVoiceHighlight = args.getOn(4, false);
      if (!ctx.replaying && cue) {
        const url = resolveBgvUrl(ctx.manifest, cue);
        if (url) void ctx.audio.playBgv(tag, cue, url, vol, isVoiceHighlight, 0);
      }
    });
    this.register('bgvstop', (ctx, args) => {
      // Real CSV: ['bgvstop', tag, fade, endActionOn]
      const tag = args.getString(1, '');
      const fade = args.getFloat(2, 0.75);
      if (ctx.replaying && args.count() >= 3 && !args.getOn(3, true)) return;
      if (!ctx.replaying) ctx.audio.stopBgv(tag || undefined, fade);
    });
    this.register('bgvfade', (ctx, args) => {
      // Per-tag BGV fade: ['bgvfade', tag, fadeSec, targetVol] — never touches global seGain!
      const tag = args.getString(1, '');
      const fade = args.getFloat(2, 0.75);
      const vol = args.getFloat(3, 1.0);
      if (!ctx.replaying && tag) ctx.audio.fadeBgv(tag, vol, fade);
    });

    this.registerSyncAndAsync('seplay', 'asyncseplay', async (ctx, args) => {
      // Real CSV: ['seplay', tag, cue, fadeInSec, vol]
      const tag = args.getString(1, 'se');
      const cue = args.getString(2, '') || tag;
      const fadeIn = Math.max(0, args.getFloat(3, 0));
      const vol = args.getFloat(4, 1.0);
      if (!ctx.replaying && cue) {
        const url = resolveSeUrl(ctx.manifest, cue);
        const isLoop = /(?:^|_)loop(?:_|$)|^se_amb_|_amb_/i.test(cue);
        if (url) void ctx.audio.playSe(tag, url, isLoop, vol, fadeIn, cue);
      }
      return { tag };
    });

    this.registerSyncAndAsync('seplayingame', 'asyncseplayingame', async (ctx, args) => {
      // Real CSV: ['asyncseplayIngame', tag, sheet, cue, fadeInSec, vol, ...]
      const tag = args.getString(1, 'se');
      const sheet = args.getString(2, '');
      const cue = args.getString(3, '') || sheet;
      const fadeIn = Math.max(0, args.getFloat(4, 0));
      const vol = args.getFloat(5, 1.0);
      if (!ctx.replaying && cue) {
        const url = resolveSeUrl(ctx.manifest, cue, sheet);
        const isLoop = /(?:^|_)loop(?:_|$)|^se_amb_|_amb_/i.test(cue);
        if (url) void ctx.audio.playSe(tag, url, isLoop, vol, fadeIn, cue);
      }
      return { tag };
    });

    this.registerSyncAndAsync('sestop', 'asyncsestop', async (ctx, args) => {
      const tag = args.getString(1, '');
      const fade = args.getFloat(2, 0.75);
      if (ctx.replaying && !args.getOn(3, true)) return;
      if (!ctx.replaying) ctx.audio.stopSe(tag || undefined, fade);
      return { tag };
    });

    this.registerSyncAndAsync('sefade', 'asyncsefade', async (ctx, args) => {
      // Real CSV: ['seFade', tag, fadeSec, targetVol, endActionOn] — strictly per-tag, NEVER global seGain!
      const tag = args.getString(1, '');
      const fade = args.getFloat(2, 0.75);
      const vol = args.count() >= 3 ? args.getFloat(3, 1.0) : 1.0;
      if (ctx.replaying && args.count() >= 4 && !args.getOn(4, true)) return;
      if (!ctx.replaying && tag) ctx.audio.fadeSe(tag, vol, fade);
      return { durationSec: ctx.replaying ? 0 : fade, tag };
    });

    this.registerSyncAndAsync('sevolumeadjust', 'asyncsevolumeadjust', async (ctx, args) => {
      const vol = args.getFloat(1, 1.0);
      const fade = args.getFloat(2, 0);
      if (!ctx.replaying) ctx.audio.adjustSeVolume(vol, fade);
      return { durationSec: fade };
    });

    // ------------------------------------------------------------------------
    // 3. 2D Backgrounds, Camera, Screen Effects, & Rule-Mask Transitions
    // ------------------------------------------------------------------------
    this.registerSyncAndAsync('bg', 'asyncbg', async (ctx, args) => {
      const name = args.getString(1, '');
      if (!name || name.toUpperCase() === 'NONE') {
        ctx.compositor.bg2d.clearBackground(0);
        return;
      }
      ctx.compositor.bg2d.setBackground(name, resolveBgUrl(ctx.manifest, name), 0);
    });

    this.registerSyncAndAsync('bgcolor', 'asyncbgcolor', async (ctx, args) => {
      const r = args.getByte(1, 255);
      const g = args.getByte(2, 255);
      const b = args.getByte(3, 255);
      const a = args.getByte(4, 255);
      const dur = args.getFloat(5, 0);
      ctx.compositor.bg2d.setColor(r, g, b, a);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('blur', 'asyncblur', async (ctx, args) => {
      // Real CSV: ['blur', 'on', 'BACK', '0'] -> 1:isOn, 2:target, 3:dur
      const isOn = args.getOn(1, false);
      const target = (args.getString(2, 'BACK') || 'BACK').toUpperCase();
      const dur = args.getFloat(3, 0.3);
      if (target === 'BACK' || target === 'ALL') {
        ctx.compositor.bg2d.setBlur(isOn ? 12 : 0, ctx.replaying ? 0 : dur);
      }
      return { durationSec: ctx.replaying ? 0 : dur };
    });

    this.registerSyncAndAsync('cameramove', 'asynccameramove', async (ctx, args) => {
      const easing = args.getString(1, 'LINEARTARGET');
      const axis = args.getString(2, 'XY');
      const val = args.getFloat(3, 0);
      const dur = ctx.replaying ? 0 : args.getFloat(4, 0.5);
      ctx.compositor.moveCamera2D(axis, val, dur, easing);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('camerazoom', 'asynccamerazoom', async (ctx, args) => {
      const zoom = args.getFloat(1, 1.0);
      const dur = ctx.replaying ? 0 : args.getFloat(2, 0.5);
      const easing = args.getString(3, 'LINEARTARGET');
      ctx.compositor.zoomCamera2D(zoom, dur, easing);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('fade', 'asyncfade', async (ctx, args) => {
      // Real CSV: ['fade', 'Out', 'White', '0.5'] -> 1:mode, 2:color, 3:dur
      const mode = args.getString(1, 'IN').toUpperCase();
      const a2 = args.getString(2, 'BLACK');
      const isLegacyNumSecond = /^[0-9.+-]+$/.test(a2);
      const colorStr = (isLegacyNumSecond ? args.getString(3, 'BLACK') : a2).toUpperCase();
      const dur = ctx.replaying ? 0 : isLegacyNumSecond ? args.getFloat(2, 0.5) : args.getFloat(3, 0.5);
      const rgb: [number, number, number] = colorStr === 'WHITE' ? [255, 255, 255] : [0, 0, 0];
      const isFadeIn = mode === 'IN' || mode === 'OFF' || mode === 'CLEAR';
      ctx.clearSyncBalloons();
      if (!isFadeIn) ctx.onSceneCurtainOut();
      ctx.compositor.screenFx.startColorFade(rgb[0], rgb[1], rgb[2], null, isFadeIn ? 0 : 1, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('colorfade', 'asynccolorfade', async (ctx, args) => {
      const dur = ctx.replaying ? 0 : args.getFloat(1, 0.5);
      const r = args.getByte(2, 0);
      const g = args.getByte(3, 0);
      const b = args.getByte(4, 0);
      const fromA = args.getByte(5, 0) / 255;
      const toA = args.getByte(6, 255) / 255;
      ctx.compositor.screenFx.startColorFade(r, g, b, fromA, toA, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('popupbgfade', 'asyncpopupbgfade', async (ctx, args) => {
      const dur = ctx.replaying ? 0 : args.getFloat(1, 0.5);
      const r = args.getByte(2, 0);
      const g = args.getByte(3, 0);
      const b = args.getByte(4, 0);
      const a = args.getByte(5, 0);
      ctx.compositor.screenFx.startPopupBgFade(dur, r, g, b, a);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('crossfadeready', 'asynccrossfadeready', async (ctx) => {
      if (!ctx.replaying) {
        ctx.crossfadeSnapshotCanvas = ctx.compositor.renderCompositeCanvas();
      }
    });

    this.registerSyncAndAsync('crossfade', 'asynccrossfade', async (ctx, args) => {
      const dur = ctx.replaying ? 0 : args.getFloat(1, 0.6);
      if (!ctx.replaying && ctx.crossfadeSnapshotCanvas) {
        ctx.compositor.screenFx.startCrossfadeTransition(ctx.crossfadeSnapshotCanvas, null, dur);
        ctx.crossfadeSnapshotCanvas = null;
      }
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('transitionfade', 'asynctransitionfade', async (ctx, args) => {
      // Real CSV: ['transitionFade', 'Tra15', 'out', 'black', '0.5'] -> 1:ruleName, 2:mode, 3:color, 4:dur
      const ruleName = args.getString(1, '');
      const mode = args.getString(2, 'OUT').toUpperCase();
      const colorName = args.getString(3, 'BLACK').toUpperCase();
      const dur = ctx.replaying ? 0 : args.getFloat(4, 0.5);
      const rgb: [number, number, number] = colorName === 'WHITE' ? [255, 255, 255] : [0, 0, 0];
      const fadeIn = mode === 'IN' || mode === 'CLEAR' || mode === 'OFF';
      const ruleUrl = resolveTransitionRuleUrl(ctx.manifest, ruleName);
      ctx.clearSyncBalloons();
      if (!fadeIn) ctx.onSceneCurtainOut();
      ctx.compositor.screenFx.startRuleTransition(ruleUrl, fadeIn, dur, rgb);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync(
      'transitioncrossfadeready',
      'asynctransitioncrossfadeready',
      async (ctx) => {
        if (!ctx.replaying) {
          ctx.crossfadeSnapshotCanvas = ctx.compositor.renderCompositeCanvas();
        }
      }
    );

    this.registerSyncAndAsync('transitioncrossfade', 'asynctransitioncrossfade', async (ctx, args) => {
      const ruleName = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 0.8);
      if (!ctx.replaying) {
        const ruleUrl = resolveTransitionRuleUrl(ctx.manifest, ruleName);
        ctx.compositor.screenFx.startCrossfadeTransition(ctx.crossfadeSnapshotCanvas, ruleUrl, dur);
        ctx.crossfadeSnapshotCanvas = null;
      }
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('screeneffect', 'asyncscreeneffect', async (ctx, args) => {
      // NovelCmdScreenEffect: ['screeneffect', effectName, isOn, weight, timeSec]
      const effect = args.getString(1, 'NONE');
      const on = args.getOn(2, true);
      const intensity = args.getFloat(3, 1.0);
      const rawTime = args.getString(4, '').trim().toUpperCase();
      const hasExplicitTime = rawTime !== '' && rawTime !== 'STOP' && !rawTime.startsWith('CONT');
      const dur = ctx.replaying ? 0 : hasExplicitTime ? Math.max(0, args.getFloat(4, 1.0)) : 1.0;
      (
        ctx.compositor.screenFx.setScreenEffect as (
          effectRaw: string,
          enabled?: boolean,
          weight?: number,
          duration?: number
        ) => void
      )(effect, on, intensity, dur);
      return { durationSec: dur, tag: '__screenfx__' };
    });

    this.registerSyncAndAsync('tonecover', 'asynctonecover', async (ctx, args) => {
      const toneRaw = args.getString(1, 'SEPIATONE').toUpperCase();
      const kind: 'SEPIATONE' | 'MONOTONE' = toneRaw.includes('MONO') ? 'MONOTONE' : 'SEPIATONE';
      const isOn = args.getOn(2, true);
      const targetLayer = args.getString(3, 'ALL').toUpperCase();
      const tag = args.getString(4, 'ALL');
      const dur = ctx.replaying ? 0 : args.getFloat(5, 1.0);
      if (targetLayer === 'ALL' || targetLayer === 'BACK') {
        ctx.compositor.bg2d.setTone(kind, isOn, dur);
      }
      if (targetLayer === 'ALL' || targetLayer === 'CHARA') {
        ctx.compositor.charaStand.setTone(targetLayer === 'ALL' ? 'ALL' : tag, kind, isOn);
      }
      return { durationSec: dur };
    });

    this.register('linework', (ctx, args) => {
      // NovelCmdLineWork: ['linework', isOn, color ('Black'|'White'), intensity ('Light'|'Middle'|'Strong')]
      const on = args.getOn(1, true);
      const colorOrStyle = args.getString(2, 'White');
      const intensity = args.getString(3, 'Middle');
      (
        ctx.compositor.stillUi.setLinework as (
          enabled: boolean,
          colorOrStyle?: string,
          intensity?: string,
          baseDataUrl?: string
        ) => void
      )(on, colorOrStyle, intensity, ctx.manifest.base_data_url || '/data');
    });

    // ------------------------------------------------------------------------
    // 4. 2D Character Stand (`chara*`, `silhouette`, `changematerial`, `emodelete`)
    // ------------------------------------------------------------------------
    this.register('defaultcharacolor', (ctx, args) => {
      ctx.defaultCharaColor = [
        args.getByte(1, 255),
        args.getByte(2, 255),
        args.getByte(3, 255),
        args.getByte(4, 255),
      ];
    });

    this.register('charaload', async (ctx, args) => {
      const tag = args.getString(1, '');
      const charaId = args.getString(2, tag);
      if (!tag) return;
      await ctx.compositor.charaStand.loadCharacter(tag, charaId, resolveCharaStandUrl(ctx.manifest, charaId));
      const [r, g, b, a] = ctx.defaultCharaColor;
      ctx.compositor.charaStand.setColor(tag, r, g, b, a);
    });

    this.registerSyncAndAsync('charashow', 'asynccharashow', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 0.25);
      // NovelCmdCharaShow only takes (1:tag, 2:fadeSeconds) — do NOT read args[3..4] (asyncCode/delay) as x/y!
      ctx.compositor.charaStand.show(tag, undefined, undefined, undefined, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('charashowalpha', 'asynccharashowalpha', async (ctx, args) => {
      const tag = args.getString(1, '');
      const alpha = args.getFloat(2, 1.0);
      const dur = ctx.replaying ? 0 : args.getFloat(3, 0.25);
      ctx.compositor.charaStand.fade(tag, alpha, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('charahide', 'asynccharahide', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 0.25);
      ctx.compositor.charaStand.hide(tag, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('charadelete', 'asynccharadelete', async (ctx, args) => {
      ctx.compositor.charaStand.deleteCharacter(args.getString(1, ''));
    });

    this.registerSyncAndAsync('charaface', 'asynccharaface', async (ctx, args) => {
      ctx.compositor.charaStand.setFace(args.getString(1, ''), args.getString(2, 'NORMAL'));
    });

    this.registerSyncAndAsync('charapose', 'asynccharapose', async (ctx, args) => {
      const tag = args.getString(1, '');
      const poseRaw = args.getString(2, '0');
      const poseName = /^\d+$/.test(poseRaw) ? `POSE0${poseRaw}` : poseRaw;
      ctx.compositor.charaStand.setPose(tag, poseName);
    });

    this.registerSyncAndAsync('charamask', 'asynccharamask', async (ctx, args) => {
      ctx.compositor.charaStand.setMask(args.getString(1, ''), args.getString(2, ''));
    });

    this.registerSyncAndAsync('charaitem', 'asynccharaitem', async (ctx, args) => {
      ctx.compositor.charaStand.setItem(args.getString(1, ''), args.getString(2, ''));
    });

    this.registerSyncAndAsync('charaemo', 'asynccharaemo', async (ctx, args, isAsync) => {
      // NovelCmdCharaEmotion (RVA 0x4E36C30): sync `charaemo` yields `NovelWaitWhile(() => IsEmotionPlaying)`
      // (click-skippable) and calls `EmotionDestroy()` on finish; `asynccharaemo` runs concurrently.
      const tag = args.getString(1, '');
      const emo = args.getString(2, '');
      const setEmo = ctx.compositor.charaStand.setEmotion.bind(ctx.compositor.charaStand) as (
        t: string,
        e: string | null,
        u?: string | null
      ) => Promise<number | void> | number | void;

      if (!emo || emo.toUpperCase() === 'NONE' || (ctx.replaying && !isAsync)) {
        await setEmo(tag, null, null);
        return { tag };
      }
      const url = lookupMapInsensitive(ctx.manifest.emotions2d, emo) || null;
      const rawDur = await setEmo(tag, emo, url);
      const dur = typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
      if (!isAsync && dur > 0 && !ctx.replaying) {
        return {
          outcome: {
            waitDurationSec: dur,
            waitClickSkippable: true,
            onWaitFinished: () => {
              void setEmo(tag, null, null);
            },
          },
        };
      }
      return { durationSec: dur, tag };
    });

    this.registerSyncAndAsync('emodelete', 'asyncemodelete', async (ctx, args) => {
      ctx.compositor.charaStand.setEmotion(args.getString(1, ''), null, null);
    });

    this.registerSyncAndAsync('characolor', 'asynccharacolor', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 0);
      (
        ctx.compositor.charaStand.setColor as (
          t: string,
          r: number,
          g: number,
          b: number,
          a?: number,
          duration?: number
        ) => void
      )(
        tag,
        args.getByte(3, 255),
        args.getByte(4, 255),
        args.getByte(5, 255),
        args.getByte(6, 255),
        dur
      );
      return { durationSec: dur, tag };
    });

    this.registerSyncAndAsync('charamove', 'asynccharamove', async (ctx, args) => {
      // Real CSV: ['charamove', 'chara_1', 'Set', 'X', '-600', '0'] -> 1:tag, 2:easing, 3:axis, 4:val, 5:dur
      const tag = args.getString(1, '');
      const easing = args.getString(2, 'SET');
      const axis = args.getString(3, 'X');
      const val = args.getFloat(4, 0);
      const isSet = easing.trim().toUpperCase() === 'SET' || easing.trim().toUpperCase() === 'ADD';
      const dur = ctx.replaying || isSet ? 0 : args.getFloat(5, 1.0);
      ctx.compositor.charaStand.moveAxis(tag, axis, val, dur, easing);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('charascale', 'asynccharascale', async (ctx, args) => {
      const tag = args.getString(1, '');
      const scale = args.getFloat(2, 1.0);
      const dur = ctx.replaying ? 0 : args.getFloat(3, 0.3);
      ctx.compositor.charaStand.scale(tag, scale, scale, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('charareaction', 'asynccharareaction', async (ctx, args) => {
      // NovelCmdCharaReaction: ['charareaction', tag, reactionType ('Jump'|'Hop'|'Shake'|'Nod'), speed=1.0]
      const tag = args.getString(1, '');
      const kind = args.getString(2, 'JUMP').trim();
      const rawSpeed = args.getString(3, '').trim().toUpperCase();
      const speedVal =
        rawSpeed && rawSpeed !== 'STOP' && !rawSpeed.startsWith('CONT') ? args.getFloat(3, 1.0) : 1.0;
      const safeSpeed = speedVal > 0.01 ? speedVal : 1.0;
      const baseDur = kind.toUpperCase() === 'JUMP' ? 0.25 : 0.5;
      if (ctx.replaying) return { durationSec: 0, tag };

      const standExt = ctx.compositor.charaStand as typeof ctx.compositor.charaStand & {
        react?: (t: string, reactionTypeRaw: string, speed?: number) => number;
      };
      if (typeof standExt.react === 'function') {
        const actualDur = standExt.react(tag, kind, safeSpeed);
        return { durationSec: Number.isFinite(actualDur) && actualDur > 0 ? actualDur : baseDur / safeSpeed, tag };
      }
      const fallbackDur = baseDur / safeSpeed;
      if (kind.toUpperCase().includes('SHAKE')) {
        ctx.compositor.charaStand.shake(tag, 18, 6, fallbackDur, 3, false);
      } else {
        ctx.compositor.charaStand.jump(tag, 38, fallbackDur, 1, false);
      }
      return { durationSec: fallbackDur, tag };
    });

    this.registerSyncAndAsync('charafocuson', 'asynccharafocuson', async (ctx, args) => {
      ctx.compositor.charaStand.setCharacterFocus(args.getString(1, ''), true);
    });
    this.registerSyncAndAsync('charafocusonall', 'asynccharafocusonall', async (ctx) => {
      ctx.compositor.charaStand.setAllCharacterFocus(true);
    });
    this.registerSyncAndAsync('charafocusout', 'asynccharafocusout', async (ctx, args) => {
      ctx.compositor.charaStand.setCharacterFocus(args.getString(1, ''), false);
    });
    this.registerSyncAndAsync('charafocusoutall', 'asynccharafocusoutall', async (ctx) => {
      ctx.compositor.charaStand.setAllCharacterFocus(false);
    });

    this.registerSyncAndAsync('silhouette', 'asyncsilhouette', async (ctx, args) => {
      const tag = args.getString(1, '');
      const on = args.getOn(2, true);
      const val = args.getFloat(3, 1.0);
      ctx.compositor.charaStand.setSilhouette(tag, on, val);
    });

    this.registerSyncAndAsync('changematerial', 'asyncchangematerial', async (ctx, args) => {
      // Real CSV: ['changematerial', 'HOLOGRAM', 'chara_13', '0.2', '0'] -> 1:mode, 2:tag, 3:dur, 4:val
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, 'NOVEL');
      const knownModes = ['NOVEL', 'NORMAL', 'SILHOUETTE', 'HOLOGRAM', 'MOTIONBLUR', 'MOTIONBULR'];
      const isModeFirst = knownModes.some((m) => a1.trim().toUpperCase().includes(m));
      const mode = isModeFirst ? a1 : a2;
      const tag = isModeFirst ? a2 : a1;
      const dur = ctx.replaying ? 0 : isModeFirst ? args.getFloat(3, 0.2) : args.getFloat(4, 0.2);
      const val = isModeFirst ? args.getFloat(4, 1.0) : args.getFloat(3, 1.0);
      ctx.compositor.charaStand.changeMaterial(tag, mode, val);
      return { durationSec: dur, tag };
    });

    // ------------------------------------------------------------------------
    // 5. Generic 2D Layer Transforms (`move`, `arcmove`, `scale`, `rotate`, `shake`, `jump`, `priority`)
    // ------------------------------------------------------------------------
    this.registerSyncAndAsync('move', 'asyncmove', async (ctx, args) => {
      const layer = args.getString(1, 'CHARA').toUpperCase();
      const tag = args.getString(2, '');
      const dur = ctx.replaying ? 0 : args.getFloat(3, 0.5);
      const x = args.getFloat(4, 0);
      const y = args.getFloat(5, 0);
      const easing = args.getString(6, 'LINEARTARGET');
      if (layer === 'BACK') ctx.compositor.bg2d.move(x, y, dur, easing);
      else if (layer === 'CHARA') ctx.compositor.charaStand.move(tag, x, y, dur, easing);
      else ctx.compositor.stillUi.move(tag, x, y, dur, easing);
      return { durationSec: dur, tag: layer === 'BACK' ? '__bg2d__' : tag };
    });

    this.registerSyncAndAsync('arcmove', 'asyncarcmove', async (ctx, args) => {
      const layer = args.getString(1, 'CHARA').toUpperCase();
      const tag = args.getString(2, '');
      const dur = ctx.replaying ? 0 : args.getFloat(3, 1.0);
      const endX = args.getFloat(4, 0);
      const endY = args.getFloat(5, 0);
      const midX = args.getFloat(6, 0);
      const midY = args.getFloat(7, 0);
      const easing = args.getString(8, 'LINEARTARGET');
      if (layer === 'BACK') ctx.compositor.bg2d.arcMove(endX, endY, midX, midY, dur, easing);
      else if (layer === 'CHARA') ctx.compositor.charaStand.arcMove(tag, endX, endY, midX, midY, dur);
      else ctx.compositor.stillUi.arcMove(tag, endX, endY, midX, midY, dur);
      return { durationSec: dur, tag: layer === 'BACK' ? '__bg2d__' : tag };
    });

    // CRITICAL: `scale` passes direct `localScale` (e.g. `150, 150` on a 20x20 SubImage = 3000x3000px)!
    this.registerSyncAndAsync('scale', 'asyncscale', async (ctx, args) => {
      const layer = args.getString(1, 'SUBIMAGE').toUpperCase();
      const tag = args.getString(2, '');
      const dur = ctx.replaying ? 0 : args.getFloat(3, 0);
      const sx = args.getFloat(4, 1.0);
      const sy = args.getFloat(5, sx);
      const easing = args.getString(6, 'LINEARTARGET');
      if (layer === 'BACK') ctx.compositor.bg2d.scale(sx, sy, dur, easing);
      else if (layer === 'CHARA') ctx.compositor.charaStand.scale(tag, sx, sy, dur, easing);
      else ctx.compositor.stillUi.scale(tag, sx, sy, dur, easing);
      return { durationSec: dur, tag: layer === 'BACK' ? '__bg2d__' : tag };
    });

    this.registerSyncAndAsync('rotate', 'asyncrotate', async (ctx, args) => {
      const layer = args.getString(1, 'SUBIMAGE').toUpperCase();
      const tag = args.getString(2, '');
      const dur = ctx.replaying ? 0 : args.getFloat(3, 0);
      const rotZ = args.getFloat(6, args.getFloat(4, 0));
      const easing = args.getString(7, 'LINEARTARGET');
      if (layer === 'BACK') ctx.compositor.bg2d.rotate(rotZ, dur, easing);
      else if (layer === 'CHARA') ctx.compositor.charaStand.rotate(tag, rotZ, dur, easing);
      else ctx.compositor.stillUi.rotate(tag, rotZ, dur, easing);
      return { durationSec: dur, tag: layer === 'BACK' ? '__bg2d__' : tag };
    });

    this.registerSyncAndAsync('priority', 'asyncpriority', async (ctx, args) => {
      // Real CSV: ['priority', 'chara_2', 'CHARA', '2', ...] -> 1:tag, 2:layer, 3:prio
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, '');
      const layerKeywords = ['CHARA', 'BACK', 'SUBIMAGE', 'STILL', 'PREFAB', 'UI'];
      const isLayerFirst = layerKeywords.includes(a1.toUpperCase()) && !layerKeywords.includes(a2.toUpperCase());
      const tag = isLayerFirst ? a2 : a1;
      const layer = (isLayerFirst ? a1 : a2 || 'CHARA').toUpperCase();
      const prio = args.getInt(3, 0);
      if (layer === 'CHARA') ctx.compositor.charaStand.setPriority(tag, prio);
      else ctx.compositor.stillUi.setPriority(tag, prio);
    });

    this.registerSyncAndAsync('shake', 'asyncshake', async (ctx, args) => {
      if (ctx.replaying) return;
      const layer = args.getString(1, 'BACK').toUpperCase();
      const tag = args.getString(2, '');
      const ampX = args.getFloat(3, 20);
      const ampY = args.getFloat(4, 20);
      const dur = args.getFloat(5, 0.4);
      const count = args.getInt(6, 4);
      const loop = args.getOn(10, false);
      if (layer === 'BACK') ctx.compositor.bg2d.shake(ampX, ampY, dur, count, loop);
      else if (layer === 'CHARA') ctx.compositor.charaStand.shake(tag, ampX, ampY, dur, count, loop);
      else ctx.compositor.stillUi.shake(tag, ampX, ampY, dur, count, loop);
      return { durationSec: loop ? 0 : dur };
    });

    this.register('shakestop', (ctx, args) => {
      const layer = args.getString(1, '').toUpperCase();
      const tag = args.getString(2, '');
      if (layer === 'BACK') ctx.compositor.bg2d.stopShake();
      else if (layer === 'CHARA') ctx.compositor.charaStand.stopShake(tag);
      else ctx.compositor.stillUi.stopShake(tag);
    });

    this.registerSyncAndAsync('shakeall', 'asyncshakeall', async (ctx, args) => {
      if (ctx.replaying) return;
      const ampX = args.getFloat(1, 24);
      const ampY = args.getFloat(2, 24);
      const count = args.getInt(4, 4);
      const dur = args.getFloat(5, 0.45);
      const loop = args.getOn(8, false);
      ctx.compositor.shakeStage2D(ampX, ampY, dur, count, loop);
      return { durationSec: loop ? 0 : dur };
    });

    this.register('shakeallstop', (ctx) => {
      ctx.compositor.stopShakeStage2D();
    });

    this.registerSyncAndAsync('jump', 'asyncjump', async (ctx, args) => {
      if (ctx.replaying) return;
      const layer = args.getString(1, 'CHARA').toUpperCase();
      const tag = args.getString(2, '');
      const height = args.getFloat(3, 45);
      const dur = args.getFloat(4, 0.4);
      const count = args.getInt(5, 1);
      const loop = args.getOn(6, false);
      if (layer === 'CHARA') ctx.compositor.charaStand.jump(tag, height, dur, count, loop);
      else ctx.compositor.stillUi.jump(tag, height, dur, count, loop);
      return { durationSec: loop ? 0 : dur };
    });

    this.register('jumpstop', (ctx, args) => {
      ctx.compositor.charaStand.stopJump(args.getString(2, args.getString(1, '')));
    });

    // ------------------------------------------------------------------------
    // 6. SubImage, EventStill (`still*`), & 2D Effect Prefabs (`prefab*`)
    // ------------------------------------------------------------------------
    this.register('subimage', (ctx, args) => {
      const path = args.getString(1, '');
      const tag = args.getString(2, path);
      const rawAlpha = args.getFloat(3, 0);
      const alpha = rawAlpha > 1 ? Math.min(1, rawAlpha / 255) : Math.max(0, rawAlpha);
      const layerId = args.getInt(5, 10);
      const meta = resolveSubImage(ctx.manifest, path);
      ctx.compositor.stillUi.createSubImage(tag, path, meta, alpha, layerId);
    });

    this.registerSyncAndAsync('subimagefade', 'asyncsubimagefade', async (ctx, args) => {
      const tag = args.getString(1, '');
      const rawFrom = args.getFloat(2, 255);
      const rawTo = args.getFloat(3, 255);
      const isByteScale = rawFrom > 1 || rawTo > 1;
      const fromA = isByteScale ? Math.min(1, rawFrom / 255) : Math.max(0, rawFrom);
      const toA = isByteScale ? Math.min(1, rawTo / 255) : Math.max(0, rawTo);
      const dur = ctx.replaying ? 0 : args.getFloat(4, 0);
      ctx.compositor.stillUi.fadeItem(tag, fromA, toA, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('subimagedelete', 'asyncsubimagedelete', async (ctx, args) => {
      ctx.compositor.stillUi.deleteItem(args.getString(1, ''), 'subimage');
    });

    this.register('stillload', async (ctx, args) => {
      // Real CSV: ['stillload', 'still', 'StillIPrologue'] -> 1:tag, 2:stillId
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, '');
      const tag = a1;
      const stillId = a2 || a1;
      if (stillId) await ctx.compositor.stillUi.loadStill(tag, stillId, resolveStillUrl(ctx.manifest, stillId));
    });

    this.registerSyncAndAsync('stillshow', 'asyncstillshow', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 0);
      ctx.compositor.stillUi.fadeItem(tag, null, 1, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('stillhide', 'asyncstillhide', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 0);
      ctx.compositor.stillUi.fadeItem(tag, null, 0, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('stillchange', 'asyncstillchange', async (ctx, args) => {
      const tag = args.getString(1, '');
      const stateId = args.getString(2, '1');
      ctx.compositor.stillUi.changeStillState(tag, stateId);
    });

    this.registerSyncAndAsync('stilldelete', 'asyncstilldelete', async (ctx, args) => {
      ctx.compositor.stillUi.deleteItem(args.getString(1, ''), 'still');
    });

    this.register('prefabload', (ctx, args) => {
      // Real CSV: ['prefabload', tag, effectPath, ...]
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, '');
      const tag = a2 ? a1 : a1;
      const effectName = a2 || a1;
      const url = lookupMapInsensitive(ctx.manifest.effects2d, effectName) || '';
      ctx.compositor.stillUi.createPrefabEffect(tag, effectName, url);
    });

    this.register('prefabloadui', (ctx, args) => {
      // Real CSV: ['prefabloadUI', 'uieffect_1', 'CostumeChange/...'] -> 1:tag, 2:effectPath
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, '');
      const tag = a1;
      const effectName = a2 || a1;
      const url = lookupMapInsensitive(ctx.manifest.effects2d, effectName) || '';
      ctx.compositor.stillUi.createPrefabEffect(tag, effectName, url);
    });

    this.registerSyncAndAsync('prefabshow', 'asyncprefabshow', async (ctx, args) => {
      const tag = args.getString(1, '');
      const a2 = args.getString(2, '').trim().toUpperCase();
      const isOff = a2 === 'OFF' || a2 === 'FALSE';
      if (args.count() >= 5) {
        ctx.compositor.stillUi.move(tag, args.getFloat(4, 0), args.getFloat(5, 0), 0);
      }
      const dur = ctx.replaying ? 0 : args.getFloat(3, 0);
      ctx.compositor.stillUi.fadeItem(tag, null, isOff ? 0 : 1, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('prefabshowui', 'asyncprefabshowui', async (ctx, args) => {
      // Real CSV: ['asyncprefabshowUI', 'uieffect_1', '0', 'STOP', '0'] -> 1:tag, 2:fadeDurOrOnOff
      const tag = args.getString(1, '');
      const a2 = args.getString(2, '').trim().toUpperCase();
      const isOff = a2 === 'OFF' || a2 === 'FALSE';
      const isBoolToken = a2 === 'ON' || a2 === 'OFF' || a2 === 'TRUE' || a2 === 'FALSE';
      const dur = ctx.replaying || isBoolToken ? 0 : args.getFloat(2, 0);
      ctx.compositor.stillUi.fadeItem(tag, null, isOff ? 0 : 1, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('prefabshowall', 'asyncprefabshowall', async (ctx, args) => {
      // Real CSV: ['prefabshowAll', 'all1', 'DotNovelNoxiousGas/...', isOn, dur] -> 1:tag, 2:effectPath
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, '');
      const tag = a2 ? a1 : a1 || 'prefaball';
      const effectName = a2 || a1;
      const a3 = args.getString(3, '').trim().toUpperCase();
      const isOff = a3 === 'OFF' || a3 === 'FALSE';
      const dur = ctx.replaying ? 0 : args.getFloat(4, 0);
      if (!isOff && effectName) {
        const url = lookupMapInsensitive(ctx.manifest.effects2d, effectName) || '';
        ctx.compositor.stillUi.createPrefabEffect(tag, effectName, url);
      }
      ctx.compositor.stillUi.fadeItem(tag, null, isOff ? 0 : 1, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('prefabhideall', 'asyncprefabhideall', async (ctx, args) => {
      const tag = args.getString(1, '');
      if (tag) ctx.compositor.stillUi.fadeItem(tag, null, 0, 0);
      else ctx.compositor.stillUi.deleteItem('ALL', 'prefab');
    });

    this.register('prefabdelete', (ctx, args) => ctx.compositor.stillUi.deleteItem(args.getString(1, ''), 'prefab'));
    this.register('prefabdeleteui', (ctx, args) => ctx.compositor.stillUi.deleteItem(args.getString(1, ''), 'prefab'));
    this.register('prefabdeleteall', (ctx) => ctx.compositor.stillUi.deleteItem('ALL', 'prefab'));

    // ------------------------------------------------------------------------
    // 7. Live2D Cubism 4 (`live2dinit`, `l2dshow`, `l2dhide`, `l2dmotion`, `l2dlipsyncmode`)
    // ------------------------------------------------------------------------
    this.register('live2dinit', async (ctx, args) => {
      const modelId = args.getString(1, '');
      ctx.compositor.live2d.setLipSyncMode(false);
      await ctx.compositor.live2d.loadModel(resolveLive2DUrl(ctx.manifest, modelId));
    });

    this.register('l2dshow', async (ctx, args) => {
      const modelId = args.getString(1, '');
      if (modelId) {
        const targetUrl = resolveLive2DUrl(ctx.manifest, modelId);
        if (ctx.compositor.live2d.snapshot().modelUrl !== targetUrl) {
          ctx.compositor.live2d.setLipSyncMode(false);
          await ctx.compositor.live2d.loadModel(targetUrl);
        }
      } else if (!ctx.compositor.live2d.snapshot().modelUrl) {
        const firstUrl = ctx.manifest.live2d ? Object.values(ctx.manifest.live2d)[0] : '';
        if (firstUrl) {
          ctx.compositor.live2d.setLipSyncMode(false);
          await ctx.compositor.live2d.loadModel(firstUrl);
        }
      }
      ctx.compositor.live2d.show();
    });

    this.registerSyncAndAsync('l2dhide', 'asyncl2dhide', async (ctx) => {
      ctx.compositor.live2d.hide();
    });

    this.registerSyncAndAsync('l2dmotion', 'asyncl2dmotion', async (ctx, args) => {
      const motion = args.getString(1, '');
      const rawArg2 = args.getString(2, '').trim();
      const arg2 =
        rawArg2 && rawArg2.toUpperCase() !== 'STOP' && !rawArg2.toUpperCase().startsWith('CONT')
          ? rawArg2
          : undefined;
      (ctx.compositor.live2d.playMotion as (m: string, a2?: string) => number | void)(motion, arg2);
      return { tag: '__live2d__' };
    });

    this.register('l2dlipsyncmode', (ctx, args) => {
      // Default mode in Unity is `single` (false); ONLY explicit 'multi' enables multi-suffix lip-sync!
      const m = args.getString(1, 'single').trim().toLowerCase();
      ctx.compositor.live2d.setLipSyncMode(m === 'multi');
    });

    // ------------------------------------------------------------------------
    // 8. 3D/2.5D Pixel Stage & Spine 4.1.23 Subsystem (`dot*` & `object*`)
    // ------------------------------------------------------------------------
    this.register('dotbgload', async (ctx, args) => {
      // Real CSV: ['dotbgload', 'bg_1', '1018', '02002'] -> 1:tag, 2:folder, 3:path
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, '');
      const a3 = args.getString(3, '');
      let tag: string;
      let folder: string;
      let path: string;
      if (args.count() >= 3 && ((/^\d+$/.test(a2) && !/^\d+$/.test(a1)) || (/^\d+$/.test(a2) && /^\d+$/.test(a3)))) {
        tag = a1;
        folder = a2;
        path = a3;
      } else {
        folder = a1;
        path = a2;
        tag = a3 || `${folder}${path}`;
      }
      const { stageId, url } = resolveDotStageUrl(ctx.manifest, folder, path);
      await ctx.compositor.dot3d.loadDotBg(tag, stageId, url);
    });

    this.registerSyncAndAsync('dotbgshow', 'asyncdotbgshow', async (ctx, args) => {
      ctx.compositor.dot3d.showDotBg(args.getString(1, ''), args.getInt(2, 0));
    });

    this.registerSyncAndAsync('dotbgdelete', 'asyncdotbgdelete', async (ctx, args) => {
      ctx.clearSyncBalloons();
      ctx.compositor.dot3d.deleteDotBg(args.getString(1, ''));
    });

    this.registerSyncAndAsync('dotbgblur', 'asyncdotbgblur', async (ctx, args) => {
      const val = args.getFloat(1, 1.0);
      const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
      ctx.compositor.dot3d.setDotBgBlur(val, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('dotbgcolor', 'asyncdotbgcolor', async (ctx, args) => {
      const r = args.getByte(1, 255);
      const g = args.getByte(2, 255);
      const b = args.getByte(3, 255);
      const a = args.getByte(4, 255);
      const dur = ctx.replaying ? 0 : args.getFloat(5, 1.0);
      ctx.compositor.dot3d.setDotBgColor(r, g, b, a, dur);
      return { durationSec: dur };
    });

    this.register('dotassetload', async (ctx, args) => {
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, '');
      const a1InManifest = Boolean(lookupMapInsensitive(ctx.manifest.dot_assets, a1));
      const a2InManifest = Boolean(lookupMapInsensitive(ctx.manifest.dot_assets, a2));
      const tag = a2 ? (a1InManifest && !a2InManifest ? a2 : a1) : a1;
      const assetName = a2 ? (a1InManifest && !a2InManifest ? a1 : a2) : a1;
      if (assetName) await ctx.compositor.dot3d.loadDotAsset(tag, assetName, resolveDotAssetUrl(ctx.manifest, assetName));
    });

    this.registerSyncAndAsync('dotassetshow', 'asyncdotassetshow', async (ctx, args) => {
      const tag = args.getString(1, '');
      const x = args.getFloat(2, 0);
      const y = args.getFloat(3, 0);
      const z = args.getFloat(4, 0);
      ctx.compositor.dot3d.showDotAsset(tag, x, y, z);
    });

    this.registerSyncAndAsync('dotassetchange', 'asyncdotassetchange', async (ctx, args) => {
      ctx.compositor.dot3d.changeDotAssetState(args.getString(1, ''), args.getInt(2, 0));
    });

    this.registerSyncAndAsync('dotassetdelete', 'asyncdotassetdelete', async (ctx, args) => {
      ctx.compositor.dot3d.deleteDotAsset(args.getString(1, ''));
    });

    // --- Off-Axis LensShift Camera (`dotcamera*`) ---
    this.register('dotcamerainit', (ctx, args) => {
      ctx.compositor.dot3d.initCamera(
        args.getFloat(1, 0),
        args.getFloat(2, 0),
        args.getFloat(3, 1.0)
      );
    });

    this.registerSyncAndAsync('dotcameramove', 'asyncdotcameramove', async (ctx, args) => {
      const x = args.getFloat(1, 0);
      const y = args.getFloat(2, 0);
      const easing = args.getString(3, 'LINEARTARGET');
      const dur = ctx.replaying ? 0 : args.getFloat(4, 1.0);
      const targetAxis = args.getString(5, 'NONE');
      ctx.compositor.dot3d.moveCamera(x, y, easing, dur, targetAxis);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('dotcameralensmove', 'asyncdotcameralensmove', async (ctx, args) => {
      const lensY = args.getFloat(1, 0);
      const easing = args.getString(2, 'LINEARTARGET');
      const dur = ctx.replaying ? 0 : args.getFloat(3, 1.0);
      ctx.compositor.dot3d.moveCameraLens(lensY, easing, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('dotcamerazoom', 'asyncdotcamerazoom', async (ctx, args) => {
      const zoom = args.getFloat(1, 1.0);
      const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
      const easing = args.getString(3, 'LINEARTARGET');
      ctx.compositor.dot3d.zoomCamera(zoom, dur, easing);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('dotcamerareset', 'asyncdotcamerareset', async (ctx, args) => {
      const dur = ctx.replaying ? 0 : args.getFloat(1, 1.0);
      ctx.compositor.dot3d.resetCamera(dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync(
      'dotcameratargetobject',
      'asyncdotcameratargetobject',
      async (ctx, args) => {
        const tag = args.getString(1, '');
        const instant = args.getOn(2, false);
        const keepOffset = args.getOn(3, true);
        const easing = args.getString(4, 'EASEOUTTARGET');
        const dur = ctx.replaying || instant ? 0 : args.getFloat(5, 1.0);
        ctx.compositor.dot3d.setCameraFollowTarget(tag, instant || ctx.replaying, keepOffset, easing, dur);
        return { durationSec: dur };
      }
    );

    this.registerSyncAndAsync('dotcameratargetoff', 'asyncdotcameratargetoff', async (ctx, args) => {
      ctx.compositor.dot3d.clearCameraFollowTarget(args.getFloat(1, 0), args.getFloat(2, 0));
    });

    // --- Spine 4.1.23 Units & 3D Props (`object*` & `dot*`) ---
    this.register('objectload', async (ctx, args) => {
      const tag = args.getString(1, '');
      const objType = args.getString(2, 'CHARA').toUpperCase();
      const assetId = args.getString(3, '');
      const talkerIconId = args.getString(4, assetId);
      if (!tag || !assetId) return;
      const url =
        objType === 'OBJECT'
          ? resolveDotObjectPropUrl(ctx.manifest, assetId)
          : resolveDotUnitUrl(ctx.manifest, objType, assetId);
      await ctx.compositor.dot3d.loadDotObject(tag, objType, assetId, talkerIconId, url);
    });

    this.registerSyncAndAsync('objectshow', 'asyncobjectshow', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 0);
      ctx.compositor.dot3d.showDotObject(tag, dur);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('objecthide', 'asyncobjecthide', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 0);
      ctx.compositor.dot3d.hideDotObject(tag, dur);
      return { durationSec: dur };
    });

    this.register('objectdelete', (ctx, args) => {
      ctx.compositor.dot3d.deleteDotObject(args.getString(1, ''));
    });

    this.registerSyncAndAsync('objectdirect', 'asyncobjectdirect', async (ctx, args) => {
      ctx.compositor.dot3d.setObjectDirection(args.getString(1, ''), args.getString(2, 'RIGHT'));
    });

    this.registerSyncAndAsync('objectmotion', 'asyncobjectmotion', async (ctx, args) => {
      const tag = args.getString(1, '');
      const motion = args.getString(2, 'C_Wait');
      const count = args.getInt(3, 1);
      const speed = args.getFloat(4, 1.0);
      const nextMotion = args.getString(5, 'None');
      const nextSpeed = args.getFloat(6, 1.0);
      ctx.compositor.dot3d.playObjectMotion(tag, motion, count, speed, nextMotion, nextSpeed, false);
    });

    this.register('asyncobjectmotionadd', (ctx, args) => {
      const [codeIdx, delayIdx] = ASYNC_COMMAND_INDICES.asyncobjectmotionadd;
      const mode: CommandAsyncMode = args.getString(codeIdx, 'STOP').toUpperCase().startsWith('CONT')
        ? 'CONT'
        : 'STOP';
      const delaySec = Math.max(0, args.getFloat(delayIdx, 0));
      const run = () => {
        ctx.compositor.dot3d.playObjectMotion(
          args.getString(1, ''),
          args.getString(2, 'C_Wait'),
          args.getInt(3, 1),
          args.getFloat(4, 1.0),
          args.getString(5, 'None'),
          args.getFloat(6, 1.0),
          true
        );
      };
      if (ctx.replaying) run();
      else ctx.scheduleAsyncTask('asyncobjectmotionadd', args.getString(1, ''), mode, delaySec, 0, run);
    });

    this.registerSyncAndAsync('objectmotionstop', 'asyncobjectmotionstop', async (ctx, args) => {
      ctx.compositor.dot3d.stopObjectMotion(
        args.getString(1, ''),
        args.getString(2, 'C_Wait'),
        args.getFloat(3, 1.0)
      );
    });

    this.registerSyncAndAsync('objectshadow', 'asyncobjectshadow', async (ctx, args) => {
      ctx.compositor.dot3d.setObjectShadow(args.getString(1, ''), args.getOn(2, true));
    });

    this.registerSyncAndAsync('objectemo', 'asyncobjectemo', async (ctx, args, isAsync) => {
      // NovelCmdDotObjectEmo (RVA 0x4E62A30): sync `objectemo` yields `NovelWaitWhile(() => IsObjectEmoPlaying)`
      // (click-skippable) and cleans up when done so SdEmo never overlaps subsequent `dotmessage` or swallows back-to-back emos!
      const tag = args.getString(1, '');
      const emo = args.getString(2, '');
      const setObjEmo = ctx.compositor.dot3d.setObjectEmotion.bind(ctx.compositor.dot3d) as (
        t: string,
        e: string | null,
        u: string | null
      ) => Promise<number | void> | number | void;

      if (!emo || emo.toUpperCase() === 'NONE' || (ctx.replaying && !isAsync)) {
        await setObjEmo(tag, null, null);
        return { tag };
      }
      const rawDur = await setObjEmo(tag, emo, resolveDotEmoUrl(ctx.manifest, emo));
      const dur = typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
      if (!isAsync && dur > 0 && !ctx.replaying) {
        return {
          outcome: {
            waitDurationSec: dur,
            waitClickSkippable: true,
            onWaitFinished: () => {
              void setObjEmo(tag, null, null);
            },
          },
        };
      }
      return { durationSec: dur, tag };
    });

    this.register('dotdefaultobjectcolor', (ctx, args) => {
      ctx.compositor.dot3d.setDefaultObjectColor(
        args.getByte(1, 0),
        args.getByte(2, 0),
        args.getByte(3, 0),
        args.getByte(4, 255)
      );
    });

    this.registerSyncAndAsync('dotcharacolor', 'asyncdotcharacolor', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 0);
      ctx.compositor.dot3d.setDotCharaColor(
        tag,
        dur,
        args.getByte(3, 0),
        args.getByte(4, 0),
        args.getByte(5, 0),
        args.getByte(6, 255)
      );
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('dotchangematerial', 'asyncdotchangematerial', async (ctx, args) => {
      // NovelCmdDotChangeMaterialLogic (RVA 0x4E42D10):
      // Binary argument order: 1:materialType ('HOLOGRAM'|'MOTIONBULR'|'DEFAULT'), 2:objectTag, 3:value, 4:timeSec
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, 'DEFAULT');
      const knownMatModes = ['DEFAULT', 'NORMAL', 'NOVEL', 'HOLOGRAM', 'MOTIONBULR', 'MOTIONBLUR', 'SILHOUETTE'];
      const a1IsMode =
        knownMatModes.some((m) => a1.trim().toUpperCase().includes(m)) || /^[0-2]$/.test(a1.trim());
      const a2IsMode =
        knownMatModes.some((m) => a2.trim().toUpperCase().includes(m)) || /^[0-2]$/.test(a2.trim());
      const matType = a1IsMode || !a2IsMode ? a1 : a2;
      const tag = a1IsMode || !a2IsMode ? a2 : a1;
      const val = args.getFloat(3, 1.0);
      const dur = ctx.replaying ? 0 : args.getFloat(4, 1.0);
      ctx.compositor.dot3d.changeDotObjectMaterial(tag, matType, val, dur);
      return { durationSec: dur, tag };
    });

    this.registerSyncAndAsync(
      'dotchangeobjectshader',
      'asyncdotchangeobjectshader',
      async (ctx, args) => {
        // NovelCmdDotChangeObjectShaderLogic (RVA 0x4E43250):
        // 1:objectTag, 2:propertyName
        //   - '_MainTexColor' | '_EmissionMapColor' | '_RampTexColor': 4 floats args[3..6] (r, g, b, a)
        //   - '_RuleValue': 1 float arg[3]
        //   - '_MainTex_ST' | '_Tex01_ST' | '_Tex04_ST' | '_Tex05_ST': 4 floats args[3..6] (tx, ty, ox, oy)
        const tag = args.getString(1, '');
        const propName = args.getString(2, '').trim();
        if (!tag || !propName) return;

        let values: number[];
        if (propName === '_RuleValue') {
          values = [args.getFloat(3, 0)];
        } else {
          values = [
            args.getFloat(3, 1),
            args.getFloat(4, 1),
            args.getFloat(5, 0),
            args.getFloat(6, propName.endsWith('Color') ? 1 : 0),
          ];
        }

        const dotExt = ctx.compositor.dot3d as typeof ctx.compositor.dot3d & {
          changeDotObjectShader?: (t: string, p: string, vals: number[]) => void;
        };
        dotExt.changeDotObjectShader?.(tag, propName, values);
        return { tag };
      }
    );

    this.registerSyncAndAsync('dotobjectrotate', 'asyncdotobjectrotate', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
      const degZ = args.getFloat(3, 0);
      const easing = args.getString(4, 'LINEARTARGET');
      ctx.compositor.dot3d.rotateDotObject(tag, degZ, dur, easing);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync(
      'dotobjectskilltrigger',
      'asyncdotobjectskilltrigger',
      async (ctx, args) => {
        const tag = args.getString(1, '');
        const trigger = args.getString(2, '');
        if (trigger) ctx.compositor.dot3d.playObjectMotion(tag, trigger, 1, 1.0, 'C_Wait', 1.0);
      }
    );

    this.registerSyncAndAsync('dotmove', 'asyncdotmove', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
      const x = args.getFloat(3, 0);
      const y = args.getFloat(4, 0);
      const z = args.getFloat(5, 0);
      const easing = args.getString(6, 'LINEARTARGET');
      ctx.compositor.dot3d.moveDotObject(tag, x, y, z, dur, easing);
      return { durationSec: dur };
    });

    this.register('dotmovepoint', (ctx, args) => {
      const pointNo = args.getInt(1, 1);
      const tag = args.getString(2, '');
      const dur = args.getFloat(3, 1.0);
      const x = args.getFloat(4, 0);
      const y = args.getFloat(5, 0);
      const z = args.getFloat(6, 0);
      const motion = args.getString(7, '');
      const direct = args.getString(8, 'RIGHT').toUpperCase() === 'LEFT' ? 'LEFT' : 'RIGHT';
      const easing = args.getString(9, 'LINEARTARGET');
      ctx.compositor.dot3d.addMovePoint(tag, {
        pointNo,
        duration: dur,
        isArc: false,
        arcType: 'XY',
        target: [x, y, z],
        mid1: 0,
        mid2: 0,
        motion,
        direction: direct,
        easing: 'LINEARTARGET',
      });
      void easing;
    });

    this.register('dotarcmovepoint', (ctx, args) => {
      const pointNo = args.getInt(1, 1);
      const tag = args.getString(2, '');
      const dur = args.getFloat(3, 1.0);
      const arcRaw = args.getString(4, 'XY').toUpperCase();
      const arcType = arcRaw === 'YZ' ? 'YZ' : arcRaw === 'ZX' ? 'ZX' : 'XY';
      const x = args.getFloat(5, 0);
      const y = args.getFloat(6, 0);
      const z = args.getFloat(7, 0);
      const motion = args.getString(8, '');
      const mid1 = args.getFloat(9, 0);
      const mid2 = args.getFloat(10, 0);
      const direct = args.getString(11, 'RIGHT').toUpperCase() === 'LEFT' ? 'LEFT' : 'RIGHT';
      ctx.compositor.dot3d.addMovePoint(tag, {
        pointNo,
        duration: dur,
        isArc: true,
        arcType,
        target: [x, y, z],
        mid1,
        mid2,
        motion,
        direction: direct,
        easing: 'LINEARTARGET',
      });
    });

    this.register('asyncdotmovestart', (ctx, args) => {
      const tag = args.getString(1, '');
      ctx.compositor.dot3d.startMovePoints(tag, false);
    });

    this.register('asyncdotmovestop', (ctx, args) => {
      ctx.compositor.dot3d.stopMovePoints(args.getString(1, ''), false);
    });

    this.register('asyncdotmoveend', (ctx, args) => {
      ctx.compositor.dot3d.stopMovePoints(args.getString(1, ''), true);
    });

    this.registerSyncAndAsync('dotarcmove', 'asyncdotarcmove', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
      const arcType = args.getString(3, 'XY');
      const x = args.getFloat(4, 0);
      const y = args.getFloat(5, 0);
      const z = args.getFloat(6, 0);
      const easing = args.getString(7, 'LINEARTARGET');
      const mid1 = args.getFloat(8, 0);
      const mid2 = args.getFloat(9, 0);
      ctx.compositor.dot3d.arcMoveDotObject(tag, x, y, z, arcType, mid1, mid2, dur, easing);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('dotscale', 'asyncdotscale', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
      const sx = args.getFloat(3, 1.0);
      const sy = args.getFloat(4, sx);
      const easing = args.getString(5, 'LINEARTARGET');
      ctx.compositor.dot3d.scaleDotObject(tag, sx, sy, dur, easing);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('dotjump', 'asyncdotjump', async (ctx, args) => {
      if (ctx.replaying) return;
      const tag = args.getString(1, '');
      const height = args.getFloat(2, 0.5);
      const dur = args.getFloat(3, 0.45);
      const count = args.getInt(4, 1);
      const loop = args.getOn(5, false);
      ctx.compositor.dot3d.jumpDotObject(tag, height, dur, count, loop);
      return { durationSec: loop ? 0 : dur };
    });

    this.register('dotjumpstop', (ctx, args) => {
      ctx.compositor.dot3d.stopDotObjectJump(args.getString(1, ''));
    });

    this.registerSyncAndAsync('dotshake', 'asyncdotshake', async (ctx, args) => {
      if (ctx.replaying) return;
      const tag = args.getString(1, '');
      const ampX = args.getFloat(2, 0.12);
      const ampY = args.getFloat(3, 0.08);
      const dur = args.getFloat(4, 0.35);
      const count = args.getInt(5, 4);
      const loop = args.getOn(8, false);
      ctx.compositor.dot3d.shakeDotObject(tag, ampX, ampY, dur, count, loop);
      return { durationSec: loop ? 0 : dur };
    });

    this.register('dotshakestop', (ctx, args) => {
      ctx.compositor.dot3d.stopDotObjectShake(args.getString(1, ''));
    });

    this.registerSyncAndAsync('dotshakeall', 'asyncdotshakeall', async (ctx, args) => {
      if (ctx.replaying) return;
      const ampX = args.getFloat(1, 0.18);
      const ampY = args.getFloat(2, 0.18);
      const ampZ = args.getFloat(3, 0);
      const count = args.getInt(4, 4);
      const dur = args.getFloat(5, 0.45);
      const atten = args.getOn(6, true);
      const loop = args.getOn(8, false);
      ctx.compositor.dot3d.shakeCamera(ampX, ampY, ampZ, count, dur, atten, loop);
      return { durationSec: loop ? 0 : dur };
    });

    this.registerSyncAndAsync('dotshakeallstop', 'asyncdotshakeallstop', async (ctx) => {
      ctx.compositor.dot3d.stopCameraShake();
    });

    // --- 3D Effects & Projectiles (`dotprefab*`) ---
    this.register('dotprefabload', async (ctx, args) => {
      // Real CSV: ['dotprefabload', 'miA_Attack101', 'Novel/VariantEffect/...', '0', '-0.14', '0', 'mi_solA', 'EffectPos']
      const a1 = args.getString(1, '');
      const a2 = args.getString(2, '');
      const isLegacyPathFirst = a1.includes('/') && !a2.includes('/');
      const tag = a2 ? (isLegacyPathFirst ? a2 : a1) : a1;
      const path = a2 ? (isLegacyPathFirst ? a1 : a2) : a1;
      const x = args.getFloat(3, 0);
      const y = args.getFloat(4, 0);
      const z = args.getFloat(5, 0);
      const targetTag = args.getString(6, 'None');
      const followType = args.getString(7, 'None');
      if (path) {
        await ctx.compositor.dot3d.loadDotPrefab(
          tag,
          path,
          resolveDotPrefabUrl(ctx.manifest, path),
          x,
          y,
          z,
          targetTag,
          followType
        );
      }
    });

    this.registerSyncAndAsync('dotprefabshow', 'asyncdotprefabshow', async (ctx, args) => {
      ctx.compositor.dot3d.showDotPrefab(args.getString(1, ''), true);
    });

    this.registerSyncAndAsync('dotprefabdelete', 'asyncdotprefabdelete', async (ctx, args) => {
      ctx.compositor.dot3d.deleteDotPrefab(args.getString(1, ''));
    });

    this.registerSyncAndAsync('dotprefabmove', 'asyncdotprefabmove', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
      const x = args.getFloat(3, 0);
      const y = args.getFloat(4, 0);
      const z = args.getFloat(5, 0);
      const easing = args.getString(6, 'LINEARTARGET');
      ctx.compositor.dot3d.moveDotPrefab(tag, x, y, z, dur, easing);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('dotprefabarcmove', 'asyncdotprefabarcmove', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
      const arcType = args.getString(3, 'XY');
      const x = args.getFloat(4, 0);
      const y = args.getFloat(5, 0);
      const z = args.getFloat(6, 0);
      const easing = args.getString(7, 'LINEARTARGET');
      const mid1 = args.getFloat(8, 0);
      const mid2 = args.getFloat(9, 0);
      ctx.compositor.dot3d.arcMoveDotPrefab(tag, x, y, z, arcType, mid1, mid2, dur, easing);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync(
      'dotprefabmovethrow',
      'asyncdotprefabmovethrow',
      async (ctx, args) => {
        const tag = args.getString(1, '');
        const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
        const endTarget = args.getString(3, 'SCREEN');
        const endX = args.getFloat(4, 0);
        const endY = args.getFloat(5, 0);
        const endZ = args.getFloat(6, 0);
        const launchX = args.getFloat(7, 0);
        const launchY = args.getFloat(8, 4.0);
        const launchZ = args.getFloat(9, 0);
        const isLookAt = args.getOn(10, false);
        const rotX = args.getFloat(11, 0);
        const rotY = args.getFloat(12, 0);
        const rotZ = args.getFloat(13, 0);
        ctx.compositor.dot3d.moveThrowDotPrefab(
          tag,
          Math.max(0.02, dur),
          endTarget,
          endX,
          endY,
          endZ,
          launchX,
          launchY,
          launchZ,
          isLookAt,
          rotX,
          rotY,
          rotZ
        );
        if (ctx.replaying) ctx.compositor.dot3d.finishAnimations();
        return { durationSec: dur };
      }
    );

    this.registerSyncAndAsync('dotprefabrotate', 'asyncdotprefabrotate', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
      const rx = args.getFloat(3, 0);
      const ry = args.getFloat(4, 0);
      const rz = args.getFloat(5, 0);
      const easing = args.getString(6, 'LINEARTARGET');
      ctx.compositor.dot3d.rotateDotPrefab(tag, rx, ry, rz, dur, easing);
      return { durationSec: dur };
    });

    this.registerSyncAndAsync('dotprefabscale', 'asyncdotprefabscale', async (ctx, args) => {
      const tag = args.getString(1, '');
      const dur = ctx.replaying ? 0 : args.getFloat(2, 1.0);
      const sx = args.getFloat(3, 1.0);
      const sy = args.getFloat(4, sx);
      const sz = args.getFloat(5, sx);
      const easing = args.getString(6, 'LINEARTARGET');
      ctx.compositor.dot3d.scaleDotPrefab(tag, sx, sy, sz, dur, easing);
      return { durationSec: dur };
    });
  }
}
