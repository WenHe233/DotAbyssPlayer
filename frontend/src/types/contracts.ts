/**
 * DotAbyssPlayer v2 — Shared TypeScript Contracts
 * Connects:
 *   1. Backend FastAPI REST / SSE / Static Asset Manifests
 *   2. Hybrid 2D + Live2D + Three.js/Spine 4.1 Stage Compositor & 283-Command ADV Engine
 *   3. Preact Hub / HUD / Modals UI
 */

// ============================================================================
// 1. Display Language, Rating, and Global Settings
// ============================================================================

export type DisplayLanguage = 'zh-Hans' | 'zh-Hant' | 'ja';

export type BilingualMode = 'primary_only' | 'zh_with_ja_sub';

export interface I18nDisplaySettings {
  /** Primary display language ('zh-Hans' | 'zh-Hant' | 'ja') */
  language: DisplayLanguage;
  /** Show original Japanese subtitle underneath Chinese translation */
  bilingualMode: BilingualMode;
  /** Render <ruby> furigana annotations above kanji */
  showRuby: boolean;
  /** Enable on-demand LLM fallback translation when human translation is absent */
  enableAiFallback: boolean;
}

export interface AudioSettings {
  /** Master volume [0..1] */
  masterVolume: number;
  /** Background music volume [0..1] */
  bgmVolume: number;
  /** Sound effects volume [0..1] */
  seVolume: number;
  /** Character voice volume [0..1] */
  voiceVolume: number;
  /** Global mute toggle */
  muted: boolean;
  /** Wait for voice playback completion during Auto mode */
  autoWaitVoice: boolean;
}

export type TranslationSourceId = 'ztztfdsf' | 's88037zz' | 'custom';

export interface TranslationSourceStats {
  source: TranslationSourceId | string;
  repoUrl?: string;
  nativeLang?: 'zh-Hans' | 'zh-Hant' | string;
  novelCount: number;
  staticTableCount: number;
  namesCount: number;
  syncedAt?: string | null;
}

export interface AppSettings {
  /** Active Addressables profile, defaults to 'windows-dmm-r18' */
  profile: string;
  /** Whether local game client cache reading (L1) is enabled */
  useLocalClient: boolean;
  /** Path to local game client directory (defaults to %USERPROFILE%\dotabyss_x_cl on Windows) */
  localClientDir: string;
  /** Whether backend detected a valid local game cache directory */
  localClientDetected?: boolean;
  /** Number of cached bundles matched in local game client */
  localClientCachedBundles?: number;
  /** Global SFW safe mode (hides all R18 episodes, gallery, R18 thumbnails, and X portraits) */
  sfwMode: boolean;
  /** Hide NTR-tagged episodes in character & R18 memory views */
  hideNtr: boolean;
  /** Active community translation source ('ztztfdsf' | 's88037zz' | 'custom') */
  translationSource?: TranslationSourceId;
  /** Custom GitHub repo ('owner/repo', URL) or direct .zip URL when translationSource === 'custom' */
  translationRepoUrl?: string;
  /** Live sync & coverage statistics of the active community translation source */
  translationStats?: TranslationSourceStats;
  /** Host platform reported by backend ('win32' | 'darwin' | 'linux') */
  platform?: string;
  /** Concurrent HTTP bundle download workers (1..64, default 8) */
  downloadConcurrency?: number;
  /** Optional LLM endpoint settings for AI translation */
  llmApiBase?: string;
  llmApiKey?: string;
  llmModel?: string;
}

// ============================================================================
// 2. Story Taxonomy, Collections, Episodes, Characters, and Lore
// ============================================================================

export type StorySection =
  | 'prologue'
  | 'main'
  | 'event'
  | 'side'
  | 'other'
  | 'character'
  | 'character_skin'
  | 'home_mini';

export type EventSubType =
  | 'story_event'
  | 'hunt_event'
  | 'training_event'
  | 'speedrun_event'
  | null;

export type NovelRatingType = 'All' | 'R18Only' | 'GeneralOnly';

export type NovelUnlockType = 'None' | 'IntimacyLevel' | 'Tavern' | 'Skin' | 'Event' | string;

export interface StoryCollectionSummary {
  id: string;
  section: 'main' | 'event' | 'side' | 'other' | StorySection;
  sub_type?: EventSubType;
  title_ja: string;
  title_zh_hant?: string | null;
  title_zh_hans?: string | null;
  subtitle_ja?: string | null;
  subtitle_zh?: string | null;
  cover_url?: string | null;
  banner_url?: string | null;
  logo_url?: string | null;
  bgm_cue_sheet?: string | null;
  bgm_cue_id?: number | null;
  open_at?: string | null;
  display_order: number;
  episode_count?: number;
  cached_count?: number;
}

