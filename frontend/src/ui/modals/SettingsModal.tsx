import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  ArrowUpCircle,
  Check,
  FolderOpen,
  Globe,
  HardDrive,
  Loader2,
  RefreshCw,
  Save,
  Settings,
  Sparkles,
  X,
} from 'lucide-preact';
import { apiClient } from '../../api/client';
import type {
  AppSettings,
  AppUpdateCheckResponse,
  AudioSettings,
  DisplayLanguage,
  I18nDisplaySettings,
  TranslationSourceId,
} from '../../types/contracts';
import { formatInstallModeLabel } from './AppUpdateModal';

export function formatSyncedAt(iso?: string | null): string {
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

export interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  i18nSettings: I18nDisplaySettings;
  audioSettings: AudioSettings;
  onClose: () => void;
  onSettingsUpdated: (next: AppSettings) => void;
  onTranslationsSynced?: () => void;
  onUpdateI18n: (patch: Partial<I18nDisplaySettings>) => void;
  onUpdateAudio: (patch: Partial<AudioSettings>) => void;
  updateCheck?: AppUpdateCheckResponse | null;
  checkingAppUpdate?: boolean;
  includePrerelease?: boolean;
  onToggleIncludePrerelease?: (next: boolean) => void;
  onCheckAppUpdate?: () => void;
  onOpenAppUpdateModal?: () => void;
}

