import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import {
  AlertTriangle,
  CheckCircle2,
  CloudDownload,
  Database,
  FolderSync,
  Image,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
  XCircle,
} from 'lucide-preact';
import { apiClient } from '../../api/client';
import type {
  AppSettings,
  DownloadJobInfo,
  LibraryOverview,
  ResourceStatusResponse,
  ResourceUpdateCheckResponse,
} from '../../types/contracts';
import { formatSyncedAt } from './SettingsModal';

export interface DownloadManagerModalProps {
  open: boolean;
  jobs: DownloadJobInfo[];
  overview: LibraryOverview | null;
  settings: AppSettings;
  refreshSignal?: number;
  onClose: () => void;
  onJobsChanged: () => void;
  onOpenSettings: () => void;
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
}

export function formatSpeedBps(bps?: number): string {
  if (!bps || bps <= 0) return '';
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  const kbps = bps / 1024;
  if (kbps < 1024) return `${kbps.toFixed(1)} KB/s`;
  return `${(kbps / 1024).toFixed(1)} MB/s`;
}

export function formatJobPhase(phase?: string): string {
  if (!phase) return '';
  const p = phase.toLowerCase();
  if (p === 'downloading') return '下载中';
  if (p === 'extracting') return '解包中';
  if (p === 'syncing') return '同步中';
  return phase;
}

