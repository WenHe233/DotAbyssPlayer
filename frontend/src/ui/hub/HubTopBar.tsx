import {
  ArrowUpCircle,
  BookOpen,
  Download,
  Flame,
  Globe,
  Library,
  Search,
  Settings,
  Shield,
  ShieldOff,
  Sparkles,
  Users,
} from 'lucide-preact';
import type { DisplayLanguage, DownloadJobInfo, LibraryOverview } from '../../types/contracts';

export type HubTabKey = 'main' | 'events' | 'characters' | 'gallery' | 'lore' | 'search';

export interface HubTopBarProps {
  activeTab: HubTabKey;
  onSelectTab: (tab: HubTabKey) => void;
  language: DisplayLanguage;
  onChangeLanguage: (lang: DisplayLanguage) => void;
  sfwMode: boolean;
  onToggleSfw: () => void;
  activeJobs: DownloadJobInfo[];
  overview: LibraryOverview | null;
  onOpenJobs: () => void;
  onOpenSettings: () => void;
  updateAvailable?: boolean;
  latestUpdateTag?: string | null;
  onOpenUpdater?: () => void;
}

export function HubTopBar({
  activeTab,
  onSelectTab,
  language,
  onChangeLanguage,
  sfwMode,
  onToggleSfw,
  activeJobs,
  overview,
  onOpenJobs,
  onOpenSettings,
  updateAvailable = false,
  latestUpdateTag = null,
  onOpenUpdater,
}: HubTopBarProps) {
  const runningJobs = activeJobs.filter((j) => j.status === 'running' || j.status === 'queued');
  const leadJob = runningJobs[0];

  const tabs: Array<{ key: HubTabKey; label: string; icon: preact.ComponentChildren; r18Only?: boolean }> = [
    { key: 'main', label: '主线剧情', icon: <BookOpen size={15} /> },
    { key: 'events', label: '活动与支线', icon: <Sparkles size={15} /> },
    { key: 'characters', label: '角色图鉴', icon: <Users size={15} /> },
    ...(!sfwMode
      ? [{ key: 'gallery' as const, label: '寝室回想', icon: <Flame size={15} />, r18Only: true }]
      : []),
    { key: 'lore', label: '世界观辞典', icon: <Library size={15} /> },
    { key: 'search', label: '全局检索', icon: <Search size={15} /> },
  ];

  return (
    <header className="hub-topbar">
      <div className="hub-brand">
        <div className="hub-brand-emblem">
          <Globe size={18} />
        </div>
        <div className="hub-brand-titles">
          <div className="hub-brand-main">DOT ABYSS ARCHIVE</div>
          <div className="hub-brand-sub">
            {overview
              ? `共 ${overview.total_episodes} 话 · 已缓存 ${overview.cached_episodes} 话${
                  overview.asset_version ? ` · v${overview.asset_version}` : ''
                }`
              : 'ドットアビス 剧情图鉴播放器'}
          </div>
        </div>
      </div>

      <nav className="hub-nav-tabs" aria-label="图鉴主导航">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            className={`hub-nav-tab${activeTab === tab.key ? ' active' : ''}${tab.r18Only ? ' r18-tab' : ''}`}
            onClick={() => onSelectTab(tab.key)}
          >
            {tab.icon}
            <span>{tab.label}</span>
          </button>
        ))}
      </nav>

      <div className="hub-actions">
        <div className="hub-lang-pill" title="切换主显示语言">
          {(
            [
              { code: 'zh-Hans', label: '简' },
              { code: 'zh-Hant', label: '繁' },
              { code: 'ja', label: '日' },
            ] as const
          ).map((item) => (
            <button
              key={item.code}
              type="button"
              className={`hub-lang-btn${language === item.code ? ' active' : ''}`}
              onClick={() => onChangeLanguage(item.code)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          className={`hub-sfw-pill ${sfwMode ? 'sfw-on' : 'sfw-off'}`}
          onClick={onToggleSfw}
          title={
            sfwMode
              ? '当前为 SFW 全年龄安全模式（隐藏 R18 剧集、寝室画廊与 X 立牌）— 点击切换完整版'
              : '当前显示完整内容（含 R18 剧集）— 点击一键开启 SFW 全年龄安全隐藏'
          }
        >
          {sfwMode ? <Shield size={14} /> : <ShieldOff size={14} />}
          <span>{sfwMode ? 'SFW 全年龄' : 'R18 显示'}</span>
        </button>

        <button
          type="button"
          className="hub-job-pill"
          onClick={onOpenJobs}
          title="打开下载与本地客户端缓存管理中心"
        >
          <Download size={14} />
          {leadJob ? (
            <>
              <span>{leadJob.title || leadJob.kind}</span>
              <span className="hub-job-mini-bar">
                <span style={{ width: `${Math.max(4, Math.min(100, leadJob.progress || 0))}%` }} />
              </span>
              <span>{Math.round(leadJob.progress || 0)}%</span>
            </>
          ) : (
            <span>数据与缓存</span>
          )}
        </button>

        {updateAvailable && onOpenUpdater && (
          <button
            type="button"
            className="ab-btn ab-btn-gold ab-btn-sm"
            data-testid="hub-update-badge"
            style={{ whiteSpace: 'nowrap', padding: '5px 9px' }}
            onClick={onOpenUpdater}
            title={`发现新版本${latestUpdateTag ? ` ${latestUpdateTag}` : ''} — 点击查看更新详情`}
          >
            <ArrowUpCircle size={14} />
            <span>有更新</span>
          </button>
        )}

        <button
          type="button"
          className="ab-btn ab-btn-sm"
          onClick={onOpenSettings}
          title="系统与游戏目录设置"
        >
          <Settings size={15} />
          <span>设置</span>
        </button>
      </div>
    </header>
  );
}
