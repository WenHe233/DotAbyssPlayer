import { CheckCircle2, Flame, Layers, Mic, Play, Sparkles, Star } from 'lucide-preact';
import { pickEpisodeSynopsis, pickEpisodeTitle, pickLocalizedText } from '../../api/i18n';
import type { DisplayLanguage, EpisodeSummary } from '../../types/contracts';

export interface EpisodeRowCardProps {
  episode: EpisodeSummary;
  language: DisplayLanguage;
  sfwMode: boolean;
  showCharacterBadge?: boolean;
  onPlay: (episode: EpisodeSummary, startPartIndex?: number) => void;
  onToggleFavorite?: (episode: EpisodeSummary) => void;
}

export function EpisodeRowCard({
  episode,
  language,
  sfwMode,
  showCharacterBadge = false,
  onPlay,
  onToggleFavorite,
}: EpisodeRowCardProps) {
  const title = pickEpisodeTitle(episode, language);
  const synopsis = pickEpisodeSynopsis(episode, language);
  const showJaSub = language !== 'ja' && episode.title_ja && episode.title_ja !== title;

  const charaLabel = showCharacterBadge
    ? pickLocalizedText(language, {
        ja: episode.character_name_ja,
        zhHant: episode.character_name_zh,
      })
    : '';

  const unlockLabel = pickLocalizedText(language, {
    ja: episode.unlock_label_ja,
    zhHant: episode.unlock_label_zh,
  });

  const canJumpPart2H = episode.is_r18 && episode.scripts.length >= 2 && !sfwMode;
  const showThumb = Boolean(episode.thumbnail_url) && !(sfwMode && episode.is_r18);

  return (
    <article className="ep-row-card">
      {showThumb && (
        <div className="ep-row-thumb-wrap">
          <img
            className="ep-row-thumb"
            src={episode.thumbnail_url!}
            alt={title}
            loading="lazy"
            onError={(e) => {
              (e.currentTarget.parentElement as HTMLElement).style.display = 'none';
            }}
          />
        </div>
      )}

      <div className="ep-row-main">
        <div className="ep-row-top">
          <span className="ep-row-no">第 {episode.episode_no} 话</span>
          {charaLabel && <span className="ab-badge ab-badge-gold">{charaLabel}</span>}
          <span className="ep-row-title">{title}</span>
          {showJaSub && <span className="ep-row-ja-sub">({episode.title_ja})</span>}
        </div>

        {synopsis && <p className="ep-row-synopsis" style={{ margin: 0 }}>{synopsis}</p>}

        <div className="ep-row-badges">
          {episode.is_r18 && <span className="ab-badge ab-badge-r18">R18</span>}
          {episode.is_ntr && <span className="ab-badge ab-badge-ntr">⚠ NTR</span>}
          {episode.scripts.length > 1 && (
            <span className="ab-badge ab-badge-violet" title={episode.scripts.join(' → ')}>
              <Layers size={11} /> {episode.scripts.length}段连播
            </span>
          )}
          {episode.has_live2d && (
            <span className="ab-badge ab-badge-crimson" style={{ borderColor: 'rgba(244,91,122,0.4)' }}>
              <Sparkles size={11} /> Live2D
            </span>
          )}
          {episode.has_dot_stage && <span className="ab-badge ab-badge-cyan">2.5D 像素舞台</span>}
          {episode.has_voice && (
            <span className="ab-badge">
              <Mic size={11} /> 语音
            </span>
          )}
          {episode.zh_script_coverage && (
            <span
              className={`ab-badge ${
                episode.is_translated || !episode.zh_script_coverage.startsWith('0/')
                  ? 'ab-badge-emerald'
                  : ''
              }`}
            >
              汉化 {episode.zh_script_coverage}
            </span>
          )}
          {unlockLabel && <span className="ab-badge">解锁：{unlockLabel}</span>}
          {episode.is_cached && (
            <span className="ab-badge ab-badge-emerald">
              <CheckCircle2 size={11} /> 已就绪
            </span>
          )}
          {episode.is_read && <span className="ab-badge ab-badge-gold">已读</span>}
        </div>
      </div>

      <div className="ep-row-actions">
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          {onToggleFavorite && (
            <button
              type="button"
              className="ab-btn ab-btn-ghost ab-btn-sm"
              onClick={() => onToggleFavorite(episode)}
              title={episode.is_favorite ? '取消收藏' : '加入收藏'}
              style={{ color: episode.is_favorite ? 'var(--abyss-gold-bright)' : undefined }}
            >
              <Star size={14} fill={episode.is_favorite ? 'currentColor' : 'none'} />
            </button>
          )}
          <button
            type="button"
            className="ab-btn ab-btn-gold ab-btn-sm"
            onClick={() => onPlay(episode, 0)}
          >
            <Play size={13} fill="currentColor" />
            <span>{episode.scripts.length > 1 ? '完整播放' : '播放'}</span>
          </button>
        </div>

        {canJumpPart2H && (
          <button
            type="button"
            className="ab-btn ab-btn-crimson ab-btn-sm"
            onClick={() => onPlay(episode, 1)}
            title="直接切入第 2 段 Live2D 动态 H 本篇"
          >
            <Flame size={13} />
            <span>直达 Part 2 H</span>
          </button>
        )}
      </div>
    </article>
  );
}