export interface EpisodeSummary {
  /** Primary key, e.g. 'prologue:1', 'main:127', 'event:30000101', 'chara:11000010' */
  episode_uid: string;
  section: StorySection;
  collection_id?: string | null;
  character_id?: number | null;
  character_name_ja?: string | null;
  character_name_zh?: string | null;
  skin_id?: number | null;
  skin_name_ja?: string | null;
  skin_name_zh?: string | null;
  episode_no: number;
  display_order: number;
  title_ja: string;
  title_zh_hant?: string | null;
  title_zh_hans?: string | null;
  synopsis_ja?: string | null;
  synopsis_zh_hant?: string | null;
  synopsis_zh_hans?: string | null;
  entry_script_id: string;
  /** Ordered multi-part script IDs (e.g. ['hmr_10010100011', 'hmr_10010100012', 'hmr_10010100013']) */
  scripts: string[];
  is_r18: boolean;
  rating_type?: NovelRatingType;
  is_ntr: boolean;
  unlock_type?: NovelUnlockType;
  unlock_value?: number | string | null;
  unlock_label_ja?: string | null;
  unlock_label_zh?: string | null;
  has_live2d: boolean;
  has_dot_stage?: boolean;
  has_voice: boolean;
  /** Human translation coverage string or ratio, e.g. '3/3', '0/1' */
  zh_script_coverage?: string;
  is_translated?: boolean;
  thumbnail_url?: string | null;
  is_cached?: boolean;
  is_read?: boolean;
  is_favorite?: boolean;
  last_part_index?: number;
  last_line_index?: number;
}

export interface EpisodeDetail extends EpisodeSummary {
  collection?: StoryCollectionSummary | null;
  character?: CharacterSummary | null;
  manifest?: EpisodeAssetManifest | null;
  compiled_parts?: CompiledScriptPayload[];
}

export interface CharacterSkinInfo {
  id: number;
  character_id: number;
  asset_id: string;
  name_ja: string;
  name_zh_hant?: string | null;
  name_zh_hans?: string | null;
  icon_m_url?: string | null;
  icon_l_g_url?: string | null;
  icon_l_x_url?: string | null;
  is_default?: boolean;
}

export interface CharacterSummary {
  id: number;
  asset_id?: string;
  name_ja: string;
  name_zh_hant?: string | null;
  name_zh_hans?: string | null;
  title_ja?: string | null;
  title_zh_hant?: string | null;
  title_zh_hans?: string | null;
  union_id?: number | null;
  union_name_ja?: string | null;
  union_name_zh?: string | null;
  union_emblem_url?: string | null;
  element_id?: number | null;
  element_name_ja?: string | null;
  element_name_zh?: string | null;
  element_name_zh_hant?: string | null;
  element_name_zh_hans?: string | null;
  element_icon_url?: string | null;
  rarity?: number | null;
  party_position?: number | null;
  cv_ja?: string | null;
  icon_m_url?: string | null;
  icon_l_g_url?: string | null;
  icon_l_x_url?: string | null;
  episode_count_normal?: number;
  episode_count_r18?: number;
  episode_count_skin?: number;
  episode_count_home?: number;
  translated_count?: number;
}

export interface CharacterDetail extends CharacterSummary {
  birthday?: string | null;
  height?: string | null;
  three_sizes?: string | null;
  likes_ja?: string | null;
  likes_zh?: string | null;
  dislikes_ja?: string | null;
  dislikes_zh?: string | null;
  profile_ja?: string | null;
  profile_zh_hant?: string | null;
  profile_zh_hans?: string | null;
  skins: CharacterSkinInfo[];
  episodes: EpisodeSummary[];
}

export interface LoreEntry {
  id: string;
  category: 'npc' | 'world' | string;
  sub_category?: string | null;
  asset_id?: string | null;
  name_ja: string;
  name_zh_hant?: string | null;
  name_zh_hans?: string | null;
  description_ja: string;
  description_zh_hant?: string | null;
  description_zh_hans?: string | null;
  image_url?: string | null;
  display_order: number;
}

export interface SearchResultItem {
  episode_uid: string;
  script_id?: string | null;
  line_index?: number | null;
  match_source: 'title' | 'synopsis' | 'character' | 'dialogue' | string;
  snippet_ja?: string | null;
  snippet_zh?: string | null;
  speaker_name?: string | null;
  episode: EpisodeSummary;
}

export interface LibraryOverview {
  total_episodes: number;
  total_scripts: number;
  total_characters: number;
  cached_episodes: number;
  translated_episodes: number;
  ui_pack_ready: boolean;
  meta_synced: boolean;
  asset_version?: string | number | null;
  collections: StoryCollectionSummary[];
}

export interface UserEpisodeState {
  episode_uid: string;
  is_favorite?: boolean;
  is_read?: boolean;
  last_part_index?: number;
  last_line_index?: number;
  updated_at?: string;
}

// ============================================================================
// 3. Jobs, Prepare Response, and SSE Event Stream
// ============================================================================

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface DownloadJobInfo {
  job_id: string;
  kind: 'prepare_episode' | 'ui_pack' | 'import_local_cache' | 'batch_download' | 'sync_meta' | string;
  priority: 'P0' | 'P1' | number;
  status: JobStatus;
  title?: string;
  episode_uid?: string | null;
  progress: number; // 0..100
  completed_steps?: number;
  total_steps?: number;
  current_step?: string;
  bytes_downloaded?: number;
  speed_bps?: number;
  phase?: 'downloading' | 'extracting' | 'syncing' | string;
  download_completed?: number;
  download_total?: number;
  l1_hits?: number;
  l2_hits?: number;
  l3_downloads?: number;
  error?: string | null;
  created_at?: string;
}

