import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { Image, Loader2, RefreshCw, Sparkles } from 'lucide-preact';
import { apiClient } from './api/client';
import { sseEvents } from './api/events';
import {
  loadPersistedAudioSettings,
  loadPersistedI18nSettings,
  pickEpisodeTitle,
  savePersistedAudioSettings,
  savePersistedI18nSettings,
} from './api/i18n';
import type {
  AppSettings,
  AppUpdateCheckResponse,
  AudioSettings,
  CompiledScriptPayload,
  DisplayLanguage,
  DownloadJobInfo,
  EpisodeAssetManifest,
  EpisodeDetail,
  EpisodeSummary,
  I18nDisplaySettings,
  LibraryOverview,
  UpdaterProgressState,
} from './types/contracts';
import { CharactersView } from './ui/hub/CharactersView';
import { EventsView } from './ui/hub/EventsView';
import { GlobalSearchView } from './ui/hub/GlobalSearchView';
import { HubTopBar, type HubTabKey } from './ui/hub/HubTopBar';
import { LoreDictionaryView } from './ui/hub/LoreDictionaryView';
import { MainStoryView } from './ui/hub/MainStoryView';
import { MemoryGalleryView } from './ui/hub/MemoryGalleryView';
import { AdvPlayerStage } from './ui/hud/AdvPlayerStage';
import { AppUpdateModal } from './ui/modals/AppUpdateModal';
import { DownloadManagerModal } from './ui/modals/DownloadManagerModal';
import { EpisodePrepareOverlay } from './ui/modals/EpisodePrepareOverlay';
import { SettingsModal } from './ui/modals/SettingsModal';

const UPDATER_PRERELEASE_KEY = 'dotabyss_updater_include_prerelease';
const UPDATER_SKIPPED_TAG_KEY = 'dotabyss_updater_skipped_tag';

function loadIncludePrerelease(): boolean {
  try {
    const raw = window.localStorage.getItem(UPDATER_PRERELEASE_KEY);
    if (raw === 'false') return false;
  } catch {
    // ignore storage failures
  }
  return true;
}

function loadSkippedUpdateTag(): string {
  try {
    return window.localStorage.getItem(UPDATER_SKIPPED_TAG_KEY) || '';
  } catch {
    return '';
  }
}

interface ActivePlaybackSession {
  episode: EpisodeDetail;
  parts: CompiledScriptPayload[];
  manifest: EpisodeAssetManifest;
  startPartIndex: number;
}

interface PrepareSessionState {
  episode: EpisodeSummary;
  startPartIndex: number;
  jobId: string | null;
  error: string | null;
}

const DEFAULT_APP_SETTINGS: AppSettings = {
  profile: 'windows-dmm-r18',
  useLocalClient: true,
  localClientDir: '',
  localClientDetected: false,
  localClientCachedBundles: 0,
  sfwMode: false,
  hideNtr: false,
  translationSource: 'ztztfdsf',
  translationRepoUrl: '',
};

