import { useEffect, useMemo, useState } from 'preact/hooks';
import { CheckCircle2, Flame, Heart, Loader2, Play, Search, Shield, Star } from 'lucide-preact';
import { apiClient } from '../../api/client';
import { pickEpisodeSynopsis, pickEpisodeTitle, pickLocalizedText } from '../../api/i18n';
import type { DisplayLanguage, EpisodeSummary } from '../../types/contracts';

type NtrFilterMode = 'all' | 'pure_only' | 'ntr_only';

export interface MemoryGalleryViewProps {
  language: DisplayLanguage;
  sfwMode: boolean;
  hideNtr: boolean;
  onToggleHideNtr: (next: boolean) => void;
  onDisableSfw: () => void;
  onPlayEpisode: (episode: EpisodeSummary, startPartIndex?: number) => void;
  onToggleFavorite: (episode: EpisodeSummary) => void;
  refreshTick: number;
}

export function MemoryGalleryView({
  language,
  sfwMode,
  hideNtr,
  onToggleHideNtr,
  onDisableSfw,
  onPlayEpisode,
  onToggleFavorite,
  refreshTick,
}: MemoryGalleryViewProps) {
  const [episodes, setEpisodes] = useState<EpisodeSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [ntrMode, setNtrMode] = useState<NtrFilterMode>(hideNtr ? 'pure_only' : 'all');
  const [onlySkin, setOnlySkin] = useState(false);
  const [onlyTranslated, setOnlyTranslated] = useState(false);
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const [search, setSearch] = useState('');

  useEffect(() => {
    setNtrMode(hideNtr ? 'pure_only' : 'all');
  }, [hideNtr]);

  useEffect(() => {
    if (sfwMode) {
      setEpisodes([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    apiClient
      .listEpisodes({
        is_r18: true,
        sfw_mode: false,
        only_translated: onlyTranslated || undefined,
        only_favorites: onlyFavorites || undefined,
        limit: 400,
      })
      .then((res) => {
        if (!cancelled) setEpisodes(res.items);
      })
      .catch((err) => console.error('[MemoryGalleryView] load failed:', err))
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sfwMode, onlyTranslated, onlyFavorites, refreshTick]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return episodes.filter((ep) => {
      if (ntrMode === 'pure_only' && ep.is_ntr) return false;
      if (ntrMode === 'ntr_only' && !ep.is_ntr) return false;
      if (onlySkin && ep.section !== 'character_skin') return false;
      if (q) {
        const hay = `${ep.episode_uid} ${ep.title_ja} ${ep.title_zh_hans || ''} ${
          ep.title_zh_hant || ''
        } ${ep.character_name_ja || ''} ${ep.character_name_zh || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [episodes, ntrMode, onlySkin, search]);

  if (sfwMode) {
    return (
      <div className="hub-empty-box">
        <Shield size={40} color="var(--abyss-emerald)" />
        <div style={{ fontSize: '17px', fontWeight: 750, color: 'var(--abyss-text)' }}>
          SFW 全年龄安全模式已开启
        </div>
        <div>寝室回想画廊与 R18 CG 缩略图当前已全局隐藏。</div>
        <button type="button" className="ab-btn ab-btn-crimson" onClick={onDisableSfw}>
          关闭 SFW 模式以浏览寝室回想
        </button>
      </div>
    );
  }

  return (
    <div>
      <div className="hub-filter-bar">
        <div className="hub-chip-group">
          <button
            type="button"
            className={`hub-chip${ntrMode === 'all' ? ' active' : ''}`}
            onClick={() => {
              setNtrMode('all');
              if (hideNtr) onToggleHideNtr(false);
            }}
          >
            全部 ({episodes.length})
          </button>
          <button
            type="button"
            className={`hub-chip${ntrMode === 'pure_only' ? ' active' : ''}`}
            onClick={() => {
              setNtrMode('pure_only');
              if (!hideNtr) onToggleHideNtr(true);
            }}
          >
            <Heart size={12} /> 仅纯爱 (屏蔽 NTR)
          </button>
          <button
            type="button"
            className={`hub-chip${ntrMode === 'ntr_only' ? ' active' : ''}`}
            onClick={() => {
              setNtrMode('ntr_only');
              if (hideNtr) onToggleHideNtr(false);
            }}
          >
            ⚠ 仅 NTR 标签
          </button>
          <button
            type="button"
            className={`hub-chip${onlySkin ? ' active' : ''}`}
            onClick={() => setOnlySkin((v) => !v)}
          >
            换装专属寝室
          </button>
          <button
            type="button"
            className={`hub-chip${onlyTranslated ? ' active' : ''}`}
            onClick={() => setOnlyTranslated((v) => !v)}
          >
            已汉化
          </button>
          <button
            type="button"
            className={`hub-chip${onlyFavorites ? ' active' : ''}`}
            onClick={() => setOnlyFavorites((v) => !v)}
          >
            <Star size={12} /> 收藏
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span style={{ fontSize: '12px', color: 'var(--abyss-text-muted)' }}>
            显示 {filtered.length} / {episodes.length} 话
          </span>
          <div style={{ position: 'relative', width: '230px' }}>
            <Search
              size={14}
              style={{
                position: 'absolute',
                left: '10px',
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--abyss-text-muted)',
              }}
            />
            <input
              type="search"
              className="ab-input"
              style={{ width: '100%', paddingLeft: '30px', paddingTop: '6px', paddingBottom: '6px' }}
              placeholder="筛选角色 / 剧情标题…"
              value={search}
              onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
        </div>
      </div>

      {loading ? (
        <div className="hub-empty-box">
          <Loader2 size={28} className="ab-spin" color="var(--abyss-crimson-bright)" />
          <span>正在加载 258 话寝室回想画廊…</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="hub-empty-box">
          <Flame size={34} color="var(--abyss-crimson-bright)" />
          <span>当前筛选条件下没有匹配的寝室剧集。</span>
        </div>
      ) : (
        <div className="gallery-grid">
          {filtered.map((ep) => {
            const title = pickEpisodeTitle(ep, language);
            const synopsis = pickEpisodeSynopsis(ep, language);
            const charaName = pickLocalizedText(language, {
              ja: ep.character_name_ja,
              zhHant: ep.character_name_zh,
            });
            const unlockLabel = pickLocalizedText(language, {
              ja: ep.unlock_label_ja,
              zhHant: ep.unlock_label_zh,
            });
            const hasPart2 = ep.scripts.length >= 2;

            return (
              <article key={ep.episode_uid} className="gallery-card">
                <div className="gallery-thumb-box">
                  {ep.thumbnail_url ? (
                    <img
                      className="gallery-thumb-img"
                      src={ep.thumbnail_url}
                      alt={title}
                      loading="lazy"
                      onError={(e) => {
                        (e.currentTarget as HTMLImageElement).style.display = 'none';
                      }}
                    />
                  ) : (
                    <div
                      style={{
                        height: '100%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: 'var(--abyss-text-muted)',
                        fontSize: '12px',
                      }}
                    >
                      Live2D H Memory
                    </div>
                  )}

                  <div className="gallery-top-badges">
                    <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                      {charaName && <span className="ab-badge ab-badge-gold">{charaName}</span>}
                      {ep.section === 'character_skin' && (
                        <span className="ab-badge ab-badge-violet">换装</span>
                      )}
                      {ep.is_ntr && <span className="ab-badge ab-badge-ntr">⚠ NTR</span>}
                    </div>

                    <div style={{ display: 'flex', gap: '5px', pointerEvents: 'auto' }}>
                      {ep.is_cached && (
                        <span className="ab-badge ab-badge-emerald">
                          <CheckCircle2 size={11} />
                        </span>
                      )}
                      <button
                        type="button"
                        className="ab-btn ab-btn-sm"
                        style={{
                          padding: '3px 7px',
                          background: 'rgba(10,8,16,0.78)',
                          color: ep.is_favorite ? 'var(--abyss-gold-bright)' : 'var(--abyss-text)',
                        }}
                        onClick={() => onToggleFavorite(ep)}
                      >
                        <Star size={12} fill={ep.is_favorite ? 'currentColor' : 'none'} />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="gallery-card-body">
                  <div className="gallery-card-title">{title}</div>
                  {synopsis && (
                    <p className="ep-row-synopsis" style={{ margin: 0, fontSize: '12px' }}>
                      {synopsis}
                    </p>
                  )}

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
                    {unlockLabel && <span className="ab-badge">{unlockLabel}</span>}
                    {ep.zh_script_coverage && (
                      <span
                        className={`ab-badge ${
                          !ep.zh_script_coverage.startsWith('0/') ? 'ab-badge-emerald' : ''
                        }`}
                      >
                        汉化 {ep.zh_script_coverage}
                      </span>
                    )}
                  </div>

                  <div className="gallery-card-actions">
                    <button
                      type="button"
                      className="ab-btn ab-btn-sm"
                      onClick={() => onPlayEpisode(ep, 0)}
                      title="从 Part 1 前戏 → Part 2 Live2D H → Part 3 事后 完整连播"
                    >
                      <Play size={12} fill="currentColor" />
                      <span>完整连播 (1→3)</span>
                    </button>
                    <button
                      type="button"
                      className="ab-btn ab-btn-crimson ab-btn-sm"
                      disabled={!hasPart2}
                      onClick={() => onPlayEpisode(ep, 1)}
                      title="直接跳入 Part 2 Live2D 动态 H 本篇"
                    >
                      <Flame size={12} />
                      <span>直达 Part 2 H</span>
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