export interface EpisodePrepareResponse {
  episode_uid: string;
  ready: boolean;
  job_id?: string | null;
  episode?: EpisodeDetail;
  parts?: CompiledScriptPayload[];
  manifest?: EpisodeAssetManifest;
}

export type InstallMode = 'portable' | 'nsis' | 'macos_app' | 'appimage' | 'deb' | 'dev' | string;

export interface AppBuildInfo {
  appVersion: string;
  releaseTag?: string | null;
  buildNumber?: number | null;
  gitSha?: string | null;
  builtAt?: string | null;
  installMode: InstallMode;
  platform: string;
  repo?: string;
}

export interface AppReleaseInfo {
  tag: string;
  name: string;
  body: string;
  isPrerelease: boolean;
  publishedAt?: string | null;
  htmlUrl: string;
  assetName?: string | null;
  assetSize?: number | null;
  downloadUrl?: string | null;
  sha256Url?: string | null;
}

export interface AppUpdateCheckResponse {
  current: AppBuildInfo;
  hasUpdate: boolean;
  canAutoApply: boolean;
  latest: AppReleaseInfo | null;
  checkedAt: string;
  error?: string | null;
}

export type UpdaterStage =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'restarting'
  | 'manual'
  | 'error';

export interface UpdaterProgressState {
  stage: UpdaterStage;
  progress: number;
  bytesDownloaded: number;
  totalBytes: number;
  speedBps: number;
  message: string;
  filePath?: string | null;
}

export interface ApplyUpdateRequest {
  tag: string;
  assetName: string;
  downloadUrl: string;
  sha256Url?: string | null;
}

export interface ApplyUpdateResponse {
  ok: boolean;
  started: boolean;
  installMode: InstallMode;
}

export type ResourceSectionKey = 'main' | 'event' | 'character' | 'r18' | string;

export interface ResourceSectionStatus {
  section: ResourceSectionKey;
  label: string;
  total: number;
  cached: number;
  missing: number;
}

export interface ResourceStatusResponse {
  allReady: boolean;
  uiPack: {
    ready: boolean;
    extractedCount: number;
    totalCount: number;
    missingCount: number;
  };
  episodes: {
    total: number;
    cached: number;
    missing: number;
  };
  sections: ResourceSectionStatus[];
  localImportableCount: number;
  localAssetVersion?: string | null;
  localMasterVersion?: string | null;
  lastSyncedAt?: string | null;
}

export interface ResourceUpdateCheckResponse {
  hasUpdate: boolean;
  localAssetVersion?: string | null;
  remoteAssetVersion?: string | null;
  localMasterVersion?: string | null;
  remoteMasterVersion?: string | null;
  isMaintenance: boolean;
  checkedAt: string;
  message: string;
  translationStats?: TranslationSourceStats | null;
}

export interface SyncLibraryResponse {
  ok: boolean;
  meta_refreshed?: boolean;
  cli_error?: string | null;
  stats?: Record<string, unknown>;
  cli?: Record<string, unknown>;
  job?: DownloadJobInfo;
  overview: LibraryOverview;
  added_episodes?: number;
  added_characters?: number;
  previous_asset_version?: string | null;
  asset_version?: string | null;
  master_version?: string | null;
}

export interface SseEventPayload {
  type:
    | 'job_progress'
    | 'job_completed'
    | 'job_failed'
    | 'episode_ready'
    | 'meta_synced'
    | 'ui_pack_ready'
    | 'updater_progress'
    | 'ping';
  job?: DownloadJobInfo;
  episode_uid?: string;
  message?: string;
  timestamp?: number;
  stage?: UpdaterStage;
  progress?: number;
  bytesDownloaded?: number;
  totalBytes?: number;
  speedBps?: number;
  filePath?: string | null;
}

// ============================================================================
// 4. Compiled Script, Translations, and Extracted Asset Manifests
// ============================================================================

export interface CompiledScriptRow {
  /** 0-based row index in this script file */
  index: number;
  /** Original 1-based line number in .txt */
  lineNo?: number;
  /** Lowercased command name (arg[0]), or 'label' for *label lines */
  cmd: string;
  /** Full raw CSV tokens: args[0] is command name, args[1..N] match Unity NovelArguments 1-based indices! */
  args: string[];
  /** Jump label name (without leading '*') if this row defines a label */
  label?: string;
}

export interface ScriptLineTranslation {
  speaker_zh_hans?: string;
  speaker_zh_hant?: string;
  text_zh_hans?: string;
  text_zh_hant?: string;
  is_ai?: boolean;
}

export interface ScriptTranslationPayload {
  script_id: string;
  source: 'human' | 'ai' | 'mixed' | 'none';
  /** Keyed by 0-based row index (stringified) or original Japanese message text */
  lines: Record<string, ScriptLineTranslation>;
  speakers?: Record<string, { zh_hans?: string; zh_hant?: string }>;
}

export interface CompiledScriptPayload {
  script_id: string;
  part_index: number;
  total_parts: number;
  rows: CompiledScriptRow[];
  labels: Record<string, number>;
  translations?: ScriptTranslationPayload | null;
}

