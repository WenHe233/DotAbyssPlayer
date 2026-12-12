import { useEffect, useRef } from 'preact/hooks';
import { History, RotateCcw, Volume2, X } from 'lucide-preact';
import type { BacklogEntry } from '../../types/contracts';
import { sliceRichHtml } from '../hud/htmlTypewriter';

export interface BacklogModalProps {
  open: boolean;
  entries: BacklogEntry[];
  showRuby: boolean;
  bilingual: boolean;
  onClose: () => void;
  onReplayVoice: (voiceUrl: string) => void;
  onJumpToCheckpoint: (checkpointId: number) => void;
}

export function BacklogModal({
  open,
  entries,
  showRuby,
  bilingual,
  onClose,
  onReplayVoice,
  onJumpToCheckpoint,
}: BacklogModalProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [open, entries.length]);

  if (!open) return null;

  return (
    <div
      className="ab-modal-backdrop"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ab-modal-panel" style={{ width: 'min(840px, 92vw)', height: 'min(760px, 86vh)' }}>
        <div className="ab-modal-header">
          <div className="ab-modal-title">
            <History size={18} />
            <span>对话历史记录 (Backlog)</span>
            <span className="ab-badge">{entries.length} 句</span>
          </div>
          <button type="button" className="ab-btn ab-btn-ghost ab-btn-sm" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="ab-modal-body" ref={scrollRef}>
          {entries.length === 0 ? (
            <div className="hub-empty-box">
              <span>当前暂无已读台词记录。</span>
            </div>
          ) : (
            <div className="backlog-list">
              {entries.map((item) => {
                const speaker = item.speakerPrimary || item.speakerJa;
                const showSub =
                  bilingual && Boolean(item.htmlSecondary) && item.htmlSecondary !== item.htmlPrimary;

                return (
                  <div key={item.id} className="backlog-item">
                    <div style={{ flex: 1, minWidth: 0 }}>
                      {speaker && (
                        <div className="backlog-speaker">
                          <span>{speaker}</span>
                          {bilingual && item.speakerJa && item.speakerJa !== speaker && (
                            <span style={{ opacity: 0.65, fontWeight: 500, marginLeft: '6px' }}>
                              ({item.speakerJa})
                            </span>
                          )}
                        </div>
                      )}

                      <div className="backlog-text">
                        <span
                          dangerouslySetInnerHTML={{
                            __html: sliceRichHtml(item.htmlPrimary, Infinity, showRuby),
                          }}
                        />
                        {item.isAiTranslated && (
                          <span title="AI 译文" style={{ marginLeft: '6px', fontSize: '12px' }}>
                            ⚡
                          </span>
                        )}
                      </div>

                      {showSub && (
                        <div
                          className="backlog-sub"
                          dangerouslySetInnerHTML={{
                            __html: sliceRichHtml(item.htmlSecondary!, Infinity, showRuby),
                          }}
                        />
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                      {item.voiceUrl && (
                        <button
                          type="button"
                          className="ab-btn ab-btn-sm"
                          onClick={() => onReplayVoice(item.voiceUrl!)}
                          title="独立重播该句角色语音（不打断背景音乐）"
                        >
                          <Volume2 size={13} />
                          <span>语音</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className="ab-btn ab-btn-ghost ab-btn-sm"
                        onClick={() => {
                          onJumpToCheckpoint(item.checkpointId);
                          onClose();
                        }}
                        title="毫秒级状态快照跳回该句时间点"
                      >
                        <RotateCcw size={13} />
                        <span>跳回此处</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
