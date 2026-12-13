import type {
  ApplyUpdateRequest,
  ApplyUpdateResponse,
  AppSettings,
  AppUpdateCheckResponse,
  CharacterDetail,
  CharacterSummary,
  DownloadJobInfo,
  EpisodeDetail,
  EpisodePrepareResponse,
  EpisodeSummary,
  EventSubType,
  LibraryOverview,
  LoreEntry,
  ResourceStatusResponse,
  ResourceUpdateCheckResponse,
  ScriptTranslationPayload,
  SearchResultItem,
  StorySection,
  SyncLibraryResponse,
  TranslationSourceId,
  TranslationSourceStats,
  UpdaterProgressState,
  UserEpisodeState,
} from '../types/contracts';

export interface BootstrapResponse {
  overview: LibraryOverview;
  settings: AppSettings;
  active_jobs: DownloadJobInfo[];
}

export interface PaginatedList<T> {
  items: T[];
  total: number;
}

export interface EpisodesQuery {
  section?: StorySection | string;
  collection_id?: string;
  sub_type?: EventSubType | string;
  character_id?: number;
  is_r18?: boolean;
  sfw_mode?: boolean;
  hide_ntr?: boolean;
  only_translated?: boolean;
  only_cached?: boolean;
  only_favorites?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface CharactersQuery {
  union_id?: number | null;
  element_id?: number | null;
  rarity?: number | null;
  has_r18?: boolean;
  has_skin_story?: boolean;
  only_translated?: boolean;
  q?: string;
}

export interface CreateJobPayload {
  kind: 'ui_pack' | 'import_local_cache' | 'batch_download' | 'sync_meta' | string;
  section?: string;
  collection_id?: string;
  character_id?: number;
  episode_uids?: string[];
  title?: string;
}

export interface PickClientDirResponse {
  cancelled: boolean;
  path?: string;
  settings: AppSettings;
}

export interface SyncTranslationsResponse {
  ok: boolean;
  stats: TranslationSourceStats;
  settings: AppSettings;
}

function normalizeNativeLang(raw: unknown): string | undefined {
  if (!raw) return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  if (s.toLowerCase() === 'zh_hans' || s.toLowerCase() === 'zh-hans') return 'zh-Hans';
  if (s.toLowerCase() === 'zh_hant' || s.toLowerCase() === 'zh-hant') return 'zh-Hant';
  return s;
}

function normalizeDownloadConcurrency(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 8;
  return Math.max(1, Math.min(64, Math.round(n)));
}

function normalizeTranslationSourceId(raw: unknown): TranslationSourceId {
  const s = String(raw ?? 'ztztfdsf').trim().toLowerCase();
  if (s === 's88037zz' || s === 'custom' || s === 'ztztfdsf') {
    return s;
  }
  return 'ztztfdsf';
}

export function normalizeTranslationStats(
  raw: Record<string, unknown> | TranslationSourceStats | null | undefined
): TranslationSourceStats | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const syncedAtRaw = r.syncedAt ?? r.synced_at;
  return {
    source: String(r.source ?? 'ztztfdsf'),
    repoUrl: String(r.repoUrl ?? r.repo_url ?? ''),
    nativeLang: normalizeNativeLang(r.nativeLang ?? r.native_lang),
    novelCount: Number(r.novelCount ?? r.novel_count ?? 0) || 0,
    staticTableCount: Number(r.staticTableCount ?? r.static_table_count ?? 0) || 0,
    namesCount: Number(r.namesCount ?? r.names_count ?? 0) || 0,
    syncedAt: syncedAtRaw ? String(syncedAtRaw) : null,
  };
}

/**
 * Normalizes backend AppSettings payload (supports both camelCase contracts and
 * snake_case dataclass fields from backend/config.py).
 */
export function normalizeAppSettings(raw: Record<string, unknown> | AppSettings | null | undefined): AppSettings {
  const r = (raw ?? {}) as Record<string, unknown>;
  const clientStatus = (r.client_status as Record<string, unknown> | undefined) ?? {};
  const translationStats = normalizeTranslationStats(
    (r.translationStats ?? r.translation_stats) as Record<string, unknown> | undefined
  );
  const platformRaw = r.platform;
  return {
    profile: String(r.profile ?? 'windows-dmm-r18'),
    useLocalClient: Boolean(r.useLocalClient ?? r.use_local_client ?? true),
    localClientDir: String(r.localClientDir ?? r.client_dir ?? clientStatus.client_dir ?? ''),
    localClientDetected: Boolean(
      r.localClientDetected ??
        r.local_client_detected ??
        r.caches_exists ??
        clientStatus.caches_exists ??
        r.client_exists ??
        clientStatus.client_exists ??
        false
    ),
    localClientCachedBundles: Number(
      r.localClientCachedBundles ??
        r.local_client_cached_bundles ??
        r.cached_bundle_group_count ??
        clientStatus.cached_bundle_group_count ??
        0
    ),
    sfwMode: Boolean(r.sfwMode ?? r.sfw_mode ?? false),
    hideNtr: Boolean(r.hideNtr ?? r.hide_ntr ?? false),
    translationSource: normalizeTranslationSourceId(r.translationSource ?? r.translation_source),
    translationRepoUrl: String(r.translationRepoUrl ?? r.translation_repo_url ?? ''),
    translationStats,
    platform: platformRaw !== undefined && platformRaw !== null ? String(platformRaw) : undefined,
    downloadConcurrency: normalizeDownloadConcurrency(
      r.downloadConcurrency ?? r.download_concurrency ?? 8
    ),
    llmApiBase: String(r.llmApiBase ?? r.llm_api_base ?? ''),
    llmApiKey: String(r.llmApiKey ?? r.llm_api_key ?? ''),
    llmModel: String(r.llmModel ?? r.llm_model ?? 'gpt-4o-mini'),
  };
}

