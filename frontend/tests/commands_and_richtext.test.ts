import { describe, expect, it } from 'vitest';
import {
  ALL_283_CLIENT_COMMANDS,
  ASYNC_COMMAND_INDICES,
  AdvCommandRegistry,
  NovelArgsReader,
  NovelVariableStore,
  evaluateCondition,
  evaluateExpression,
  parseAdvRichText,
  resolveVoiceUrl,
  sliceRichHtml,
  stripAdvRichText,
} from '../src/engine';

describe('283 Client ADV Command Registry Coverage', () => {
  it('registers all 283 unique client commands plus VM control-flow commands', () => {
    expect(ALL_283_CLIENT_COMMANDS.length).toBe(283);
    expect(new Set(ALL_283_CLIENT_COMMANDS).size).toBe(283);

    const registry = new AdvCommandRegistry();
    for (const cmd of ALL_283_CLIENT_COMMANDS) {
      expect(registry.has(cmd), `Missing client command handler: ${cmd}`).toBe(true);
    }

    for (const flowCmd of ['if', 'elif', 'else', 'endif', 'label']) {
      expect(registry.has(flowCmd), `Missing flow command handler: ${flowCmd}`).toBe(true);
    }
  });

  it('tracks binary-exact NovelCommandAsyncBase parameter indices for all 112 async wrapper commands', () => {
    const asyncCommands = Object.keys(ASYNC_COMMAND_INDICES);
    expect(asyncCommands.length).toBe(112);

    // Verify reversed asyncjump [8, 7] and key dot3d/object async indices from GameAssembly.dll vtable+792
    expect(ASYNC_COMMAND_INDICES.asyncjump).toEqual([8, 7]);
    expect(ASYNC_COMMAND_INDICES.asyncdotcameramove).toEqual([6, 7]);
    expect(ASYNC_COMMAND_INDICES.asyncdotbgblur).toEqual([3, 4]);
    expect(ASYNC_COMMAND_INDICES.asyncdotmessage).toEqual([14, 15]);
    expect(ASYNC_COMMAND_INDICES.asyncdotmove).toEqual([7, 8]);
    expect(ASYNC_COMMAND_INDICES.asyncobjectmotion).toEqual([7, 8]);
    expect(ASYNC_COMMAND_INDICES.asyncdotprefabmovethrow).toEqual([14, 15]);
  });

  it('resolves voice URLs from EpisodeAssetManifest.voices case-insensitively', () => {
    const urlFromManifest = resolveVoiceUrl(
      {
        episode_uid: 'ep_1001',
        voices: { vo_main_1001_001: '/data/episodes/ep_1001/voices/vo_main_1001_001.ogg' },
      },
      'VO_MAIN_1001_001'
    );
    expect(urlFromManifest).toBe('/data/episodes/ep_1001/voices/vo_main_1001_001.ogg');
    expect(resolveVoiceUrl({ episode_uid: 'ep_1001' }, 'NONE')).toBeNull();
  });
});

describe('NovelVariableStore & Expression Evaluator', () => {
  it('supports arithmetic mutations, variable interpolation, and immutable snapshots', () => {
    const store = new NovelVariableStore();
    store.set('affection', 10);
    store.applyMutation('affection', '+=', '5');
    store.applyMutation('affection', '*=', '2');
    store.applyMutation('affection', '-=', '4');
    expect(store.getNumber('affection')).toBe(26);

    store.applyMutation('affection', '%=', '7');
    expect(store.getNumber('affection')).toBe(5);

    // Division by zero safety
    store.applyMutation('affection', '/=', '0');
    expect(store.getNumber('affection')).toBe(0);

    store.set('heroine', 'アビス');
    store.set('floor', 12);
    expect(store.interpolateString('階層:$floor / 対象:{heroine}')).toBe('階層:12 / 対象:アビス');

    const snap = store.snapshot();
    store.set('floor', 99);
    expect(store.getNumber('floor')).toBe(99);
    store.restore(snap);
    expect(store.getNumber('floor')).toBe(12);
  });

  it('evaluates arithmetic precedence, comparisons, and boolean logic without eval()', () => {
    const store = new NovelVariableStore();
    store.set('hp', 45);
    store.set('key', 1);
    store.set('route', 'true_end');

    expect(evaluateExpression('2 + 3 * 4', store)).toBe(14);
    expect(evaluateExpression('(2 + 3) * 4 - -5', store)).toBe(25);
    expect(evaluateCondition('$hp >= 40 && $key == 1', store)).toBe(true);
    expect(evaluateCondition('$hp < 30 || route == "true_end"', store)).toBe(true);
    expect(evaluateCondition('!($key == 1)', store)).toBe(false);
  });

  it('reads typed command arguments with variable substitution via NovelArgsReader', () => {
    const store = new NovelVariableStore();
    store.set('alphaByte', 300);
    store.set('dur', 0.75);
    const reader = new NovelArgsReader(['bg01', '$alphaByte', '$dur', 'ON', 'OFF'], store);

    expect(reader.getString(0)).toBe('bg01');
    expect(reader.getByte(1)).toBe(255);
    expect(reader.getFloat(2)).toBeCloseTo(0.75, 5);
    expect(reader.getOn(3)).toBe(true);
    expect(reader.getOn(4)).toBe(false);
  });
});

