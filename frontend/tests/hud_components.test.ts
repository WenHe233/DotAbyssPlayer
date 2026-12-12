import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import { apiClient, normalizeAppSettings, normalizeTranslationStats } from '../src/api/client';
import { DialogBox } from '../src/ui/hud/DialogBox';
import { DotBalloonOverlay } from '../src/ui/hud/DotBalloonOverlay';
import { SettingsModal, formatSyncedAt } from '../src/ui/modals/SettingsModal';
import type {
  AppSettings,
  AudioSettings,
  DialogueHudState,
  DotBalloonRenderItem,
  I18nDisplaySettings,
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
