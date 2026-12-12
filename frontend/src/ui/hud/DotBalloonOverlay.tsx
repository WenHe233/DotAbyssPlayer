import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type {
  DotBalloonAtlasMeta,
  DotBalloonRenderItem,
  DotMessageTailType,
  DotMessageWindowType,
} from '../../types/contracts';
import { sliceRichHtml } from './htmlTypewriter';

export interface DotBalloonOverlayProps {
  balloons: DotBalloonRenderItem[];
  balloonAtlas?: DotBalloonAtlasMeta | null;
  baseDataUrl?: string;
  showRuby: boolean;
  bilingual: boolean;
  isUiHidden: boolean;
}

interface RichShoutDecoMeta {
  corner?: 'topRight' | 'bottomLeft' | string;
  url: string;
  width?: number;
  height?: number;
  ap?: [number, number];
  size?: [number, number];
}

interface RichWindowMeta {
  baseUrl?: string;
  slice?: [number, number, number, number];
  padding?: [number, number, number, number];
  isDark?: boolean;
  textColor?: string;
  markerTint?: string;
  shoutDecos?: RichShoutDecoMeta[];
}

interface RichBalloonAtlas {
  schemaVersion?: number;
  windows?: Record<string, RichWindowMeta>;
  tailSprites?: Record<string, Record<string, string>>;
  tails?: Record<string, string>;
  shoutDecos?: {
    normal?: [string, string];
    enemy?: [string, string];
  };
  keyWaitMarker?:
    | string
    | {
        url?: string | null;
        tint?: string;
        darkWindowTint?: string;
      };
  typography?: {
    lightTextColor?: string;
    darkTextColor?: string;
  };
}

const balloonImageCache = new Map<string, HTMLImageElement>();