export interface SubImageMeta {
  url: string;
  width: number;
  height: number;
}

export interface StillLayerStateDesc {
  layers: string[];
}

export interface StillAssetJson {
  id: string;
  width: number;
  height: number;
  layers: Array<{
    name: string;
    url: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    alpha?: number;
    visible?: boolean;
  }>;
  states?: Record<string, string[]>;
}

export interface CharaStandExpressionLayer {
  url: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  pivotX?: number;
  pivotY?: number;
  scaleX?: number;
  scaleY?: number;
}

export interface CharaStandAnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
  pivotX?: number;
  pivotY?: number;
  scaleX?: number;
  scaleY?: number;
}

export interface CharaStandManifest {
  schemaVersion?: number;
  id: string;
  is_r18?: boolean;
  canvasWidth: number;
  canvasHeight: number;
  pivotX?: number;
  pivotY?: number;
  /** Default vertical offset from CharaHeightPos: Tall=+160, Mid=+102, Short=+44, TallPlus=+210, Tiny=-126 */
  defaultHeight?: number;
  heightType?: number | string;
  /** Body RectTransform localScale (typically 0.75 in CharaStand*.prefab) */
  bodyScale?: number;
  /** True when extractor already propagated parent m_LocalScale (0.75) into layer x/y/width/height */
  layerCoordsScaled?: boolean;
  baseLayers: CharaStandExpressionLayer[];
  backLayers?: CharaStandExpressionLayer[];
  faces: Record<string, CharaStandExpressionLayer[]>;
  blinkFaces?: Record<string, CharaStandExpressionLayer[]>;
  poseLayers?: Record<string, CharaStandExpressionLayer[]>;
  poses?: Record<string, { offsetX?: number; offsetY?: number; scaleX?: number; scaleY?: number; rotateZ?: number; layers?: CharaStandExpressionLayer[] }>;
  masks?: Record<string, CharaStandExpressionLayer[]>;
  items?: Record<string, CharaStandExpressionLayer[]>;
  anchors?: {
    body?: CharaStandAnchorRect | null;
    faceContent?: CharaStandAnchorRect | null;
    emotion?: CharaStandAnchorRect | null;
    effect?: CharaStandAnchorRect | null;
    zoom?: CharaStandAnchorRect | null;
    pose?: CharaStandAnchorRect | null;
  };
}

export interface Emotion2DPartDesc {
  name: string;
  path: string;
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleX?: number;
  scaleY?: number;
  rotationZ?: number;
  alpha?: number;
  active?: boolean;
  pivotX?: number;
  pivotY?: number;
}

export interface Emotion2DJson {
  schemaVersion?: number;
  id: string;
  duration: number;
  loop?: boolean;
  placeOffset?: [number, number];
  parts: Emotion2DPartDesc[];
  keyframes?: DotStageAnimTrack[];
}

export interface LineWorkStyleParams {
  radialAngle: number;
  radialScopIn: number;
  radialScopOut: number;
  radialSize: number;
  radialSpeed: number;
  radialWaveForm: number;
  color: [number, number, number, number];
}

export type LineWorkManifestJson = Record<string, LineWorkStyleParams>;

// --- Live2D v2 (Mecanim Animator + Post-Processing + CanvasInfo + Embedded SE) ---

export interface Live2DCanvasInfoMeta {
  pixelsPerUnit: number;
  originX: number;
  originY: number;
  canvasWidth: number;
  canvasHeight: number;
}

export interface Live2DEyeBlinkMeta {
  blendMode?: 'Multiply' | 'Additive' | 'Override' | string;
  mean: number;
  maxDeviation: number;
  timescale: number;
  parameterIds: string[];
}

export interface Live2DLipSyncParamMeta {
  id: string;
  isMouthForm?: boolean;
}

export interface Live2DLipSyncMeta {
  blendMode?: 'Additive' | 'Override' | 'Multiply' | string;
  gain: number;
  smoothing: number;
  parameters: Live2DLipSyncParamMeta[];
}

export interface Live2DPosePartMeta {
  id: string;
  groupIndex: number;
  partIndex: number;
  link?: string[];
}

export interface Live2DMosaicRendererMeta {
  id: string;
  renderOrder?: number;
  sortingOrder?: number;
  opacity?: number;
}

export interface Live2DTransitionConditionMeta {
  mode: number | string;
  parameter: string;
  threshold?: number;
}

export interface Live2DTransitionMeta {
  destination: string;
  duration: number;
  offset?: number;
  hasExitTime?: boolean;
  exitTime?: number;
  hasFixedDuration?: boolean;
  conditions?: Live2DTransitionConditionMeta[];
}

export interface Live2DStateMeta {
  name: string;
  clip?: string | null;
  speed?: number;
  isRandomBlend?: boolean;
  blendType?: number | string;
  blendParameter?: string;
  blendClips?: string[];
  blendThresholds?: number[];
  directBlendParameters?: string[];
  transitions?: Live2DTransitionMeta[];
}

export interface Live2DAnimatorLayerMeta {
  index: number;
  name: string;
  defaultWeight?: number;
  blendingMode?: 'Override' | 'Additive' | string;
  defaultState?: string | null;
  states: Live2DStateMeta[];
  anyStateTransitions?: Live2DTransitionMeta[];
}

