import { useState } from 'preact/hooks';
import {
  ArrowLeft,
  Camera,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FastForward,
  Grid,
  History,
  Play,
  Sliders,
  Sparkles,
  Star,
  Volume2,
  VolumeX,
} from 'lucide-preact';
import type {
  AudioSettings,
  DisplayLanguage,
  I18nDisplaySettings,
  RuntimeHudState,
} from '../../types/contracts';

const AUTO_SPEEDS = [0.75, 1.0, 1.5, 2.0];

export interface PlayerControlsProps {
  episodeTitle: string;
  isR18: boolean;
  isFavorite: boolean;
  hudState: RuntimeHudState;
  audioSettings: AudioSettings;
  i18nSettings: I18nDisplaySettings;
  aiTranslating: boolean;
  onExit: () => void;
  onPrev: () => void;
  onNext: () => void;
  onJumpToPart: (partIndex: number) => void;
  onToggleAuto: () => void;
  onCycleAutoSpeed: (nextSpeed: number) => void;
  onToggleSkip: () => void;
  onToggleUiHidden: (hidden: boolean) => void;
  onToggleMosaic: () => void;
  onOpenBacklog: () => void;
  onReplayCurrentVoice: () => void;
  onToggleFavorite: () => void;
  onCaptureScreenshot: () => void;
  onTriggerAiTranslate: () => void;
  onUpdateAudio: (patch: Partial<AudioSettings>) => void;
  onUpdateI18n: (patch: Partial<I18nDisplaySettings>) => void;
}