function withSchemaVersion(url: string, version: number): string {
  if (!url || url.startsWith('data:') || url.startsWith('blob:')) return url;
  if (/[?&]v=\d+/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}v=${version}`;
}

interface NineSliceBalloonCanvasProps {
  src: string;
  /** Unity `Sprite.m_Border = [left, bottom, right, top]` in WorldUI px (default `[30, 30, 30, 30]`) */
  slice?: [number, number, number, number];
  wuiPx: number;
}

/**
 * DPR-integer-snapped HTML5 Canvas 9-Slice renderer replicating Unity `Image (Type = Sliced)`
 * with `m_FilterMode = 1 (Bilinear)`.
 * - All 9 tiles share exact integer device-pixel split coordinates `[dx0, dx1, dx2, dx3]` and `[dy0, dy1, dy2, dy3]`,
 *   eliminating Chromium `border-image-slice` subpixel hairlines without any rectangular `.dot-balloon-bg-pad`
 *   protruding through `FEELING` scalloped cloud indentations or rounded corners.
 */
function NineSliceBalloonCanvas({ src, slice, wuiPx }: NineSliceBalloonCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sl = slice?.[0] ?? 30;
  const sb = slice?.[1] ?? 30;
  const sr = slice?.[2] ?? 30;
  const st = slice?.[3] ?? 30;

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !src) return;
    const parentBox = canvas.parentElement;
    if (!parentBox) return;

    let cancelled = false;

    const drawNineSlice = (img: HTMLImageElement) => {
      if (cancelled || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return; // Graceful no-op in headless jsdom unit tests

      const rect = parentBox.getBoundingClientRect();
      const cssW = rect.width || parentBox.clientWidth;
      const cssH = rect.height || parentBox.clientHeight;
      if (cssW <= 0 || cssH <= 0) return;

      const dpr = typeof window !== 'undefined' ? Math.min(3, window.devicePixelRatio || 1) : 1;
      const dw = Math.max(4, Math.round(cssW * dpr));
      const dh = Math.max(4, Math.round(cssH * dpr));
      if (canvas.width !== dw) canvas.width = dw;
      if (canvas.height !== dh) canvas.height = dh;

      ctx.clearRect(0, 0, dw, dh);
      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) {
        ctx.imageSmoothingQuality = 'high';
      }

      const sw = img.naturalWidth;
      const sh = img.naturalHeight;
      const sLeft = Math.min(sw * 0.49, Math.max(1, sl));
      const sBottom = Math.min(sh * 0.49, Math.max(1, sb));
      const sRight = Math.min(sw - sLeft, Math.max(1, sr));
      const sTop = Math.min(sh - sBottom, Math.max(1, st));

      const sx = [0, sLeft, Math.max(sLeft, sw - sRight), sw];
      const sy = [0, sTop, Math.max(sTop, sh - sBottom), sh];

      const dLeft = Math.min(Math.floor(dw * 0.5), Math.max(1, Math.round(sLeft * wuiPx * dpr)));
      const dRight = Math.min(dw - dLeft, Math.max(1, Math.round(sRight * wuiPx * dpr)));
      const dTop = Math.min(Math.floor(dh * 0.5), Math.max(1, Math.round(sTop * wuiPx * dpr)));
      const dBottom = Math.min(dh - dTop, Math.max(1, Math.round(sBottom * wuiPx * dpr)));

      const dx = [0, dLeft, Math.max(dLeft, dw - dRight), dw];
      const dy = [0, dTop, Math.max(dTop, dh - dBottom), dh];

      for (let row = 0; row < 3; row++) {
        const sY = sy[row];
        const sH = sy[row + 1] - sY;
        const dY = dy[row];
        const dH = dy[row + 1] - dY;
        if (sH <= 0 || dH <= 0) continue;
        for (let col = 0; col < 3; col++) {
          const sX = sx[col];
          const sW = sx[col + 1] - sX;
          const dX = dx[col];
          const dW = dx[col + 1] - dX;
          if (sW <= 0 || dW <= 0) continue;
          ctx.drawImage(img, sX, sY, sW, sH, dX, dY, dW, dH);
        }
      }
    };

    let img = balloonImageCache.get(src);
    if (!img) {
      img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = src;
      balloonImageCache.set(src, img);
    }

    const onLoad = () => drawNineSlice(img!);
    if (img.complete && img.naturalWidth > 0) {
      drawNineSlice(img);
    } else {
      img.addEventListener('load', onLoad);
    }

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        if (img && img.complete && img.naturalWidth > 0) {
          drawNineSlice(img);
        }
      });
      ro.observe(parentBox);
    }

    return () => {
      cancelled = true;
      img?.removeEventListener('load', onLoad);
      ro?.disconnect();
    };
  }, [src, sl, sb, sr, st, wuiPx]);

  return <canvas ref={canvasRef} className="dot-balloon-bg-canvas" aria-hidden="true" />;
}

function isDarkWindow(winType: DotMessageWindowType): boolean {
  return winType === 'NORMAL_B' || winType === 'FEELING_B' || winType === 'SHOUT_B';
}

function isShoutWindow(winType: DotMessageWindowType): boolean {
  return winType === 'SHOUT' || winType === 'SHOUT_B';
}

function isSideTail(tailType: DotMessageTailType): boolean {
  return (
    tailType === 'LEFTTOP' ||
    tailType === 'RIGHTTOP' ||
    tailType === 'LEFTBOTTOM' ||
    tailType === 'RIGHTBOTTOM'
  );
}

/**
 * Exact `BackGround` RectTransform pivot in `DotNovelWorldUIBalloon.prefab`:
 * - TOP         : pivot (0.5, 0.0) -> translate(-50%, -100%)
 * - LEFTTOP     : pivot (1.0, 0.0) -> translate(-100%, -100%)
 * - RIGHTTOP    : pivot (0.0, 0.0) -> translate(0%, -100%)
 * - BOTTOM      : pivot (0.5, 1.0) -> translate(-50%, 0%)
 * - LEFTBOTTOM  : pivot (1.0, 1.0) -> translate(-100%, 0%)
 * - RIGHTBOTTOM : pivot (0.0, 1.0) -> translate(0%, 0%)
 * - NONE        : pivot (0.5, 0.5) -> translate(-50%, -50%)
 */
function resolvePivotTranslate(tailType: DotMessageTailType): string {
  switch (tailType) {
    case 'TOP':
      return 'translate(-50%, -100%)';
    case 'LEFTTOP':
      return 'translate(-100%, -100%)';
    case 'RIGHTTOP':
      return 'translate(0%, -100%)';
    case 'BOTTOM':
      return 'translate(-50%, 0%)';
    case 'LEFTBOTTOM':
      return 'translate(-100%, 0%)';
    case 'RIGHTBOTTOM':
      return 'translate(0%, 0%)';
    case 'NONE':
    default:
      return 'translate(-50%, -50%)';
  }
}

function resolveWindowBaseUrl(
  atlas: RichBalloonAtlas | null | undefined,
  winType: DotMessageWindowType,
  rootUrl: string
): string {
  const fromAtlas = atlas?.windows?.[winType]?.baseUrl;
  if (fromAtlas) return fromAtlas;
  switch (winType) {
    case 'NORMAL_B':
    case 'SHOUT_B':
      return `${rootUrl}/DotNovelBase_Enemy.png`;
    case 'FEELING':
      return `${rootUrl}/DotNovelBase_NormalThought.png`;
    case 'FEELING_B':
      return `${rootUrl}/DotNovelBase_EnemyThought.png`;
    case 'NORMAL':
    case 'SHOUT':
    default:
      return `${rootUrl}/DotNovelBase_Normal.png`;
  }
}

function resolveTailSpriteUrl(
  atlas: RichBalloonAtlas | null | undefined,
  winType: DotMessageWindowType,
  tailType: DotMessageTailType,
  rootUrl: string
): string | null {
  if (!tailType || tailType === 'NONE') return null;

  const perWin = atlas?.tailSprites?.[winType]?.[tailType];
  if (perWin) return perWin;

  const side = isSideTail(tailType);
  if (winType === 'FEELING') {
    return atlas?.tails?.THOUGHT_NORMAL || `${rootUrl}/DotNovelTail_NormalThought.png`;
  }
  if (winType === 'FEELING_B') {
    return atlas?.tails?.THOUGHT_ENEMY || `${rootUrl}/DotNovelTail_EnemyThought.png`;
  }
  if (isDarkWindow(winType)) {
    if (side) {
      return atlas?.tails?.ENEMY_SIDE || `${rootUrl}/DotNovelTail_EnemyR.png`;
    }
    return atlas?.tails?.ENEMY_CENTER || `${rootUrl}/DotNovelTail_Enemy.png`;
  }
  if (side) {
    return (
      atlas?.tails?.[tailType] ||
      atlas?.tails?.NORMAL_SIDE ||
      `${rootUrl}/DotNovelTail_NormalR.png`
    );
  }
  return (
    atlas?.tails?.[tailType] ||
    atlas?.tails?.NORMAL_CENTER ||
    `${rootUrl}/DotNovelTail_Normal.png`
  );
}

function resolveShoutDecoUrls(
  atlas: RichBalloonAtlas | null | undefined,
  winType: DotMessageWindowType,
  rootUrl: string
): { topRightUrl: string; bottomLeftUrl: string } | null {
  if (!isShoutWindow(winType)) return null;
  const dark = isDarkWindow(winType);
  const richList = atlas?.windows?.[winType]?.shoutDecos;
  if (Array.isArray(richList) && richList.length >= 2) {
    const tr = richList.find((d) => d.corner === 'topRight') || richList[0];
    const bl = richList.find((d) => d.corner === 'bottomLeft') || richList[1];
    if (tr?.url && bl?.url) {
      return { topRightUrl: tr.url, bottomLeftUrl: bl.url };
    }
  }
  const pair = dark ? atlas?.shoutDecos?.enemy : atlas?.shoutDecos?.normal;
  if (pair && pair[0] && pair[1]) {
    return { topRightUrl: pair[0], bottomLeftUrl: pair[1] };
  }
  return dark
    ? {
        topRightUrl: `${rootUrl}/ShoutDeco1_Enemy.png`,
        bottomLeftUrl: `${rootUrl}/ShoutDeco2_Enemy.png`,
      }
    : {
        topRightUrl: `${rootUrl}/ShoutDeco1_Normal.png`,
        bottomLeftUrl: `${rootUrl}/ShoutDeco2_Normal.png`,
      };
}

function resolveMarkerConfig(
  atlas: RichBalloonAtlas | null | undefined,
  winType: DotMessageWindowType,
  rootUrl: string
): { url: string; tint: string } {
  const dark = isDarkWindow(winType);
  const rawMarker = atlas?.keyWaitMarker;
  let url = `${rootUrl}/Common_Icon_Order.png`;
  let tint = dark ? '#ffffff' : '#2e2c3a';

  if (typeof rawMarker === 'string' && rawMarker) {
    url = rawMarker;
  } else if (rawMarker && typeof rawMarker === 'object') {
    if (rawMarker.url) url = rawMarker.url;
    if (dark && rawMarker.darkWindowTint) tint = rawMarker.darkWindowTint;
    else if (!dark && rawMarker.tint) tint = rawMarker.tint;
  }
  const winTint = atlas?.windows?.[winType]?.markerTint;
  if (winTint) tint = winTint;
  return { url, tint };
}

// Exact `DotNovelWorldUIBalloonComponent::Initialize` (RVA 0x4E695A0):
// `SetShake(swingWidthX = 5.0f, swingWidthY = 5.0f, shakeTime = 0.5f, shakeCount = 10.0f, isLoop = false)`
// -> 0.50s single-shot 10-oscillation damped trajectory (`±5 * var(--wui)` decaying to 0, NEVER infinite!)
const BALLOON_DAMPED_SHAKE_STYLE = `
@keyframes dotBalloonShakeOnce05s {
  0%   { transform: translate(0px, 0px); }
  5%   { transform: translate(calc(-4.75 * var(--wui)), calc( 3.80 * var(--wui))); }
  10%  { transform: translate(calc( 4.50 * var(--wui)), calc(-3.60 * var(--wui))); }
  15%  { transform: translate(calc(-4.25 * var(--wui)), calc(-3.40 * var(--wui))); }
  20%  { transform: translate(calc( 4.00 * var(--wui)), calc( 3.20 * var(--wui))); }
  25%  { transform: translate(calc(-3.75 * var(--wui)), calc( 3.00 * var(--wui))); }
  30%  { transform: translate(calc( 3.50 * var(--wui)), calc(-2.80 * var(--wui))); }
  35%  { transform: translate(calc(-3.25 * var(--wui)), calc(-2.60 * var(--wui))); }
  40%  { transform: translate(calc( 3.00 * var(--wui)), calc( 2.40 * var(--wui))); }
  45%  { transform: translate(calc(-2.75 * var(--wui)), calc( 2.20 * var(--wui))); }
  50%  { transform: translate(calc( 2.50 * var(--wui)), calc(-2.00 * var(--wui))); }
  55%  { transform: translate(calc(-2.25 * var(--wui)), calc(-1.80 * var(--wui))); }
  60%  { transform: translate(calc( 2.00 * var(--wui)), calc( 1.60 * var(--wui))); }
  65%  { transform: translate(calc(-1.75 * var(--wui)), calc( 1.40 * var(--wui))); }
  70%  { transform: translate(calc( 1.50 * var(--wui)), calc(-1.20 * var(--wui))); }
  75%  { transform: translate(calc(-1.25 * var(--wui)), calc(-1.00 * var(--wui))); }
  80%  { transform: translate(calc( 1.00 * var(--wui)), calc( 0.80 * var(--wui))); }
  85%  { transform: translate(calc(-0.75 * var(--wui)), calc( 0.60 * var(--wui))); }
  90%  { transform: translate(calc( 0.50 * var(--wui)), calc(-0.40 * var(--wui))); }
  95%  { transform: translate(calc(-0.25 * var(--wui)), calc(-0.20 * var(--wui))); }
  100% { transform: translate(0px, 0px); }
}
`;

export function DotBalloonOverlay({
  balloons,
  balloonAtlas,
  baseDataUrl = '/data',
  showRuby,
  bilingual,
  isUiHidden,
}: DotBalloonOverlayProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [stageHeightPx, setStageHeightPx] = useState<number>(1080);

  useEffect(() => {
    const el = layerRef.current;
    if (!el) return;
    const updateSize = () => {
      const h = el.clientHeight;
      if (h > 0) setStageHeightPx(h);
    };
    updateSize();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, [isUiHidden, balloons?.length]);

  if (isUiHidden || !balloons || balloons.length === 0) {
    return null;
  }

  const atlas = (balloonAtlas || null) as RichBalloonAtlas | null;
  const schemaVer = atlas?.schemaVersion ?? 5;
  const balloonRootUrl = `${baseDataUrl.replace(/\/+$/, '')}/shared/dot_balloons`;

  return (
    <div ref={layerRef} className="dot-balloon-layer">
      <style>{BALLOON_DAMPED_SHAKE_STYLE}</style>
      {balloons.map((b) => {
        const leftPct = Number.isFinite(b.anchorXPercent) ? b.anchorXPercent * 100 : 50;
        const topPct = Number.isFinite(b.anchorYPercent) ? b.anchorYPercent * 100 : 40;
        // Guard against off-screen actors teleported far outside the stage (`x = -8.5` -> `leftPct < -15%`)
        if (leftPct < -12 || leftPct > 112 || topPct < -20 || topPct > 120) {
          return null;
        }
        const rawScale =
          Number.isFinite(b.worldUiScale) && (b.worldUiScale as number) > 0
            ? (b.worldUiScale as number)
            : Number.isFinite(b.scale) && b.scale > 0
              ? b.scale
              : 1;
        const wuiPx = (stageHeightPx / 682.726) * rawScale;
        const intBorderPx = Math.max(12, Math.round(30 * wuiPx));

        const dark = isDarkWindow(b.windowType);
        const winSlice = atlas?.windows?.[b.windowType]?.slice;
        const baseUrl = withSchemaVersion(
          resolveWindowBaseUrl(atlas, b.windowType, balloonRootUrl),
          schemaVer
        );
        const rawTailUrl = resolveTailSpriteUrl(atlas, b.windowType, b.tailType, balloonRootUrl);
        const tailUrl = rawTailUrl ? withSchemaVersion(rawTailUrl, schemaVer) : null;
        const rawShout = resolveShoutDecoUrls(atlas, b.windowType, balloonRootUrl);
        const shoutDecos = rawShout
          ? {
              topRightUrl: withSchemaVersion(rawShout.topRightUrl, schemaVer),
              bottomLeftUrl: withSchemaVersion(rawShout.bottomLeftUrl, schemaVer),
            }
          : null;
        const rawMarker = resolveMarkerConfig(atlas, b.windowType, balloonRootUrl);
        const marker = {
          url: withSchemaVersion(rawMarker.url, schemaVer),
          tint: rawMarker.tint,
        };
        const faceIconUrl = b.faceIconUrl ? withSchemaVersion(b.faceIconUrl, schemaVer) : null;

        const textColor =
          atlas?.windows?.[b.windowType]?.textColor ||
          (dark
            ? atlas?.typography?.darkTextColor || '#ffffff'
            : atlas?.typography?.lightTextColor || '#18293f');

        const rawFullSource = b.fullHtmlPrimary || b.htmlPrimary;
        const fullPrimaryHtml = sliceRichHtml(rawFullSource, Infinity, showRuby);
        const livePrimaryHtml = b.isComplete
          ? fullPrimaryHtml
          : sliceRichHtml(rawFullSource, b.revealedChars, showRuby);

        const hasSub =
          bilingual && Boolean(b.htmlSecondary) && b.htmlSecondary !== rawFullSource;
        const subHtml = hasSub ? sliceRichHtml(b.htmlSecondary!, Infinity, showRuby) : '';

        return (
          <div
            key={b.id}
            className={`dot-balloon-anchor pivot-${b.tailType || 'NONE'}`}
            style={
              {
                left: `${leftPct.toFixed(3)}%`,
                top: `${topPct.toFixed(3)}%`,
                transform: resolvePivotTranslate(b.tailType || 'NONE'),
                '--wui': `calc((100cqh / 682.726) * ${rawScale.toFixed(4)})`,
                '--wui-border': `${intBorderPx}px`,
                '--balloon-text-color': textColor,
                '--balloon-marker-tint': marker.tint,
              } as Record<string, string>
            }
          >
            <div
              className={`dot-balloon-box win-${b.windowType} font-${b.fontSize} view-${b.viewType}${
                dark ? ' is-dark' : ' is-light'
              }`}
              style={
                b.viewType === 'SHAKE'
                  ? { animation: 'dotBalloonShakeOnce05s 0.5s linear 1 forwards' }
                  : undefined
              }
            >
              {/* DPR-integer-snapped Bilinear 9-Slice Canvas (`DotNovelBase_*` `m_Border = 30,30,30,30`, `m_FilterMode = 1`) */}
              <NineSliceBalloonCanvas src={baseUrl} slice={winSlice} wuiPx={wuiPx} />

              {/* Authentic 32x40 Tail sprite (`ap = (0 | ±67, -5 | +88)` with exact flip, Bilinear) */}
              {tailUrl && b.tailType && b.tailType !== 'NONE' && (
                <img
                  className={`dot-balloon-tail-img tail-${b.tailType}`}
                  src={tailUrl}
                  alt=""
                  draggable={false}
                />
              )}

              {/* `CharaWords` container (inset 30 WorldUI px on all 4 sides inside BackGround) */}
              <div className="dot-balloon-words">
                {/* External floating `142x142` diamond portrait (`anc=(0,0.5), piv=(1,0.5), ap=(-14,0)`) */}
                {faceIconUrl && (
                  <div className="dot-balloon-thum">
                    <img
                      src={faceIconUrl}
                      alt={b.faceIcon}
                      draggable={false}
                      onError={(e) => {
                        (e.currentTarget.parentElement as HTMLElement).style.display = 'none';
                      }}
                    />
                  </div>
                )}

                {/* `Shout` corner spike decorations (`ShoutDeco1` 50x56 topRight, `ShoutDeco2` 62x38 bottomLeft) */}
                {shoutDecos && (
                  <div className="dot-balloon-shout-layer" aria-hidden="true">
                    <img
                      className="dot-balloon-shout-deco deco-top-right"
                      src={shoutDecos.topRightUrl}
                      alt=""
                      draggable={false}
                    />
                    <img
                      className="dot-balloon-shout-deco deco-bottom-left"
                      src={shoutDecos.bottomLeftUrl}
                      alt=""
                      draggable={false}
                    />
                  </div>
                )}

                {/* Pre-locked `(textW, textH)` typewriter text stack (`SetInitMessage` zero-jitter) */}
                <div className="dot-balloon-text-wrap">
                  <div className="dot-balloon-primary-grid">
                    <div
                      className="dot-balloon-sizer"
                      aria-hidden="true"
                      dangerouslySetInnerHTML={{ __html: fullPrimaryHtml }}
                    />
                    <div className="dot-balloon-live">
                      <span dangerouslySetInnerHTML={{ __html: livePrimaryHtml }} />
                      {b.isAiTranslated && b.isComplete && (
                        <span
                          title="AI 上下文补翻"
                          style={{ marginLeft: '4px', fontSize: '0.82em', opacity: 0.85 }}
                        >
                          ⚡
                        </span>
                      )}
                    </div>
                  </div>

                  {hasSub && (
                    <div
                      className="dot-balloon-sub"
                      style={{ visibility: b.isComplete ? 'visible' : 'hidden' }}
                      dangerouslySetInnerHTML={{ __html: subHtml }}
                    />
                  )}
                </div>

                {/* Key-wait `Marker` (`14x30` WorldUI px at `ap=(+12.75, 0)`, `+3px` 0.33s Yoyo bounce) */}
                {b.isComplete && !b.isAsync && (
                  <span
                    className="dot-balloon-marker"
                    style={
                      {
                        WebkitMaskImage: `url("${marker.url}")`,
                        maskImage: `url("${marker.url}")`,
                      } as Record<string, string>
                    }
                  />
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