export interface Live2DAnimatorParamMeta {
  name: string;
  type: 'Trigger' | 'Int' | 'Float' | 'Bool' | string;
  defaultFloat?: number;
  defaultInt?: number;
  defaultBool?: boolean;
}

export interface Live2DAnimatorMeta {
  parameters?: Live2DAnimatorParamMeta[];
  layers: Live2DAnimatorLayerMeta[];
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
  duration: number;
  loop: boolean;
  seEvents?: Live2DSeEventMeta[];
}

export interface Live2DMetaJson {
  schemaVersion?: number;
  id: string;
  model3Url?: string;
  canvasInfo?: Live2DCanvasInfoMeta | null;
  defaultParameters?: Record<string, number>;
  defaultPartOpacities?: Record<string, number>;
  eyeBlink?: Live2DEyeBlinkMeta | null;
  lipSync?: Live2DLipSyncMeta | null;
  poseParts?: Live2DPosePartMeta[];
  mosaicRenderers?: Live2DMosaicRendererMeta[];
  randomRanges?: {
    faceRandomRange?: number;
    bodyRandomRange?: number;
  };
  animator?: Live2DAnimatorMeta | null;
  clips?: Record<string, Live2DClipMeta>;
}

export interface BgmLoopMeta {
  url: string;
  sampleRate?: number;
  loopStartSample?: number;
  loopEndSample?: number;
  loopStartSec?: number;
  loopEndSec?: number;
}

export interface BgvTrackSnapshot {
  tag: string;
  cue: string;
  url: string;
  baseVolume: number;
  isVoiceHighlight: boolean;
}

export interface SeLoopTrackSnapshot {
  tag: string;
  cue: string;
  url: string;
  volume: number;
}

export interface AudioStateSnapshot {
  activeBgmKey: string | null;
  activeBgmUrl: BgmLoopMeta | string | null;
  bgmVolumeScale: number;
  bgvTracks: BgvTrackSnapshot[];
  seLoopTracks: SeLoopTrackSnapshot[];
}

// --- 3D / 2.5D Dot Stage & Spine 4.1 Extracted Asset Contracts ---

export type AbyssShaderKind = 'UnlitMap' | 'UnlitMapRGB' | 'MultiEffect' | 'UnlitGrad' | 'MultiGrab';

export interface DotStageMaterialDesc {
  name: string;
  shader: AbyssShaderKind | string;
  renderQueue: number;
  sortingLayer?: number;
  sortingOrder?: number;
  alphaClip?: boolean;
  cutoff?: number;
  zWrite?: boolean;
  srcBlend?: number;
  dstBlend?: number;
  additive?: boolean;
  color?: [number, number, number, number];
  emissionColor?: [number, number, number, number];
  shineColor?: [number, number, number, number];
  rampColor?: [number, number, number, number];
  grabTexColor?: [number, number, number, number];
  mainTexST?: [number, number, number, number];
  texSTs?: Record<string, [number, number, number, number]>;
  texWraps?: Record<string, [number, number]>;
  texColors?: Record<string, [number, number, number, number]>;
  /** `_ColorMode` (>0.5 enables YIQ-HSV color matrix) */
  colorMode?: number;
  /** `[_Hue (deg), _Sat, _Val]` for global YIQ-HSV color matrix */
  hsv?: [number, number, number];
  /** Per-slot `[_Hue, _Sat, _Val]` for `UnlitMapRGB` layers (`tex01..tex06`) */
  texHsvs?: Record<string, [number, number, number]>;
  slotHsvs?: Record<string, [number, number, number]>;
  blurToggle?: boolean;
  blurIntensity?: number;
  blurScale?: number;
  ruleValue?: number;
  dotNovelRuleValue?: number;
  ruleAngle?: number;
  effectMode?: number;
  maskMode?: number;
  maskValue?: number;
  emissionMapMode?: number;
  rampMode?: number;
  colorMaskMode?: number;
  noAlpha?: boolean | number;
  noAlphaValue?: number;
  mosaicValue?: number;
  distortionValue?: number;
  grabEffectValue?: number;
  effectColorValue?: number;
  textures: {
    main?: string;
    tex01?: string;
    tex02?: string;
    tex03?: string;
    tex04?: string;
    tex05?: string;
    tex06?: string;
    mask01?: string;
    mask02?: string;
    rule?: string;
    colorMask?: string;
    ramp?: string;
    mask?: string;
    emission?: string;
  };
}

export interface DotStageSubMeshSlice {
  /** Byte offset in meshes.bin for interleaved float32 [px,py,pz, u,v, r,g,b,a] */
  vertexByteOffset: number;
  vertexCount: number;
  /** Stride in floats (default 9: pos3 + uv2 + color4, or 5: pos3 + uv2) */
  vertexStrideFloats?: number;
  indexByteOffset: number;
  indexCount: number;
  indexType?: 'uint16' | 'uint32';
  materialIndex: number;
}