describe('ADV RichText & <ruby=...>...<\/> Parser', () => {
  it('converts game client <ruby=reading>base</> shorthand and standard rich tags safely', () => {
    const raw = '奈落の<ruby=しんえん>深淵</>へ<br><color=#ff3366><b>堕ちる</b></color>';
    const parsed = parseAdvRichText(raw, { showRuby: true });
    expect(parsed.html).toContain('<ruby class="adv-ruby">深淵<rt>しんえん</rt></ruby>');
    expect(parsed.html).toContain('<br/>');
    expect(parsed.html).toContain('color:#ff3366');
    expect(parsed.html).toContain('<b>堕ちる</b>');
    expect(parsed.plainText).toBe('奈落の深淵へ\n堕ちる');
    expect(parsed.backlogText).toBe('奈落の深淵(しんえん)へ\n堕ちる');

    const noRuby = parseAdvRichText(raw, { showRuby: false });
    expect(noRuby.html).toContain('奈落の深淵へ');
    expect(noRuby.html).not.toContain('<rt>');
  });

  it('formats plain backlog text identically to Unity ConvertRubyFormat', () => {
    const raw = '<ruby=しんえん>深淵</>の<size=36>記憶</size>';
    expect(stripAdvRichText(raw, true)).toBe('深淵(しんえん)の記憶');
    expect(stripAdvRichText(raw, false)).toBe('深淵の記憶');
  });

  it('escapes untrusted HTML / XSS payloads while preserving valid ruby markup', () => {
    const malicious = '<script>alert(1)</script><ruby=テスト><img src=x onerror=alert(2)></>';
    const parsed = parseAdvRichText(malicious, { showRuby: true });
    expect(parsed.html).not.toContain('<script>');
    expect(parsed.html).not.toContain('<img');
    expect(parsed.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('slices typewriter HTML atomically across <ruby> elements without broken tags', () => {
    const parsed = parseAdvRichText('光と<ruby=しんえん>深淵</>の果て', { showRuby: true });
    // 2 visible chars -> "光と"
    expect(sliceRichHtml(parsed.html, 2)).toBe('光と');
    // 3 visible chars -> includes entire atomic ruby block without leaking raw <rt> reading chars!
    const sliced3 = sliceRichHtml(parsed.html, 3);
    expect(sliced3).toContain('<ruby class="adv-ruby">');
    expect(sliced3).toContain('<rt>しんえん</rt></ruby>');
    expect(sliced3).not.toContain('の果て');
  });

  it('replaces <user> placeholders with 主人公 before HTML escaping in dialogue and plain backlog text', () => {
    const parsed = parseAdvRichText('おはよう、<user>！<USER>の出番だ', { showRuby: true });
    expect(parsed.html).toBe('おはよう、主人公！主人公の出番だ');
    expect(parsed.plainText).toBe('おはよう、主人公！主人公の出番だ');
    expect(stripAdvRichText('<user>の記憶', true)).toBe('主人公の記憶');
  });
});