export function PlayerControls({
  episodeTitle,
  isR18,
  isFavorite,
  hudState,
  audioSettings,
  i18nSettings,
  aiTranslating,
  onExit,
  onPrev,
  onNext,
  onJumpToPart,
  onToggleAuto,
  onCycleAutoSpeed,
  onToggleSkip,
  onToggleUiHidden,
  onToggleMosaic,
  onOpenBacklog,
  onReplayCurrentVoice,
  onToggleFavorite,
  onCaptureScreenshot,
  onTriggerAiTranslate,
  onUpdateAudio,
  onUpdateI18n,
}: PlayerControlsProps) {
  const [showPopover, setShowPopover] = useState(false);

  if (hudState.isUiHidden) {
    return (
      <button
        type="button"
        className="hud-hidden-restore-hint"
        onClick={(e) => {
          e.stopPropagation();
          onToggleUiHidden(false);
        }}
        title="恢复显示界面 (H / 右键 / Esc)"
      >
        <Eye size={13} style={{ verticalAlign: 'middle', marginRight: '4px' }} />
        显示 UI
      </button>
    );
  }

  const nextSpeed = () => {
    const idx = AUTO_SPEEDS.findIndex((s) => Math.abs(s - hudState.autoSpeedMultiplier) < 0.05);
    const next = AUTO_SPEEDS[(idx + 1) % AUTO_SPEEDS.length];
    onCycleAutoSpeed(next);
  };

  return (
    <>
      {/* Top Theater Bar */}
      <div
        className="hud-topbar"
        onClick={(e) => {
          e.stopPropagation();
        }}
      >
        <div className="hud-top-left">
          <button type="button" className="hud-ctrl-btn" onClick={onExit} title="返回图鉴大厅 (Esc)">
            <ArrowLeft size={14} />
            <span>返回图鉴</span>
          </button>

          <span className="hud-ep-title">{episodeTitle}</span>

          {hudState.totalParts > 1 && (
            <div className="hud-part-pills" title="多段剧集直接切段">
              {Array.from({ length: hudState.totalParts }, (_, idx) => {
                const label =
                  isR18 && hudState.totalParts === 3
                    ? idx === 0
                      ? 'Part 1 前戏'
                      : idx === 1
                        ? 'Part 2 H本篇'
                        : 'Part 3 余韵'
                    : `Part ${idx + 1}`;
                return (
                  <button
                    key={idx}
                    type="button"
                    className={`hud-part-pill${hudState.partIndex === idx ? ' active' : ''}`}
                    onClick={() => onJumpToPart(idx)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="hud-top-right">
          {isR18 && (
            <button
              type="button"
              className={`hud-ctrl-btn${hudState.live2dMosaicEnabled ? ' active' : ''}`}
              onClick={onToggleMosaic}
              title="切换 Live2D 纯 GPU 马赛克滤镜"
            >
              <Grid size={13} />
              <span>马赛克 {hudState.live2dMosaicEnabled ? '开' : '关'}</span>
            </button>
          )}

          <button
            type="button"
            className="hud-ctrl-btn"
            disabled={aiTranslating}
            onClick={onTriggerAiTranslate}
            title="对当前分段未译台词请求 AI 上下文补翻"
          >
            <Sparkles size={13} />
            <span>{aiTranslating ? 'AI 补翻中…' : 'AI 补翻'}</span>
          </button>

          <button
            type="button"
            className={`hud-ctrl-btn${isFavorite ? ' active' : ''}`}
            onClick={onToggleFavorite}
            title={isFavorite ? '取消收藏本话' : '收藏本话'}
          >
            <Star size={13} fill={isFavorite ? 'currentColor' : 'none'} />
          </button>

          <button
            type="button"
            className="hud-ctrl-btn"
            onClick={onCaptureScreenshot}
            title="合成当前舞台无 UI 高清截图 (PNG)"
          >
            <Camera size={13} />
            <span>截图</span>
          </button>

          <button
            type="button"
            className="hud-ctrl-btn"
            onClick={() => onToggleUiHidden(true)}
            title="隐藏 UI 纯享鉴赏 CG / Live2D / 像素动画 (快捷键 H 或右键)"
          >
            <EyeOff size={13} />
            <span>鉴赏</span>
          </button>

          <button
            type="button"
            className={`hud-ctrl-btn${showPopover ? ' active' : ''}`}
            onClick={() => setShowPopover((v) => !v)}
            title="音量混音器与字幕显示设置"
          >
            <Sliders size={13} />
            <span>混音 & 字幕</span>
          </button>
        </div>
      </div>

      {/* Quick Audio & Subtitle Popover */}
      {showPopover && (
        <div
          className="hud-quick-popover"
          onClick={(e) => {
            e.stopPropagation();
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ color: 'var(--abyss-gold-bright)' }}>音轨混音器</strong>
            <button
              type="button"
              className="ab-btn ab-btn-ghost ab-btn-sm"
              onClick={() => onUpdateAudio({ muted: !audioSettings.muted })}
            >
              {audioSettings.muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
              <span>{audioSettings.muted ? '已静音' : '正常'}</span>
            </button>
          </div>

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
              <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                {Math.round(audioSettings[ch.key] * 100)}%
              </span>
            </div>
          ))}

          <div
            style={{
              borderTop: '1px solid var(--abyss-border-subtle)',
              paddingTop: '8px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            <strong style={{ color: 'var(--abyss-gold-bright)' }}>字幕与注音</strong>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ color: 'var(--abyss-text-secondary)' }}>主语言</span>
              <div className="hub-lang-pill">
                {(
                  [
                    { code: 'zh-Hans', label: '简体' },
                    { code: 'zh-Hant', label: '繁体' },
                    { code: 'ja', label: '日文' },
                  ] as Array<{ code: DisplayLanguage; label: string }>
                ).map((l) => (
                  <button
                    key={l.code}
                    type="button"
                    className={`hub-lang-btn${i18nSettings.language === l.code ? ' active' : ''}`}
                    onClick={() => onUpdateI18n({ language: l.code })}
                  >
                    {l.label}
                  </button>
                ))}
              </div>
            </div>

            <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}>
              <span style={{ color: 'var(--abyss-text-secondary)' }}>中日双语同屏对照</span>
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
              <span style={{ color: 'var(--abyss-text-secondary)' }}>显示 Ruby 假名注音</span>
              <input
                type="checkbox"
                checked={i18nSettings.showRuby}
                onChange={(e) =>
                  onUpdateI18n({ showRuby: (e.currentTarget as HTMLInputElement).checked })
                }
              />
            </label>

            <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}>
              <span style={{ color: 'var(--abyss-text-secondary)' }}>Auto 等待语音播完</span>
              <input
                type="checkbox"
                checked={audioSettings.autoWaitVoice}
                onChange={(e) =>
                  onUpdateAudio({ autoWaitVoice: (e.currentTarget as HTMLInputElement).checked })
                }
              />
            </label>
          </div>
        </div>
      )}

      {/* Bottom Theater Bar */}
      <div
        className="hud-bottombar"
        onClick={(e) => {
          e.stopPropagation();
        }}
      >
        <div className="hud-ctrl-group">
          <button
            type="button"
            className="hud-ctrl-btn"
            disabled={!hudState.canStepBack}
            onClick={onPrev}
            title="毫秒级快照回退上一句 (←)"
          >
            <ChevronLeft size={14} />
            <span>上一句</span>
          </button>

          <button
            type="button"
            className="hud-ctrl-btn"
            onClick={onNext}
            title="推进下一句 (Space / Enter / →)"
          >
            <span>{hudState.isEnded ? '剧终' : '下一句'}</span>
            <ChevronRight size={14} />
          </button>

          {hudState.dialogue.voiceUrl && (
            <button
              type="button"
              className="hud-ctrl-btn"
              onClick={onReplayCurrentVoice}
              title="重播当前台词语音"
            >
              <Volume2 size={13} />
              <span>重播语音</span>
            </button>
          )}
        </div>

        <div className="hud-ctrl-group">
          <button
            type="button"
            className={`hud-ctrl-btn${hudState.isAutoMode ? ' active' : ''}`}
            onClick={onToggleAuto}
            title="自动推进播放 (A)"
          >
            <Play size={12} />
            <span>AUTO</span>
          </button>

          <button
            type="button"
            className="hud-ctrl-btn"
            onClick={nextSpeed}
            title="切换 Auto 语速倍率"
          >
            <span>{hudState.autoSpeedMultiplier.toFixed(2).replace(/\.00$/, '.0')}x</span>
          </button>

          <button
            type="button"
            className={`hud-ctrl-btn${hudState.isSkipMode ? ' skip-active' : ''}`}
            onClick={onToggleSkip}
            title="10x 高速快进，遇到选项分支或结尾自动停下 (S / 按住 Ctrl)"
          >
            <FastForward size={13} />
            <span>SKIP 10x</span>
          </button>

          <button
            type="button"
            className="hud-ctrl-btn"
            onClick={onOpenBacklog}
            title="查看历史对话记录、重播单句语音或一键跳回该句 (B / 鼠标上滚轮)"
          >
            <History size={13} />
            <span>历史 ({hudState.backlog.length})</span>
          </button>

          <span
            style={{
              fontSize: '11.5px',
              color: 'rgba(255,255,255,0.55)',
              marginLeft: '6px',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {hudState.rowIndex + 1} / {Math.max(1, hudState.totalRowsInPart)}
          </span>
        </div>
      </div>
    </>
  );
}