export function DownloadManagerModal({
  open,
  jobs,
  overview,
  settings,
  refreshSignal = 0,
  onClose,
  onJobsChanged,
  onOpenSettings,
}: DownloadManagerModalProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const [resourceStatus, setResourceStatus] = useState<ResourceStatusResponse | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [resourceUpdateCheck, setResourceUpdateCheck] = useState<ResourceUpdateCheckResponse | null>(
    null
  );
  const [checkingResourceUpdate, setCheckingResourceUpdate] = useState(false);

  const completedJobsSignature = useMemo(
    () =>
      jobs
        .filter((j) => j.status === 'completed')
        .map((j) => `${j.job_id}:${j.completed_steps ?? 0}`)
        .join('|'),
    [jobs]
  );

  const fetchResourceStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const status = await apiClient.getResourcesStatus();
      setResourceStatus(status);
    } catch (err) {
      console.error('[DownloadManagerModal] getResourcesStatus failed:', err);
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingStatus(true);
    apiClient
      .getResourcesStatus()
      .then((status) => {
        if (!cancelled) setResourceStatus(status);
      })
      .catch((err) => {
        console.error('[DownloadManagerModal] getResourcesStatus failed:', err);
      })
      .finally(() => {
        if (!cancelled) setLoadingStatus(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, refreshSignal, completedJobsSignature, settings.sfwMode, settings.hideNtr]);

  if (!open) return null;

  const triggerJob = async (key: string, fn: () => Promise<unknown>) => {
    setBusyAction(key);
    setActionError(null);
    try {
      await fn();
      onJobsChanged();
      void fetchResourceStatus();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckResourceUpdate = async () => {
    setCheckingResourceUpdate(true);
    setActionError(null);
    setSyncNotice(null);
    try {
      const res = await apiClient.checkResourceUpdate();
      setResourceUpdateCheck(res);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingResourceUpdate(false);
    }
  };

  const handleSyncMasterData = async (actionKey: string) => {
    setBusyAction(actionKey);
    setActionError(null);
    setSyncNotice(null);
    try {
      const res = await apiClient.syncLibrary({
        sync_translations: true,
        force_meta_refresh: true,
      });
      const cliObj = res.cli as Record<string, unknown> | undefined;
      const cliError =
        res.cli_error ||
        (typeof cliObj?.error === 'string' && cliObj.error.trim() ? cliObj.error.trim() : null) ||
        (typeof cliObj?.returncode === 'number' && cliObj.returncode !== 0
          ? `DotAbyssClient 退出码 ${cliObj.returncode}`
          : null);
      const refreshFailed = res.meta_refreshed === false || Boolean(cliError);

      if (refreshFailed) {
        setActionError(
          `远端主数据刷新失败（已保留现有本地索引，未覆盖更新提示）：${cliError || '请检查网络连接或客户端工具后重试'}`
        );
        onJobsChanged();
        await fetchResourceStatus();
        return;
      }

      setResourceUpdateCheck((prev) =>
        prev
          ? {
              ...prev,
              hasUpdate: false,
              localAssetVersion: res.asset_version ?? prev.remoteAssetVersion ?? prev.localAssetVersion,
              localMasterVersion:
                res.master_version ?? prev.remoteMasterVersion ?? prev.localMasterVersion,
            }
          : null
      );
      const addedEp = Number(res.added_episodes ?? 0);
      const addedCh = Number(res.added_characters ?? 0);
      const verTag = res.asset_version ? `（Asset v${res.asset_version}）` : '';
      if (addedEp > 0 || addedCh > 0) {
        setSyncNotice(
          `主数据与汉化索引已更新${verTag}：新增 ${addedEp} 话剧情 / ${addedCh} 名角色 ✓`
        );
      } else {
        setSyncNotice(`主数据与汉化索引已同步至最新${verTag} ✓`);
      }
      onJobsChanged();
      await fetchResourceStatus();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadAllMissing = async () => {
    await triggerJob('download_all_missing', async () => {
      if (resourceStatus) {
        if (!resourceStatus.uiPack.ready || resourceStatus.uiPack.missingCount > 0) {
          await apiClient.createJob({ kind: 'ui_pack' });
        }
        if (resourceStatus.episodes.missing > 0) {
          await apiClient.createJob({
            kind: 'batch_download',
            title: `一键补齐全部未下载剧情（${resourceStatus.episodes.missing} 话）`,
          });
        }
      } else {
        await apiClient.createJob({ kind: 'ui_pack' });
        await apiClient.createJob({ kind: 'batch_download' });
      }
    });
  };

  const visibleSections = (resourceStatus?.sections ?? []).filter(
    (sec) => !(settings.sfwMode && sec.section === 'r18')
  );

  const uiPackTotal = resourceStatus?.uiPack.totalCount ?? 0;
  const uiPackExtracted = resourceStatus?.uiPack.extractedCount ?? 0;
  const uiPackMissing = resourceStatus?.uiPack.missingCount ?? 0;
  const uiPackPct =
    uiPackTotal > 0
      ? Math.min(100, Math.round((uiPackExtracted / uiPackTotal) * 100))
      : resourceStatus?.uiPack.ready
        ? 100
        : 0;

  const verdictKind: 'green' | 'yellow' | 'red' = !resourceStatus
    ? 'yellow'
    : resourceStatus.allReady
      ? 'green'
      : !resourceStatus.uiPack.ready && resourceStatus.episodes.cached === 0
        ? 'red'
        : 'yellow';

  const verdictStyle =
    verdictKind === 'green'
      ? {
          bg: 'rgba(16, 185, 129, 0.12)',
          border: '1px solid rgba(52, 211, 153, 0.42)',
          color: '#6ee7b7',
        }
      : verdictKind === 'red'
        ? {
            bg: 'rgba(207, 53, 86, 0.14)',
            border: '1px solid rgba(244, 91, 122, 0.45)',
            color: '#ff9eb0',
          }
        : {
            bg: 'rgba(214, 178, 101, 0.11)',
            border: '1px solid rgba(214, 178, 101, 0.42)',
            color: 'var(--abyss-gold-bright)',
          };

  const localAssetVer = resourceStatus?.localAssetVersion ?? (overview?.asset_version ? String(overview.asset_version) : null);
  const localMasterVer = resourceStatus?.localMasterVersion ?? null;
  const lastSyncedText = formatSyncedAt(resourceStatus?.lastSyncedAt);

  return (
    <div
      className="ab-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ab-modal-panel" style={{ width: 'min(900px, 95vw)' }}>
        <div className="ab-modal-header">
          <div className="ab-modal-title">
            <Database size={18} />
            <span>数据同步与离线资源管理中心</span>
          </div>
          <button type="button" className="ab-btn ab-btn-ghost ab-btn-sm" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="ab-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* ================================================================
              SECTION 1 (TOP): L1 Client Status + Game MasterData Version Bar
             ================================================================ */}
          <section
            style={{
              padding: '14px 16px',
              borderRadius: 'var(--abyss-radius-md)',
              background: 'rgba(214, 178, 101, 0.06)',
              border: '1px solid var(--abyss-border)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            {/* Row A: L1 Game Client Cache Status */}
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
              }}
            >
              <div>
                <div style={{ fontSize: '13.5px', fontWeight: 720, color: 'var(--abyss-gold-bright)' }}>
                  本地游戏客户端缓存源 (L1 零流量直读)
                </div>
                <div style={{ fontSize: '12px', color: 'var(--abyss-text-secondary)', marginTop: '3px' }}>
                  {settings.useLocalClient ? (
                    <>
                      当前路径：<code>{settings.localClientDir || '%USERPROFILE%\\dotabyss_x_cl'}</code>{' '}
                      {settings.localClientDetected ? (
                        <span className="ab-badge ab-badge-emerald" style={{ marginLeft: '6px' }}>
                          已命中 {settings.localClientCachedBundles ?? 0} 组本地缓存
                        </span>
                      ) : (
                        <span className="ab-badge" style={{ marginLeft: '6px' }}>
                          未检测到缓存目录（自动走云端并发拉取）
                        </span>
                      )}
                    </>
                  ) : (
                    <span>当前为「纯在线模式」（并发 {settings.downloadConcurrency ?? 8} 线程自动拉取资源）。</span>
                  )}
                </div>
              </div>

              <button
                type="button"
                className="ab-btn ab-btn-sm"
                onClick={() => {
                  onClose();
                  onOpenSettings();
                }}
              >
                修改游戏目录 / 模式
              </button>
            </div>

            {/* Row B: Game MasterData Version Bar + Check Update */}
            <div
              style={{
                paddingTop: '10px',
                borderTop: '1px solid var(--abyss-border-subtle)',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--abyss-text-secondary)' }}>
                <span style={{ fontWeight: 700, color: 'var(--abyss-text)' }}>游戏主数据版本</span>
                <span className="ab-badge">
                  Asset: {localAssetVer ? `v${localAssetVer}` : '未同步'}
                </span>
                {localMasterVer && <span className="ab-badge">Master: {localMasterVer}</span>}
                {lastSyncedText && (
                  <span style={{ color: 'var(--abyss-text-muted)' }}>同步于 {lastSyncedText}</span>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="ab-btn ab-btn-sm"
                  data-testid="check-resource-update-btn"
                  disabled={checkingResourceUpdate || busyAction !== null}
                  onClick={() => {
                    void handleCheckResourceUpdate();
                  }}
                >
                  {checkingResourceUpdate ? (
                    <Loader2 size={13} className="ab-spin" />
                  ) : (
                    <Sparkles size={13} color="var(--abyss-gold-bright)" />
                  )}
                  <span>{checkingResourceUpdate ? '正在检测远端版本…' : '检查游戏资源更新'}</span>
                </button>

                <button
                  type="button"
                  className="ab-btn ab-btn-sm"
                  data-testid="sync-meta-now-btn"
                  disabled={busyAction !== null}
                  onClick={() => {
                    void handleSyncMasterData('sync');
                  }}
                >
                  <RefreshCw size={13} className={busyAction === 'sync' ? 'ab-spin' : ''} />
                  <span>同步主数据 & 汉化</span>
                </button>
              </div>
            </div>

            {/* Golden Banner when Remote Game Resource Update Detected */}
            {resourceUpdateCheck?.hasUpdate && (
              <div
                data-testid="resource-update-banner"
                style={{
                  padding: '11px 14px',
                  borderRadius: '8px',
                  background: 'linear-gradient(135deg, rgba(214, 178, 101, 0.22) 0%, rgba(180, 130, 50, 0.12) 100%)',
                  border: '1px solid rgba(214, 178, 101, 0.58)',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                }}
              >
                <div style={{ fontSize: '12.5px', color: 'var(--abyss-gold-bright)', lineHeight: 1.5 }}>
                  <strong>发现游戏资源新版本！</strong>{' '}
                  <span>
                    Asset <code>{resourceUpdateCheck.localAssetVersion || '无'}</code> →{' '}
                    <code>{resourceUpdateCheck.remoteAssetVersion || '最新'}</code>
                    {resourceUpdateCheck.remoteMasterVersion &&
                    resourceUpdateCheck.remoteMasterVersion !== resourceUpdateCheck.localMasterVersion
                      ? ` · Master ${resourceUpdateCheck.localMasterVersion || '无'} → ${resourceUpdateCheck.remoteMasterVersion}`
                      : ''}
                  </span>
                  {resourceUpdateCheck.message && (
                    <span style={{ color: 'var(--abyss-text-secondary)', marginLeft: '8px' }}>
                      {resourceUpdateCheck.message}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="ab-btn ab-btn-gold ab-btn-sm"
                  data-testid="apply-resource-update-btn"
                  disabled={busyAction !== null}
                  onClick={() => {
                    void handleSyncMasterData('apply_resource_update');
                  }}
                >
                  {busyAction === 'apply_resource_update' ? (
                    <Loader2 size={13} className="ab-spin" />
                  ) : (
                    <RefreshCw size={13} />
                  )}
                  <span>一键更新主数据与图鉴</span>
                </button>
              </div>
            )}

            {resourceUpdateCheck && !resourceUpdateCheck.hasUpdate && (
              <div
                data-testid="resource-update-latest-msg"
                style={{
                  fontSize: '12px',
                  color: resourceUpdateCheck.isMaintenance ? '#fbbf24' : '#6ee7b7',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                {resourceUpdateCheck.isMaintenance ? (
                  <AlertTriangle size={13} />
                ) : (
                  <CheckCircle2 size={13} />
                )}
                <span>
                  {resourceUpdateCheck.message ||
                    (resourceUpdateCheck.isMaintenance
                      ? '游戏服务器维护中，请稍后再试。'
                      : '当前游戏主数据与资源索引已是最新版本。')}
                </span>
              </div>
            )}

            {syncNotice && (
              <div
                data-testid="resource-sync-notice"
                style={{
                  fontSize: '12.5px',
                  color: '#6ee7b7',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <CheckCircle2 size={14} />
                <span>{syncNotice}</span>
              </div>
            )}
          </section>

          {/* ================================================================
              SECTION 2 (MIDDLE): Missing Resources Overview Dashboard
             ================================================================ */}
          <section
            data-testid="resources-overview-board"
            style={{
              padding: '14px 16px',
              borderRadius: 'var(--abyss-radius-md)',
              background: 'rgba(255, 255, 255, 0.025)',
              border: '1px solid var(--abyss-border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span style={{ fontSize: '13.5px', fontWeight: 720, color: 'var(--abyss-text)' }}>
                未下载资源总览
              </span>
              <button
                type="button"
                className="ab-btn ab-btn-ghost ab-btn-sm"
                disabled={loadingStatus}
                onClick={() => {
                  void fetchResourceStatus();
                }}
              >
                <RefreshCw size={12} className={loadingStatus ? 'ab-spin' : ''} />
                <span>刷新统计</span>
              </button>
            </div>

            {/* Red / Yellow / Green Verdict Bar + Primary One-Click Complete Button */}
            <div
              data-testid="resources-verdict-bar"
              data-verdict={verdictKind}
              style={{
                padding: '11px 14px',
                borderRadius: '8px',
                background: verdictStyle.bg,
                border: verdictStyle.border,
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 680, color: verdictStyle.color }}>
                {verdictKind === 'green' ? (
                  <CheckCircle2 size={16} />
                ) : (
                  <AlertTriangle size={16} />
                )}
                <span>
                  {!resourceStatus
                    ? loadingStatus
                      ? '正在统计本地缓存与未下载资源…'
                      : `已缓存 ${overview?.cached_episodes ?? 0} / ${overview?.total_episodes ?? 0} 话剧情`
                    : resourceStatus.allReady
                      ? `全部图鉴封面与 ${resourceStatus.episodes.total} 话离线剧情资源均已就绪 ✓`
                      : verdictKind === 'red'
                        ? `尚未缓存离线资源（图鉴封面缺 ${uiPackMissing} 项 · 剧情缺 ${resourceStatus.episodes.missing}/${resourceStatus.episodes.total} 话）`
                        : `尚有未下载资源（UI 封面${resourceStatus.uiPack.ready && uiPackMissing === 0 ? '已就绪' : `缺 ${uiPackMissing} 项`} · 剧情缺 ${resourceStatus.episodes.missing}/${resourceStatus.episodes.total} 话）`}
                </span>
              </div>

              {(!resourceStatus || !resourceStatus.allReady) && (
                <button
                  type="button"
                  className="ab-btn ab-btn-gold ab-btn-sm"
                  data-testid="download-all-missing-btn"
                  disabled={busyAction !== null}
                  onClick={() => {
                    void handleDownloadAllMissing();
                  }}
                >
                  {busyAction === 'download_all_missing' ? (
                    <Loader2 size={14} className="ab-spin" />
                  ) : (
                    <CloudDownload size={14} />
                  )}
                  <span>一键补齐全部未下载资源</span>
                </button>
              )}
            </div>

            {/* 5-Row Itemized Breakdown: UI Pack + Main / Event / Character / R18 */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {/* Row 1: UI Cover & Portrait Pack */}
              <div
                data-testid="resource-row-ui_pack"
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(150px, 190px) 1fr auto',
                  alignItems: 'center',
                  gap: '12px',
                  padding: '8px 10px',
                  borderRadius: '7px',
                  background: 'rgba(255, 255, 255, 0.025)',
                  border: '1px solid var(--abyss-border-subtle)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12.5px', fontWeight: 650 }}>
                  <Image size={14} color="var(--abyss-gold-bright)" />
                  <span>图鉴封面与头像包</span>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }}>
                  <div className="prepare-bar" style={{ height: '6px' }}>
                    <span style={{ width: `${Math.max(uiPackPct > 0 ? 3 : 0, uiPackPct)}%` }} />
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--abyss-text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                    <span>
                      {resourceStatus
                        ? `${uiPackExtracted} / ${uiPackTotal} 项${uiPackMissing > 0 ? `（缺 ${uiPackMissing} 项）` : ''}`
                        : overview?.ui_pack_ready
                          ? '已就绪'
                          : '待统计'}
                    </span>
                    <span>{uiPackPct}%</span>
                  </div>
                </div>

                <div>
                  {resourceStatus?.uiPack.ready && uiPackMissing === 0 ? (
                    <span className="ab-badge ab-badge-emerald">
                      <CheckCircle2 size={11} /> 已完整
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="ab-btn ab-btn-sm"
                      disabled={busyAction !== null}
                      onClick={() =>
                        triggerJob('ui_pack', () => apiClient.createJob({ kind: 'ui_pack' }))
                      }
                    >
                      <Image size={12} />
                      <span>下载封面包</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Rows 2–5: Story Sections (Main / Event / Character / R18) */}
              {visibleSections.map((sec) => {
                const pct =
                  sec.total > 0 ? Math.min(100, Math.round((sec.cached / sec.total) * 100)) : 100;
                const actionKey = `batch_section_${sec.section}`;
                return (
                  <div
                    key={sec.section}
                    data-testid={`resource-row-${sec.section}`}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(150px, 190px) 1fr auto',
                      alignItems: 'center',
                      gap: '12px',
                      padding: '8px 10px',
                      borderRadius: '7px',
                      background: 'rgba(255, 255, 255, 0.025)',
                      border: '1px solid var(--abyss-border-subtle)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12.5px', fontWeight: 650 }}>
                      <span>{sec.label}</span>
                      {sec.section === 'r18' && (
                        <span className="ab-badge ab-badge-r18" style={{ fontSize: '10px' }}>
                          R18
                        </span>
                      )}
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }}>
                      <div className="prepare-bar" style={{ height: '6px' }}>
                        <span style={{ width: `${Math.max(pct > 0 ? 3 : 0, pct)}%` }} />
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--abyss-text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                        <span>
                          {sec.cached} / {sec.total} 话
                          {sec.missing > 0 ? `（缺 ${sec.missing} 话）` : ''}
                        </span>
                        <span>{pct}%</span>
                      </div>
                    </div>

                    <div>
                      {sec.missing === 0 ? (
                        <span className="ab-badge ab-badge-emerald">
                          <CheckCircle2 size={11} /> 已完整
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="ab-btn ab-btn-sm"
                          disabled={busyAction !== null}
                          onClick={() =>
                            triggerJob(actionKey, () =>
                              apiClient.createJob({
                                kind: 'batch_download',
                                section: sec.section,
                                title: `离线缓存：${sec.label}（${sec.missing} 话）`,
                              })
                            )
                          }
                        >
                          <CloudDownload size={12} />
                          <span>下载未缓存</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* L1 Local Client Zero-Bandwidth Import Strip */}
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  padding: '8px 10px',
                  borderRadius: '7px',
                  background: 'rgba(16, 185, 129, 0.06)',
                  border: '1px solid rgba(52, 211, 153, 0.22)',
                  fontSize: '12px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px', color: 'var(--abyss-text-secondary)' }}>
                  <FolderSync size={14} color="#6ee7b7" />
                  <span>
                    {settings.useLocalClient
                      ? `本地客户端可零流量导入：${resourceStatus?.localImportableCount ?? 0} 话已下载剧本`
                      : '纯在线模式下不扫描本地游戏客户端（可在设置中重新启用 L1 缓存直读）'}
                  </span>
                </div>
                <button
                  type="button"
                  className="ab-btn ab-btn-sm"
                  data-testid="import-local-cache-btn"
                  disabled={busyAction !== null || !settings.useLocalClient}
                  onClick={() =>
                    triggerJob('import_local', () =>
                      apiClient.createJob({ kind: 'import_local_cache' })
                    )
                  }
                >
                  <FolderSync size={13} color="#6ee7b7" />
                  <span>导入本地客户端已存剧情</span>
                </button>
              </div>
            </div>
          </section>

          {actionError && (
            <div
              style={{
                padding: '10px 14px',
                borderRadius: '8px',
                background: 'rgba(207, 53, 86, 0.16)',
                border: '1px solid rgba(244, 91, 122, 0.45)',
                color: '#ff9eb0',
                fontSize: '12.5px',
              }}
            >
              操作提示：{actionError}
            </div>
          )}

          {/* ================================================================
              SECTION 3 (BOTTOM): Task Scheduler Queue with Dual-Phase & Speed
             ================================================================ */}
          <div>
            <div
              style={{
                fontSize: '13.5px',
                fontWeight: 720,
                color: 'var(--abyss-text)',
                marginBottom: '10px',
                display: 'flex',
                justifyContent: 'space-between',
              }}
            >
              <span>任务调度队列（P0 前台点播抢占 / P1 后台并发流水线）</span>
              <span style={{ fontSize: '12px', color: 'var(--abyss-text-muted)' }}>
                共 {jobs.length} 条记录
              </span>
            </div>

            {jobs.length === 0 ? (
              <div className="hub-empty-box" style={{ padding: '24px 16px' }}>
                <span>当前无活动任务。点开任意未缓存剧情将自动触发 1~3 秒按需流式提取。</span>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {jobs.map((job) => {
                  const isRunning = job.status === 'running' || job.status === 'queued';
                  const phaseLabel = formatJobPhase(job.phase);
                  const speedText = formatSpeedBps(job.speed_bps);
                  const bytesText = formatBytes(job.bytes_downloaded);

                  return (
                    <div
                      key={job.job_id}
                      style={{
                        padding: '11px 14px',
                        borderRadius: '8px',
                        background: 'rgba(255,255,255,0.03)',
                        border: '1px solid var(--abyss-border-subtle)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '7px',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
                          <span
                            className={`ab-badge ${
                              String(job.priority) === 'P0' ? 'ab-badge-r18' : 'ab-badge-cyan'
                            }`}
                          >
                            {job.priority}
                          </span>
                          <strong style={{ fontSize: '13.5px' }}>{job.title || job.kind}</strong>
                          {job.status === 'completed' && (
                            <span className="ab-badge ab-badge-emerald">
                              <CheckCircle2 size={11} /> 已完成
                            </span>
                          )}
                          {job.status === 'failed' && (
                            <span className="ab-badge ab-badge-r18">
                              <XCircle size={11} /> 失败
                            </span>
                          )}
                          {job.status === 'cancelled' && (
                            <span className="ab-badge">已取消</span>
                          )}
                          {isRunning && (
                            <span className="ab-badge ab-badge-gold">
                              <Loader2 size={11} className="ab-spin" /> {job.status === 'queued' ? '排队中' : '执行中'}
                            </span>
                          )}
                          {isRunning && phaseLabel && (
                            <span
                              data-testid="job-phase-badge"
                              className={`ab-badge ${
                                job.phase === 'downloading'
                                  ? 'ab-badge-cyan'
                                  : job.phase === 'syncing'
                                    ? 'ab-badge-violet'
                                    : 'ab-badge-gold'
                              }`}
                            >
                              {phaseLabel}
                            </span>
                          )}
                        </div>

                        {isRunning && (
                          <button
                            type="button"
                            className="ab-btn ab-btn-ghost ab-btn-sm"
                            onClick={() =>
                              triggerJob(`cancel-${job.job_id}`, () =>
                                apiClient.cancelJob(job.job_id)
                              )
                            }
                          >
                            取消
                          </button>
                        )}
                      </div>

                      <div className="prepare-bar" style={{ height: '6px' }}>
                        <span
                          style={{
                            width: `${Math.max(2, Math.min(100, Math.round(job.progress || 0)))}%`,
                          }}
                        />
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: '10px',
                          flexWrap: 'wrap',
                          fontSize: '11.5px',
                          color: 'var(--abyss-text-muted)',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        <span>{job.error || job.current_step || ''}</span>
                        <span data-testid="job-telemetry" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          {[
                            job.download_total && job.download_total > 0
                              ? `下载 ${job.download_completed ?? 0}/${job.download_total}`
                              : '',
                            job.completed_steps !== undefined && job.total_steps
                              ? `${job.completed_steps}/${job.total_steps}`
                              : '',
                            job.l1_hits ? `L1直读:${job.l1_hits}` : '',
                            job.l3_downloads ? `CDN:${job.l3_downloads}` : '',
                            bytesText,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                          {speedText && (
                            <span style={{ color: '#7dd3fc', fontWeight: 700 }}>{speedText}</span>
                          )}
                          <span>{Math.round(job.progress || 0)}%</span>
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
