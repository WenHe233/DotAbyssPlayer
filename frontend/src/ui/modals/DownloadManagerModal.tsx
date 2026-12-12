import { useState } from 'preact/hooks';
import {
  CheckCircle2,
  CloudDownload,
  Database,
  FolderSync,
  Image,
  Loader2,
  RefreshCw,
  X,
  XCircle,
} from 'lucide-preact';
import { apiClient } from '../../api/client';
import type { AppSettings, DownloadJobInfo, LibraryOverview } from '../../types/contracts';

export interface DownloadManagerModalProps {
  open: boolean;
  jobs: DownloadJobInfo[];
  overview: LibraryOverview | null;
  settings: AppSettings;
  onClose: () => void;
  onJobsChanged: () => void;
  onOpenSettings: () => void;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
}

export function DownloadManagerModal({
  open,
  jobs,
  overview,
  settings,
  onClose,
  onJobsChanged,
  onOpenSettings,
}: DownloadManagerModalProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  if (!open) return null;

  const triggerJob = async (
    key: string,
    fn: () => Promise<unknown>
  ) => {
    setBusyAction(key);
    setActionError(null);
    try {
      await fn();
      onJobsChanged();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      className="ab-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ab-modal-panel" style={{ width: 'min(860px, 94vw)' }}>
        <div className="ab-modal-header">
          <div className="ab-modal-title">
            <Database size={18} />
            <span>数据同步与离线缓存中心</span>
          </div>
          <button type="button" className="ab-btn ab-btn-ghost ab-btn-sm" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="ab-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
          {/* Local Game Client L1 Cache Status */}
          <div
            style={{
              padding: '14px 16px',
              borderRadius: 'var(--abyss-radius-md)',
              background: 'rgba(214, 178, 101, 0.07)',
              border: '1px solid var(--abyss-border)',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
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
                        未检测到缓存目录（将自动走云端按需流式下载）
                      </span>
                    )}
                  </>
                ) : (
                  <span>当前已切换为「纯在线模式」（不读取本地游戏客户端目录）。</span>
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

          {/* Quick One-Click Pipeline Actions */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
              gap: '10px',
            }}
          >
            <button
              type="button"
              className="ab-btn"
              style={{ flexDirection: 'column', alignItems: 'flex-start', padding: '12px 14px', gap: '6px' }}
              disabled={busyAction !== null}
              onClick={() =>
                triggerJob('sync', () => apiClient.syncLibrary({ sync_translations: true }))
              }
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', color: 'var(--abyss-gold-bright)' }}>
                <RefreshCw size={15} className={busyAction === 'sync' ? 'ab-spin' : ''} />
                <span>同步主数据 & 汉化包</span>
              </div>
              <span style={{ fontSize: '11.5px', color: 'var(--abyss-text-muted)', whiteSpace: 'normal', textAlign: 'left' }}>
                更新最新 Catalog、996 话图鉴分类与社区汉化译文
              </span>
            </button>

            <button
              type="button"
              className="ab-btn"
              style={{ flexDirection: 'column', alignItems: 'flex-start', padding: '12px 14px', gap: '6px' }}
              disabled={busyAction !== null}
              onClick={() => triggerJob('ui_pack', () => apiClient.createJob({ kind: 'ui_pack' }))}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', color: 'var(--abyss-gold-bright)' }}>
                <Image size={15} />
                <span>提取图鉴封面头像包</span>
              </div>
              <span style={{ fontSize: '11.5px', color: 'var(--abyss-text-muted)', whiteSpace: 'normal', textAlign: 'left' }}>
                一键补齐章节封面、活动横幅、91 角色头像与回想缩略图 (~50MB)
              </span>
            </button>

            <button
              type="button"
              className="ab-btn"
              style={{ flexDirection: 'column', alignItems: 'flex-start', padding: '12px 14px', gap: '6px' }}
              disabled={busyAction !== null || !settings.useLocalClient}
              onClick={() =>
                triggerJob('import_local', () =>
                  apiClient.createJob({ kind: 'import_local_cache' })
                )
              }
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', color: '#6ee7b7' }}>
                <FolderSync size={15} />
                <span>导入本地客户端已存剧情</span>
              </div>
              <span style={{ fontSize: '11.5px', color: 'var(--abyss-text-muted)', whiteSpace: 'normal', textAlign: 'left' }}>
                扫描游戏客户端本地已下载缓存，零流量批量转化为离线可播剧集
              </span>
            </button>

            <button
              type="button"
              className="ab-btn"
              style={{ flexDirection: 'column', alignItems: 'flex-start', padding: '12px 14px', gap: '6px' }}
              disabled={busyAction !== null}
              onClick={() =>
                triggerJob('batch_all', () => apiClient.createJob({ kind: 'batch_download' }))
              }
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', color: '#7dd3fc' }}>
                <CloudDownload size={15} />
                <span>后台全量离线缓存</span>
              </div>
              <span style={{ fontSize: '11.5px', color: 'var(--abyss-text-muted)', whiteSpace: 'normal', textAlign: 'left' }}>
                后台 P1 队列静默下载提取全部 {overview?.total_episodes ?? 996} 话（不影响前台随时点播）
              </span>
            </button>
          </div>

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

          {/* Task Queue List */}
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
              <span>任务调度队列（P0 前台点播抢占 / P1 后台批量缓存）</span>
              <span style={{ fontSize: '12px', color: 'var(--abyss-text-muted)' }}>
                共 {jobs.length} 条记录
              </span>
            </div>

            {jobs.length === 0 ? (
              <div className="hub-empty-box" style={{ padding: '28px 16px' }}>
                <span>当前无活动任务。点开任意未缓存剧情将自动触发 1~3 秒按需流式提取。</span>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {jobs.map((job) => {
                  const isRunning = job.status === 'running' || job.status === 'queued';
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
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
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
                          {isRunning && (
                            <span className="ab-badge ab-badge-gold">
                              <Loader2 size={11} className="ab-spin" /> {job.status === 'queued' ? '排队中' : '执行中'}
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
                          fontSize: '11.5px',
                          color: 'var(--abyss-text-muted)',
                        }}
                      >
                        <span>{job.error || job.current_step || ''}</span>
                        <span>
                          {[
                            job.completed_steps !== undefined && job.total_steps
                              ? `${job.completed_steps}/${job.total_steps}`
                              : '',
                            job.l1_hits ? `L1直读:${job.l1_hits}` : '',
                            job.l3_downloads ? `CDN:${job.l3_downloads}` : '',
                            job.bytes_downloaded ? formatBytes(job.bytes_downloaded) : '',
                            `${Math.round(job.progress || 0)}%`,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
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
