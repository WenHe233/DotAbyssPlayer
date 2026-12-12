import { useEffect, useRef, useState } from 'preact/hooks';
import { Loader2 } from 'lucide-preact';
import { apiClient } from '../../api/client';
import { pickEpisodeTitle } from '../../api/i18n';
import { createAdvRuntimeController } from '../../engine';
import type {
  AdvRuntimeController,
  AudioSettings,
  CompiledScriptPayload,
  EpisodeAssetManifest,
  EpisodeDetail,
  I18nDisplaySettings,
  RuntimeHudState,
} from '../../types/contracts';
import { BacklogModal } from '../modals/BacklogModal';
import { DialogBox } from './DialogBox';
import { DotBalloonOverlay } from './DotBalloonOverlay';
import { PlayerControls } from './PlayerControls';
import { SelectOverlay } from './SelectOverlay';

export interface AdvPlayerStageProps {
  episode: EpisodeDetail;
  parts: CompiledScriptPayload[];
  manifest: EpisodeAssetManifest;
  startPartIndex?: number;
  audioSettings: AudioSettings;
  i18nSettings: I18nDisplaySettings;
  isFavorite: boolean;
  onUpdateAudio: (patch: Partial<AudioSettings>) => void;
  onUpdateI18n: (patch: Partial<I18nDisplaySettings>) => void;
  onToggleFavorite: () => void;
  onExit: () => void;
}

