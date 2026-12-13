import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import { apiClient, normalizeAppSettings, normalizeTranslationStats } from '../src/api/client';
import { CharactersView, rarityLabel } from '../src/ui/hub/CharactersView';
import { HubTopBar } from '../src/ui/hub/HubTopBar';
import { DialogBox } from '../src/ui/hud/DialogBox';
import { DotBalloonOverlay } from '../src/ui/hud/DotBalloonOverlay';
import { AppUpdateModal } from '../src/ui/modals/AppUpdateModal';
import { DownloadManagerModal } from '../src/ui/modals/DownloadManagerModal';
import { EpisodePrepareOverlay } from '../src/ui/modals/EpisodePrepareOverlay';
import { SettingsModal, formatSyncedAt } from '../src/ui/modals/SettingsModal';
import type {
  AppSettings,
  AppUpdateCheckResponse,
  AudioSettings,
  CharacterSummary,
  DialogueHudState,
  DotBalloonRenderItem,
  DownloadJobInfo,
  I18nDisplaySettings,
  ResourceStatusResponse,
} from '../src/types/contracts';

describe('Round 4 HUD Components: DialogBox windowFadeAlpha & NineSliceBalloonCanvas', () => {
  it('drives DialogBox opacity from windowFadeAlpha, hides chevron on empty fade-in, and unmounts at alpha=0', () => {
    const host = document.createElement('div');

    const baseDlg: DialogueHudState = {
      visible: false,
      windowFadeAlpha: 0.45,
      lineId: 7,
      windowAlpha: 'HALF',
      uiMode: 'NORMAL',
      kind: 'message',
      fontSize: 'MID',
      speakerJa: 'リコ',
      speakerPrimary: '莉可',
      htmlPrimary: 'フェードアウト中の台詞',
      htmlSecondary: null,
      rawTextJa: 'フェードアウト中の台詞',
      revealedChars: 11,
      totalChars: 11,
      isTyping: false,
      isAiTranslated: false,
      voiceId: null,
      voiceUrl: null,
    };

    // 1. Mid `window, off` fade-out: visible=false, windowFadeAlpha=0.45 -> stays mounted with opacity 0.45 & pointer-events:none
    render(
      h(DialogBox, {
        dialogue: baseDlg,
        hasActiveBalloons: false,
        showRuby: true,
        bilingual: false,
        isUiHidden: false,
        onAdvance: () => {},
      }),
      host
    );
    let wrap = host.querySelector('.hud-dialogue-wrap') as HTMLElement | null;
    expect(wrap).not.toBeNull();
    expect(wrap!.classList.contains('alpha-HALF')).toBe(true);
    expect(Number(wrap!.style.opacity)).toBeCloseTo(0.45, 3);
    expect(wrap!.style.pointerEvents).toBe('none');
    expect(host.querySelector('.hud-next-indicator')).toBeNull();

    // 2. Empty `window, on` fade-in: visible=true, windowFadeAlpha=0.6, empty text -> clean empty box, no chevron
    render(
      h(DialogBox, {
        dialogue: {
          ...baseDlg,
          visible: true,
          windowFadeAlpha: 0.6,
          lineId: 8,
          speakerJa: '',
          speakerPrimary: '',
          htmlPrimary: '',
          rawTextJa: '',
          revealedChars: 0,
          totalChars: 0,
        },
        hasActiveBalloons: false,
        showRuby: true,
        bilingual: false,
        isUiHidden: false,
        onAdvance: () => {},
      }),
      host
    );
    wrap = host.querySelector('.hud-dialogue-wrap') as HTMLElement | null;
    expect(wrap).not.toBeNull();
    expect(Number(wrap!.style.opacity)).toBeCloseTo(0.6, 3);
    expect(host.querySelector('.hud-dialogue-primary')?.textContent).toBe('');
    expect(host.querySelector('.hud-next-indicator')).toBeNull();

    // 3. Fully closed (`visible=false, windowFadeAlpha=0`) -> unmounts cleanly
    render(
      h(DialogBox, {
        dialogue: { ...baseDlg, visible: false, windowFadeAlpha: 0 },
        hasActiveBalloons: false,
        showRuby: true,
        bilingual: false,
        isUiHidden: false,
        onAdvance: () => {},
      }),
      host
    );
    expect(host.querySelector('.hud-dialogue-wrap')).toBeNull();
  });

  it('renders NineSliceBalloonCanvas with Bilinear 9-tile integer splits, zero bg-pad divs, and schema ?v=5 cache-busting', () => {
    const drawCalls: Array<[number, number, number, number, number, number, number, number]> = [];
    let smoothingSet: boolean | null = null;

    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origImage = globalThis.Image;

    class MockLoadedImage {
      public src = '';
      public crossOrigin = '';
      public complete = true;
      public naturalWidth = 64;
      public naturalHeight = 64;
      public addEventListener(): void {}
      public removeEventListener(): void {}
    }

    HTMLCanvasElement.prototype.getContext = (function mock2dCtx() {
      const ctx = {
        imageSmoothingEnabled: false,
        imageSmoothingQuality: 'low',
        clearRect: () => {},
        drawImage: (
          _img: unknown,
          sx: number,
          sy: number,
          sw: number,
          sh: number,
          dx: number,
          dy: number,
          dw: number,
          dh: number
        ) => {
          smoothingSet = ctx.imageSmoothingEnabled;
          drawCalls.push([sx, sy, sw, sh, dx, dy, dw, dh]);
        },
      };
      return ctx;
    }) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    globalThis.Image = MockLoadedImage as unknown as typeof Image;

    const origGetBcr = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function mockBcr() {
      return {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 220,
        bottom: 110,
        width: 220,
        height: 110,
        toJSON: () => ({}),
      } as DOMRect;
    };

    try {
      const host = document.createElement('div');
      const item: DotBalloonRenderItem = {
        id: 'b_test_9slice',
        anchorXPercent: 0.5,
        anchorYPercent: 0.4,
        stageX: 960,
        stageY: 432,
        followTargetTag: 'Sophia',
        windowType: 'FEELING',
        tailType: 'TOP',
        fontSize: 'MID',
        viewType: 'NORMAL',
        charaIconId: '106501000G',
        faceIcon: 'NORMAL',
        faceIconUrl: '/data/shared/dot_icons/106501000G/normal.png',
        htmlPrimary: '雲形バルーン検証',
        fullHtmlPrimary: '雲形バルーン検証',
        htmlSecondary: null,
        rawTextJa: '雲形バルーン検証',
        revealedChars: 8,
        isComplete: true,
        isAsync: false,
        scale: 1,
        worldUiScale: 1,
      };

      render(
        h(DotBalloonOverlay, {
          balloons: [item],
          balloonAtlas: { schemaVersion: 5 },
          baseDataUrl: '/data',
          showRuby: true,
          bilingual: false,
          isUiHidden: false,
        }),
        host
      );

      // Must NOT render legacy `.dot-balloon-bg-pad` or `.dot-balloon-bg-9slice`
      expect(host.querySelector('.dot-balloon-bg-pad')).toBeNull();
      expect(host.querySelector('.dot-balloon-bg-9slice')).toBeNull();

      const canvas = host.querySelector('canvas.dot-balloon-bg-canvas') as HTMLCanvasElement | null;
      expect(canvas).not.toBeNull();
      expect(smoothingSet).toBe(true);
      expect(drawCalls.length).toBe(9);

      // Verify all 9 destination tiles align on exact integer pixels with 0 subpixel gaps
      for (const [, , , , dx, dy, dw, dh] of drawCalls) {
        expect(Number.isInteger(dx)).toBe(true);
        expect(Number.isInteger(dy)).toBe(true);
        expect(Number.isInteger(dw)).toBe(true);
        expect(Number.isInteger(dh)).toBe(true);
      }
      // Row 0 tiles: dx0+dw0 === dx1, dx1+dw1 === dx2, dx2+dw2 === canvas.width
      expect(drawCalls[0][4] + drawCalls[0][6]).toBe(drawCalls[1][4]);
      expect(drawCalls[1][4] + drawCalls[1][6]).toBe(drawCalls[2][4]);
      expect(drawCalls[2][4] + drawCalls[2][6]).toBe(canvas!.width);

      // Verify `?v=5` schema cache-buster on tail and face portrait images
      const tailImg = host.querySelector('img.dot-balloon-tail-img') as HTMLImageElement | null;
      const thumImg = host.querySelector('.dot-balloon-thum img') as HTMLImageElement | null;
      expect(tailImg?.getAttribute('src')).toContain('DotNovelTail_NormalThought.png?v=5');
      expect(thumImg?.getAttribute('src')).toContain('normal.png?v=5');
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
      globalThis.Image = origImage;
      HTMLElement.prototype.getBoundingClientRect = origGetBcr;
    }
  });
});

