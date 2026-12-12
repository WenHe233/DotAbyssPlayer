import { ChevronDown } from 'lucide-preact';
import type { DialogueHudState } from '../../types/contracts';
import { sliceRichHtml } from './htmlTypewriter';

export interface DialogBoxProps {
  dialogue: DialogueHudState;
  hasActiveBalloons: boolean;
  showRuby: boolean;
  bilingual: boolean;
  isUiHidden: boolean;
  onAdvance: () => void;
}

export function DialogBox({
  dialogue,
  hasActiveBalloons,
  showRuby,
  bilingual,
  isUiHidden,
  onAdvance,
}: DialogBoxProps) {
  const fadeAlpha = Math.max(
    0,
    Math.min(1, dialogue.windowFadeAlpha ?? (dialogue.visible ? 1 : 0))
  );

  if (
    isUiHidden ||
    (!dialogue.visible && fadeAlpha <= 0.001) ||
    dialogue.kind === 'none' ||
    (dialogue.kind === 'dotmessage' && hasActiveBalloons)
  ) {
    return null;
  }

  const fullPrimaryHtml = sliceRichHtml(dialogue.htmlPrimary, Infinity, showRuby);
  const livePrimaryHtml = dialogue.isTyping
    ? sliceRichHtml(dialogue.htmlPrimary, dialogue.revealedChars, showRuby)
    : fullPrimaryHtml;

  const showSecondary =
    bilingual &&
    Boolean(dialogue.htmlSecondary) &&
    dialogue.htmlSecondary !== dialogue.htmlPrimary;

  const isNarrationCenter = dialogue.kind === 'narration_center';
  const isNarrationUnder = dialogue.kind === 'narration_under';
  const isNarration = isNarrationCenter || isNarrationUnder;

  const speaker = isNarration ? '' : dialogue.speakerPrimary || dialogue.speakerJa;
  const showSpeakerJaSub =
    !isNarration &&
    bilingual &&
    dialogue.speakerJa &&
    dialogue.speakerPrimary &&
    dialogue.speakerJa !== dialogue.speakerPrimary;

  return (
    <div
      className={`hud-dialogue-wrap alpha-${dialogue.windowAlpha} mode-${dialogue.uiMode}${
        isNarrationCenter ? ' narration-center' : ''
      }${isNarrationUnder ? ' narration-under' : ''}`}
      style={{
        opacity: fadeAlpha,
        pointerEvents: dialogue.visible && fadeAlpha > 0.001 ? 'auto' : 'none',
      }}
      onClick={(e) => {
        e.stopPropagation();
        onAdvance();
      }}
    >
      <div className={`hud-dialogue-frame mode-${dialogue.uiMode}`}>
        {/* Normal Mode: Speaker Name + 1539x3 Purple-Indigo Divider Line (`rgba(106,86,227,0.702)`) */}
        {!isNarration && (
          <div className="hud-speaker-header" key={`spk_${dialogue.lineId ?? 0}`}>
            {speaker ? (
              <div className="hud-speaker-name">
                <span>{speaker}</span>
                {showSpeakerJaSub && (
                  <span className="hud-speaker-ja">({dialogue.speakerJa})</span>
                )}
              </div>
            ) : (
              <div className="hud-speaker-name is-empty" aria-hidden="true">
                &nbsp;
              </div>
            )}
            {dialogue.uiMode !== 'ADULT' && <div className="hud-message-divider" />}
          </div>
        )}

        <div
          className={`hud-dialogue-body font-${dialogue.fontSize}`}
          key={`line_${dialogue.lineId ?? 0}`}
        >
          <div className="hud-dialogue-primary-grid">
            <div
              className="hud-dialogue-sizer"
              aria-hidden="true"
              dangerouslySetInnerHTML={{ __html: fullPrimaryHtml }}
            />
            <div className="hud-dialogue-primary">
              <span dangerouslySetInnerHTML={{ __html: livePrimaryHtml }} />
              {dialogue.isAiTranslated && !dialogue.isTyping && (
                <span
                  title="AI 辅助译文"
                  style={{
                    marginLeft: '6px',
                    fontSize: '0.75em',
                    color: 'var(--abyss-gold-bright)',
                    opacity: 0.9,
                  }}
                >
                  ⚡
                </span>
              )}
            </div>
          </div>

          {showSecondary && (
            <div
              className="hud-dialogue-secondary"
              style={{ visibility: dialogue.isTyping ? 'hidden' : 'visible' }}
              dangerouslySetInnerHTML={{
                __html: sliceRichHtml(dialogue.htmlSecondary!, Infinity, showRuby),
              }}
            />
          )}
        </div>

        {dialogue.visible && !dialogue.isTyping && dialogue.totalChars > 0 && (
          <div className="hud-next-indicator" aria-hidden="true">
            <ChevronDown size={18} strokeWidth={2.6} />
          </div>
        )}
      </div>
    </div>
  );
}
