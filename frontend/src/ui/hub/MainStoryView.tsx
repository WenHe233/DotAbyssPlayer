import { useEffect, useMemo, useState } from 'preact/hooks';
import { BookOpen, Download, Loader2 } from 'lucide-preact';
import { apiClient } from '../../api/client';
import { pickCollectionSubtitle, pickCollectionTitle } from '../../api/i18n';
import type {
  DisplayLanguage,
  EpisodeSummary,
  StoryCollectionSummary,
} from '../../types/contracts';
import { EpisodeRowCard } from './EpisodeRowCard';

export interface MainStoryViewProps {
  collections: StoryCollectionSummary[];
  language: DisplayLanguage;
  sfwMode: boolean;
  onPlayEpisode: (episode: EpisodeSummary, startPartIndex?: number) => void;
  onToggleFavorite: (episode: EpisodeSummary) => void;
  onQueueCollectionDownload: (collectionId: string, title: string) => void;
  refreshTick: number;
}

export function MainStoryView({
  collections,
  language,
  sfwMode,
  onPlayEpisode,
  onToggleFavorite,
  onQueueCollectionDownload,
  refreshTick,
}: MainStoryViewProps) {
  const mainCollections = useMemo(
    () =>
      collections
        .filter((c) => c.section === 'main' || c.section === 'prologue')
        .sort((a, b) => a.display_order - b.display_order),
    [collections]
  );

  const [selectedId, setSelectedId] = useState<string>('');
  const [episodes, setEpisodes] = useState<EpisodeSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [onlyTranslated, setOnlyTranslated] = useState(false);

  useEffect(() => {
    if (!selectedId && mainCollections.length > 0) {
      setSelectedId(mainCollections[0].id);
    } else if (selectedId && mainCollections.length > 0 && !mainCollections.some((c) => c.id === selectedId)) {
      setSelectedId(mainCollections[0].id);
    }
  }, [mainCollections, selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    setLoading(true);
    apiClient
      .listEpisodes({
        collection_id: selectedId,
        sfw_mode: sfwMode,
        only_translated: onlyTranslated || undefined,
        limit: 300,
      })
      .then((res) => {
        if (!cancelled) setEpisodes(res.items);
      })
      .catch((err) => {
        console.error('[MainStoryView] load episodes failed:', err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedId, sfwMode, onlyTranslated, refreshTick]);

  const activeCol = mainCollections.find((c) => c.id === selectedId) ?? null;

  if (mainCollections.length === 0) {
    return (
      <div className="hub-empty-box">
        <BookOpen size={36} color="var(--abyss-gold)" />
        <div style={{ fontSize: '16px', fontWeight: 700, color: 'var(--abyss-text)' }}>
          尚未载入主线章节目录
        </div>
        <div>请点击上方「立即同步图鉴索引」从本地游戏客户端缓存或云端拉取最新主数据。</div>
      </div>
    );
  }

  return (
    <div className="hub-split-layout">
      <aside className="hub-collection-list">
        {mainCollections.map((col) => {
          const title = pickCollectionTitle(col, language);
          const sub = pickCollectionSubtitle(col, language);
          const cover = col.cover_url || col.banner_url;
          const active = col.id === selectedId;
          return (
            <div
              key={col.id}
              className={`hub-collection-card${active ? ' active' : ''}`}
              onClick={() => setSelectedId(col.id)}
            >
              {cover && (
                <img
                  className="hub-collection-cover"
                  src={cover}
                  alt={title}
                  loading="lazy"
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).style.display = 'none';
                  }}
                />
              )}
              <div className="hub-collection-scrim" />
              <div className="hub-collection-body">
                <div>
                  <div className="hub-collection-title">{title}</div>
                  {sub && <div className="hub-collection-sub">{sub}</div>}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '4px' }}>
                  {col.episode_count !== undefined && (
                    <span className="ab-badge ab-badge-gold">{col.episode_count} 话</span>
                  )}
                  {col.cached_count !== undefined && col.cached_count > 0 && (
                    <span className="ab-badge ab-badge-emerald">已存 {col.cached_count}</span>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </aside>

      <section className="hub-episode-panel">
        <div className="hub-panel-head">
          <div>
            <div className="hub-panel-title">
              {activeCol ? pickCollectionTitle(activeCol, language) : '章节剧集'}
            </div>
            {activeCol && language !== 'ja' && activeCol.title_ja && (
              <div style={{ fontSize: '12px', color: 'var(--abyss-text-muted)', marginTop: '2px' }}>
                {activeCol.title_ja}
              </div>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <button
              type="button"
              className={`hub-chip${onlyTranslated ? ' active' : ''}`}
              onClick={() => setOnlyTranslated((v) => !v)}
            >
              仅看已汉化
            </button>
            {activeCol && (
              <button
                type="button"
                className="ab-btn ab-btn-sm"
                onClick={() =>
                  onQueueCollectionDownload(activeCol.id, pickCollectionTitle(activeCol, language))
                }
                title="将本章全部剧集加入后台离线提取队列"
              >
                <Download size={13} />
                <span>离线缓存本章</span>
              </button>
            )}
          </div>
        </div>

        {loading ? (
          <div className="hub-empty-box" style={{ border: 'none' }}>
            <Loader2 size={26} className="ab-spin" color="var(--abyss-gold)" />
            <span>正在读取章节剧集…</span>
          </div>
        ) : episodes.length === 0 ? (
          <div className="hub-empty-box">
            <span>当前筛选条件下暂无剧集。</span>
          </div>
        ) : (
          <div className="hub-episode-list">
            {episodes.map((ep) => (
              <EpisodeRowCard
                key={ep.episode_uid}
                episode={ep}
                language={language}
                sfwMode={sfwMode}
                onPlay={onPlayEpisode}
                onToggleFavorite={onToggleFavorite}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