describe('Round 5 SettingsModal & Translation Source API', () => {
  it('normalizes snake_case translation source settings, stats, and platform fields and calls POST /api/i18n/sync-translations', async () => {
    const normalized = normalizeAppSettings({
      profile: 'windows-dmm-r18',
      use_local_client: false,
      client_dir: '',
      sfw_mode: false,
      hide_ntr: false,
      translation_source: 'ztztfdsf',
      translation_repo_url: '',
      platform: 'darwin',
      download_concurrency: 16,
      translation_stats: {
        source: 'ztztfdsf',
        repo_url: 'https://github.com/ztztfdsf/dotabyss-x-mod',
        native_lang: 'zh_Hans',
        novel_count: 1537,
        static_table_count: 156,
        names_count: 540,
        synced_at: '2026-12-12T17:00:00Z',
      },
    });
    expect(normalized.useLocalClient).toBe(false);
    expect(normalized.platform).toBe('darwin');
    expect(normalized.downloadConcurrency).toBe(16);
    expect(normalizeAppSettings({}).downloadConcurrency).toBe(8);
    expect(normalizeAppSettings({ download_concurrency: 0 }).downloadConcurrency).toBe(1);
    expect(normalizeAppSettings({ download_concurrency: 128 }).downloadConcurrency).toBe(64);
    expect(normalized.translationSource).toBe('ztztfdsf');
    expect(normalized.translationStats?.nativeLang).toBe('zh-Hans');
    expect(normalized.translationStats?.novelCount).toBe(1537);
    expect(normalized.translationStats?.staticTableCount).toBe(156);
    expect(normalized.translationStats?.namesCount).toBe(540);
    expect(normalizeTranslationStats(null)).toBeUndefined();

    const origFetch = globalThis.fetch;
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('/api/i18n/sync-translations');
      expect(init?.method).toBe('POST');
      const parsedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      expect(parsedBody.source).toBe('custom');
      expect(parsedBody.repoUrl).toBe('owner/custom-tl');
      return new Response(
        JSON.stringify({
          ok: true,
          stats: {
            source: 'custom',
            repo_url: 'owner/custom-tl',
            native_lang: 'zh_Hans',
            novel_count: 1537,
            static_table_count: 156,
            names_count: 540,
            synced_at: '2026-12-12T17:30:00Z',
          },
          settings: {
            profile: 'windows-dmm-r18',
            use_local_client: false,
            client_dir: '',
            translation_source: 'custom',
            translation_repo_url: 'owner/custom-tl',
            platform: 'linux',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    try {
      const res = await apiClient.syncTranslations({ source: 'custom', repoUrl: 'owner/custom-tl' });
      expect(res.ok).toBe(true);
      expect(res.stats.novelCount).toBe(1537);
      expect(res.stats.staticTableCount).toBe(156);
      expect(res.settings.translationSource).toBe('custom');
      expect(res.settings.translationRepoUrl).toBe('owner/custom-tl');
      expect(res.settings.translationStats?.novelCount).toBe(1537);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('renders translation source selector, coverage badge, custom repo input, sync button, and platform-specific client path hints', async () => {
    const host = document.createElement('div');
    const i18n: I18nDisplaySettings = {
      language: 'zh-Hans',
      bilingualMode: 'zh_with_ja_sub',
      showRuby: true,
      enableAiFallback: false,
    };
    const audio: AudioSettings = {
      masterVolume: 0.85,
      bgmVolume: 0.7,
      seVolume: 0.8,
      voiceVolume: 1,
      muted: false,
      autoWaitVoice: true,
    };

    const macSettings: AppSettings = {
      profile: 'windows-dmm-r18',
      useLocalClient: false,
      localClientDir: '',
      sfwMode: false,
      hideNtr: false,
      platform: 'darwin',
      translationSource: 'ztztfdsf',
      translationRepoUrl: '',
      translationStats: {
        source: 'ztztfdsf',
        nativeLang: 'zh-Hans',
        novelCount: 1537,
        staticTableCount: 156,
        namesCount: 540,
      },
    };

    const onSettingsUpdated = vi.fn();
    const onTranslationsSynced = vi.fn();
    const syncSpy = vi.spyOn(apiClient, 'syncTranslations').mockResolvedValue({
      ok: true,
      stats: {
        source: 'ztztfdsf',
        nativeLang: 'zh-Hans',
        novelCount: 1537,
        staticTableCount: 156,
        namesCount: 540,
      },
      settings: macSettings,
    });

    try {
      render(
        h(SettingsModal, {
          open: true,
          settings: macSettings,
          i18nSettings: i18n,
          audioSettings: audio,
          onClose: () => {},
          onSettingsUpdated,
          onTranslationsSynced,
          onUpdateI18n: () => {},
          onUpdateAudio: () => {},
        }),
        host
      );

      // macOS placeholder must show ~/dotabyss_x_cl + Wine/CrossOver/Proton hint (no Windows drive paths)
      const dirInput = host.querySelector('input[type="text"]') as HTMLInputElement | null;
      expect(dirInput?.placeholder).toContain('~/dotabyss_x_cl');
      expect(dirInput?.placeholder).toContain('Wine/CrossOver/Proton');
      expect(dirInput?.placeholder).not.toMatch(/[A-Z]:\\/i);

      // Coverage badge shows synced novel & static table counts
      const badge = host.querySelector('[data-testid="translation-sync-badge"]');
      expect(badge?.textContent).toContain('已同步 · 1537 话 / 156 表');

      // Select dropdown exposes all 3 sources
      const tlSelect = host.querySelector('select[aria-label="汉化数据源"]') as HTMLSelectElement | null;
      expect(tlSelect).not.toBeNull();
      expect(Array.from(tlSelect!.options).map((o) => o.value)).toEqual(['ztztfdsf', 's88037zz', 'custom']);

      // Click "立即同步汉化" triggers apiClient.syncTranslations & parent refresh callbacks
      const syncBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('立即同步汉化')
      );
      expect(syncBtn).toBeDefined();
      syncBtn!.click();
      await new Promise((r) => setTimeout(r, 0));

      expect(syncSpy).toHaveBeenCalledWith({ source: 'ztztfdsf', repoUrl: '' });
      expect(onSettingsUpdated).toHaveBeenCalledTimes(1);
      expect(onTranslationsSynced).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain('已同步最新汉化（1537 话 / 156 表）并刷新全库译名 ✓');

      // [P1-2] Simulate parent re-rendering with fresh settings object (onSettingsUpdated / SSE meta_synced) while modal stays open:
      // status banner MUST remain visible and unsaved user edits MUST NOT be overwritten!
      const llmInputs = Array.from(host.querySelectorAll('input[type="text"]')) as HTMLInputElement[];
      const apiBaseInput = llmInputs.find((el) => el.placeholder.includes('api.openai.com'));
      expect(apiBaseInput).toBeDefined();
      apiBaseInput!.value = 'https://unsaved-draft.example/v1';
      apiBaseInput!.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));

      render(
        h(SettingsModal, {
          open: true,
          settings: {
            ...macSettings,
            llmApiBase: 'https://stale-server.example/v1',
            translationStats: {
              source: 'ztztfdsf',
              nativeLang: 'zh-Hans',
              novelCount: 1538,
              staticTableCount: 156,
              namesCount: 540,
              syncedAt: '2026-12-12T09:44:17.642515+00:00',
            },
          },
          i18nSettings: i18n,
          audioSettings: audio,
          onClose: () => {},
          onSettingsUpdated,
          onTranslationsSynced,
          onUpdateI18n: () => {},
          onUpdateAudio: () => {},
        }),
        host
      );
      await new Promise((r) => setTimeout(r, 0));

      // Banner preserved, unsaved draft preserved, read-only stats merged & syncedAt cleanly formatted!
      expect(host.textContent).toContain('已同步最新汉化（1537 话 / 156 表）并刷新全库译名 ✓');
      const apiBaseAfterSse = (Array.from(host.querySelectorAll('input[type="text"]')) as HTMLInputElement[]).find(
        (el) => el.placeholder.includes('api.openai.com')
      );
      expect(apiBaseAfterSse?.value).toBe('https://unsaved-draft.example/v1');
      expect(host.querySelector('[data-testid="translation-sync-badge"]')?.textContent).toContain(
        '已同步 · 1538 话 / 156 表'
      );
      expect(host.textContent).not.toContain('.642515+00:00');

      // Close modal then re-open on Windows with custom source + unsynced stats -> resets draft & statusMsg cleanly!
      render(
        h(SettingsModal, {
          open: false,
          settings: macSettings,
          i18nSettings: i18n,
          audioSettings: audio,
          onClose: () => {},
          onSettingsUpdated,
          onTranslationsSynced,
          onUpdateI18n: () => {},
          onUpdateAudio: () => {},
        }),
        host
      );
      await new Promise((r) => setTimeout(r, 0));

      render(
        h(SettingsModal, {
          open: true,
          settings: {
            ...macSettings,
            platform: 'win32',
            useLocalClient: true,
            translationSource: 'custom',
            translationRepoUrl: 'owner/repo',
            translationStats: undefined,
          },
          i18nSettings: i18n,
          audioSettings: audio,
          onClose: () => {},
          onSettingsUpdated,
          onTranslationsSynced,
          onUpdateI18n: () => {},
          onUpdateAudio: () => {},
        }),
        host
      );
      await new Promise((r) => setTimeout(r, 0));

      const inputs = Array.from(host.querySelectorAll('input[type="text"]')) as HTMLInputElement[];
      expect(inputs[0]?.placeholder).toBe('%USERPROFILE%\\dotabyss_x_cl');
      expect(inputs.some((el) => el.placeholder.includes('owner/repo'))).toBe(true);
      expect(host.querySelector('[data-testid="translation-sync-badge"]')?.textContent).toContain('尚未同步');
      expect(host.textContent).not.toContain('已同步最新汉化');
    } finally {
      syncSpy.mockRestore();
      render(null, host);
    }
  });

  it('formats ISO syncedAt timestamps cleanly as YYYY-MM-DD HH:mm and falls back safely [P2-2]', () => {
    expect(formatSyncedAt(null)).toBe('');
    expect(formatSyncedAt('')).toBe('');
    expect(formatSyncedAt('   ')).toBe('');
    expect(formatSyncedAt('not-a-timestamp')).toBe('not-a-timestamp');
    const formatted = formatSyncedAt('2026-12-12T09:44:17.642515+00:00');
    expect(formatted).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(formatted).not.toContain('642515');
  });

  it('exposes online download concurrency slider (1-64, default 8), presets, and serializes download_concurrency on save', async () => {
    const host = document.createElement('div');
    const i18n: I18nDisplaySettings = {
      language: 'zh-Hans',
      bilingualMode: 'zh_with_ja_sub',
      showRuby: true,
      enableAiFallback: false,
    };
    const audio: AudioSettings = {
      masterVolume: 0.85,
      bgmVolume: 0.7,
      seVolume: 0.8,
      voiceVolume: 1,
      muted: false,
      autoWaitVoice: true,
    };
    const baseSettings: AppSettings = {
      profile: 'windows-dmm-r18',
      useLocalClient: false,
      localClientDir: '',
      sfwMode: false,
      hideNtr: false,
      platform: 'win32',
      translationSource: 'ztztfdsf',
      translationRepoUrl: '',
    };

    const origFetch = globalThis.fetch;
    let capturedBody: Record<string, unknown> | null = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('/api/settings');
      expect(init?.method).toBe('PUT');
      capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          ...baseSettings,
          download_concurrency: capturedBody.download_concurrency,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const onSettingsUpdated = vi.fn();

    try {
      render(
        h(SettingsModal, {
          open: true,
          settings: baseSettings,
          i18nSettings: i18n,
          audioSettings: audio,
          onClose: () => {},
          onSettingsUpdated,
          onUpdateI18n: () => {},
          onUpdateAudio: () => {},
        }),
        host
      );

      const slider = host.querySelector('input[type="range"][aria-label="在线下载并发数"]') as HTMLInputElement | null;
      expect(slider).not.toBeNull();
      expect(slider!.min).toBe('1');
      expect(slider!.max).toBe('64');
      expect(slider!.value).toBe('8');
      expect(host.querySelector('[data-testid="download-concurrency-value"]')?.textContent).toContain('8 并发');
      expect(host.textContent).toContain('纯在线模式自动并发预拉本话与图鉴资源');

      // Click preset "16"
      const presetGroup = host.querySelector('[aria-label="下载并发预设"]');
      const preset16 = Array.from(presetGroup?.querySelectorAll('button') ?? []).find(
        (b) => b.textContent?.trim() === '16'
      );
      expect(preset16).toBeDefined();
      preset16!.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(host.querySelector('[data-testid="download-concurrency-value"]')?.textContent).toContain('16 并发');

      // Drag slider to 24
      slider!.value = '24';
      slider!.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
      expect(host.querySelector('[data-testid="download-concurrency-value"]')?.textContent).toContain('24 并发');

      // Save settings -> serializes download_concurrency: 24 to PUT /api/settings
      const saveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('保存设置')
      );
      expect(saveBtn).toBeDefined();
      saveBtn!.click();
      await new Promise((r) => setTimeout(r, 0));

      expect(capturedBody).not.toBeNull();
      expect(capturedBody!.downloadConcurrency).toBe(24);
      expect(capturedBody!.download_concurrency).toBe(24);
      expect(onSettingsUpdated).toHaveBeenCalledWith(
        expect.objectContaining({ downloadConcurrency: 24 })
      );
      expect(host.textContent).toContain('设置已保存并生效 ✓');
    } finally {
      globalThis.fetch = origFetch;
      render(null, host);
    }
  });
});

describe('Round 6 Upgrades: CharactersView LE Filter, Dual-Phase Telemetry, Auto-Updater & 3-Section Resource Dashboard', () => {
  const waitUntil = async (predicate: () => boolean, timeoutMs = 1500) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) break;
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  it('Item 1: preserves rarityLabel(4) === LE, hides LE chip when full roster lacks rarity=4, keeps it across filters, and auto-clears if dropped', async () => {
    expect(rarityLabel(4)).toBe('LE');
    expect(rarityLabel(3)).toBe('SSR');

    const host = document.createElement('div');
    const ssrChara: CharacterSummary = {
      id: 1001,
      name_ja: 'ソフィア',
      name_zh_hans: '索菲娅',
      rarity: 3,
      element_id: 1,
      union_id: 1,
    };
    const leChara: CharacterSummary = {
      id: 9999,
      name_ja: 'アビス',
      name_zh_hans: '深渊之主',
      rarity: 4,
      element_id: 5,
      union_id: 2,
    };

    let roster: CharacterSummary[] = [ssrChara];
    const listSpy = vi.spyOn(apiClient, 'listCharacters').mockImplementation(async (q) => {
      const items = roster.filter((c) => {
        if (q?.element_id !== undefined && q.element_id !== null && c.element_id !== q.element_id) {
          return false;
        }
        if (q?.rarity !== undefined && q.rarity !== null && c.rarity !== q.rarity) {
          return false;
        }
        return true;
      });
      return { items, total: items.length };
    });

    const renderView = (refreshTick: number) =>
      render(
        h(CharactersView, {
          language: 'zh-Hans',
          sfwMode: false,
          hideNtr: false,
          onPlayEpisode: () => {},
          onToggleFavorite: () => {},
          onQueueCharacterDownload: () => {},
          refreshTick,
        }),
        host
      );

    try {
      // 1. Full roster has NO rarity=4 -> LE chip hidden (only SSR / SR / R)
      renderView(0);
      await waitUntil(() => listSpy.mock.calls.length >= 1);
      await new Promise((r) => setTimeout(r, 30));
      const chipsWithoutLe = Array.from(host.querySelectorAll('button.hub-chip')).map((b) =>
        b.textContent?.trim()
      );
      expect(chipsWithoutLe).toContain('SSR');
      expect(chipsWithoutLe).not.toContain('LE');

      // 2. Full roster now includes a rarity=4 character -> refreshTick reveals LE chip
      roster = [ssrChara, leChara];
      renderView(1);
      await waitUntil(() =>
        Array.from(host.querySelectorAll('button.hub-chip')).some((b) => b.textContent?.trim() === 'LE')
      );
      const leBtn = Array.from(host.querySelectorAll('button.hub-chip')).find(
        (b) => b.textContent?.trim() === 'LE'
      );
      expect(leBtn).toBeDefined();

      // 3. Filter by element "火" (which has NO LE characters) -> LE chip MUST stay visible!
      const fireBtn = Array.from(host.querySelectorAll('button.hub-chip')).find((b) =>
        b.textContent?.includes('火')
      ) as HTMLButtonElement | undefined;
      expect(fireBtn).toBeDefined();
      const callsBeforeFire = listSpy.mock.calls.length;
      fireBtn!.click();
      await waitUntil(() => listSpy.mock.calls.length > callsBeforeFire);
      await new Promise((r) => setTimeout(r, 20));
      const leBtnAfterFilter = Array.from(host.querySelectorAll('button.hub-chip')).find(
        (b) => b.textContent?.trim() === 'LE'
      ) as HTMLButtonElement | undefined;
      expect(leBtnAfterFilter).toBeDefined();

      // 4. Select LE rarity=4, then full roster drops rarity=4 -> LE chip hides and rarity auto-clears!
      const callsBeforeLe = listSpy.mock.calls.length;
      leBtnAfterFilter!.click();
      await waitUntil(() => listSpy.mock.calls.length > callsBeforeLe);
      roster = [ssrChara];
      renderView(2);
      await waitUntil(
        () =>
          !Array.from(host.querySelectorAll('button.hub-chip')).some(
            (b) => b.textContent?.trim() === 'LE'
          )
      );
      const leBtnAfterDrop = Array.from(host.querySelectorAll('button.hub-chip')).find(
        (b) => b.textContent?.trim() === 'LE'
      );
      expect(leBtnAfterDrop).toBeUndefined();
      // Subsequent fetch should have cleared rarity=4 back to null
      await waitUntil(() => {
        const lastCall = listSpy.mock.calls[listSpy.mock.calls.length - 1]?.[0];
        return lastCall?.rarity === null;
      });
      expect(listSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ rarity: null })
      );
    } finally {
      listSpy.mockRestore();
      render(null, host);
    }
  });

  it('Item 5: displays dual-phase badges, downloaded bytes, and live MB/s speed in EpisodePrepareOverlay', () => {
    const host = document.createElement('div');
    const job: DownloadJobInfo = {
      job_id: 'p0_live_1',
      kind: 'prepare_episode',
      priority: 'P0',
      status: 'running',
      progress: 62,
      phase: 'downloading',
      download_completed: 12,
      download_total: 20,
      bytes_downloaded: 44_564_480, // 42.5 MB
      speed_bps: 14_889_779, // 14.2 MB/s
      current_step: '并发拉取舞台与音频束…',
      l3_downloads: 12,
    };

    try {
      render(
        h(EpisodePrepareOverlay, {
          visible: true,
          episodeTitle: '第1章 第1话',
          job,
          error: null,
          onCancel: () => {},
          onRetry: () => {},
        }),
        host
      );

      expect(host.querySelector('[data-testid="prepare-phase-badge"]')?.textContent).toBe('下载中');
      const telemetry = host.querySelector('[data-testid="prepare-telemetry"]')?.textContent || '';
      expect(telemetry).toContain('下载 12/20');
      expect(telemetry).toContain('42.5 MB');
      expect(telemetry).toContain('14.2 MB/s');
      expect(telemetry).toContain('62%');

      render(
        h(EpisodePrepareOverlay, {
          visible: true,
          episodeTitle: '第1章 第1话',
          job: { ...job, phase: 'extracting', progress: 88, speed_bps: 0 },
          error: null,
          onCancel: () => {},
          onRetry: () => {},
        }),
        host
      );
      expect(host.querySelector('[data-testid="prepare-phase-badge"]')?.textContent).toBe('解包中');
    } finally {
      render(null, host);
    }
  });

  it('Item 6: wires HubTopBar update badge, SettingsModal update card, AppUpdateModal progress/manual flow, and updater API endpoints', async () => {
    const host = document.createElement('div');
    const checkResp: AppUpdateCheckResponse = {
      current: {
        appVersion: '2.0.0',
        releaseTag: 'build-10',
        buildNumber: 10,
        gitSha: 'dc5e543abcdef',
        builtAt: '2026-12-12T14:00:00Z',
        installMode: 'portable',
        platform: 'win32',
        repo: 'WenHe233/DotAbyssPlayer',
      },
      hasUpdate: true,
      canAutoApply: true,
      latest: {
        tag: 'build-11',
        name: 'DotAbyssPlayer build-11',
        body: '- 新增软件自动更新\n- 下载流水线提速 3x',
        isPrerelease: true,
        publishedAt: '2026-12-13T08:00:00Z',
        htmlUrl: 'https://github.com/WenHe233/DotAbyssPlayer/releases/tag/build-11',
        assetName: 'DotAbyssPlayer-win-x64-portable.zip',
        assetSize: 120 * 1024 * 1024,
        downloadUrl: 'https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/portable.zip',
        sha256Url: 'https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/SHA256SUMS.txt',
      },
      checkedAt: '2026-12-13T08:05:00Z',
    };

    const onOpenUpdater = vi.fn();
    const onSkipVersion = vi.fn();
    const onStartApply = vi.fn();
    const onOpenFolder = vi.fn();
    const onTogglePre = vi.fn();
    const onCheckManual = vi.fn();

    try {
      // 1. HubTopBar badge
      render(
        h(HubTopBar, {
          activeTab: 'main',
          onSelectTab: () => {},
          language: 'zh-Hans',
          onChangeLanguage: () => {},
          sfwMode: false,
          onToggleSfw: () => {},
          activeJobs: [],
          overview: null,
          onOpenJobs: () => {},
          onOpenSettings: () => {},
          updateAvailable: true,
          latestUpdateTag: 'build-11',
          onOpenUpdater,
        }),
        host
      );
      const badgeBtn = host.querySelector('[data-testid="hub-update-badge"]') as HTMLButtonElement | null;
      expect(badgeBtn).not.toBeNull();
      expect(badgeBtn!.textContent).toBe('有更新');
      expect(badgeBtn!.title).toContain('build-11');
      badgeBtn!.click();
      expect(onOpenUpdater).toHaveBeenCalledTimes(1);

      // 2. SettingsModal software version & update card
      render(
        h(SettingsModal, {
          open: true,
          settings: {
            profile: 'windows-dmm-r18',
            useLocalClient: true,
            localClientDir: '',
            sfwMode: false,
            hideNtr: false,
          },
          i18nSettings: {
            language: 'zh-Hans',
            bilingualMode: 'zh_with_ja_sub',
            showRuby: true,
            enableAiFallback: false,
          },
          audioSettings: {
            masterVolume: 0.85,
            bgmVolume: 0.7,
            seVolume: 0.8,
            voiceVolume: 1,
            muted: false,
            autoWaitVoice: true,
          },
          onClose: () => {},
          onSettingsUpdated: () => {},
          onUpdateI18n: () => {},
          onUpdateAudio: () => {},
          updateCheck: checkResp,
          includePrerelease: true,
          onToggleIncludePrerelease: onTogglePre,
          onCheckAppUpdate: onCheckManual,
          onOpenAppUpdateModal: onOpenUpdater,
        }),
        host
      );
      const updSection = host.querySelector('[data-testid="settings-app-update-section"]');
      expect(updSection?.textContent).toContain('v2.0.0');
      expect(updSection?.textContent).toContain('build-10');
      expect(updSection?.textContent).toContain('dc5e543');
      expect(updSection?.textContent).toContain('Windows 便携版');
      expect(host.querySelector('[data-testid="settings-update-status-badge"]')?.textContent).toContain(
        '发现新版本 build-11'
      );
      const preCheckbox = host.querySelector('input[aria-label="开发预发布通道"]') as HTMLInputElement | null;
      expect(preCheckbox?.checked).toBe(true);
      preCheckbox!.checked = false;
      preCheckbox!.dispatchEvent(new Event('change', { bubbles: true }));
      expect(onTogglePre).toHaveBeenCalledWith(false);
      (host.querySelector('[data-testid="settings-check-update-btn"]') as HTMLButtonElement).click();
      expect(onCheckManual).toHaveBeenCalledTimes(1);
      const openUpdBtn = host.querySelector(
        '[data-testid="settings-open-update-modal-btn"]'
      ) as HTMLButtonElement | null;
      expect(openUpdBtn?.textContent).toContain('立即查看并更新');
      openUpdBtn!.click();
      expect(onOpenUpdater).toHaveBeenCalledTimes(2);

      // 3. AppUpdateModal idle -> apply -> manual (.deb / dev) with open-folder
      render(
        h(AppUpdateModal, {
          open: true,
          checkResult: checkResp,
          checking: false,
          progress: null,
          onClose: () => {},
          onSkipVersion,
          onRecheck: () => {},
          onStartApply,
          onOpenFolder,
        }),
        host
      );
      expect(host.textContent).toContain('新增软件自动更新');
      expect(host.textContent).toContain('立即下载并自动更新');
      (host.querySelector('[data-testid="updater-apply-btn"]') as HTMLButtonElement).click();
      expect(onStartApply).toHaveBeenCalledTimes(1);
      (host.querySelector('[data-testid="updater-skip-btn"]') as HTMLButtonElement).click();
      expect(onSkipVersion).toHaveBeenCalledWith('build-11');

      render(
        h(AppUpdateModal, {
          open: true,
          checkResult: { ...checkResp, canAutoApply: false },
          checking: false,
          progress: {
            stage: 'manual',
            progress: 100,
            bytesDownloaded: 120 * 1024 * 1024,
            totalBytes: 120 * 1024 * 1024,
            speedBps: 0,
            message: '安装包已校验并落盘，请手动安装。',
            filePath: '/tmp/dotabyss/DotAbyssPlayer_2.0.0_amd64.deb',
          },
          onClose: () => {},
          onSkipVersion,
          onRecheck: () => {},
          onStartApply,
          onOpenFolder,
        }),
        host
      );
      expect(host.querySelector('[data-testid="updater-stage-badge"]')?.textContent).toContain('待手动安装');
      expect(host.querySelector('[data-testid="updater-manual-path"]')?.textContent).toBe(
        '/tmp/dotabyss/DotAbyssPlayer_2.0.0_amd64.deb'
      );
      (host.querySelector('[data-testid="updater-open-folder-btn"]') as HTMLButtonElement).click();
      expect(onOpenFolder).toHaveBeenCalledWith('/tmp/dotabyss/DotAbyssPlayer_2.0.0_amd64.deb');

      // 4. API endpoints smoke test
      const origFetch = globalThis.fetch;
      const calls: Array<{ url: string; method?: string }> = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      try {
        await apiClient.checkAppUpdate(false);
        await apiClient.applyAppUpdate({
          tag: 'build-11',
          assetName: 'portable.zip',
          downloadUrl: 'https://github.com/WenHe233/DotAbyssPlayer/releases/download/build-11/portable.zip',
        });
        await apiClient.openUpdaterFolder('/tmp/a.deb');
        expect(calls).toEqual([
          { url: '/api/updater/check?include_prerelease=false', method: undefined },
          { url: '/api/updater/apply', method: 'POST' },
          { url: '/api/updater/open-folder', method: 'POST' },
        ]);
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      render(null, host);
    }
  });

  it('Item 7 + Item 5: renders 3-section DownloadManagerModal dashboard, resource update golden banner, one-click fill, section batching, and dual-phase job speed', async () => {
    const host = document.createElement('div');
    const mockStatus: ResourceStatusResponse = {
      allReady: false,
      uiPack: { ready: false, extractedCount: 120, totalCount: 300, missingCount: 180 },
      episodes: { total: 996, cached: 400, missing: 596 },
      sections: [
        { section: 'main', label: '主线剧情', total: 120, cached: 100, missing: 20 },
        { section: 'event', label: '活动与支线', total: 276, cached: 100, missing: 176 },
        { section: 'character', label: '角色与日常', total: 400, cached: 150, missing: 250 },
        { section: 'r18', label: '寝室回想', total: 200, cached: 50, missing: 150 },
      ],
      localImportableCount: 42,
      localAssetVersion: '1050',
      localMasterVersion: '20261212',
      lastSyncedAt: '2026-12-12T10:00:00Z',
    };

    const statusSpy = vi.spyOn(apiClient, 'getResourcesStatus').mockResolvedValue(mockStatus);
    const checkSpy = vi.spyOn(apiClient, 'checkResourceUpdate').mockResolvedValue({
      hasUpdate: true,
      localAssetVersion: '1050',
      remoteAssetVersion: '1055',
      localMasterVersion: '20261212',
      remoteMasterVersion: '20261213',
      isMaintenance: false,
      checkedAt: '2026-12-13T08:00:00Z',
      message: '检测到新活动数据',
    });
    const syncSpy = vi.spyOn(apiClient, 'syncLibrary').mockResolvedValue({
      ok: true,
      overview: {
        total_episodes: 999,
        total_scripts: 1400,
        total_characters: 92,
        cached_episodes: 400,
        translated_episodes: 996,
        ui_pack_ready: false,
        meta_synced: true,
        asset_version: '1055',
        collections: [],
      },
      added_episodes: 3,
      added_characters: 1,
      previous_asset_version: '1050',
      asset_version: '1055',
      master_version: '20261213',
    });
    const createJobSpy = vi.spyOn(apiClient, 'createJob').mockResolvedValue({
      job_id: 'p1_new',
      kind: 'batch_download',
      priority: 'P1',
      status: 'queued',
      progress: 0,
    });
    const onJobsChanged = vi.fn();

    const activeJobs: DownloadJobInfo[] = [
      {
        job_id: 'p1_ui_1',
        kind: 'ui_pack',
        priority: 'P1',
        status: 'running',
        title: '提取图鉴大厅视觉封面与头像包',
        progress: 48,
        phase: 'downloading',
        download_completed: 24,
        download_total: 50,
        completed_steps: 120,
        total_steps: 300,
        bytes_downloaded: 31_457_280, // 30.0 MB
        speed_bps: 14_889_779, // 14.2 MB/s
        current_step: '下载并并行解包 UI 图鉴束…',
      },
    ];

    const baseSettings: AppSettings = {
      profile: 'windows-dmm-r18',
      useLocalClient: true,
      localClientDir: '',
      localClientDetected: true,
      localClientCachedBundles: 500,
      sfwMode: false,
      hideNtr: false,
      downloadConcurrency: 8,
    };

    try {
      render(
        h(DownloadManagerModal, {
          open: true,
          jobs: activeJobs,
          overview: null,
          settings: baseSettings,
          refreshSignal: 0,
          onClose: () => {},
          onJobsChanged,
          onOpenSettings: () => {},
        }),
        host
      );
      await waitUntil(
        () =>
          statusSpy.mock.calls.length >= 1 &&
          host.querySelector('[data-testid="resources-verdict-bar"]') !== null
      );

      expect(statusSpy).toHaveBeenCalledTimes(1);

      // Middle: yellow verdict bar + all 5 rows visible
      const verdictBar = host.querySelector('[data-testid="resources-verdict-bar"]');
      expect(verdictBar?.getAttribute('data-verdict')).toBe('yellow');
      expect(host.querySelector('[data-testid="resource-row-ui_pack"]')?.textContent).toContain('120 / 300 项');
      expect(host.querySelector('[data-testid="resource-row-main"]')?.textContent).toContain('100 / 120 话');
      expect(host.querySelector('[data-testid="resource-row-event"]')?.textContent).toContain('100 / 276 话');
      expect(host.querySelector('[data-testid="resource-row-character"]')?.textContent).toContain('150 / 400 话');
      expect(host.querySelector('[data-testid="resource-row-r18"]')?.textContent).toContain('50 / 200 话');
      expect(host.textContent).toContain('42 话已下载剧本');

      // Bottom: dual-phase badge & live speed in job queue
      expect(host.querySelector('[data-testid="job-phase-badge"]')?.textContent).toBe('下载中');
      const jobTel = host.querySelector('[data-testid="job-telemetry"]')?.textContent || '';
      expect(jobTel).toContain('下载 24/50');
      expect(jobTel).toContain('30.0 MB');
      expect(jobTel).toContain('14.2 MB/s');

      // Top: check game resource update -> golden banner -> [P1-3] failed meta_refreshed keeps banner & shows error
      (host.querySelector('[data-testid="check-resource-update-btn"]') as HTMLButtonElement).click();
      await waitUntil(
        () =>
          checkSpy.mock.calls.length >= 1 &&
          host.querySelector('[data-testid="resource-update-banner"]') !== null
      );
      expect(checkSpy).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[data-testid="resource-update-banner"]')?.textContent).toContain('1055');

      syncSpy.mockResolvedValueOnce({
        ok: true,
        meta_refreshed: false,
        cli_error: 'remote catalog timeout',
        overview: {
          total_episodes: 996,
          total_scripts: 1397,
          total_characters: 91,
          cached_episodes: 400,
          translated_episodes: 996,
          ui_pack_ready: false,
          meta_synced: true,
          asset_version: '1050',
          collections: [],
        },
      });
      (host.querySelector('[data-testid="apply-resource-update-btn"]') as HTMLButtonElement).click();
      await waitUntil(
        () =>
          (host.textContent || '').includes('远端主数据刷新失败') &&
          !(host.querySelector('[data-testid="apply-resource-update-btn"]') as HTMLButtonElement | null)?.disabled
      );
      // Banner MUST remain visible and NO green success notice!
      expect(host.querySelector('[data-testid="resource-update-banner"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="resource-sync-notice"]')).toBeNull();
      expect(host.textContent).toContain('远端主数据刷新失败');
      expect(host.textContent).toContain('remote catalog timeout');

      // Retry succeeds -> clears banner and shows green notice with added counts
      (host.querySelector('[data-testid="apply-resource-update-btn"]') as HTMLButtonElement).click();
      await waitUntil(
        () =>
          host.querySelector('[data-testid="resource-sync-notice"]') !== null &&
          !(host.querySelector('[data-testid="resource-row-r18"] button') as HTMLButtonElement | null)?.disabled
      );
      expect(syncSpy).toHaveBeenCalledWith({ sync_translations: true, force_meta_refresh: true });
      expect(host.querySelector('[data-testid="resource-update-banner"]')).toBeNull();
      expect(host.querySelector('[data-testid="resource-sync-notice"]')?.textContent).toContain(
        '新增 3 话剧情 / 1 名角色'
      );

      // Click per-section R18 download button
      const r18Btn = host.querySelector('[data-testid="resource-row-r18"] button') as HTMLButtonElement | null;
      expect(r18Btn).not.toBeNull();
      const jobsChangedBeforeR18 = onJobsChanged.mock.calls.length;
      r18Btn!.click();
      await waitUntil(
        () =>
          onJobsChanged.mock.calls.length > jobsChangedBeforeR18 &&
          createJobSpy.mock.calls.length >= 1 &&
          !(host.querySelector('[data-testid="download-all-missing-btn"]') as HTMLButtonElement | null)?.disabled
      );
      expect(createJobSpy).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'batch_download', section: 'r18' })
      );

      // Click "一键补齐全部未下载资源" -> queues ui_pack + batch_download
      createJobSpy.mockClear();
      const jobsChangedBeforeAll = onJobsChanged.mock.calls.length;
      (host.querySelector('[data-testid="download-all-missing-btn"]') as HTMLButtonElement).click();
      await waitUntil(
        () =>
          onJobsChanged.mock.calls.length > jobsChangedBeforeAll &&
          createJobSpy.mock.calls.length >= 2 &&
          !(host.querySelector('[data-testid="download-all-missing-btn"]') as HTMLButtonElement | null)?.disabled
      );
      expect(createJobSpy).toHaveBeenCalledWith({ kind: 'ui_pack' });
      expect(createJobSpy).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'batch_download' })
      );

      // SFW mode hides R18 row
      render(
        h(DownloadManagerModal, {
          open: true,
          jobs: activeJobs,
          overview: null,
          settings: { ...baseSettings, sfwMode: true },
          refreshSignal: 1,
          onClose: () => {},
          onJobsChanged,
          onOpenSettings: () => {},
        }),
        host
      );
      await waitUntil(() => host.querySelector('[data-testid="resource-row-r18"]') === null);
      expect(host.querySelector('[data-testid="resource-row-r18"]')).toBeNull();
    } finally {
      statusSpy.mockRestore();
      checkSpy.mockRestore();
      syncSpy.mockRestore();
      createJobSpy.mockRestore();
      render(null, host);
    }
  });

  it('CharactersView element filter uses 土 (id=3) and 无/無 (id=6) instead of 地/神器 (id=0)', async () => {
    const host = document.createElement('div');
    const noneChara: CharacterSummary = {
      id: 1066,
      asset_id: '106601000G',
      name_ja: '無属性キャラ',
      name_zh_hans: '无属性角色',
      name_zh_hant: '無屬性角色',
      element_id: 6,
      element_name_ja: '無属性',
      element_name_zh: '无属性',
      element_name_zh_hant: '無屬性',
      element_name_zh_hans: '无属性',
      rarity: 3,
      episode_count_normal: 1,
      episode_count_r18: 0,
      episode_count_skin: 0,
      episode_count_home: 0,
      translated_count: 1,
    };

    const listSpy = vi.spyOn(apiClient, 'listCharacters').mockImplementation(async (q) => {
      const items =
        q?.element_id === undefined || q.element_id === null || q.element_id === 6 ? [noneChara] : [];
      return { items, total: items.length };
    });

    try {
      render(
        h(CharactersView, {
          language: 'zh-Hans',
          sfwMode: false,
          hideNtr: false,
          onPlayEpisode: () => {},
          onToggleFavorite: () => {},
          onQueueCharacterDownload: () => {},
          refreshTick: 0,
        }),
        host
      );
      await waitUntil(() => listSpy.mock.calls.length >= 1);

      const labelsHans = Array.from(host.querySelectorAll('button.hub-chip')).map((b) =>
        (b.textContent || '').trim()
      );
      expect(labelsHans).toContain('土');
      expect(labelsHans).toContain('无');
      expect(labelsHans).not.toContain('地');
      expect(labelsHans).not.toContain('神器');

      // Clicking "无" MUST query element_id === 6 (never 0)
      const noneBtn = Array.from(host.querySelectorAll('button.hub-chip')).find(
        (b) => (b.textContent || '').trim() === '无'
      ) as HTMLButtonElement | undefined;
      expect(noneBtn).toBeDefined();
      const callsBeforeNone = listSpy.mock.calls.length;
      noneBtn!.click();
      await waitUntil(
        () =>
          listSpy.mock.calls.length > callsBeforeNone &&
          listSpy.mock.calls.some((args) => args[0]?.element_id === 6)
      );
      expect(listSpy.mock.calls.length).toBeGreaterThan(callsBeforeNone);
      expect(listSpy).toHaveBeenCalledWith(expect.objectContaining({ element_id: 6 }));

      // zh-Hant shows 無, ja shows 闇 and 無
      render(
        h(CharactersView, {
          language: 'zh-Hant',
          sfwMode: false,
          hideNtr: false,
          onPlayEpisode: () => {},
          onToggleFavorite: () => {},
          onQueueCharacterDownload: () => {},
          refreshTick: 0,
        }),
        host
      );
      await waitUntil(() =>
        Array.from(host.querySelectorAll('button.hub-chip')).some((b) => (b.textContent || '').trim() === '無')
      );
      const labelsHant = Array.from(host.querySelectorAll('button.hub-chip')).map((b) =>
        (b.textContent || '').trim()
      );
      expect(labelsHant).toContain('無');
      expect(labelsHant).not.toContain('神器');

      render(
        h(CharactersView, {
          language: 'ja',
          sfwMode: false,
          hideNtr: false,
          onPlayEpisode: () => {},
          onToggleFavorite: () => {},
          onQueueCharacterDownload: () => {},
          refreshTick: 0,
        }),
        host
      );
      await waitUntil(() =>
        Array.from(host.querySelectorAll('button.hub-chip')).some((b) => (b.textContent || '').trim() === '闇')
      );
      const labelsJa = Array.from(host.querySelectorAll('button.hub-chip')).map((b) =>
        (b.textContent || '').trim()
      );
      expect(labelsJa).toContain('闇');
      expect(labelsJa).toContain('無');
    } finally {
      listSpy.mockRestore();
      render(null, host);
    }
  });
});
