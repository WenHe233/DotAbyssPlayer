import type { SelectChoice } from '../../types/contracts';

export interface SelectOverlayProps {
  choices: SelectChoice[];
  bilingual: boolean;
  onSelect: (label: string) => void;
}

export function SelectOverlay({ choices, bilingual, onSelect }: SelectOverlayProps) {
  if (!choices || choices.length === 0) {
    return null;
  }

  return (
    <div
      className="hud-select-overlay"
      onClick={(e) => {
        e.stopPropagation();
      }}
    >
      <div className="hud-choice-box">
        {choices.map((c) => {
          const text = c.textPrimary || c.textJa;
          const showJa = bilingual && c.textJa && c.textJa !== text;
          return (
            <button
              key={`${c.index}-${c.label}`}
              type="button"
              className="hud-choice-btn"
              onClick={() => onSelect(c.label)}
            >
              <div className="hud-choice-primary">{text}</div>
              {showJa && <div className="hud-choice-sub">{c.textJa}</div>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
