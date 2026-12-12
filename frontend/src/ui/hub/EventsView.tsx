import { useEffect, useMemo, useState } from 'preact/hooks';
import { Download, Loader2, Sparkles } from 'lucide-preact';
import { apiClient } from '../../api/client';
import { pickCollectionTitle } from '../../api/i18n';
import type {
  DisplayLanguage,
  EpisodeSummary,
  StoryCollectionSummary,
} from '../../types/contracts';
import { EpisodeRowCard } from './EpisodeRowCard';

type EventCategoryTab = 'story_event' | 'hunt_event' | 'training_speed' | 'side' | 'other';

export interface EventsViewProps {
  collections: StoryCollectionSummary[];
  language: DisplayLanguage;
  sfwMode: boolean;
  onPlayEpisode: (episode: EpisodeSummary, startPartIndex?: number) => void;
  onToggleFavorite: (episode: EpisodeSummary) => void;
  onQueueCollectionDownload: (collectionId: string, title: string) => void;
  refreshTick: number;
}

export function EventsView({
  collections,
  language,
  sfwMode,
  onPlayEpisode,
  onToggleFavorite,
  onQueueCollectionDownload,
  refreshTick,
}: EventsViewProps) {
  const [subTab, setSubTab] = useState<EventCategoryTab>('story_event');
  const [selectedId, setSelectedId] = useState<string>('');
  const [episodes, setEpisodes] = useState<EpisodeSummary[]>([]);
  const [loading, setLoading] = useState(false);

  const filteredCollections = useMemo(() => {
    return collections
      .filter((col) => {
        if (subTab === 'side') return col.section === 'side';
        if (subTab === 'other') return col.section === 'other';
        if (col.section !== 'event') return false;
        if (subTab === 'story_event') {
          return (
            !col.sub_type ||
            col.sub_type === 'story_event' ||
            !['hunt_event', 'training_event', 'speedrun_event'].includes(col.sub_type)
          );
        }
        if (subTab === 'hunt_event') return col.sub_type === 'hunt_event';
        if (subTab === 'training_speed') {
          return col.sub_type === 'training_event' || col.sub_type === 'speedrun_event';
        }
        return false;
      })
      .sort((a, b) => a.display_order - b.display_order);
  }, [collections, subTab]);

  useEffect(() => {
    if (filteredCollections.length > 0 && !filteredCollections.some((c) => c.id === selectedId)) {
      setSelectedId(filteredCollections[0].id);
    } else if (filteredCollections.length === 0) {
      setSelectedId('');
      setEpisodes([]);
    }
  }, [filteredCollections, selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    setLoading(true);
    apiClient
      .listEpisodes({
        collection_id: selectedId,
        sfw_mode: sfwMode,
        limit: 200,
      })
      .then((res) => {
        if (!cancelled) setEpisodes(res.items);
      })
      .catch((err) => {
        console.error('[EventsView] load episodes failed:', err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, sfwMode, refreshTick]);

  const activeCol = filteredCollections.find((c) => c.id === selectedId) ?? null;

  const subTabs: Array<{ key: EventCategoryTab; label: string }> = [
    { key: 'story_event', label: '剧情活动' },
    { key: 'hunt_event', label: '镜影讨伐' },
    { key: 'training_speed', label: '育成 & 竞速' },
    { key: 'side', label: '常驻支线' },
    { key: 'other', label: '纪念 & 特辑' },
  ];

  return (
    <div>
      <div className="hub-filter-bar">
        <div className="hub-chip-group">
          {subTabs.map((t) => (
            <button
              key={t.key}
              type="button"
              className={`hub-chip${subTab === t.key ? ' active' : ''}`}
              onClick={() => setSubTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <span style={{ fontSize: '12px', color: 'var(--abyss-text-muted)' }}>
          当前分栏共 {filteredCollections.length} 项专题
        </span>
      </div>

      {filteredCollections.length === 0 ? (
        <div className="hub-empty-box">
          <Sparkles size={32} color="var(--abyss-gold)" />
          <span>该活动分栏暂无记录，或尚未同步图鉴数据。</span>
        </div>
      ) : (
        <div className="hub-split-layout">
          <aside className="hub-collection-list">
            {filteredCollections.map((col) => {
              const title = pickCollectionTitle(col, language);
              const cover = col.banner_url || col.cover_url;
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
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
                      {col.logo_url && (
                        <img
                          className="hub-collection-logo"
                          src={col.logo_url}
                          alt=""
                          loading="lazy"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).style.display = 'none';
                          }}
                        />
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div className="hub-collection-title">{title}</div>
                        {col.open_at && (
                          <div className="hub-collection-sub">{col.open_at.slice(0, 10)}</div>
                        )}
                      </div>
                    </div>
                    {col.episode_count !== undefined && (
                      <span className="ab-badge ab-badge-gold">{col.episode_count} 话</span>
                    )}
                  </div>
                </div>
              );
            })}
          </aside>

          <section className="hub-episode-panel">
            <div className="hub-panel-head">
              <div>
                <div className="hub-panel-title">
                  {activeCol ? pickCollectionTitle(activeCol, language) : '活动剧集'}
                </div>
                {activeCol && language !== 'ja' && activeCol.title_ja && (
                  <div style={{ fontSize: '12px', color: 'var(--abyss-text-muted)', marginTop: '2px' }}>
                    {activeCol.title_ja}
                  </div>
                )}
              </div>
              {activeCol && (
                <button
                  type="button"
                  className="ab-btn ab-btn-sm"
                  onClick={() =>
                    onQueueCollectionDownload(activeCol.id, pickCollectionTitle(activeCol, language))
                  }
                >
                  <Download size={13} />
                  <span>离线缓存本活动</span>
                </button>
              )}
            </div>

            {loading ? (
              <div className="hub-empty-box" style={{ border: 'none' }}>
                <Loader2 size={26} className="ab-spin" color="var(--abyss-gold)" />
                <span>正在读取活动剧情…</span>
              </div>
            ) : episodes.length === 0 ? (
              <div className="hub-empty-box">
                <span>暂无可显示的活动剧集。</span>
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
      )}
    </div>
  );
}