export interface DotStageParticleDesc {
  maxParticles?: number;
  burstCount?: number;
  duration?: number;
  looping?: boolean;
  startDelay?: number | [number, number];
  startLifetime?: number | [number, number];
  startSpeed?: number | [number, number];
  startSize?: number | [number, number];
  startColor?: [number, number, number, number];
  materialColor?: [number, number, number, number];
  gravityModifier?: number;
  rateOverTime?: number;
  renderMode?: number;
  renderAlignment?: number;
  meshExtent?: [number, number, number];
  shapeType?: 'box' | 'cone' | 'sphere' | 'hemisphere' | 'circle' | string;
  shapeScale?: [number, number, number];
  shapeRadius?: number;
  texture?: string;
  tilesX?: number;
  tilesY?: number;
  additive?: boolean;
  renderQueue?: number;
  colorOverLifetime?: Array<{ t: number; color: [number, number, number, number] }>;
  sizeOverLifetime?: Array<{ t: number; size: number }>;
}

export interface DotStageAnimTrack {
  /** Relative node path from prefab root */
  path: string;
  /** Property name, e.g. 'localPosition.x', 'MultiEffect._mainTexUV.width', 'MultiEffect._mainTexColor.a', 'active' */
  property: string;
  keyframes: Array<{ t: number; v: number; inTan?: number; outTan?: number }>;
}

export interface DotStageAnimClipDesc {
  name: string;
  duration: number;
  loop: boolean;
  tracks: DotStageAnimTrack[];
}

export interface DotStageNodeDesc {
  name: string;
  active?: boolean;
  sortingLayer?: number;
  sortingOrder?: number;
  position: [number, number, number];
  rotation: [number, number, number, number]; // quaternion [x, y, z, w]
  scale: [number, number, number];
  subMeshes?: DotStageSubMeshSlice[];
  sprite?: {
    texture: string;
    width: number;
    height: number;
    pixelsPerUnit?: number;
    color?: [number, number, number, number];
    renderQueue?: number;
  };
  particle?: DotStageParticleDesc;
  children?: DotStageNodeDesc[];
}

export interface DotStageSceneJson {
  schemaVersion?: number;
  id: string;
  /** Exact horizontal room width (`2 * StagePartSizeComponent._assetBounds.m_Extents.x`) for multi-slot stitching */
  floorWidth?: number;
  meshBin?: string;
  textureBaseUrl?: string;
  materials: DotStageMaterialDesc[];
  root: DotStageNodeDesc;
  animations?: DotStageAnimClipDesc[];
  states?: Record<string, { activePaths?: string[]; animClip?: string }>;
}

export interface DotUnitMetaJson {
  schemaVersion?: number;
  id: string;
  unitType: 'CHARA' | 'ENEMY' | 'BOSS';
  scale: number; // default 0.01
  defaultMix?: number;
  skelUrl: string;
  atlasUrl: string;
  pngUrl?: string;
  shadowRadiusX?: number;
  shadowRadiusZ?: number;
  centerOffset?: [number, number, number];
  spineDataOffset?: [number, number, number];
  zSpacing?: number;
  emotionOffset?: [number, number, number];
  headHeight?: number;
  /** EmotionPos local Y on ConditionEffectPos (default +0.40, large enemy/boss +0.80) */
  emoHeight?: number;
  sockets?: Record<string, [number, number, number]>;
}

export interface DotEmoNodeDesc {
  path: string;
  parentPath?: string | null;
  localPosition?: [number, number, number];
  localScale?: [number, number, number];
  localEulerZ?: number;
  active?: boolean;
}

export interface DotEmoPartDesc {
  name: string;
  path?: string;
  kind: 'balloon' | 'icon' | string;
  url: string;
  width: number;
  height: number;
  alpha?: number;
  pivot?: [number, number];
  pixelsPerUnit?: number;
  position?: [number, number, number];
  scale?: [number, number, number];
  flipX?: boolean;
  flipY?: boolean;
  sortingOrder?: number;
}

export interface DotEmoJson {
  schemaVersion?: number;
  name: string;
  offset: [number, number, number]; // default [0, 0.60, -0.10] relative to EmotionPos
  isNotReverse?: boolean;
  duration: number;
  balloonUrl?: string;
  iconUrl?: string;
  nodes?: DotEmoNodeDesc[];
  parts?: DotEmoPartDesc[];
  /** Balloon sprite size in world units (default [1.28, 1.36], bottom-tip pivot (0.5, 0)) */
  balloonSize?: [number, number];
  /** Icon sprite size in world units (default [0.64, 0.64], bottom pivot (0.5, 0)) */
  iconSize?: [number, number];
  /** Icon local Y offset above balloon bottom tip in world units (default +0.30) */
  iconLocalY?: number;
  keyframes?: DotStageAnimTrack[];
}

export interface DotBalloonWindowMeta {
  baseUrl: string;
  slice?: [number, number, number, number];
  padding?: [number, number, number, number];
  textColor?: string;
  isShout?: boolean;
  decoVariant?: 'normal' | 'enemy';
}

export interface DotBalloonAtlasMeta {
  schemaVersion?: number;
  windows?: Record<string, DotBalloonWindowMeta>;
  tails?: Record<string, string>;
  shoutDecos?: {
    normal?: [string, string];
    enemy?: [string, string];
  };
  keyWaitMarker?: string;
}