export function AdvPlayerStage({
  episode,
  parts,
  manifest,
  startPartIndex = 0,
  audioSettings,
  i18nSettings,
  isFavorite,
  onUpdateAudio,
  onUpdateI18n,
  onToggleFavorite,
  onExit,
}: AdvPlayerStageProps) {
  const stageMountRef = useRef<HTMLDivElement | null>(null);
  const ctrlRef = useRef<AdvRuntimeController | null>(null);

  const [hudState, setHudState] = useState<RuntimeHudState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [backlogOpen, setBacklogOpen] = useState(false);
  const [aiTranslating, setAiTranslating] = useState(false);
  const ctrlHeldSkipRef = useRef(false);

  // Mount runtime controller & load episode
  useEffect(() => {
    const container = stageMountRef.current;
    if (!container) return;

    let disposed = false;
    const ctrl = createAdvRuntimeController();
    ctrlRef.current = ctrl;

    ctrl.setAudioSettings(audioSettings);
    ctrl.setI18nSettings(i18nSettings);
    ctrl.mount(container);
    setHudState(ctrl.getState());

    const unsubscribe = ctrl.subscribe((next: RuntimeHudState) => {
      if (!disposed) {
        setHudState(next);
      }
    });

    ctrl
      .loadEpisode(episode.episode_uid, parts, manifest, {
        startPartIndex,
        episodeTitle: pickEpisodeTitle(episode, i18nSettings.language),
        episodeTitleJa: episode.title_ja,
        episodeTitleZhHans: episode.title_zh_hans,
        episodeTitleZhHant: episode.title_zh_hant,
      })
      .catch((err: unknown) => {
        console.error('[AdvPlayerStage] loadEpisode failed:', err);
        if (!disposed) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      disposed = true;
      unsubscribe();
      ctrlRef.current = null;
      try {
        ctrl.dispose();
      } catch (err) {
        console.warn('[AdvPlayerStage] dispose warning:', err);
      }
    };
  }, [episode.episode_uid, parts, manifest, startPartIndex]);

  // Sync audio & i18n settings dynamically into engine
  useEffect(() => {
    ctrlRef.current?.setAudioSettings(audioSettings);
  }, [audioSettings]);

  useEffect(() => {
    ctrlRef.current?.setI18nSettings(i18nSettings);
  }, [i18nSettings]);

  // Persist reading progress periodically
  useEffect(() => {
    if (!hudState || !hudState.isReady) return;
    const timer = window.setTimeout(() => {
      apiClient
        .saveUserEpisodeState({
          episode_uid: episode.episode_uid,
          is_read: true,
          last_part_index: hudState.partIndex,
          last_line_index: hudState.rowIndex,
        })
        .catch(() => {
          // Non-fatal background progress save
        });
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [episode.episode_uid, hudState?.isReady, hudState?.partIndex, hudState?.rowIndex]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }
      const ctrl = ctrlRef.current;
      if (!ctrl) return;
      const st = ctrl.getState();

      if (e.key === 'Control' && !e.repeat && !backlogOpen) {
        ctrlHeldSkipRef.current = true;
        ctrl.setSkipMode(true);
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        if (backlogOpen) {
          setBacklogOpen(false);
        } else if (st.isUiHidden) {
          ctrl.setUiHidden(false);
        } else if (st.isSkipMode || st.isAutoMode) {
          ctrl.setSkipMode(false);
          ctrl.setAutoMode(false);
        } else {
          onExit();
        }
        return;
      }

      if (backlogOpen) return;

      if (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowRight') {
        e.preventDefault();
        if (st.isUiHidden) {
          ctrl.setUiHidden(false);
        } else if (st.choices.length === 0) {
          void ctrl.next();
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (st.canStepBack) void ctrl.prev();
      } else if (e.key === 'a' || e.key === 'A') {
        ctrl.setAutoMode(!st.isAutoMode);
      } else if (e.key === 's' || e.key === 'S') {
        ctrl.setSkipMode(!st.isSkipMode);
      } else if (e.key === 'b' || e.key === 'B' || e.key === 'l' || e.key === 'L') {
        setBacklogOpen(true);
      } else if (e.key === 'h' || e.key === 'H') {
        ctrl.setUiHidden(!st.isUiHidden);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control' && ctrlHeldSkipRef.current) {
        ctrlHeldSkipRef.current = false;
        ctrlRef.current?.setSkipMode(false);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [backlogOpen, onExit]);

  const handleStageAdvance = () => {
    const ctrl = ctrlRef.current;
    if (!ctrl) return;
    const st = ctrl.getState();
    if (st.isUiHidden) {
      ctrl.setUiHidden(false);
      return;
    }
    if (st.choices.length > 0) return;
    void ctrl.next();
  };

  const handleCaptureScreenshot = async () => {
    const ctrl = ctrlRef.current;
    if (!ctrl) return;
    try {
      const blob = await ctrl.captureScreenshot();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safeId = episode.episode_uid.replace(/[^a-zA-Z0-9_-]/g, '_');
      const pIdx = (hudState?.partIndex ?? 0) + 1;
      a.href = url;
      a.download = `DotAbyss_${safeId}_part${pIdx}.png`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (err) {
      console.error('[AdvPlayerStage] screenshot failed:', err);
    }
  };

  const handleTriggerAiTranslate = async () => {
    const ctrl = ctrlRef.current;
    if (!ctrl || !hudState || aiTranslating) return;
    const activeScriptId =
      hudState.partScriptIds[hudState.partIndex] || parts[hudState.partIndex]?.script_id;
    if (!activeScriptId) return;

    setAiTranslating(true);
    try {
      const payload = await apiClient.requestLlmTranslation(activeScriptId);
      ctrl.applyScriptTranslations(activeScriptId, payload);
    } catch (err) {
      console.error('[AdvPlayerStage] AI translate failed:', err);
    } finally {
      setAiTranslating(false);
    }
  };

  const episodeTitle = pickEpisodeTitle(episode, i18nSettings.language);
  const bilingual =
    i18nSettings.language !== 'ja' && i18nSettings.bilingualMode === 'zh_with_ja_sub';

  return (
    <div
      className="player-theater"
      onContextMenu={(e) => {
        e.preventDefault();
        const ctrl = ctrlRef.current;
        if (ctrl) {
          ctrl.setUiHidden(!ctrl.getState().isUiHidden);
        }
      }}
      onWheel={(e) => {
        if (!backlogOpen && e.deltaY < -28 && hudState && hudState.backlog.length > 0) {
          setBacklogOpen(true);
        }
      }}
    >
      <div className="player-stage-frame">
        {/* Multi-layer WebGL + 2D StageCompositor Mount Target */}
        <div ref={stageMountRef} className="player-canvas-mount" />

        {/* Stage Click Catcher for Advancing Dialogue */}
        <div className="player-click-catcher" onClick={handleStageAdvance} />

        {/* Loading Part Indicator */}
        {(!hudState || !hudState.isReady || hudState.isLoadingPart) && !loadError && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 38,
              background: 'rgba(8, 6, 14, 0.55)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '10px',
              pointerEvents: 'none',
            }}
          >
            <Loader2 size={26} className="ab-spin" color="var(--abyss-gold-bright)" />
            <span style={{ color: 'var(--abyss-gold-bright)', fontWeight: 650 }}>
              正在构建舞台图层…
            </span>
          </div>
        )}

        {/* Runtime Load Error */}
        {loadError && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 60,
              background: 'rgba(10, 8, 16, 0.9)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '14px',
              padding: '24px',
            }}
          >
            <div style={{ color: 'var(--abyss-crimson-bright)', fontWeight: 750, fontSize: '16px' }}>
              舞台加载异常：{loadError}
            </div>
            <button type="button" className="ab-btn ab-btn-gold" onClick={onExit}>
              返回图鉴大厅
            </button>
          </div>
        )}

        {hudState && (
          <>
            {/* Chapter / Episode Title Banner */}
            {hudState.sceneTitle && !hudState.isUiHidden && (
              <div className="hud-scene-title-banner">{hudState.sceneTitle}</div>
            )}

            {/* Focused Item Overlay (`item` + `focuson/focusout`) */}
            {hudState.itemPopup.visible && (
              <div
                className={`hud-item-popup${!hudState.itemPopup.focused ? ' unfocused' : ''}`}
              >
                {hudState.itemPopup.imageUrl ? (
                  <img src={hudState.itemPopup.imageUrl} alt={hudState.itemPopup.itemId} />
                ) : (
                  <div style={{ color: 'var(--abyss-gold-bright)', fontWeight: 700 }}>
                    {hudState.itemPopup.itemId}
                  </div>
                )}
              </div>
            )}

            {/* 13-Param 3D World-Projected Pixel Speech Balloons */}
            <DotBalloonOverlay
              balloons={hudState.balloons}
              balloonAtlas={manifest.dot_balloons}
              baseDataUrl={manifest.base_data_url || '/data'}
              showRuby={i18nSettings.showRuby}
              bilingual={bilingual}
              isUiHidden={hudState.isUiHidden}
            />

            {/* Main ADV Dialogue Box (NORMAL / ADULT / Center Narration) */}
            <DialogBox
              dialogue={hudState.dialogue}
              hasActiveBalloons={hudState.balloons.length > 0}
              showRuby={i18nSettings.showRuby}
              bilingual={bilingual}
              isUiHidden={hudState.isUiHidden}
              onAdvance={handleStageAdvance}
            />

            {/* Branching Choice Modal (`select` / `selectwait`) */}
            <SelectOverlay
              choices={hudState.choices}
              bilingual={bilingual}
              onSelect={(label) => {
                void ctrlRef.current?.selectChoice(label);
              }}
            />

            {/* Top & Bottom Theater HUD Controls */}
            <PlayerControls
              episodeTitle={episodeTitle}
              isR18={episode.is_r18}
              isFavorite={isFavorite}
              hudState={hudState}
              audioSettings={audioSettings}
              i18nSettings={i18nSettings}
              aiTranslating={aiTranslating}
              onExit={onExit}
              onPrev={() => {
                void ctrlRef.current?.prev();
              }}
              onNext={handleStageAdvance}
              onJumpToPart={(idx) => {
                void ctrlRef.current?.jumpToPart(idx);
              }}
              onToggleAuto={() => {
                ctrlRef.current?.setAutoMode(!hudState.isAutoMode);
              }}
              onCycleAutoSpeed={(spd) => {
                ctrlRef.current?.setAutoSpeed(spd);
              }}
              onToggleSkip={() => {
                ctrlRef.current?.setSkipMode(!hudState.isSkipMode);
              }}
              onToggleUiHidden={(hidden) => {
                ctrlRef.current?.setUiHidden(hidden);
              }}
              onToggleMosaic={() => {
                ctrlRef.current?.setLive2dMosaic(!hudState.live2dMosaicEnabled);
              }}
              onOpenBacklog={() => setBacklogOpen(true)}
              onReplayCurrentVoice={() => {
                if (hudState.dialogue.voiceUrl) {
                  void ctrlRef.current?.replayVoice(hudState.dialogue.voiceUrl);
                }
              }}
              onToggleFavorite={onToggleFavorite}
              onCaptureScreenshot={() => {
                void handleCaptureScreenshot();
              }}
              onTriggerAiTranslate={() => {
                void handleTriggerAiTranslate();
              }}
              onUpdateAudio={onUpdateAudio}
              onUpdateI18n={onUpdateI18n}
            />

            {/* Conversation History Backlog Modal */}
            <BacklogModal
              open={backlogOpen}
              entries={hudState.backlog}
              showRuby={i18nSettings.showRuby}
              bilingual={bilingual}
              onClose={() => setBacklogOpen(false)}
              onReplayVoice={(url) => {
                void ctrlRef.current?.replayVoice(url);
              }}
              onJumpToCheckpoint={(cpId) => {
                void ctrlRef.current?.jumpToCheckpoint(cpId);
              }}
            />
          </>
        )}
      </div>
    </div>
  );
}
