import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  RefreshCw,
  Shield,
  X,
} from 'lucide-preact';
import type {
  AppUpdateCheckResponse,
  InstallMode,
  UpdaterProgressState,
  UpdaterStage,
} from '../../types/contracts';

function formatReleaseDate(iso?: string | null): string {
  if (!iso) return '';
  const trimmed = iso.trim();
  if (!trimmed) return '';
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(
    parsed.getHours()
  )}:${pad(parsed.getMinutes())}`;
}

export function formatInstallModeLabel(mode?: InstallMode | null): string {
  switch (mode) {
    case 'portable':
      return 'Windows 便携版';
    case 'nsis':
      return 'Windows 安装版';
    case 'macos_app':
      return 'macOS 应用';
    case 'appimage':
      return 'Linux AppImage';
    case 'deb':
      return 'Linux DEB 包';
    case 'dev':
      return '开发模式';
    default:
      return mode ? String(mode) : '未知形态';
  }
}

function formatBytesSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function formatSpeed(bps?: number | null): string {
  if (!bps || bps <= 0) return '';
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  const kbps = bps / 1024;
  if (kbps < 1024) return `${kbps.toFixed(1)} KB/s`;
  return `${(kbps / 1024).toFixed(1)} MB/s`;
}

function formatStageLabel(stage: UpdaterStage): string {
  switch (stage) {
    case 'downloading':
      return '下载中';
    case 'verifying':
      return '校验 SHA-256';
    case 'extracting':
      return '解压替换中';
    case 'restarting':
      return '准备重启应用';
    case 'manual':
      return '待手动安装';
    case 'error':
      return '更新失败';
    default:
      return '就绪';
  }
}

export interface AppUpdateModalProps {
  open: boolean;
  checkResult: AppUpdateCheckResponse | null;
  checking: boolean;
  progress: UpdaterProgressState | null;
  onClose: () => void;
  onSkipVersion: (tag: string) => void;
  onRecheck: () => void;
  onStartApply: () => void;
  onOpenFolder: (filePath?: string | null) => void;
}

export function AppUpdateModal({
  open,
  checkResult,
  checking,
  progress,
  onClose,
  onSkipVersion,
  onRecheck,
  onStartApply,
  onOpenFolder,
}: AppUpdateModalProps) {
  if (!open) return null;

  const current = checkResult?.current;
  const latest = checkResult?.latest ?? null;
  const stage: UpdaterStage = progress?.stage ?? 'idle';
  const isBusy =
    stage === 'downloading' ||
    stage === 'verifying' ||
    stage === 'extracting' ||
    stage === 'restarting';
  const isManual = stage === 'manual';
  const isError = stage === 'error';
  const showProgressPanel = progress !== null && stage !== 'idle';

  const currentShortSha = current?.gitSha ? current.gitSha.slice(0, 7) : '';
  const publishedText = formatReleaseDate(latest?.publishedAt);
  const assetSizeText = formatBytesSize(latest?.assetSize);
  const pct = Math.max(0, Math.min(100, Math.round(progress?.progress ?? 0)));
  const downloadedText = formatBytesSize(progress?.bytesDownloaded);
  const totalText = formatBytesSize(progress?.totalBytes);
  const speedText = formatSpeed(progress?.speedBps);

  return (
    <div
      className="ab-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) onClose();
      }}
    >
      <div className="ab-modal-panel" style={{ width: 'min(640px, 94vw)' }}>
        <div className="ab-modal-header">
          <div className="ab-modal-title">
            <ArrowUpCircle size={18} color="var(--abyss-gold-bright)" />
            <span>软件版本与自动更新</span>
          </div>
          <button
            type="button"
            className="ab-btn ab-btn-ghost ab-btn-sm"
            disabled={isBusy}
            onClick={onClose}
            aria-label="关闭更新弹窗"
          >
            <X size={16} />
          </button>
        </div>

        <div className="ab-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {checking && !checkResult ? (
            <div className="hub-empty-box" style={{ padding: '36px 16px' }}>
              <Loader2 size={28} className="ab-spin" color="var(--abyss-gold-bright)" />
              <span>正在检查 GitHub 最新版本…</span>
            </div>
          ) : checkResult?.error && !latest ? (
            <div
              style={{
                padding: '16px',
                borderRadius: 'var(--abyss-radius-md)',
                background: 'rgba(207, 53, 86, 0.14)',
                border: '1px solid rgba(244, 91, 122, 0.45)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#ff9eb0', fontWeight: 700 }}>
                <AlertTriangle size={16} />
                <span>检查更新失败</span>
              </div>
              <div style={{ fontSize: '12.5px', color: 'var(--abyss-text-secondary)', lineHeight: 1.6 }}>
                {checkResult.error}
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="ab-btn ab-btn-gold ab-btn-sm"
                  disabled={checking}
                  onClick={onRecheck}
                >
                  <RefreshCw size={13} className={checking ? 'ab-spin' : ''} />
                  <span>重新检查</span>
                </button>
                {current?.repo && (
                  <a
                    className="ab-btn ab-btn-sm"
                    href={`https://github.com/${current.repo}/releases`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <ExternalLink size={13} />
                    <span>前往 GitHub Releases</span>
                  </a>
                )}
              </div>
            </div>
          ) : checkResult && !checkResult.hasUpdate ? (
            <div
              style={{
                padding: '20px 18px',
                borderRadius: 'var(--abyss-radius-md)',
                background: 'rgba(16, 185, 129, 0.08)',
                border: '1px solid rgba(52, 211, 153, 0.35)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#6ee7b7', fontWeight: 750 }}>
                <CheckCircle2 size={18} />
                <span>当前已是最新版本</span>
              </div>
              {current && (
                <div style={{ fontSize: '12.5px', color: 'var(--abyss-text-secondary)', lineHeight: 1.6 }}>
                  当前版本：<code>v{current.appVersion}</code>
                  {current.releaseTag ? ` · ${current.releaseTag}` : ''}
                  {currentShortSha ? ` (${currentShortSha})` : ''}
                  {` · ${formatInstallModeLabel(current.installMode)}`}
                </div>
              )}
              <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
                <button
                  type="button"
                  className="ab-btn ab-btn-sm"
                  disabled={checking}
                  onClick={onRecheck}
                >
                  <RefreshCw size={13} className={checking ? 'ab-spin' : ''} />
                  <span>{checking ? '检查中…' : '再次检查'}</span>
                </button>
              </div>
            </div>
          ) : latest ? (
            <>
              {/* Version Comparison Summary */}
              <div
                style={{
                  padding: '14px 16px',
                  borderRadius: 'var(--abyss-radius-md)',
                  background: 'rgba(214, 178, 101, 0.08)',
                  border: '1px solid rgba(214, 178, 101, 0.35)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: '15px', color: 'var(--abyss-gold-bright)' }}>
                      {latest.name || latest.tag}
                    </strong>
                    <span className="ab-badge ab-badge-gold">{latest.tag}</span>
                    {latest.isPrerelease && <span className="ab-badge ab-badge-violet">预发布通道</span>}
                  </div>
                  {assetSizeText && <span className="ab-badge ab-badge-cyan">{assetSizeText}</span>}
                </div>

                <div style={{ fontSize: '12px', color: 'var(--abyss-text-secondary)', display: 'flex', flexWrap: 'wrap', gap: '6px 14px' }}>
                  {current && (
                    <span>
                      当前：<code>v{current.appVersion}</code>
                      {current.releaseTag ? ` (${current.releaseTag})` : currentShortSha ? ` (${currentShortSha})` : ''}
                      {` · ${formatInstallModeLabel(current.installMode)}`}
                    </span>
                  )}
                  {publishedText && <span>发布于 {publishedText}</span>}
                  {latest.assetName && (
                    <span>
                      安装包：<code>{latest.assetName}</code>
                    </span>
                  )}
                </div>
              </div>

              {/* Release Notes */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <div style={{ fontSize: '12.5px', fontWeight: 700, color: 'var(--abyss-text-secondary)' }}>
                  更新内容
                </div>
                <pre
                  style={{
                    margin: 0,
                    padding: '12px 14px',
                    borderRadius: 'var(--abyss-radius-md)',
                    background: 'rgba(0, 0, 0, 0.32)',
                    border: '1px solid var(--abyss-border-subtle)',
                    fontSize: '12.5px',
                    lineHeight: 1.65,
                    color: 'var(--abyss-text)',
                    fontFamily: 'inherit',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    maxHeight: '200px',
                    overflowY: 'auto',
                  }}
                >
                  {latest.body?.trim() || '此版本包含问题修复与性能优化。'}
                </pre>
              </div>

              {/* Live Updater Progress Panel */}
              {showProgressPanel && progress && (
                <div
                  data-testid="updater-progress-panel"
                  style={{
                    padding: '14px 16px',
                    borderRadius: 'var(--abyss-radius-md)',
                    background: isError
                      ? 'rgba(207, 53, 86, 0.14)'
                      : isManual
                        ? 'rgba(16, 185, 129, 0.1)'
                        : 'rgba(56, 189, 248, 0.08)',
                    border: isError
                      ? '1px solid rgba(244, 91, 122, 0.45)'
                      : isManual
                        ? '1px solid rgba(52, 211, 153, 0.42)'
                        : '1px solid rgba(125, 211, 252, 0.35)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '9px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span
                        className={`ab-badge ${
                          isError
                            ? 'ab-badge-r18'
                            : isManual
                              ? 'ab-badge-emerald'
                              : stage === 'verifying'
                                ? 'ab-badge-gold'
                                : 'ab-badge-cyan'
                        }`}
                        data-testid="updater-stage-badge"
                      >
                        {isBusy && <Loader2 size={11} className="ab-spin" />}
                        {stage === 'verifying' && !isBusy && <Shield size={11} />}
                        {isManual && <CheckCircle2 size={11} />}
                        {isError && <AlertTriangle size={11} />}
                        <span>{formatStageLabel(stage)}</span>
                      </span>
                      <span style={{ fontSize: '12.5px', color: 'var(--abyss-text)' }}>
                        {progress.message || '正在处理更新…'}
                      </span>
                    </div>
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 700,
                        color: 'var(--abyss-gold-bright)',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {pct}%
                    </span>
                  </div>

                  {!isError && (
                    <div className="prepare-bar" style={{ height: '7px' }}>
                      <span style={{ width: `${Math.max(2, pct)}%` }} />
                    </div>
                  )}

                  {(downloadedText || speedText) && (
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        fontSize: '11.5px',
                        color: 'var(--abyss-text-muted)',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      <span>
                        {downloadedText && totalText
                          ? `${downloadedText} / ${totalText}`
                          : downloadedText}
                      </span>
                      <span style={{ color: speedText ? '#7dd3fc' : undefined }}>{speedText}</span>
                    </div>
                  )}

                  {stage === 'restarting' && (
                    <div style={{ fontSize: '12px', color: '#6ee7b7', lineHeight: 1.5 }}>
                      正在启动更新助手并优雅重启播放器，您的本地缓存、剧集数据与设置均会完整保留。
                    </div>
                  )}

                  {isManual && progress.filePath && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '2px' }}>
                      <div style={{ fontSize: '12px', color: 'var(--abyss-text-secondary)', wordBreak: 'break-all' }}>
                        已校验 SHA-256 并保存至：<code data-testid="updater-manual-path">{progress.filePath}</code>
                      </div>
                      <div>
                        <button
                          type="button"
                          className="ab-btn ab-btn-gold ab-btn-sm"
                          data-testid="updater-open-folder-btn"
                          onClick={() => onOpenFolder(progress.filePath)}
                        >
                          <FolderOpen size={14} />
                          <span>打开所在文件夹</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : null}
        </div>

        <div className="ab-modal-footer" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {latest && !isBusy && (
              <a
                className="ab-btn ab-btn-ghost ab-btn-sm"
                href={latest.htmlUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={13} />
                <span>GitHub Releases</span>
              </a>
            )}
            {latest && checkResult?.hasUpdate && !isBusy && !isManual && (
              <button
                type="button"
                className="ab-btn ab-btn-ghost ab-btn-sm"
                data-testid="updater-skip-btn"
                onClick={() => {
                  onSkipVersion(latest.tag);
                  onClose();
                }}
              >
                跳过此版本
              </button>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <button type="button" className="ab-btn ab-btn-sm" disabled={isBusy} onClick={onClose}>
              {isManual ? '关闭' : '稍后提醒'}
            </button>

            {latest && checkResult?.hasUpdate && !isManual && (
              <button
                type="button"
                className="ab-btn ab-btn-gold ab-btn-sm"
                data-testid="updater-apply-btn"
                disabled={isBusy || !latest.downloadUrl || !latest.assetName}
                onClick={onStartApply}
              >
                {isBusy ? (
                  <Loader2 size={14} className="ab-spin" />
                ) : (
                  <Download size={14} />
                )}
                <span>
                  {isError
                    ? '重试更新'
                    : isBusy
                      ? formatStageLabel(stage)
                      : checkResult.canAutoApply
                        ? '立即下载并自动更新'
                        : '下载更新安装包'}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