export interface EpisodeAssetManifest {
  episode_uid: string;
  episode_title_ja?: string | null;
  episode_title_zh_hans?: string | null;
  episode_title_zh_hant?: string | null;
  base_data_url?: string; // default '/data'
  backgrounds?: Record<string, string>;
  subimages?: Record<string, SubImageMeta>;
  stills?: Record<string, string>; // stillId -> still.json URL
  transitions?: Record<string, string>; // ruleName -> Tra*.png URL
  effects2d?: Record<string, string>;
  linework?: string;
  charastands?: Record<string, string>; // charaId -> manifest.json URL
  emotions2d?: Record<string, string>;
  live2d?: Record<string, string>; // modelId -> model3.json URL
  live2d_meta?: Record<string, string>; // modelId -> live2d_meta.json URL
  dot_stages?: Record<string, string>; // stageId (folder+path) -> stage.json URL
  dot_assets?: Record<string, string>; // assetName -> stage.json URL
  dot_objects?: Record<string, string>; // objectId -> stage.json URL
  dot_prefabs?: Record<string, string>; // prefabPath -> stage.json URL
  dot_units?: Record<string, string>; // `${TYPE}_${ID}` -> meta.json URL
  dot_emos?: Record<string, string>; // emoName -> emo.json URL
  dot_icons?: Record<string, Record<string, string>>; // iconId -> { NORMAL: url, HAPPY: url, ... }
  dot_balloons?: DotBalloonAtlasMeta;
  bgm?: Record<string, BgmLoopMeta | string>;
  se?: Record<string, string>;
  voices?: Record<string, string>;
}

// ============================================================================
// 5. ADV Runtime Controller & HUD Render State Contracts
// ============================================================================

export type UiModeType = 'NORMAL' | 'ADULT';

export type DotMessageWindowType =
  | 'NORMAL'
  | 'NORMAL_B'
  | 'FEELING'
  | 'FEELING_B'
  | 'SHOUT'
  | 'SHOUT_B';

export type DotMessageTailType =
  | 'NONE'
  | 'TOP'
  | 'BOTTOM'
  | 'RIGHTTOP'
  | 'LEFTTOP'
  | 'RIGHTBOTTOM'
  | 'LEFTBOTTOM';

export type DotMessageFontSize = 'SMALL' | 'MID' | 'BIG';

export type DotMessageViewType = 'NORMAL' | 'SHAKE';

export type DotMessageFaceIcon =
  | 'NORMAL'
  | 'SURPRISE'
  | 'FUN'
  | 'SHY'
  | 'ANGER'
  | 'HAPPY'
  | 'SAD'
  | 'UNIQUE01'
  | 'UNIQUE02'
  | 'UNIQUE03'
  | 'UNIQUE04'
  | 'UNIQUE05'
  | 'UNIQUE06'
  | 'UNIQUE07'
  | 'EYEOPEN'
  | 'EYECLOSE'
  | string;

export interface DotBalloonRenderItem {
  id: string;
  /** Normalised horizontal anchor [0..1] across the 16:9 stage (0.5 = center) */
  anchorXPercent: number;
  /** Normalised vertical anchor [0..1] across the 16:9 stage (0 = top, 1 = bottom) */
  anchorYPercent: number;
  /** Logical stage pixel coordinates on a 1920x1080 reference frame */
  stageX: number;
  stageY: number;
  followTargetTag: string; // 'SCREEN' or 3D objectTag
  windowType: DotMessageWindowType;
  tailType: DotMessageTailType;
  fontSize: DotMessageFontSize;
  viewType: DotMessageViewType;
  charaIconId?: string | null;
  faceIcon: DotMessageFaceIcon;
  faceIconUrl?: string | null;
  /** Sanitized HTML (sliced to current typewriter progress) */
  htmlPrimary: string;
  /** Full unsliced sanitized HTML for pre-locking `(textW + 60, textH + 60)` box size before typewriter reveal */
  fullHtmlPrimary?: string;
  htmlSecondary?: string | null;
  rawTextJa: string;
  /** Typewriter visible character count (Infinity when complete) */
  revealedChars: number;
  isComplete: boolean;
  isAsync: boolean;
  isAiTranslated?: boolean;
  /** Effective WorldUICanvas scale factor (`cameraZoomFactor * data.Scale`) */
  scale: number;
  worldUiScale?: number;
  voiceUrl?: string | null;
}

export interface DialogueHudState {
  visible: boolean;
  /** Independent CanvasGroup alpha [0..1] driven by `window, on/off, dur` (never mutates user `windowAlpha`) */
  windowFadeAlpha: number;
  /** Monotonically increasing line sequence ID for atomic Preact text replacement */
  lineId: number;
  windowAlpha: 'ZERO' | 'HALF' | 'MAX';
  uiMode: UiModeType;
  kind: 'none' | 'message' | 'l2dmessage' | 'dotmessage' | 'narration_center' | 'narration_under';
  fontSize: 'SMALL' | 'R18MID' | 'MID' | 'BIG';
  speakerJa: string;
  speakerPrimary: string;
  htmlPrimary: string;
  htmlSecondary?: string | null;
  rawTextJa: string;
  revealedChars: number;
  totalChars: number;
  isTyping: boolean;
  isAiTranslated: boolean;
  voiceId?: string | null;
  voiceUrl?: string | null;
}