export function App() {
  const [activeTab, setActiveTab] = useState<HubTabKey>('main');
  const [overview, setOverview] = useState<LibraryOverview | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [i18nSettings, setI18nSettings] = useState<I18nDisplaySettings>(() =>
    loadPersistedI18nSettings()
  );
  const [audioSettings, setAudioSettings] = useState<AudioSettings>(() =>
    loadPersistedAudioSettings()
  );
  const [jobs, setJobs] = useState<DownloadJobInfo[]>([]);
  const [booting, setBooting] = useState(true);
  const [syncingMeta, setSyncingMeta] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const [jobsModalOpen, setJobsModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);

  const [includePrerelease, setIncludePrerelease] = useState<boolean>(() =>
    loadIncludePrerelease()
  );
  const [skippedUpdateTag, setSkippedUpdateTag] = useState<string>(() =>
    loadSkippedUpdateTag()
  );
  const [updateCheck, setUpdateCheck] = useState<AppUpdateCheckResponse | null>(null);
  const [checkingAppUpdate, setCheckingAppUpdate] = useState(false);
  const [updaterProgress, setUpdaterProgress] = useState<UpdaterProgressState | null>(null);
  const includePrereleaseRef = useRef(includePrerelease);
  includePrereleaseRef.current = includePrerelease;
  const platformRef = useRef(settings.platform);
  platformRef.current = settings.platform;

  const [prepareSession, setPrepareSession] = useState<PrepareSessionState | null>(null);
  const [playback, setPlayback] = useState<ActivePlaybackSession | null>(null);
  const prepareRef = useRef<PrepareSessionState | null>(null);
  prepareRef.current = prepareSession;

  const refreshBootstrap = useCallback(async () => {
    try {
      const data = await apiClient.getBootstrap();
      setOverview(data.overview);
      setSettings(data.settings);
      if (data.active_jobs?.length) {
        setJobs(data.active_jobs);
      } else {
        const allJobs = await apiClient.listJobs().catch(() => []);
        setJobs(allJobs);
      }
    } catch (err) {
      console.error('[App] bootstrap failed:', err);
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    void refreshBootstrap();
  }, [refreshBootstrap]);

  const runAppUpdateCheck = useCallback(
    async (opts?: { includePrereleaseOverride?: boolean; openModalIfFound?: boolean; silent?: boolean }) => {
      const usePrerelease = opts?.includePrereleaseOverride ?? includePrereleaseRef.current;
      if (!opts?.silent) setCheckingAppUpdate(true);
      try {
        const res = await apiClient.checkAppUpdate(usePrerelease);
        setUpdateCheck(res);
        if (opts?.openModalIfFound && res.hasUpdate) {
          setUpdateModalOpen(true);
        }
        return res;
      } catch (err) {
        if (!opts?.silent) {
          setUpdateCheck((prev) => ({
            current: prev?.current ?? {
              appVersion: '2.0.0',
              installMode: 'dev',
              platform: platformRef.current || 'unknown',
            },
            hasUpdate: false,
            canAutoApply: false,
            latest: null,
            checkedAt: new Date().toISOString(),
            error: err instanceof Error ? err.message : String(err),
          }));
        }
        return null;
      } finally {
        if (!opts?.silent) setCheckingAppUpdate(false);
      }
    },
    []
  );

  // Silent update check 3 seconds after launch
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void runAppUpdateCheck({ silent: true });
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [runAppUpdateCheck]);

  const handleToggleIncludePrerelease = useCallback((next: boolean) => {
    setIncludePrerelease(next);
    try {
      window.localStorage.setItem(UPDATER_PRERELEASE_KEY, next ? 'true' : 'false');
    } catch {
      // ignore storage error
    }
  }, []);

  const handleSkipUpdateVersion = useCallback((tag: string) => {
    setSkippedUpdateTag(tag);
    try {
      window.localStorage.setItem(UPDATER_SKIPPED_TAG_KEY, tag);
    } catch {
      // ignore storage error
    }
  }, []);

  const handleStartApplyUpdate = useCallback(async () => {
    const latest = updateCheck?.latest;
    if (!latest?.downloadUrl || !latest?.assetName) return;
    setUpdaterProgress({
      stage: 'downloading',
      progress: 0,
      bytesDownloaded: 0,
      totalBytes: latest.assetSize ?? 0,
      speedBps: 0,
      message: `正在连接下载 ${latest.assetName}…`,
      filePath: null,
    });
    try {
      await apiClient.applyAppUpdate({
        tag: latest.tag,
        assetName: latest.assetName,
        downloadUrl: latest.downloadUrl,
        sha256Url: latest.sha256Url,
      });
    } catch (err) {
      setUpdaterProgress({
        stage: 'error',
        progress: 0,
        bytesDownloaded: 0,
        totalBytes: latest.assetSize ?? 0,
        speedBps: 0,
        message: err instanceof Error ? err.message : String(err),
        filePath: null,
      });
    }
  }, [updateCheck]);

  const openAppUpdateModalWithStatus = useCallback(() => {
    setSettingsModalOpen(false);
    void apiClient
      .getUpdaterStatus()
      .then((st) => {
        if (st && st.stage && st.stage !== 'idle') setUpdaterProgress(st);
      })
      .catch(() => {});
    setUpdateModalOpen(true);
  }, []);

  const handleOpenUpdaterFolder = useCallback((filePath?: string | null) => {
    void apiClient.openUpdaterFolder(filePath).catch((err) => {
      console.error('[App] openUpdaterFolder failed:', err);
    });
  }, []);

  // If SFW mode is turned on while on R18 gallery tab, return to Main Story
  useEffect(() => {
    if (settings.sfwMode && activeTab === 'gallery') {
      setActiveTab('main');
    }
  }, [settings.sfwMode, activeTab]);

  const finalizePreparedEpisode = useCallback(
    async (target: EpisodeSummary, startPartIndex: number) => {
      try {
        const res = await apiClient.prepareEpisode(target.episode_uid, { wait: true });
        if (prepareRef.current?.episode.episode_uid !== target.episode_uid) {
          return;
        }
        if (res.ready && res.parts && res.manifest) {
          const detail: EpisodeDetail =
            res.episode ?? (await apiClient.getEpisodeDetail(target.episode_uid));
          setPrepareSession(null);
          setPlayback({
            episode: detail,
            parts: res.parts,
            manifest: res.manifest,
            startPartIndex,
          });
          setRefreshTick((n) => n + 1);
          void apiClient.getOverview().then(setOverview).catch(() => {});
        }
      } catch (err) {
        if (prepareRef.current?.episode.episode_uid === target.episode_uid) {
          setPrepareSession((prev) =>
            prev
              ? {
                  ...prev,
                  error: err instanceof Error ? err.message : String(err),
                }
              : null
          );
        }
      }
    },
    []
  );

  // Subscribe to SSE real-time events
  useEffect(() => {
    sseEvents.start();
    const unsub = sseEvents.subscribe((ev) => {
      if (ev.job) {
        setJobs((prev) => {
          const idx = prev.findIndex((j) => j.job_id === ev.job!.job_id);
          if (idx === -1) return [ev.job!, ...prev];
          const copy = [...prev];
          copy[idx] = ev.job!;
          return copy;
        });
      }

      if (ev.type === 'updater_progress') {
        setUpdaterProgress({
          stage: ev.stage ?? 'downloading',
          progress: Number(ev.progress ?? 0),
          bytesDownloaded: Number(ev.bytesDownloaded ?? 0),
          totalBytes: Number(ev.totalBytes ?? 0),
          speedBps: Number(ev.speedBps ?? 0),
          message: ev.message ?? '',
          filePath: ev.filePath ?? null,
        });
        return;
      }

      if (ev.type === 'meta_synced' || ev.type === 'ui_pack_ready') {
        void apiClient.getOverview().then(setOverview).catch(() => {});
        if (ev.type === 'meta_synced') {
          void apiClient.getSettings().then(setSettings).catch(() => {});
        }
        setRefreshTick((n) => n + 1);
      }

      if (ev.type === 'episode_ready' && !prepareRef.current) {
        void apiClient.getOverview().then(setOverview).catch(() => {});
        setRefreshTick((n) => n + 1);
      }

      const activePrep = prepareRef.current;
      if (activePrep) {
        const matchesEpisode =
          ev.episode_uid === activePrep.episode.episode_uid ||
          (ev.job && activePrep.jobId && ev.job.job_id === activePrep.jobId);

        if (
          matchesEpisode &&
          (ev.type === 'episode_ready' ||
            (ev.type === 'job_completed' && ev.job?.status === 'completed'))
        ) {
          void finalizePreparedEpisode(activePrep.episode, activePrep.startPartIndex);
        } else if (matchesEpisode && ev.type === 'job_failed') {
          setPrepareSession((prev) =>
            prev ? { ...prev, error: ev.job?.error || ev.message || '资源提取失败' } : null
          );
        }
      } else if (ev.type === 'job_completed') {
        void apiClient.getOverview().then(setOverview).catch(() => {});
        setRefreshTick((n) => n + 1);
      }
    });

    return () => {
      unsub();
    };
  }, [finalizePreparedEpisode]);

  const handlePlayEpisode = useCallback(
    async (episode: EpisodeSummary, startPartIndex = 0) => {
      setPrepareSession({
        episode,
        startPartIndex,
        jobId: null,
        error: null,
      });

      try {
        const res = await apiClient.prepareEpisode(episode.episode_uid, { wait: false });
        if (prepareRef.current?.episode.episode_uid !== episode.episode_uid) {
          return;
        }

        if (res.ready && res.parts && res.manifest) {
          const detail: EpisodeDetail =
            res.episode ?? (await apiClient.getEpisodeDetail(episode.episode_uid));
          setPrepareSession(null);
          setPlayback({
            episode: detail,
            parts: res.parts,
            manifest: res.manifest,
            startPartIndex,
          });
          return;
        }

        if (res.job_id) {
          setPrepareSession((prev) => (prev ? { ...prev, jobId: res.job_id! } : null));
          // Also wait cleanly in parallel so completion never stalls even if SSE reconnects
          void finalizePreparedEpisode(episode, startPartIndex);
        } else {
          void finalizePreparedEpisode(episode, startPartIndex);
        }
      } catch (err) {
        setPrepareSession((prev) =>
          prev
            ? {
                ...prev,
                error: err instanceof Error ? err.message : String(err),
              }
            : null
        );
      }
    },
    [finalizePreparedEpisode]
  );

  const handleUpdateI18n = useCallback((patch: Partial<I18nDisplaySettings>) => {
    setI18nSettings((prev) => {
      const next = { ...prev, ...patch };
      savePersistedI18nSettings(next);
      return next;
    });
  }, []);

  const handleUpdateAudio = useCallback((patch: Partial<AudioSettings>) => {
    setAudioSettings((prev) => {
      const next = { ...prev, ...patch };
      savePersistedAudioSettings(next);
      return next;
    });
  }, []);

  const handleToggleSfw = useCallback(async () => {
    const nextSfw = !settings.sfwMode;
    setSettings((prev) => ({ ...prev, sfwMode: nextSfw }));
    try {
      const saved = await apiClient.updateSettings({ sfwMode: nextSfw });
      setSettings(saved);
    } catch (err) {
      console.error('[App] toggle SFW failed:', err);
    }
  }, [settings.sfwMode]);

  const handleToggleHideNtr = useCallback(async (nextHide: boolean) => {
    setSettings((prev) => ({ ...prev, hideNtr: nextHide }));
    try {
      const saved = await apiClient.updateSettings({ hideNtr: nextHide });
      setSettings(saved);
    } catch (err) {
      console.error('[App] toggle hideNtr failed:', err);
    }
  }, []);

  const handleToggleFavorite = useCallback(async (episode: EpisodeSummary) => {
    const nextFav = !episode.is_favorite;
    try {
      await apiClient.saveUserEpisodeState({
        episode_uid: episode.episode_uid,
        is_favorite: nextFav,
      });
      setRefreshTick((n) => n + 1);
      setPlayback((prev) =>
        prev && prev.episode.episode_uid === episode.episode_uid
          ? { ...prev, episode: { ...prev.episode, is_favorite: nextFav } }
          : prev
      );
    } catch (err) {
      console.error('[App] toggle favorite failed:', err);
    }
  }, []);

  const handleSyncMetaNow = async () => {
    setSyncingMeta(true);
    try {
      const res = await apiClient.syncLibrary({ sync_translations: true });
      setOverview(res.overview);
      void apiClient.getSettings().then(setSettings).catch(() => {});
      if (res.job) {
        setJobs((prev) => [res.job!, ...prev.filter((j) => j.job_id !== res.job!.job_id)]);
      }
      setRefreshTick((n) => n + 1);
    } catch (err) {
      console.error('[App] syncLibrary failed:', err);
    } finally {
      setSyncingMeta(false);
    }
  };

  const handleQueueUiPack = async () => {
    try {
      const job = await apiClient.createJob({ kind: 'ui_pack' });
      setJobs((prev) => [job, ...prev.filter((j) => j.job_id !== job.job_id)]);
      setJobsModalOpen(true);
    } catch (err) {
      console.error('[App] queue ui_pack failed:', err);
    }
  };

  const handleQueueCollectionDownload = async (collectionId: string) => {
    try {
      const job = await apiClient.createJob({
        kind: 'batch_download',
        collection_id: collectionId,
      });
      setJobs((prev) => [job, ...prev.filter((j) => j.job_id !== job.job_id)]);
      setJobsModalOpen(true);
    } catch (err) {
      console.error('[App] queue collection download failed:', err);
    }
  };

  const handleQueueCharacterDownload = async (characterId: number) => {
    try {
      const job = await apiClient.createJob({
        kind: 'batch_download',
        character_id: characterId,
      });
      setJobs((prev) => [job, ...prev.filter((j) => j.job_id !== job.job_id)]);
      setJobsModalOpen(true);
    } catch (err) {
      console.error('[App] queue character download failed:', err);
    }
  };

  const activePrepareJob = prepareSession?.jobId
    ? jobs.find((j) => j.job_id === prepareSession.jobId) ?? null
    : jobs.find(
        (j) =>
          j.kind === 'prepare_episode' &&
          j.episode_uid === prepareSession?.episode.episode_uid &&
          (j.status === 'running' || j.status === 'queued')
      ) ?? null;

  const hasUnignoredUpdate = Boolean(
    updateCheck?.hasUpdate &&
      updateCheck.latest &&
      updateCheck.latest.tag !== skippedUpdateTag
  );

  return (
    <div className="hub-shell">
      <HubTopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        language={i18nSettings.language}
        onChangeLanguage={(lang: DisplayLanguage) => handleUpdateI18n({ language: lang })}
        sfwMode={settings.sfwMode}
        onToggleSfw={() => {
          void handleToggleSfw();
        }}
        activeJobs={jobs}
        overview={overview}
        onOpenJobs={() => {
          void apiClient.listJobs().then(setJobs).catch(() => {});
          setJobsModalOpen(true);
        }}
        onOpenSettings={() => setSettingsModalOpen(true)}
        updateAvailable={hasUnignoredUpdate}
        latestUpdateTag={updateCheck?.latest?.tag ?? null}
        onOpenUpdater={openAppUpdateModalWithStatus}
      />

      {/* Non-Blocking Quick Setup / UI Pack Callout Banner */}
      {!booting && overview && !overview.meta_synced && (
        <div className="hub-callout-bar">
          <div className="hub-callout-info">
            <Sparkles size={16} color="var(--abyss-gold-bright)" />
            <span>
              欢迎使用深渊剧情图鉴！首次启动无需漫长等待全量下载，同步图鉴目录后即可立即浏览并按需 1~3 秒点播任意剧情。
            </span>
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              className="ab-btn ab-btn-sm"
              onClick={() => setSettingsModalOpen(true)}
            >
              配置游戏目录
            </button>
            <button
              type="button"
              className="ab-btn ab-btn-gold ab-btn-sm"
              disabled={syncingMeta}
              onClick={() => {
                void handleSyncMetaNow();
              }}
            >
              {syncingMeta ? <Loader2 size={13} className="ab-spin" /> : <RefreshCw size={13} />}
              <span>立即同步图鉴索引</span>
            </button>
          </div>
        </div>
      )}

      {!booting && overview && overview.meta_synced && !overview.ui_pack_ready && (
        <div className="hub-callout-bar">
          <div className="hub-callout-info">
            <Image size={16} color="var(--abyss-gold-bright)" />
            <span>
              图鉴索引已就绪（共 {overview.total_episodes} 话）！建议提取 ~50MB 图鉴视觉贴图包以显示章节封面、活动横幅与 91 名角色头像。
            </span>
          </div>
          <button
            type="button"
            className="ab-btn ab-btn-gold ab-btn-sm"
            onClick={() => {
              void handleQueueUiPack();
            }}
          >
            <Image size={13} />
            <span>一键提取图鉴封面与头像</span>
          </button>
        </div>
      )}

      <main className="hub-content">
        <div className="hub-container">
          {booting ? (
            <div className="hub-empty-box" style={{ marginTop: '48px' }}>
              <Loader2 size={32} className="ab-spin" color="var(--abyss-gold-bright)" />
              <span>正在连接深渊图鉴数据库…</span>
            </div>
          ) : (
            <>
              {activeTab === 'main' && (
                <MainStoryView
                  collections={overview?.collections ?? []}
                  language={i18nSettings.language}
                  sfwMode={settings.sfwMode}
                  onPlayEpisode={(ep, pIdx) => {
                    void handlePlayEpisode(ep, pIdx);
                  }}
                  onToggleFavorite={(ep) => {
                    void handleToggleFavorite(ep);
                  }}
                  onQueueCollectionDownload={(cid) => {
                    void handleQueueCollectionDownload(cid);
                  }}
                  refreshTick={refreshTick}
                />
              )}

              {activeTab === 'events' && (
                <EventsView
                  collections={overview?.collections ?? []}
                  language={i18nSettings.language}
                  sfwMode={settings.sfwMode}
                  onPlayEpisode={(ep, pIdx) => {
                    void handlePlayEpisode(ep, pIdx);
                  }}
                  onToggleFavorite={(ep) => {
                    void handleToggleFavorite(ep);
                  }}
                  onQueueCollectionDownload={(cid) => {
                    void handleQueueCollectionDownload(cid);
                  }}
                  refreshTick={refreshTick}
                />
              )}

              {activeTab === 'characters' && (
                <CharactersView
                  language={i18nSettings.language}
                  sfwMode={settings.sfwMode}
                  hideNtr={settings.hideNtr}
                  onPlayEpisode={(ep, pIdx) => {
                    void handlePlayEpisode(ep, pIdx);
                  }}
                  onToggleFavorite={(ep) => {
                    void handleToggleFavorite(ep);
                  }}
                  onQueueCharacterDownload={(charaId) => {
                    void handleQueueCharacterDownload(charaId);
                  }}
                  refreshTick={refreshTick}
                />
              )}

              {activeTab === 'gallery' && (
                <MemoryGalleryView
                  language={i18nSettings.language}
                  sfwMode={settings.sfwMode}
                  hideNtr={settings.hideNtr}
                  onToggleHideNtr={(next) => {
                    void handleToggleHideNtr(next);
                  }}
                  onDisableSfw={() => {
                    void handleToggleSfw();
                  }}
                  onPlayEpisode={(ep, pIdx) => {
                    void handlePlayEpisode(ep, pIdx);
                  }}
                  onToggleFavorite={(ep) => {
                    void handleToggleFavorite(ep);
                  }}
                  refreshTick={refreshTick}
                />
              )}

              {activeTab === 'lore' && (
                <LoreDictionaryView
                  language={i18nSettings.language}
                  bilingual={i18nSettings.bilingualMode === 'zh_with_ja_sub'}
                  refreshTick={refreshTick}
                />
              )}

              {activeTab === 'search' && (
                <GlobalSearchView
                  language={i18nSettings.language}
                  sfwMode={settings.sfwMode}
                  hideNtr={settings.hideNtr}
                  onPlayEpisode={(ep, pIdx) => {
                    void handlePlayEpisode(ep, pIdx);
                  }}
                />
              )}
            </>
          )}
        </div>
      </main>

      {/* P0 On-Demand Streaming Prepare Curtain */}
      <EpisodePrepareOverlay
        visible={prepareSession !== null}
        episodeTitle={
          prepareSession ? pickEpisodeTitle(prepareSession.episode, i18nSettings.language) : ''
        }
        job={activePrepareJob}
        error={prepareSession?.error ?? null}
        onCancel={() => {
          if (prepareSession?.jobId) {
            void apiClient.cancelJob(prepareSession.jobId).catch(() => {});
          }
          setPrepareSession(null);
        }}
        onRetry={() => {
          if (prepareSession) {
            void handlePlayEpisode(prepareSession.episode, prepareSession.startPartIndex);
          }
        }}
      />

      {/* Fullscreen 16:9 ADV Hybrid Stage Theater */}
      {playback && (
        <AdvPlayerStage
          episode={playback.episode}
          parts={playback.parts}
          manifest={playback.manifest}
          startPartIndex={playback.startPartIndex}
          audioSettings={audioSettings}
          i18nSettings={i18nSettings}
          isFavorite={Boolean(playback.episode.is_favorite)}
          onUpdateAudio={handleUpdateAudio}
          onUpdateI18n={handleUpdateI18n}
          onToggleFavorite={() => {
            void handleToggleFavorite(playback.episode);
          }}
          onExit={() => {
            setPlayback(null);
            setRefreshTick((n) => n + 1);
            void apiClient.getOverview().then(setOverview).catch(() => {});
          }}
        />
      )}

      {/* Download & Cache Manager Modal */}
      <DownloadManagerModal
        open={jobsModalOpen}
        jobs={jobs}
        overview={overview}
        settings={settings}
        refreshSignal={refreshTick}
        onClose={() => setJobsModalOpen(false)}
        onJobsChanged={() => {
          void apiClient.listJobs().then(setJobs).catch(() => {});
          void apiClient.getOverview().then(setOverview).catch(() => {});
          void apiClient.getSettings().then(setSettings).catch(() => {});
          setRefreshTick((n) => n + 1);
        }}
        onOpenSettings={() => setSettingsModalOpen(true)}
      />

      {/* System & Game Directory Settings Modal */}
      <SettingsModal
        open={settingsModalOpen}
        settings={settings}
        i18nSettings={i18nSettings}
        audioSettings={audioSettings}
        onClose={() => setSettingsModalOpen(false)}
        onSettingsUpdated={(next) => {
          setSettings(next);
          setRefreshTick((n) => n + 1);
          void apiClient.getOverview().then(setOverview).catch(() => {});
        }}
        onTranslationsSynced={() => {
          setRefreshTick((n) => n + 1);
          void apiClient.getOverview().then(setOverview).catch(() => {});
        }}
        onUpdateI18n={handleUpdateI18n}
        onUpdateAudio={handleUpdateAudio}
        updateCheck={updateCheck}
        checkingAppUpdate={checkingAppUpdate}
        includePrerelease={includePrerelease}
        onToggleIncludePrerelease={handleToggleIncludePrerelease}
        onCheckAppUpdate={() => {
          void runAppUpdateCheck({ openModalIfFound: false });
        }}
        onOpenAppUpdateModal={openAppUpdateModalWithStatus}
      />

      {/* Software Auto-Update Modal */}
      <AppUpdateModal
        open={updateModalOpen}
        checkResult={updateCheck}
        checking={checkingAppUpdate}
        progress={updaterProgress}
        onClose={() => setUpdateModalOpen(false)}
        onSkipVersion={handleSkipUpdateVersion}
        onRecheck={() => {
          void runAppUpdateCheck({ silent: false });
        }}
        onStartApply={() => {
          void handleStartApplyUpdate();
        }}
        onOpenFolder={handleOpenUpdaterFolder}
      />
    </div>
  );
}