function serializeSettingsPatch(patch: Partial<AppSettings>): Record<string, unknown> {
  const body: Record<string, unknown> = { ...patch };
  delete body.translationStats;
  delete body.platform;
  delete body.localClientDetected;
  delete body.localClientCachedBundles;
  if (patch.useLocalClient !== undefined) body.use_local_client = patch.useLocalClient;
  if (patch.localClientDir !== undefined) body.client_dir = patch.localClientDir;
  if (patch.sfwMode !== undefined) body.sfw_mode = patch.sfwMode;
  if (patch.hideNtr !== undefined) body.hide_ntr = patch.hideNtr;
  if (patch.translationSource !== undefined) body.translation_source = patch.translationSource;
  if (patch.translationRepoUrl !== undefined) body.translation_repo_url = patch.translationRepoUrl;
  if (patch.downloadConcurrency !== undefined) {
    const clamped = normalizeDownloadConcurrency(patch.downloadConcurrency);
    body.downloadConcurrency = clamped;
    body.download_concurrency = clamped;
  }
  if (patch.llmApiBase !== undefined) body.llm_api_base = patch.llmApiBase;
  if (patch.llmApiKey !== undefined) body.llm_api_key = patch.llmApiKey;
  if (patch.llmModel !== undefined) body.llm_model = patch.llmModel;
  return body;
}