export function SettingsModal({
  open,
  settings,
  i18nSettings,
  audioSettings,
  onClose,
  onSettingsUpdated,
  onTranslationsSynced,
  onUpdateI18n,
  onUpdateAudio,
  updateCheck = null,
  checkingAppUpdate = false,
  includePrerelease = true,
  onToggleIncludePrerelease,
  onCheckAppUpdate,
  onOpenAppUpdateModal,
}: SettingsModalProps) {
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [saving, setSaving] = useState(false);
  const [pickingDir, setPickingDir] = useState(false);
  const [syncingTranslations, setSyncingTranslations] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [statusIsError, setStatusIsError] = useState(false);
  const prevOpenRef = useRef(open);

  useLayoutEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open && !wasOpen) {
      setDraft(settings);
      setStatusMsg(null);
      setStatusIsError(false);
      return;
    }
    if (open && wasOpen) {
      // Preserve unsaved user edits and active success/error banners when parent settings refresh (e.g. SSE meta_synced)
      setDraft((prev) => {
        const nextPlatform = settings.platform ?? prev.platform;
        const nextStats = settings.translationStats ?? prev.translationStats;
        if (
          prev.localClientDetected === settings.localClientDetected &&
          prev.localClientCachedBundles === settings.localClientCachedBundles &&
          prev.platform === nextPlatform &&
          prev.translationStats === nextStats
        ) {
          return prev;
        }
        return {
          ...prev,
          localClientDetected: settings.localClientDetected,
          localClientCachedBundles: settings.localClientCachedBundles,
          platform: nextPlatform,
          translationStats: nextStats,
        };
      });
    }
  }, [open, settings]);

  if (!open) return null;

  const isNonWindows = Boolean(draft.platform && draft.platform !== 'win32');
  const activeConcurrency = Math.max(
    1,
    Math.min(64, Math.round(Number(draft.downloadConcurrency ?? 8) || 8))
  );
  const activeTranslationSource: TranslationSourceId = draft.translationSource ?? 'ztztfdsf';
  const translationStats = draft.translationStats;
  const hasSyncedTranslations = Boolean(
    translationStats &&
      (translationStats.novelCount > 0 || translationStats.staticTableCount > 0)
  );
  const formattedSyncedAt = formatSyncedAt(translationStats?.syncedAt);

  const handleBrowseFolder = async () => {
    setPickingDir(true);
    setStatusMsg(null);
    setStatusIsError(false);
    try {
      const res = await apiClient.pickClientDir();
      if (!res.cancelled) {
        setDraft(res.settings);
        onSettingsUpdated(res.settings);
        setStatusMsg('已更新游戏客户端目录并重新检测本地缓存。');
      }
    } catch (err) {
      setStatusIsError(true);
      setStatusMsg(`无法打开文件夹选择器：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPickingDir(false);
    }
  };

  const handleSyncTranslations = async () => {
    const repoUrl =
      activeTranslationSource === 'custom' ? (draft.translationRepoUrl || '').trim() : '';
    if (activeTranslationSource === 'custom' && !repoUrl) {
      setStatusIsError(true);
      setStatusMsg('请先填写自定义 GitHub 仓库（如 owner/repo）或 ZIP 下载链接。');
      return;
    }

    setSyncingTranslations(true);
    setStatusMsg(null);
    setStatusIsError(false);
    try {
      const res = await apiClient.syncTranslations({
        source: activeTranslationSource,
        repoUrl,
      });
      const nextSettings: AppSettings = {
        ...draft,
        ...res.settings,
        translationSource: res.settings.translationSource ?? activeTranslationSource,
        translationRepoUrl:
          res.settings.translationRepoUrl ?? (activeTranslationSource === 'custom' ? repoUrl : ''),
        translationStats: res.stats,
      };
      setDraft(nextSettings);
      onSettingsUpdated(nextSettings);
      onTranslationsSynced?.();
      setStatusMsg(
        `已同步最新汉化（${res.stats.novelCount} 话 / ${res.stats.staticTableCount} 表）并刷新全库译名 ✓`
      );
    } catch (err) {
      setStatusIsError(true);
      setStatusMsg(`同步汉化失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncingTranslations(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setStatusMsg(null);
    setStatusIsError(false);
    try {
      const updated = await apiClient.updateSettings(draft);
      setDraft(updated);
      onSettingsUpdated(updated);
      setStatusMsg('设置已保存并生效 ✓');
    } catch (err) {
      setStatusIsError(true);
      setStatusMsg(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="ab-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ab-modal-panel" style={{ width: 'min(760px, 94vw)' }}>
        <div className="ab-modal-header">
          <div className="ab-modal-title">
            <Settings size={18} />
            <span>播放器与数据源设置</span>
          </div>
          <button type="button" className="ab-btn ab-btn-ghost ab-btn-sm" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="ab-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* Section 1: Local Game Client Location & Online Mode */}
          <section
            style={{
              padding: '16px 18px',
              borderRadius: 'var(--abyss-radius-md)',
              background: 'rgba(255, 255, 255, 0.03)',
              border: '1px solid var(--abyss-border)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 750, color: 'var(--abyss-gold-bright)' }}>
                <HardDrive size={16} />
                <span>游戏客户端目录与读取模式</span>
              </div>

              {draft.useLocalClient ? (
                draft.localClientDetected ? (
                  <span className="ab-badge ab-badge-emerald">
                    已检测到缓存 ({draft.localClientCachedBundles ?? 0} 组)
                  </span>
                ) : (
                  <span className="ab-badge">未检测到客户端缓存（自动走在线下载）</span>
                )
              ) : (
                <span className="ab-badge ab-badge-cyan">纯在线模式</span>
              )}
            </div>

            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                fontSize: '13px',
                cursor: 'pointer',
              }}
            >
              <span>
                启用本地客户端缓存免下载复用（关闭后切换为<strong>纯在线模式</strong>）
              </span>
              <input
                type="checkbox"
                checked={draft.useLocalClient}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    useLocalClient: (e.currentTarget as HTMLInputElement).checked,
                  })
                }
              />
            </label>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', opacity: draft.useLocalClient ? 1 : 0.5 }}>
              <div style={{ fontSize: '12px', color: 'var(--abyss-text-secondary)' }}>
                {isNonWindows ? (
                  <>
                    游戏客户端所在位置（macOS / Linux 默认关闭走纯在线模式；可填入 <code>~/dotabyss_x_cl</code> 或 Wine / CrossOver / Proton 客户端目录）：
                  </>
                ) : (
                  <>
                    游戏客户端所在位置（默认探测 <code>%USERPROFILE%\dotabyss_x_cl</code>，可手动输入或浏览自选任意安装文件夹）：
                  </>
                )}
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  type="text"
                  className="ab-input"
                  style={{ flex: 1 }}
                  disabled={!draft.useLocalClient}
                  placeholder={
                    isNonWindows
                      ? '~/dotabyss_x_cl（或 Wine/CrossOver/Proton 客户端目录，留空/关闭即纯在线模式）'
                      : '%USERPROFILE%\\dotabyss_x_cl'
                  }
                  value={draft.localClientDir}
                  onInput={(e) =>
                    setDraft({
                      ...draft,
                      localClientDir: (e.currentTarget as HTMLInputElement).value,
                    })
                  }
                />
                <button
                  type="button"
                  className="ab-btn"
                  disabled={!draft.useLocalClient || pickingDir}
                  onClick={handleBrowseFolder}
                >
                  {pickingDir ? <Loader2 size={14} className="ab-spin" /> : <FolderOpen size={14} />}
                  <span>浏览选择目录…</span>
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', fontSize: '13px' }}>
              <span style={{ color: 'var(--abyss-text-secondary)' }}>资源通道 Profile</span>
              <select
                className="ab-input"
                value={draft.profile}
                onChange={(e) =>
                  setDraft({ ...draft, profile: (e.currentTarget as HTMLSelectElement).value })
                }
              >
                <option value="windows-dmm-r18">windows-dmm-r18 (推荐 · 匹配 PC 客户端高清资源)</option>
                <option value="windows-dmm-normal">windows-dmm-normal (PC 全年龄通道)</option>
                <option value="android-dmm-r18">android-dmm-r18 (Android R18 通道)</option>
                <option value="webgl-r18">webgl-r18 (WebGL R18 通道)</option>
              </select>
            </div>

            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                paddingTop: '4px',
                borderTop: '1px solid var(--abyss-border-subtle)',
                fontSize: '13px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
                <span style={{ color: 'var(--abyss-text-secondary)' }}>在线下载并发数</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <div className="hub-lang-pill" role="group" aria-label="下载并发预设">
                    {[4, 8, 16, 32].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className={`hub-lang-btn${activeConcurrency === preset ? ' active' : ''}`}
                        onClick={() => setDraft({ ...draft, downloadConcurrency: preset })}
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                  <span
                    className="ab-badge ab-badge-cyan"
                    data-testid="download-concurrency-value"
                    style={{ minWidth: '64px', justifyContent: 'center' }}
                  >
                    {activeConcurrency} 并发
                  </span>
                </div>
              </div>
              <input
                type="range"
                min="1"
                max="64"
                step="1"
                aria-label="在线下载并发数"
                value={activeConcurrency}
                onInput={(e) => {
                  const next = Math.max(
                    1,
                    Math.min(64, Math.round(Number((e.currentTarget as HTMLInputElement).value) || 8))
                  );
                  setDraft({ ...draft, downloadConcurrency: next });
                }}
              />
              <div style={{ fontSize: '12px', color: 'var(--abyss-text-secondary)' }}>
                纯在线模式自动并发预拉本话与图鉴资源（范围 1–64，默认 8；网络带宽充足时可适当调高）
              </div>
            </div>
          </section>

          {/* Section 1.5: Community Translation Source & One-Click Sync */}
          <section
            style={{
              padding: '16px 18px',
              borderRadius: 'var(--abyss-radius-md)',
              background: 'rgba(255, 255, 255, 0.03)',
              border: '1px solid var(--abyss-border)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
              fontSize: '13px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 750, color: 'var(--abyss-gold-bright)' }}>
                <Globe size={16} />
                <span>汉化数据源</span>
              </div>

              {hasSyncedTranslations ? (
                <span className="ab-badge ab-badge-emerald" data-testid="translation-sync-badge">
                  已同步 · {translationStats!.novelCount} 话 / {translationStats!.staticTableCount} 表
                </span>
              ) : (
                <span className="ab-badge" data-testid="translation-sync-badge">
                  尚未同步
                </span>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
              <span style={{ color: 'var(--abyss-text-secondary)' }}>社区汉化仓库</span>
              <select
                className="ab-input"
                style={{ flex: 1, minWidth: '260px' }}
                aria-label="汉化数据源"
                value={activeTranslationSource}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    translationSource: (e.currentTarget as HTMLSelectElement)
                      .value as TranslationSourceId,
                  })
                }
              >
                <option value="ztztfdsf">
                  ztztfdsf/dotabyss-x-mod（推荐 · 默认原生简体，100% 全剧情覆盖）
                </option>
                <option value="s88037zz">
                  s88037zz/dotabyss-translation（旧版繁体源）
                </option>
                <option value="custom">自定义 GitHub 仓库或 ZIP 链接</option>
              </select>
            </div>

            {activeTranslationSource === 'custom' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <div style={{ fontSize: '12px', color: 'var(--abyss-text-secondary)' }}>
                  自定义汉化源地址（支持 <code>owner/repo</code>、<code>owner/repo@branch</code>、GitHub 仓库链接或直链 <code>.zip</code>）：
                </div>
                <input
                  type="text"
                  className="ab-input"
                  placeholder="owner/repo、https://github.com/owner/repo 或 .zip 链接"
                  value={draft.translationRepoUrl || ''}
                  onInput={(e) =>
                    setDraft({
                      ...draft,
                      translationRepoUrl: (e.currentTarget as HTMLInputElement).value,
                    })
                  }
                />
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
              <div style={{ fontSize: '12px', color: 'var(--abyss-text-secondary)', lineHeight: 1.5 }}>
                {hasSyncedTranslations ? (
                  <>
                    当前源：<code>{translationStats!.source}</code>
                    {translationStats!.nativeLang ? ` · 原生 ${translationStats!.nativeLang}` : ''}
                    {translationStats!.namesCount > 0 ? ` · 角色译名 ${translationStats!.namesCount} 条` : ''}
                    {formattedSyncedAt ? ` · 更新于 ${formattedSyncedAt}` : ''}
                  </>
                ) : (
                  '支持原生简/繁双向无损转换并自动保留用户 AI 补翻缓存，点击右侧按钮立即拉取最新汉化包。'
                )}
              </div>
              <button
                type="button"
                className="ab-btn ab-btn-gold ab-btn-sm"
                disabled={syncingTranslations}
                onClick={handleSyncTranslations}
              >
                {syncingTranslations ? (
                  <Loader2 size={14} className="ab-spin" />
                ) : (
                  <RefreshCw size={14} />
                )}
                <span>{syncingTranslations ? '正在同步汉化…' : '立即同步汉化'}</span>
              </button>
            </div>
          </section>

          {/* Section 2: Content Safety, Language & Typography */}
          <section
            style={{
              padding: '16px 18px',
              borderRadius: 'var(--abyss-radius-md)',
              background: 'rgba(255, 255, 255, 0.03)',
              border: '1px solid var(--abyss-border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '11px',
              fontSize: '13px',
            }}
          >
            <div style={{ fontWeight: 750, color: 'var(--abyss-gold-bright)' }}>
              显示语言、分级过滤与音量
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>界面与台词主语言</span>
              <div className="hub-lang-pill">
                {(
                  [
                    { code: 'zh-Hans', label: '简体中文' },
                    { code: 'zh-Hant', label: '繁體中文' },
                    { code: 'ja', label: '日本語原文' },
                  ] as Array<{ code: DisplayLanguage; label: string }>
                ).map((item) => (
                  <button
                    key={item.code}
                    type="button"
                    className={`hub-lang-btn${i18nSettings.language === item.code ? ' active' : ''}`}
                    onClick={() => onUpdateI18n({ language: item.code })}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}>
              <span>对话与辞典开启中日双语对照</span>
              <input
                type="checkbox"
                checked={i18nSettings.bilingualMode === 'zh_with_ja_sub'}
                onChange={(e) =>
                  onUpdateI18n({
                    bilingualMode: (e.currentTarget as HTMLInputElement).checked
                      ? 'zh_with_ja_sub'
                      : 'primary_only',
                  })
                }
              />
            </label>

            <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}>
              <span>渲染 Ruby 汉字假名注音</span>
              <input
                type="checkbox"
                checked={i18nSettings.showRuby}
                onChange={(e) =>
                  onUpdateI18n({ showRuby: (e.currentTarget as HTMLInputElement).checked })
                }
              />
            </label>

            <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}>
              <span>SFW 全年龄安全模式（隐藏 R18 剧集、寝室画廊、R18 缩略图与酒馆 X 立牌）</span>
              <input
                type="checkbox"
                checked={draft.sfwMode}
                onChange={(e) =>
                  setDraft({ ...draft, sfwMode: (e.currentTarget as HTMLInputElement).checked })
                }
              />
            </label>

            <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}>
              <span>全局屏蔽含 NTR 标签的个人/换装剧情</span>
              <input
                type="checkbox"
                checked={draft.hideNtr}
                onChange={(e) =>
                  setDraft({ ...draft, hideNtr: (e.currentTarget as HTMLInputElement).checked })
                }
              />
            </label>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                gap: '10px 20px',
                paddingTop: '6px',
              }}
            >
              {(
                [
                  { key: 'masterVolume', label: '主音量' },
                  { key: 'bgmVolume', label: 'BGM' },
                  { key: 'seVolume', label: '音效' },
                  { key: 'voiceVolume', label: '语音' },
                ] as const
              ).map((ch) => (
                <div key={ch.key} className="hud-slider-row">
                  <span style={{ color: 'var(--abyss-text-secondary)' }}>{ch.label}</span>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value={audioSettings[ch.key]}
                    onInput={(e) =>
                      onUpdateAudio({ [ch.key]: Number((e.currentTarget as HTMLInputElement).value) })
                    }
                  />
                  <span style={{ textAlign: 'right' }}>
                    {Math.round(audioSettings[ch.key] * 100)}%
                  </span>
                </div>
              ))}
            </div>
          </section>

          {/* Section 3: Optional OpenAI-Compatible LLM Endpoint */}
          <section
            style={{
              padding: '16px 18px',
              borderRadius: 'var(--abyss-radius-md)',
              background: 'rgba(255, 255, 255, 0.03)',
              border: '1px solid var(--abyss-border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              fontSize: '13px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 750, color: 'var(--abyss-gold-bright)' }}>
              <Sparkles size={15} />
              <span>AI 大模型上下文补翻（可选 · 用于尚未人工汉化的新剧情）</span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr', alignItems: 'center', gap: '8px' }}>
              <span style={{ color: 'var(--abyss-text-secondary)' }}>API Base URL</span>
              <input
                type="text"
                className="ab-input"
                placeholder="https://api.openai.com/v1 或 DeepSeek / 本地 Ollama 兼容端点"
                value={draft.llmApiBase || ''}
                onInput={(e) =>
                  setDraft({ ...draft, llmApiBase: (e.currentTarget as HTMLInputElement).value })
                }
              />

              <span style={{ color: 'var(--abyss-text-secondary)' }}>API Key</span>
              <input
                type="password"
                className="ab-input"
                placeholder="sk-...（留空则仅使用社区人工汉化与日文原文）"
                value={draft.llmApiKey || ''}
                onInput={(e) =>
                  setDraft({ ...draft, llmApiKey: (e.currentTarget as HTMLInputElement).value })
                }
              />

              <span style={{ color: 'var(--abyss-text-secondary)' }}>模型名称</span>
              <input
                type="text"
                className="ab-input"
                placeholder="gpt-4o-mini / deepseek-chat"
                value={draft.llmModel || ''}
                onInput={(e) =>
                  setDraft({ ...draft, llmModel: (e.currentTarget as HTMLInputElement).value })
                }
              />
            </div>
          </section>

          {/* Section 4: App Version & Auto-Update */}
          <section
            data-testid="settings-app-update-section"
            style={{
              padding: '16px 18px',
              borderRadius: 'var(--abyss-radius-md)',
              background: 'rgba(255, 255, 255, 0.03)',
              border: '1px solid var(--abyss-border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              fontSize: '13px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 750, color: 'var(--abyss-gold-bright)' }}>
                <ArrowUpCircle size={15} />
                <span>软件版本与检查更新</span>
              </div>
              {updateCheck?.hasUpdate && updateCheck.latest ? (
                <span className="ab-badge ab-badge-gold" data-testid="settings-update-status-badge">
                  发现新版本 {updateCheck.latest.tag}
                </span>
              ) : updateCheck && !updateCheck.error ? (
                <span className="ab-badge ab-badge-emerald" data-testid="settings-update-status-badge">
                  已是最新版本
                </span>
              ) : updateCheck?.error ? (
                <span className="ab-badge ab-badge-r18" data-testid="settings-update-status-badge">
                  检查失败
                </span>
              ) : (
                <span className="ab-badge" data-testid="settings-update-status-badge">
                  尚未检查
                </span>
              )}
            </div>

            <div style={{ fontSize: '12px', color: 'var(--abyss-text-secondary)', lineHeight: 1.6 }}>
              {updateCheck?.current ? (
                <>
                  当前版本：<code>v{updateCheck.current.appVersion}</code>
                  {updateCheck.current.releaseTag ? ` · Tag ${updateCheck.current.releaseTag}` : ''}
                  {updateCheck.current.gitSha ? ` · SHA ${updateCheck.current.gitSha.slice(0, 7)}` : ''}
                  {` · ${formatInstallModeLabel(updateCheck.current.installMode)}`}
                </>
              ) : (
                '点击右侧「检查更新」获取当前构建信息并对比 GitHub 最新版本。'
              )}
            </div>

            <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}>
              <span>接收开发预发布版本（Pre-release / build-N 自动构建通道）</span>
              <input
                type="checkbox"
                aria-label="开发预发布通道"
                checked={includePrerelease}
                onChange={(e) =>
                  onToggleIncludePrerelease?.((e.currentTarget as HTMLInputElement).checked)
                }
              />
            </label>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '12px', color: 'var(--abyss-text-muted)' }}>
                {updateCheck?.error
                  ? `最近错误：${updateCheck.error}`
                  : updateCheck?.checkedAt
                    ? `上次检查：${formatSyncedAt(updateCheck.checkedAt)}`
                    : '自动更新会校验 SHA-256 并完整保留本地数据目录。'}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {updateCheck?.hasUpdate && onOpenAppUpdateModal && (
                  <button
                    type="button"
                    className="ab-btn ab-btn-gold ab-btn-sm"
                    data-testid="settings-open-update-modal-btn"
                    onClick={onOpenAppUpdateModal}
                  >
                    <ArrowUpCircle size={13} />
                    <span>立即查看并更新</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ab-btn ab-btn-sm"
                  data-testid="settings-check-update-btn"
                  disabled={checkingAppUpdate}
                  onClick={() => onCheckAppUpdate?.()}
                >
                  {checkingAppUpdate ? (
                    <Loader2 size={13} className="ab-spin" />
                  ) : (
                    <RefreshCw size={13} />
                  )}
                  <span>{checkingAppUpdate ? '正在检查…' : '手动检查更新'}</span>
                </button>
              </div>
            </div>
          </section>

          {statusMsg && (
            <div
              style={{
                fontSize: '12.5px',
                color: statusIsError ? 'var(--abyss-crimson-bright)' : 'var(--abyss-gold-bright)',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              {!statusIsError && <Check size={14} />}
              <span>{statusMsg}</span>
            </div>
          )}
        </div>

        <div className="ab-modal-footer">
          <button type="button" className="ab-btn ab-btn-ghost" onClick={onClose}>
            关闭
          </button>
          <button type="button" className="ab-btn ab-btn-gold" disabled={saving} onClick={handleSave}>
            {saving ? <Loader2 size={14} className="ab-spin" /> : <Save size={14} />}
            <span>保存设置</span>
          </button>
        </div>
      </div>
    </div>
  );
}