export interface SelectChoice {
  index: number;
  label: string;
  textJa: string;
  textPrimary: string;
}

export interface BacklogEntry {
  id: string;
  checkpointId: number;
  partIndex: number;
  scriptId: string;
  rowIndex: number;
  speakerJa: string;
  speakerPrimary: string;
  htmlPrimary: string;
  htmlSecondary?: string | null;
  plainTextJa: string;
  voiceId?: string | null;
  voiceUrl?: string | null;
  isAiTranslated?: boolean;
}

export interface FocusedItemPopupState {
  visible: boolean;
  focused: boolean;
  itemId: string;
  imageUrl?: string | null;
}

export interface RuntimeHudState {
  episodeUid: string;
  isReady: boolean;
  isLoadingPart: boolean;
  isEnded: boolean;
  isPaused: boolean;
  /** Active part index in multi-part episode (0-based) */
  partIndex: number;
  totalParts: number;
  partScriptIds: string[];
  /** Current 0-based command row index inside current part */
  rowIndex: number;
  totalRowsInPart: number;
  /** Checkpoint history cursor for fast Prev/Next navigation */
  checkpointCount: number;
  currentCheckpointIndex: number;
  canStepBack: boolean;
  /** Playback mode flags */
  isAutoMode: boolean;
  isSkipMode: boolean;
  isUiHidden: boolean;
  autoSpeedMultiplier: number; // default 1.0
  /** Active dialogue window */
  dialogue: DialogueHudState;
  /** Active 3D/screen pixel dialogue balloons (dotmessage / asyncdotmessage) */
  balloons: DotBalloonRenderItem[];
  /** Active select/selectwait branching choices (blocks advance until selectChoice called) */
  choices: SelectChoice[];
  /** Active item popup (item + focuson/focusout) */
  itemPopup: FocusedItemPopupState;
  /** Chapter/episode title card banner if triggered by `title` command */
  sceneTitle?: string | null;
  /** Active BGM identifier */
  activeBgm?: string | null;
  /** Live2D GPU mosaic toggle state */
  live2dMosaicEnabled: boolean;
  /** Conversation backlog entries accumulated up to current checkpoint */
  backlog: BacklogEntry[];
}

export type HudStateListener = (state: RuntimeHudState) => void;

export interface AdvRuntimeController {
  /** Mount the 16:9 StageCompositor canvases into a container HTMLElement */
  mount(stageContainer: HTMLElement): void;
  /** Unmount and release all WebGL (Three.js + Pixi v6/Live2D), DOM, and WebAudio resources */
  dispose(): void;
  /** Load an episode's compiled parts and asset manifest, optionally jumping directly to startPartIndex */
  loadEpisode(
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
  ): Promise<void>;
  /** Click / Space / Enter advance: finishes typewriter if typing, otherwise advances to next wait/message */
  next(): Promise<void>;
  /** <16ms immutable snapshot diff step back to previous dialogue checkpoint */
  prev(): Promise<void>;
  /** Jump directly to a specific part in multi-part episodes (e.g. R18 Part 2 Live2D H) */
  jumpToPart(partIndex: number): Promise<void>;
  /** <16ms jump to any historical backlog checkpoint */
  jumpToCheckpoint(checkpointId: number): Promise<void>;
  /** Pick a branching choice during `selectwait` */
  selectChoice(label: string): Promise<void>;
  /** Toggle Auto-advance playback */
  setAutoMode(enabled: boolean): void;
  /** Adjust Auto-advance speed multiplier (e.g. 0.5x .. 2.5x) */
  setAutoSpeed(multiplier: number): void;
  /** Toggle 10.0x FastPlay / Skip mode (auto-stops on `selectwait` or episode end) */
  setSkipMode(enabled: boolean): void;
  /** Toggle pure stage appreciation mode (hides HUD) */
  setUiHidden(hidden: boolean): void;
  /** Toggle GPU pixelate mosaic filter on Live2D layer */
  setLive2dMosaic(enabled: boolean): void;
  /** Replay a single voice clip from Backlog without interrupting BGM */
  replayVoice(voiceUrl: string): Promise<void>;
  /** Update 4-channel WebAudio mixer settings (persisted to localStorage) */
  setAudioSettings(settings: Partial<AudioSettings>): void;
  getAudioSettings(): AudioSettings;
  /** Update display language / bilingual / Ruby / AI fallback settings dynamically */
  setI18nSettings(settings: Partial<I18nDisplaySettings>): void;
  getI18nSettings(): I18nDisplaySettings;
  /** Inject fresh translations (e.g. after on-demand LLM translation returns) */
  applyScriptTranslations(scriptId: string, payload: ScriptTranslationPayload): void;
  /** Composite all active WebGL & 2D stage layers into a lossless PNG Blob */
  captureScreenshot(): Promise<Blob>;
  /** Read current immutable HUD snapshot */
  getState(): RuntimeHudState;
  /** Subscribe to HUD state updates (returns unsubscribe callback) */
  subscribe(listener: HudStateListener): () => void;
}
