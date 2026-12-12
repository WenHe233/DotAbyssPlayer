import { useEffect, useState } from 'preact/hooks';
import { Loader2, MessageSquare, Play, Search } from 'lucide-preact';
import { apiClient } from '../../api/client';
import { pickEpisodeTitle, pickLocalizedText } from '../../api/i18n';
import type { DisplayLanguage, EpisodeSummary, SearchResultItem } from '../../types/contracts';

const SOURCE_LABELS: Record<string, string> = {
  title: '剧集标题',
  synopsis: '官方梗概',
  character: '角色关联',
  dialogue: '剧本台词',
};

export interface GlobalSearchViewProps {
  language: DisplayLanguage;
  sfwMode: boolean;
  hideNtr: boolean;
  onPlayEpisode: (episode: EpisodeSummary, startPartIndex?: number) => void;
}

export function GlobalSearchView({
  language,
  sfwMode,
  hideNtr,
  onPlayEpisode,
}: GlobalSearchViewProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResultItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchedOnce, setSearchedOnce] = useState(false);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setResults([]);
      setSearchedOnce(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setLoading(true);
      setSearchedOnce(true);
      apiClient
        .searchLibrary({
          q,
          sfw_mode: sfwMode,
          hide_ntr: hideNtr,
          limit: 80,
        })
        .then((res) => setResults(res.items))
        .catch((err) => console.error('[GlobalSearchView] search failed:', err))
        .finally(() => setLoading(false));
    }, 260);

    return () => window.clearTimeout(timer);
  }, [query, sfwMode, hideNtr]);

  return (
    <div style={{ maxWidth: '1040px', margin: '0 auto' }}>
      <div
        style={{
          padding: '22px 24px',
          borderRadius: 'var(--abyss-radius-lg)',
          background: 'rgba(20, 17, 30, 0.85)',
          border: '1px solid var(--abyss-border)',
          marginBottom: '20px',
        }}
      >
        <div style={{ fontSize: '17px', fontWeight: 750, color: 'var(--abyss-gold-bright)', marginBottom: '10px' }}>
          深渊档案全文检索 (SQLite FTS5)
        </div>
        <div style={{ position: 'relative' }}>
          <Search
            size={18}
            style={{
              position: 'absolute',
              left: '14px',
              top: '50%',
              transform: 'translateY(-50%)',
              color: 'var(--abyss-gold)',
            }}
          />
          <input
            type="search"
            className="ab-input"
            style={{ width: '100%', padding: '12px 16px 12px 42px', fontSize: '15px' }}
            placeholder="输入中日文剧情标题、官方梗概关键词、角色名或已提取剧本中的任意台词…"
            value={query}
            onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
            autoFocus
          />
        </div>
      </div>

      {loading ? (
        <div className="hub-empty-box">
          <Loader2 size={28} className="ab-spin" color="var(--abyss-gold)" />
          <span>正在检索全库剧集与台词…</span>
        </div>
      ) : !searchedOnce ? (
        <div className="hub-empty-box">
          <MessageSquare size={34} color="var(--abyss-gold)" />
          <span>支持跨主线、活动、角色好感、换装及已缓存剧本台词的毫秒级双语全文检索。</span>
        </div>
      ) : results.length === 0 ? (
        <div className="hub-empty-box">
          <span>未找到包含「{query}」的剧集或台词。</span>
        </div>
      ) : (
        <div className="hub-episode-list">
          {results.map((item, idx) => {
            const ep = item.episode;
            const title = pickEpisodeTitle(ep, language);
            const snippet = pickLocalizedText(language, {
              ja: item.snippet_ja,
              zhHant: item.snippet_zh,
            });
            const partIndex =
              item.script_id && ep.scripts ? Math.max(0, ep.scripts.indexOf(item.script_id)) : 0;

            return (
              <div key={`${item.episode_uid}-${idx}`} className="ep-row-card">
                <div className="ep-row-main">
                  <div className="ep-row-top">
                    <span className="ab-badge ab-badge-gold">
                      {SOURCE_LABELS[item.match_source] || item.match_source}
                    </span>
                    {ep.is_r18 && <span className="ab-badge ab-badge-r18">R18</span>}
                    {ep.is_ntr && <span className="ab-badge ab-badge-ntr">⚠ NTR</span>}
                    <span className="ep-row-title">{title}</span>
                  </div>

                  {snippet && (
                    <div
                      style={{
                        marginTop: '4px',
                        padding: '8px 12px',
                        borderRadius: '6px',
                        background: 'rgba(8, 6, 14, 0.55)',
                        borderLeft: '3px solid var(--abyss-gold)',
                        fontSize: '13px',
                        color: 'var(--abyss-text-secondary)',
                      }}
                    >
                      {item.speaker_name && (
                        <strong style={{ color: 'var(--abyss-gold-bright)', marginRight: '8px' }}>
                          {item.speaker_name}:
                        </strong>
                      )}
                      <span>{snippet}</span>
                    </div>
                  )}
                </div>

                <div className="ep-row-actions">
                  <button
                    type="button"
                    className="ab-btn ab-btn-gold ab-btn-sm"
                    onClick={() => onPlayEpisode(ep, partIndex)}
                  >
                    <Play size={13} fill="currentColor" />
                    <span>{partIndex > 0 ? `播放 Part ${partIndex + 1}` : '直达播放'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
