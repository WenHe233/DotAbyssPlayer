import { AlertTriangle, Loader2, RefreshCw, X } from 'lucide-preact';
import type { DownloadJobInfo } from '../../types/contracts';
import { formatBytes, formatJobPhase, formatSpeedBps } from './DownloadManagerModal';

export interface EpisodePrepareOverlayProps {
  visible: boolean;
  episodeTitle: string;
  job: DownloadJobInfo | null;
  error: string | null;
  onCancel: () => void;
  onRetry: () => void;
}

export function EpisodePrepareOverlay({
  visible,
  episodeTitle,
  job,
  error,
  onCancel,
  onRetry,
}: EpisodePrepareOverlayProps) {
  if (!visible) return null;

  const progress = job ? Math.max(6, Math.min(100, Math.round(job.progress || 0))) : 35;
  const phaseLabel = formatJobPhase(job?.phase);
  const bytesText = formatBytes(job?.bytes_downloaded);
  const speedText = formatSpeedBps(job?.speed_bps);

  return (
    <div className="prepare-curtain">
      <div className="prepare-card">
        {error ? (
          <>
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <AlertTriangle size={36} color="var(--abyss-crimson-bright)" />
            </div>
            <div style={{ fontSize: '17px', fontWeight: 750, color: 'var(--abyss-text)' }}>
              剧集资源准备失败
            </div>
            <div style={{ fontSize: '13px', color: 'var(--abyss-crimson-bright)', lineHeight: 1.6 }}>
              {error}
            </div>
            <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', marginTop: '6px' }}>
              <button type="button" className="ab-btn" onClick={onCancel}>
                <X size={14} /> 返回大厅
              </button>
              <button type="button" className="ab-btn ab-btn-gold" onClick={onRetry}>
                <RefreshCw size={14} /> 重试提取
              </button>
            </div>
          </>
        ) : (
          <>
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <Loader2 size={34} className="ab-spin" color="var(--abyss-gold-bright)" />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <div style={{ fontSize: '16.5px', fontWeight: 760, color: 'var(--abyss-gold-bright)' }}>
                {episodeTitle}
              </div>
              {phaseLabel && (
                <span
                  data-testid="prepare-phase-badge"
                  className={`ab-badge ${
                    job?.phase === 'downloading' ? 'ab-badge-cyan' : 'ab-badge-gold'
                  }`}
                >
                  {phaseLabel}
                </span>
              )}
            </div>
            <div style={{ fontSize: '13px', color: 'var(--abyss-text-secondary)' }}>
              {job?.current_step || '正在按需解析剧本依赖并提取舞台资产 (P0 高优流式管线)…'}
            </div>

            <div className="prepare-bar">
              <span style={{ width: `${progress}%` }} />
            </div>

            <div
              data-testid="prepare-telemetry"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: '8px',
                flexWrap: 'wrap',
                fontSize: '11.5px',
                color: 'var(--abyss-text-muted)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              <span>
                {job
                  ? [
                      job.download_total && job.download_total > 0
                        ? `下载 ${job.download_completed ?? 0}/${job.download_total}`
                        : '',
                      job.l1_hits ? `本地客户端直读 ${job.l1_hits}` : '',
                      job.l2_hits ? `CAS命中 ${job.l2_hits}` : '',
                      job.l3_downloads ? `云端拉取 ${job.l3_downloads}` : '',
                      bytesText,
                    ]
                      .filter(Boolean)
                      .join(' · ') || 'P0 抢占就绪中'
                  : '准备舞台渲染上下文…'}
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                {speedText && (
                  <span style={{ color: '#7dd3fc', fontWeight: 700 }}>{speedText}</span>
                )}
                <span>{job ? `${Math.round(job.progress || 0)}%` : '…'}</span>
              </span>
            </div>

            <div style={{ marginTop: '4px' }}>
              <button type="button" className="ab-btn ab-btn-ghost ab-btn-sm" onClick={onCancel}>
                取消返回
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