function buildQuery(params: Record<string, unknown>): string {
  const sp = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val === undefined || val === null || val === '') continue;
    sp.set(key, String(val));
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const errJson = (await res.json()) as { detail?: string; error?: string; message?: string };
      detail = errJson.detail || errJson.error || errJson.message || detail;
    } catch {
      // keep HTTP status fallback
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

export const apiClient = {
  async healthz(): Promise<{ ok: boolean; version?: string }> {
    return requestJson('/healthz');
  },

  async getBootstrap(): Promise<BootstrapResponse> {
    const raw = await requestJson<{
      overview: LibraryOverview;
      settings: Record<string, unknown>;
      active_jobs?: DownloadJobInfo[];
    }>('/api/bootstrap');
    return {
      overview: raw.overview,
      settings: normalizeAppSettings(raw.settings),
      active_jobs: raw.active_jobs ?? [],
    };
  },

  async syncLibrary(opts?: {
    sync_translations?: boolean;
    force_online?: boolean;
    force_meta_refresh?: boolean;
  }): Promise<SyncLibraryResponse> {
    return requestJson('/api/sync', {
      method: 'POST',
      body: JSON.stringify(opts ?? { sync_translations: true, force_meta_refresh: true }),
    });
  },

  async getResourcesStatus(): Promise<ResourceStatusResponse> {
    return requestJson('/api/resources/status');
  },

  async checkResourceUpdate(): Promise<ResourceUpdateCheckResponse> {
    return requestJson('/api/resources/check-update', {
      method: 'POST',
    });
  },

  async checkAppUpdate(includePrerelease = true): Promise<AppUpdateCheckResponse> {
    const qs = `?include_prerelease=${includePrerelease ? 'true' : 'false'}`;
    return requestJson(`/api/updater/check${qs}`);
  },

  async applyAppUpdate(req: ApplyUpdateRequest): Promise<ApplyUpdateResponse> {
    return requestJson('/api/updater/apply', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  },

  async getUpdaterStatus(): Promise<UpdaterProgressState> {
    return requestJson('/api/updater/status');
  },

  async openUpdaterFolder(filePath?: string | null): Promise<{ ok: boolean; path?: string }> {
    return requestJson('/api/updater/open-folder', {
      method: 'POST',
      body: JSON.stringify(filePath ? { filePath } : {}),
    });
  },

  async getOverview(): Promise<LibraryOverview> {
    return requestJson('/api/library/overview');
  },

  async listEpisodes(query: EpisodesQuery = {}): Promise<PaginatedList<EpisodeSummary>> {
    const res = await requestJson<PaginatedList<EpisodeSummary> | EpisodeSummary[]>(
      `/api/library/episodes${buildQuery(query as Record<string, unknown>)}`
    );
    if (Array.isArray(res)) {
      return { items: res, total: res.length };
    }
    return { items: res.items ?? [], total: res.total ?? (res.items?.length ?? 0) };
  },

  async getEpisodeDetail(episodeUid: string): Promise<EpisodeDetail> {
    return requestJson(`/api/library/episodes/${encodeURIComponent(episodeUid)}`);
  },

  async listCharacters(query: CharactersQuery = {}): Promise<PaginatedList<CharacterSummary>> {
    const res = await requestJson<PaginatedList<CharacterSummary> | CharacterSummary[]>(
      `/api/library/characters${buildQuery(query as Record<string, unknown>)}`
    );
    if (Array.isArray(res)) {
      return { items: res, total: res.length };
    }
    return { items: res.items ?? [], total: res.total ?? (res.items?.length ?? 0) };
  },

  async getCharacterDetail(characterId: number): Promise<CharacterDetail> {
    return requestJson(`/api/library/characters/${encodeURIComponent(String(characterId))}`);
  },

  async listLore(query: { category?: string; q?: string } = {}): Promise<PaginatedList<LoreEntry>> {
    const res = await requestJson<PaginatedList<LoreEntry> | LoreEntry[]>(
      `/api/library/lore${buildQuery(query)}`
    );
    if (Array.isArray(res)) {
      return { items: res, total: res.length };
    }
    return { items: res.items ?? [], total: res.total ?? (res.items?.length ?? 0) };
  },

  async searchLibrary(query: {
    q: string;
    sfw_mode?: boolean;
    hide_ntr?: boolean;
    limit?: number;
  }): Promise<PaginatedList<SearchResultItem>> {
    const res = await requestJson<PaginatedList<SearchResultItem> | SearchResultItem[]>(
      `/api/library/search${buildQuery(query)}`
    );
    if (Array.isArray(res)) {
      return { items: res, total: res.length };
    }
    return { items: res.items ?? [], total: res.total ?? (res.items?.length ?? 0) };
  },

  async saveUserEpisodeState(state: UserEpisodeState): Promise<UserEpisodeState> {
    return requestJson('/api/library/user-state', {
      method: 'POST',
      body: JSON.stringify(state),
    });
  },

  async prepareEpisode(
    episodeUid: string,
    opts?: { wait?: boolean; force?: boolean }
  ): Promise<EpisodePrepareResponse> {
    const qs = opts?.wait ? '?wait=true' : '';
    return requestJson(`/api/episodes/${encodeURIComponent(episodeUid)}/prepare${qs}`, {
      method: 'POST',
      body: JSON.stringify({ force: Boolean(opts?.force) }),
    });
  },

  async getScriptTranslations(scriptId: string): Promise<ScriptTranslationPayload> {
    return requestJson(`/api/i18n/script/${encodeURIComponent(scriptId)}`);
  },

  async requestLlmTranslation(scriptId: string): Promise<ScriptTranslationPayload> {
    return requestJson('/api/i18n/llm-translate', {
      method: 'POST',
      body: JSON.stringify({ script_id: scriptId }),
    });
  },

  async syncTranslations(body?: {
    source?: TranslationSourceId;
    repoUrl?: string;
  }): Promise<SyncTranslationsResponse> {
    const payload: Record<string, unknown> = {};
    if (body?.source !== undefined) payload.source = body.source;
    if (body?.repoUrl !== undefined) {
      payload.repoUrl = body.repoUrl;
      payload.repo_url = body.repoUrl;
    }
    const raw = await requestJson<{
      ok?: boolean;
      stats?: Record<string, unknown>;
      settings?: Record<string, unknown>;
    }>('/api/i18n/sync-translations', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const stats = normalizeTranslationStats(raw.stats) ?? {
      source: body?.source ?? 'ztztfdsf',
      repoUrl: body?.repoUrl ?? '',
      novelCount: 0,
      staticTableCount: 0,
      namesCount: 0,
      syncedAt: null,
    };
    const settings = normalizeAppSettings(raw.settings);
    if (!settings.translationStats) {
      settings.translationStats = stats;
    }
    return {
      ok: raw.ok !== false,
      stats,
      settings,
    };
  },

  async listJobs(): Promise<DownloadJobInfo[]> {
    const res = await requestJson<{ items?: DownloadJobInfo[] } | DownloadJobInfo[]>('/api/jobs');
    return Array.isArray(res) ? res : (res.items ?? []);
  },

  async createJob(payload: CreateJobPayload): Promise<DownloadJobInfo> {
    return requestJson('/api/jobs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async cancelJob(jobId: string): Promise<DownloadJobInfo> {
    return requestJson(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
    });
  },

  async getSettings(): Promise<AppSettings> {
    const raw = await requestJson<Record<string, unknown>>('/api/settings');
    return normalizeAppSettings(raw);
  },

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    const raw = await requestJson<Record<string, unknown>>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(serializeSettingsPatch(patch)),
    });
    return normalizeAppSettings(raw);
  },

  async pickClientDir(): Promise<PickClientDirResponse> {
    const raw = await requestJson<{
      cancelled: boolean;
      path?: string;
      settings: Record<string, unknown>;
    }>('/api/settings/pick-client-dir', {
      method: 'POST',
    });
    return {
      cancelled: Boolean(raw.cancelled),
      path: raw.path,
      settings: normalizeAppSettings(raw.settings),
    };
  },
};
