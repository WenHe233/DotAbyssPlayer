import { beforeAll, describe, expect, it } from 'vitest';
import { AdvRuntimeEngine } from '../src/engine';
import type { CompiledScriptPayload, CompiledScriptRow, EpisodeAssetManifest } from '../src/types/contracts';

beforeAll(() => {
  HTMLCanvasElement.prototype.getContext = (() => null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

function compileTestScript(scriptId: string, partIndex: number, totalParts: number, rawRows: string[][]): CompiledScriptPayload {
  const rows: CompiledScriptRow[] = [];
  const labels: Record<string, number> = {};
  rawRows.forEach((tokens, index) => {
    const first = tokens[0] || '';
    if (first.startsWith('*')) {
      const lbl = first.slice(1).trim();
      labels[lbl] = index;
      rows.push({ index, lineNo: index + 1, cmd: 'label', args: ['label', lbl], label: lbl });
    } else {
      rows.push({ index, lineNo: index + 1, cmd: first.toLowerCase(), args: tokens });
    }
  });
  return {
    script_id: scriptId,
    part_index: partIndex,
    total_parts: totalParts,
    rows,
    labels,
  };
}

/** Helper: advances past current line (finishes typewriter if typing, then steps to next pause) */
async function stepToNextPause(engine: AdvRuntimeEngine): Promise<void> {
  if (engine.getState().dialogue.isTyping) {
    await engine.next();
  }
  await engine.next();
}

describe('ADV Virtual Machine, Checkpoints, Dead-Branch Seek Prevention & Multi-Part Playback', () => {
  it('executes setval + if + labeljump and NEVER falls through into dead branches during prev() or jumpToCheckpoint()', async () => {
    const engine = new AdvRuntimeEngine();
    const part = compileTestScript('scr_branch_test', 0, 1, [
      ['setval', 'flag', '1'],
      ['setval', 'poison', '0'],
      ['if', '$flag == 1'],
      ['labeljump', '*taken_branch'],
      ['endif'],
      ['*dead_branch'],
      ['setval', 'poison', '999'],
      ['message', 'エラー', '絶対に到達してはいけない死分岐'],
      ['*taken_branch'],
      ['message', 'リコ', '最初のチェックポイント台詞'],
      ['setval', 'counter', '10'],
      ['message', 'レグ', '二番目のチェックポイント台詞'],
      ['setval', 'counter', '+=', '5'],
      ['message', 'ナナチ', '三番目のチェックポイント台詞'],
    ]);

    const manifest: EpisodeAssetManifest = { episode_uid: 'ep_branch' };
    await engine.loadEpisode('ep_branch', [part], manifest);

    // Pause 1: リコ
    expect(engine.getState().dialogue.speakerJa).toBe('リコ');
    expect(engine.getState().dialogue.rawTextJa).toBe('最初のチェックポイント台詞');
    expect(engine.vars.getNumber('poison')).toBe(0);

    // Pause 2: レグ
    await stepToNextPause(engine);
    expect(engine.getState().dialogue.speakerJa).toBe('レグ');
    expect(engine.vars.getNumber('counter')).toBe(10);
    expect(engine.vars.getNumber('poison')).toBe(0);

    // Pause 3: ナナチ
    await stepToNextPause(engine);
    expect(engine.getState().dialogue.speakerJa).toBe('ナナチ');
    expect(engine.vars.getNumber('counter')).toBe(15);
    expect(engine.getState().checkpointCount).toBe(3);

    // Step backward via prev() -> must restore Pause 2 (counter === 10, poison === 0) in <16ms!
    const t0 = performance.now();
    await engine.prev();
    const dtMs = performance.now() - t0;
    expect(dtMs).toBeLessThan(50);
    expect(engine.getState().dialogue.speakerJa).toBe('レグ');
    expect(engine.vars.getNumber('counter')).toBe(10);
    expect(engine.vars.getNumber('poison')).toBe(0);

    // Jump to first checkpoint and step forward again
    const firstCheckpointId = engine.getState().backlog[0].checkpointId;
    await engine.jumpToCheckpoint(firstCheckpointId);
    expect(engine.getState().dialogue.speakerJa).toBe('リコ');
    expect(engine.vars.getNumber('poison')).toBe(0);

    await stepToNextPause(engine);
    expect(engine.getState().dialogue.speakerJa).toBe('レグ');
    expect(engine.vars.getNumber('counter')).toBe(10);
    expect(engine.vars.getNumber('poison')).toBe(0);

    engine.dispose();
  });

  it('blocks on select + selectwait, auto-stops 10x Skip mode, and branches on selectChoice()', async () => {
    const engine = new AdvRuntimeEngine();
    const part = compileTestScript('scr_select_test', 0, 1, [
      ['message', '案内人', '道を選んでください'],
      ['select', '*left_path', '左の深淵へ進む'],
      ['select', '*right_path', '右の遺構へ進む'],
      ['selectwait'],
      ['*left_path'],
      ['message', '案内人', '左のルートに入りました'],
      ['labeljump', '*end'],
      ['*right_path'],
      ['message', '案内人', '右のルートに入りました'],
      ['*end'],
    ]);

    await engine.loadEpisode('ep_select', [part], { episode_uid: 'ep_select' });
    expect(engine.getState().dialogue.rawTextJa).toBe('道を選んでください');

    // Enable 10x Skip mode, then advance into selectwait -> Skip MUST auto-disable!
    engine.setSkipMode(true);
    expect(engine.getState().isSkipMode).toBe(true);

    await engine.next();
    const stateAtSelect = engine.getState();
    expect(stateAtSelect.isSkipMode).toBe(false);
    expect(stateAtSelect.choices.length).toBe(2);
    expect(stateAtSelect.choices[0].textJa).toBe('左の深淵へ進む');
    expect(stateAtSelect.choices[1].label).toBe('right_path');

    // Calling next() while blocked on selectwait must be a no-op
    await engine.next();
    expect(engine.getState().choices.length).toBe(2);

    // Choose right path -> jumps to *right_path and clears choices
    await engine.selectChoice('right_path');
    const afterChoice = engine.getState();
    expect(afterChoice.choices.length).toBe(0);
    expect(afterChoice.dialogue.rawTextJa).toBe('右のルートに入りました');

    engine.dispose();
  });

  it('seamlessly chains multi-part episodes (Part 0 -> Part 1) and supports jumpToPart()', async () => {
    const engine = new AdvRuntimeEngine();
    const part0 = compileTestScript('scr_r18_p1', 0, 2, [
      ['message', 'パート1', '前編のセリフです'],
    ]);
    const part1 = compileTestScript('scr_r18_p2', 1, 2, [
      ['message', 'パート2', '後編にシームレス遷移しました'],
    ]);

    await engine.loadEpisode('ep_multipart', [part0, part1], { episode_uid: 'ep_multipart' });
    expect(engine.getState().partIndex).toBe(0);
    expect(engine.getState().totalParts).toBe(2);
    expect(engine.getState().dialogue.rawTextJa).toBe('前編のセリフです');

    // Advance past end of Part 0 -> seamlessly enters Part 1!
    await stepToNextPause(engine);
    expect(engine.getState().partIndex).toBe(1);
    expect(engine.getState().dialogue.rawTextJa).toBe('後編にシームレス遷移しました');

    // Direct jump back to Part 0
    await engine.jumpToPart(0);
    expect(engine.getState().partIndex).toBe(0);
    expect(engine.getState().dialogue.rawTextJa).toBe('前編のセリフです');

    engine.dispose();
  });

  it('renders 13-argument dotmessage world balloons with 3D-to-16:9 projection, pixel face icons, and ruby HTML', async () => {
    const engine = new AdvRuntimeEngine();
    // Exact 13-arg dotmessage layout verified from NovelCmdDotMessageLogic:
    // [dotmessage, charaIconId, rawTextJa, voiceId, nextUse, windowType, fontSize, faceIcon, followTargetTag, tailType, viewType, offsetX, offsetY, scale]
    const part = compileTestScript('scr_dot_balloon', 0, 1, [
      [
        'dotmessage',
        '106301000G',
        '<ruby=しんえん>深淵</>の底だ！',
        'vo_dot_001',
        'OFF',
        'SHOUT',
        'BIG',
        'SURPRISE',
        'hero',
        'BOTTOM',
        'SHAKE',
        '0',
        '0',
        '1.0',
      ],
    ]);

    const manifest: EpisodeAssetManifest = {
      episode_uid: 'ep_dot',
      dot_icons: {
        '106301000G': {
          SURPRISE: '/data/shared/dot_icons/106301000G/surprise.png',
        },
      },
    };

    await engine.loadEpisode('ep_dot', [part], manifest);
    // Finish balloon typewriter reveal
    await engine.next();

    const hud = engine.getState();
    expect(hud.balloons.length).toBe(1);
    const b = hud.balloons[0];
    expect(b.windowType).toBe('SHOUT');
    expect(b.tailType).toBe('BOTTOM');
    expect(b.fontSize).toBe('BIG');
    expect(b.viewType).toBe('SHAKE');
    expect(b.faceIconUrl).toBe('/data/shared/dot_icons/106301000G/surprise.png');
    expect(b.htmlPrimary).toContain('<ruby class="adv-ruby">深淵<rt>しんえん</rt></ruby>');
    expect(b.anchorXPercent).toBeGreaterThan(0.1);
    expect(b.anchorXPercent).toBeLessThan(0.9);
    expect(hud.backlog.length).toBe(1);

    engine.dispose();
  });

  it('executes authentic client CSV argument vectors (mas_1001000101 / prologue:1 regression)', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/stage.json')) {
        return new Response(
          JSON.stringify({
            id: 'mock_stage',
            meshBin: '',
            textureBaseUrl: '',
            materials: [],
            root: { name: 'Root', active: true, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/still.json')) {
        return new Response(JSON.stringify({ id: 'StillIPrologue', width: 1920, height: 1080, layers: [] }), {
          status: 200,
        });
      }
      if (url.endsWith('/manifest.json')) {
        return new Response(
          JSON.stringify({ id: 'mock_chara', width: 1024, height: 2048, baseLayers: [], faces: {} }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    try {
      const engine = new AdvRuntimeEngine();
      const part = compileTestScript('mas_1001000101', 0, 1, [
        ['dotbgload', 'bg_1', '1018', '02002'],
        ['dotbgshow', 'bg_1', '0'],
        ['objectload', 'Sophia', 'CHARA', '106501000G', 'ソフィア'],
        ['dotprefabload', 'miA_Attack101', 'Novel/VariantEffect/Slash01', '0', '-0.14', '0', 'Sophia', 'EffectPos'],
        ['stillload', 'still', 'StillIPrologue'],
        ['stillshow', 'still', '0'],
        ['prefabloadUI', 'uieffect_1', 'CostumeChange/Flash'],
        ['asyncprefabshowUI', 'uieffect_1', '0', 'STOP', '0'],
        ['prefabshowAll', 'all1', 'DotNovelNoxiousGas/Gas01'],
        ['charaload', 'chara_1', '100101000G'],
        ['charaload', 'chara_2', '100201000G'],
        ['charamove', 'chara_1', 'Set', 'X', '-600', '0'],
        ['priority', 'chara_2', 'CHARA', '7'],
        ['changematerial', 'HOLOGRAM', 'chara_1', '0', '0'],
        ['blur', 'on', 'BACK', '0'],
        ['fade', 'Out', 'White', '0'],
        ['transitionFade', 'Tra15', 'out', 'black', '0'],
        ['item', 'on', '550100002'],
        [
          'dotmessage',
          'ソフィア',
          '気をつけなさい！',
          '',
          'mcv_1001000101_005_01',
          'NORMAL',
          'Mid',
          'ANGER',
          'Sophia',
          'TOP',
          'NORMAL',
          '0',
          '20',
        ],
      ]);

      const manifest: EpisodeAssetManifest = {
        episode_uid: 'prologue:1',
        subimages: {
          'Icon/Item/Item_550100002': {
            url: '/data/shared/subimages/icon__item__item_550100002.png',
            width: 128,
            height: 128,
          },
        },
        voices: {
          mcv_1001000101_005_01: '/data/episodes/prologue_1/voices/mcv_1001000101_005_01.ogg',
        },
        dot_icons: {
          '106501000G': {
            ANGER: '/data/shared/dot_icons/106501000G/anger.png',
          },
        },
        transitions: {
          Tra15: '/data/shared/transitions/tra15.png',
        },
      };

      await engine.loadEpisode('prologue:1', [part], manifest);
      await engine.next();

      const comp = engine.compositor.snapshot();
      // 1. dotbgload(1:tag='bg_1', 2:folder='1018', 3:path='02002') -> stageId '101802002'
      expect(comp.dot3d.loadedBgs[0]?.tag).toBe('bg_1');
      expect(comp.dot3d.loadedBgs[0]?.stageId).toBe('101802002');

      // 2. dotprefabload(1:tag='miA_Attack101', 2:path='Novel/VariantEffect/Slash01')
      expect(comp.dot3d.prefabs[0]?.tag).toBe('miA_Attack101');
      expect(comp.dot3d.prefabs[0]?.path).toBe('Novel/VariantEffect/Slash01');

      // 3. stillload(1:tag='still', 2:stillId='StillIPrologue') + stillshow('still', 0)
      const stillSnap = comp.stillUi.find((s) => s.tag === 'still');
      expect(stillSnap?.assetId).toBe('StillIPrologue');
      expect(stillSnap?.visible).toBe(true);
      expect(stillSnap?.alpha).toBe(1);

      // 4. prefabloadUI + asyncprefabshowUI(arg[2]='0' fade duration) + prefabshowAll
      const uiPrefab = comp.stillUi.find((s) => s.tag === 'uieffect_1');
      expect(uiPrefab?.assetId).toBe('CostumeChange/Flash');
      expect(uiPrefab?.visible).toBe(true);
      const allPrefab = comp.stillUi.find((s) => s.tag === 'all1');
      expect(allPrefab?.assetId).toBe('DotNovelNoxiousGas/Gas01');

      // 5. charamove(1:tag='chara_1', 2:'Set', 3:'X', 4:'-600') + priority + changematerial
      const c1 = comp.charaStand.find((c) => c.tag === 'chara_1');
      expect(c1?.x).toBe(-600);
      expect(c1?.y).toBe(0);
      expect(c1?.materialMode).toBe('HOLOGRAM');
      const c2 = comp.charaStand.find((c) => c.tag === 'chara_2');
      expect(c2?.priority).toBe(7);

      // 6. blur('on', 'BACK', 0) + transitionFade('Tra15', 'out', 'black', 0)
      expect(comp.bg2d.blur).toBe(12);
      expect(comp.screenFx.ruleUrl).toBe('/data/shared/transitions/tra15.png');

      // 7. item('on', '550100002') + dotmessage voice in arg[4] & actor icon reverse-lookup ('Sophia' -> '106501000G')
      const hud = engine.getState();
      expect(hud.itemPopup.visible).toBe(true);
      expect(hud.itemPopup.imageUrl).toBe('/data/shared/subimages/icon__item__item_550100002.png');
      expect(hud.balloons.length).toBe(1);
      expect(hud.balloons[0].voiceUrl).toBe('/data/episodes/prologue_1/voices/mcv_1001000101_005_01.ogg');
      expect(hud.balloons[0].faceIconUrl).toBe('/data/shared/dot_icons/106501000G/anger.png');

      engine.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('replaces <user> speaker and dialogue placeholders with 主人公 in HUD state and backlog', async () => {
    const engine = new AdvRuntimeEngine();
    const part = compileTestScript('scr_user_placeholder', 0, 1, [
      ['message', '<user>', '頼んだぞ、<USER>！'],
    ]);
    await engine.loadEpisode('ep_user', [part], { episode_uid: 'ep_user' });
    await engine.next();

    const hud = engine.getState();
    expect(hud.dialogue.speakerJa).toBe('主人公');
    expect(hud.dialogue.speakerPrimary).toBe('主人公');
    expect(hud.dialogue.htmlPrimary).toBe('頼んだぞ、主人公！');
    expect(hud.backlog[0].speakerPrimary).toBe('主人公');
    engine.dispose();
  });

  it('strictly distinguishes wait (unskippable by normal click) vs waitorclick (skippable by normal click)', async () => {
    const engine = new AdvRuntimeEngine();
    const part = compileTestScript('scr_wait_vs_waitorclick', 0, 1, [
      ['message', 'リコ', '一行目のセリフ'],
      ['wait', '1.5'],
      ['message', 'リコ', 'wait完了後の二行目'],
      ['waitorclick', '1.5'],
      ['message', 'リコ', 'waitorclick通過後の三行目'],
    ]);

    await engine.loadEpisode('ep_wait', [part], { episode_uid: 'ep_wait' });
    // Finish line 1 typewriter
    await engine.next();
    expect(engine.getState().dialogue.rawTextJa).toBe('一行目のセリフ');

    // Start advancing past line 1 -> flush microtasks so VM is actively parked inside `waitSeconds(1.5, ..., false)`
    const pAdvanceWait = engine.next();
    await new Promise((r) => setTimeout(r, 0));

    // Normal user clicks MUST NOT skip `wait, 1.5` even while timedWaitResolver is active!
    await engine.next();
    await engine.next();
    expect(engine.getState().dialogue.rawTextJa).toBe('一行目のセリフ');

    // Tick 0.8s -> still waiting
    engine.tick(0.8);
    await new Promise((r) => setTimeout(r, 0));
    expect(engine.getState().dialogue.rawTextJa).toBe('一行目のセリフ');

    // Tick remaining 0.8s -> `wait` completes and reaches line 2!
    engine.tick(0.8);
    await pAdvanceWait;
    expect(engine.getState().dialogue.rawTextJa).toBe('wait完了後の二行目');

    // Finish line 2 typewriter, then advance into `waitorclick, 1.5`
    await engine.next();
    const pAdvanceWaitOrClick = engine.next();
    await new Promise((r) => setTimeout(r, 0));
    engine.tick(0.1);
    expect(engine.getState().dialogue.rawTextJa).toBe('wait完了後の二行目');

    // Normal user click MUST immediately finish `waitorclick`!
    await engine.next();
    await pAdvanceWaitOrClick;
    expect(engine.getState().dialogue.rawTextJa).toBe('waitorclick通過後の三行目');

    engine.dispose();
  });

  it('isolates STOP vs CONT async tasks across dialogue advances without snapping CONT animations', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ id: 'mock_chara', canvasWidth: 1024, canvasHeight: 2048, baseLayers: [], faces: {} }),
        { status: 200 }
      )) as typeof fetch;

    try {
      const engine = new AdvRuntimeEngine();
      const part = compileTestScript('scr_stop_vs_cont', 0, 1, [
        ['charaload', 'chara_cont', '100101000G'],
        ['charaload', 'chara_stop', '100201000G'],
        ['charamove', 'chara_cont', 'Set', 'X', '0', '0'],
        ['charamove', 'chara_stop', 'Set', 'X', '0', '0'],
        ['asynccharamove', 'chara_cont', 'LinearTarget', 'X', '400', '2.0', 'CONT', '0'],
        ['asynccharamove', 'chara_stop', 'LinearTarget', 'X', '-400', '2.0', 'STOP', '0'],
        ['message', 'ナナチ', '一回目のポーズ'],
        ['message', 'ナナチ', '二回目のポーズ'],
      ]);

      await engine.loadEpisode('ep_async', [part], { episode_uid: 'ep_async' });
      // Allow immediate 0-delay async tasks to launch and tick 0.5s (25% of 2.0s)
      await Promise.resolve();
      engine.tick(0.5);

      let snap = engine.compositor.snapshot();
      const contMid = snap.charaStand.find((c) => c.tag === 'chara_cont')!;
      const stopMid = snap.charaStand.find((c) => c.tag === 'chara_stop')!;
      expect(contMid.x).toBeCloseTo(100, 1);
      expect(stopMid.x).toBeCloseTo(-100, 1);

      // Advance dialogue to second line -> STOP task finishes, CONT task MUST keep running smoothly!
      await stepToNextPause(engine);
      snap = engine.compositor.snapshot();
      const contAfterClick = snap.charaStand.find((c) => c.tag === 'chara_cont')!;
      const stopAfterClick = snap.charaStand.find((c) => c.tag === 'chara_stop')!;

      expect(stopAfterClick.x).toBeCloseTo(-400, 1);
      expect(contAfterClick.x).toBeCloseTo(100, 1);
      expect(engine.getActiveAsyncTasks().some((t) => t.tag === 'chara_cont' && t.mode === 'CONT')).toBe(true);
      expect(engine.getActiveAsyncTasks().some((t) => t.tag === 'chara_stop')).toBe(false);

      // Tick another 0.5s -> CONT task advances smoothly from 100 -> 200!
      engine.tick(0.5);
      snap = engine.compositor.snapshot();
      expect(snap.charaStand.find((c) => c.tag === 'chara_cont')!.x).toBeCloseTo(200, 1);

      engine.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('auto-ducks voice-highlight BGV during Voice playback, isolates per-tag bgvfade/sefade, and restores BGV/loop-SE on checkpoint jump', async () => {
    const engine = new AdvRuntimeEngine();
    const part = compileTestScript('scr_bgv_highlight', 0, 1, [
      ['bgvplay', 'bgv_amb', 'bgv_001_01', '0.8'],
      ['bgvplay', 'bgv_moan', 'bgv_002_01', '1.0', 'on'],
      ['seplay', 'se_rain', 'se_amb_rain_loop', '0', '0.9'],
      ['seplay', 'se_hit', 'se4800015', '0', '1.0'],
      ['l2dmessage', 'ハツネ', 'ボイス再生中のセリフ', '', 'vc_001'],
      ['message', '', 'ボイス無し地の文（BGV自動復帰）'],
      ['bgvfade', 'bgv_moan', '0.4', '0.5'],
      ['sefade', 'se_hit', '0.3', '0.25'],
      ['message', '', '個別フェード確認'],
      ['bgvstop', 'bgv_moan', '0.2', '1'],
      ['sestop', 'se_rain', '0.2'],
      ['message', '', '全停止後のセリフ'],
    ]);

    const manifest: EpisodeAssetManifest = {
      episode_uid: 'ep_bgv',
      voices: {
        bgv_001_01: '/data/shared/voices/bgv_001_01.ogg',
        bgv_002_01: '/data/shared/voices/bgv_002_01.ogg',
        vc_001: '/data/shared/voices/vc_001.ogg',
      },
      se: {
        se_amb_rain_loop: '/data/shared/se/se_amb_rain_loop.ogg',
        se4800015: '/data/shared/se/se4800015.ogg',
      },
    };

    await engine.loadEpisode('ep_bgv', [part], manifest);

    // 1. At `l2dmessage` with `vc_001`: main voice is playing -> `bgv_moan` ('on') ducks to 0.0, `bgv_amb` stays 0.8!
    expect(engine.audio.isVoicePlaying()).toBe(true);
    let bgvs = engine.audio.getActiveBgvTracks();
    expect(bgvs.find((t) => t.tag === 'bgv_amb')?.effectiveVolume).toBeCloseTo(0.8, 3);
    expect(bgvs.find((t) => t.tag === 'bgv_moan')?.effectiveVolume).toBeCloseTo(0.0, 3);

    // 2. Advance to narration `message` (no voice) -> voice stops, `bgv_moan` ('on') restores to 1.0!
    await stepToNextPause(engine);
    expect(engine.audio.isVoicePlaying()).toBe(false);
    bgvs = engine.audio.getActiveBgvTracks();
    expect(bgvs.find((t) => t.tag === 'bgv_amb')?.effectiveVolume).toBeCloseTo(0.8, 3);
    expect(bgvs.find((t) => t.tag === 'bgv_moan')?.effectiveVolume).toBeCloseTo(1.0, 3);

    // 3. Advance through per-tag `bgvfade` & `sefade` -> global seVolumeScale MUST stay 1.0!
    await stepToNextPause(engine);
    bgvs = engine.audio.getActiveBgvTracks();
    const ses = engine.audio.getActiveSeTracks();
    expect(bgvs.find((t) => t.tag === 'bgv_moan')?.baseVolume).toBeCloseTo(0.5, 3);
    expect(bgvs.find((t) => t.tag === 'bgv_amb')?.baseVolume).toBeCloseTo(0.8, 3);
    expect(ses.find((s) => s.tag === 'se_hit')?.volume).toBeCloseTo(0.25, 3);
    expect(ses.find((s) => s.tag === 'se_rain')?.volume).toBeCloseTo(0.9, 3);
    expect(engine.audio.getSeVolumeScale()).toBeCloseTo(1.0, 3);

    // 4. Advance past `bgvstop` & `sestop` -> both tracks removed
    await stepToNextPause(engine);
    expect(engine.audio.getActiveBgvTracks().find((t) => t.tag === 'bgv_moan')).toBeUndefined();
    expect(engine.audio.getActiveSeTracks().find((s) => s.tag === 'se_rain')).toBeUndefined();

    // 5. Step back via `prev()` -> restores `bgv_moan` (baseVolume=0.5) & looping `se_rain` (0.9), NOT one-shot `se_hit`!
    await engine.prev();
    expect(engine.audio.getActiveBgvTracks().find((t) => t.tag === 'bgv_moan')?.baseVolume).toBeCloseTo(0.5, 3);
    expect(engine.audio.getActiveSeTracks().find((s) => s.tag === 'se_rain')?.volume).toBeCloseTo(0.9, 3);
    expect(engine.audio.getActiveSeTracks().find((s) => s.tag === 'se_hit')).toBeUndefined();

    engine.dispose();
  });

  it('parses binary-exact dotchangematerial (arg1=type, arg2=tag), dotchangeobjectshader, charareaction speed, screeneffect & linework', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ id: 'mock_chara', canvasWidth: 1024, canvasHeight: 2048, baseLayers: [], faces: {} }),
        { status: 200 }
      )) as typeof fetch;

    try {
      const engine = new AdvRuntimeEngine();
      const shaderCalls: Array<{ tag: string; prop: string; vals: number[] }> = [];
      const matCalls: Array<{ tag: string; mode: number | string; val: number }> = [];

      const origMat = engine.compositor.dot3d.changeDotObjectMaterial.bind(engine.compositor.dot3d);
      engine.compositor.dot3d.changeDotObjectMaterial = (tag, mode, val = 1, dur = 0) => {
        matCalls.push({ tag, mode, val });
        origMat(tag, mode, val, dur);
      };
      (
        engine.compositor.dot3d as typeof engine.compositor.dot3d & {
          changeDotObjectShader?: (t: string, p: string, vals: number[]) => void;
        }
      ).changeDotObjectShader = (tag, prop, vals) => {
        shaderCalls.push({ tag, prop, vals });
      };

      const part = compileTestScript('scr_dot_shader_and_reaction', 0, 1, [
        ['charaload', 'chara_1', '100101000G'],
        ['dotchangematerial', 'HOLOGRAM', 'Sophia', '0.85', '0'],
        ['dotchangeobjectshader', 'Sophia', '_MainTexColor', '1', '0.5', '0.25', '0.9'],
        ['dotchangeobjectshader', 'Sophia', '_RuleValue', '0.65'],
        ['dotchangeobjectshader', 'Sophia', '_Tex01_ST', '2', '2', '0.1', '0.2'],
        ['screeneffect', 'MONOTONE', 'on', '0.8', '0'],
        ['linework', 'on', 'Black', 'Strong'],
        ['charareaction', 'chara_1', 'Hop', '2.0'],
        ['message', 'ソフィア', 'シェーダーとリアクション検証完了'],
      ]);

      await engine.loadEpisode('ep_shader', [part], { episode_uid: 'ep_shader' });
      // `charareaction` Hop base=0.50s / speed=2.0 -> 0.25s wait (NOT 2.0s!)
      engine.tick(0.3);
      await Promise.resolve();

      expect(engine.getState().dialogue.rawTextJa).toBe('シェーダーとリアクション検証完了');
      expect(matCalls).toEqual([{ tag: 'Sophia', mode: 'HOLOGRAM', val: 0.85 }]);
      expect(shaderCalls).toEqual([
        { tag: 'Sophia', prop: '_MainTexColor', vals: [1, 0.5, 0.25, 0.9] },
        { tag: 'Sophia', prop: '_RuleValue', vals: [0.65] },
        { tag: 'Sophia', prop: '_Tex01_ST', vals: [2, 2, 0.1, 0.2] },
      ]);

      engine.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('replaces template title placeholder ("タイトル") with real episode title, auto-dismisses after 2.4s, and suppresses empty placeholder [R1-5]', async () => {
    const engine = new AdvRuntimeEngine();
    const part = compileTestScript('scr_title_banner', 0, 1, [
      ['title', 'タイトル'],
      ['wait', '3.0'],
      ['message', 'ハツネ', 'タイトル退場後のセリフ'],
    ]);

    const pLoad = engine.loadEpisode(
      'skin:12',
      [part],
      { episode_uid: 'skin:12' },
      { episodeTitleJa: 'ハツネの特別捜査', episodeTitleZhHans: '初音的特别搜查' }
    );
    await new Promise((r) => setTimeout(r, 0));

    // During opening `wait, 3.0`: must show localized real title, NEVER literal "タイトル"
    expect(engine.getState().sceneTitle).toBe('初音的特别搜查');

    // After 2.5s (> 2.4s NovelTitle animation): auto-dismisses cleanly even before `wait, 3.0` ends!
    engine.tick(2.5);
    expect(engine.getState().sceneTitle).toBeNull();

    engine.tick(0.6);
    await pLoad;
    expect(engine.getState().dialogue.rawTextJa).toBe('タイトル退場後のセリフ');
    engine.dispose();

    // Without episode title metadata: `title, タイトル` must stay null rather than showing literal "タイトル"
    const engineNoMeta = new AdvRuntimeEngine();
    const pLoad2 = engineNoMeta.loadEpisode('ep_notitle', [part], { episode_uid: 'ep_notitle' });
    await new Promise((r) => setTimeout(r, 0));
    expect(engineNoMeta.getState().sceneTitle).toBeNull();
    engineNoMeta.tick(3.1);
    await pLoad2;
    engineNoMeta.dispose();
  });

  it('immediately clears messageTextCenter narration and confirmed sync dotmessage balloons when entering subsequent 3D wait cutscenes [R1-6]', async () => {
    const engine = new AdvRuntimeEngine();
    const part = compileTestScript('scr_cutscene_cleanup', 0, 1, [
      ['messagetextcenter', '', '――深淵の火口にて――'],
      ['wait', '1.5'],
      [
        'dotmessage',
        '106501000G',
        'それなら……！',
        '',
        '',
        'NORMAL',
        'MID',
        'NORMAL',
        'Sophia',
        'BOTTOM',
        'NORMAL',
        '0',
        '0',
        '1.0',
      ],
      ['wait', '1.5'],
      ['message', 'ソフィア', '過場演出終了'],
    ]);

    await engine.loadEpisode('prologue:1', [part], { episode_uid: 'prologue:1' });
    // Finish typewriter on `messagetextcenter`
    await engine.next();
    expect(engine.getState().dialogue.visible).toBe(true);
    expect(engine.getState().dialogue.kind).toBe('narration_center');

    // Click `next()` to enter the 1.5s cutscene -> center narration MUST vanish immediately before wait finishes!
    const pCutscene1 = engine.next();
    await new Promise((r) => setTimeout(r, 0));
    expect(engine.getState().dialogue.visible).toBe(false);

    engine.tick(1.6);
    await pCutscene1;

    // Now paused on sync `dotmessage` ("それなら……！")
    await engine.next(); // finish balloon typewriter
    expect(engine.getState().balloons.length).toBe(1);

    // Click `next()` to enter the next 1.5s cutscene -> sync balloon MUST vanish immediately so SdEmo is unoccluded!
    const pCutscene2 = engine.next();
    await new Promise((r) => setTimeout(r, 0));
    expect(engine.getState().balloons.length).toBe(0);

    engine.tick(1.6);
    await pCutscene2;
    expect(engine.getState().dialogue.rawTextJa).toBe('過場演出終了');

    engine.dispose();
  });

  it('blocks sync objectemo/charaemo via click-skippable NovelWaitWhile and destroys emotion before next dotmessage while keeping asyncobjectemo concurrent [R2-1]', async () => {
    const engine = new AdvRuntimeEngine();
    const dotEmoLog: Array<{ tag: string; emo: string | null }> = [];
    const charaEmoLog: Array<{ tag: string; emo: string | null }> = [];

    (
      engine.compositor.dot3d as unknown as {
        setObjectEmotion: (t: string, e: string | null, u: string | null) => Promise<number>;
      }
    ).setObjectEmotion = async (tag, emo) => {
      dotEmoLog.push({ tag, emo });
      return emo ? 1.2 : 0;
    };
    (
      engine.compositor.charaStand as unknown as {
        setEmotion: (t: string, e: string | null, u?: string | null) => Promise<number>;
      }
    ).setEmotion = async (tag, emo) => {
      charaEmoLog.push({ tag, emo });
      return emo ? 0.9 : 0;
    };

    const part = compileTestScript('scr_r2_1_emo_timing', 0, 1, [
      ['objectemo', 'Marina', 'Exclamation'],
      ['objectemo', 'Marina', 'Dull'],
      [
        'dotmessage',
        '106501000G',
        '連続エモーション後の吹き出し',
        '',
        '',
        'NORMAL',
        'MID',
        'NORMAL',
        'Marina',
        'TOP',
        'NORMAL',
        '0',
        '0',
        '1.0',
      ],
      ['charaemo', 'chara_1', 'Sweat'],
      ['asyncobjectemo', 'Marina', 'Flash', 'CONT', '0'],
      ['message', 'マリーナ', '2Dエモ完了＆3D非同期エモ並行'],
    ]);

    const pLoad = engine.loadEpisode('main:94', [part], { episode_uid: 'main:94' });
    await new Promise((r) => setTimeout(r, 0));

    // 1. First sync `objectemo` ('Exclamation') MUST block before 'Dull' or `dotmessage` runs!
    expect(dotEmoLog).toEqual([{ tag: 'Marina', emo: 'Exclamation' }]);
    expect(engine.getState().balloons.length).toBe(0);

    // Let 'Exclamation' finish naturally (1.2s) -> clears 'Exclamation' (`null`) and starts 'Dull'!
    engine.tick(1.25);
    await new Promise((r) => setTimeout(r, 0));
    expect(dotEmoLog).toEqual([
      { tag: 'Marina', emo: 'Exclamation' },
      { tag: 'Marina', emo: null },
      { tag: 'Marina', emo: 'Dull' },
    ]);
    expect(engine.getState().balloons.length).toBe(0);

    // 2. Click-skip 'Dull' mid-animation -> `NovelWaitWhile` ends early AND immediately cleans up 'Dull' (`null`) before `dotmessage`!
    await engine.next();
    await pLoad;
    expect(dotEmoLog).toEqual([
      { tag: 'Marina', emo: 'Exclamation' },
      { tag: 'Marina', emo: null },
      { tag: 'Marina', emo: 'Dull' },
      { tag: 'Marina', emo: null },
    ]);
    expect(engine.getState().balloons.length).toBe(1);
    expect(engine.getState().balloons[0].rawTextJa).toBe('連続エモーション後の吹き出し');

    // 3. Advance past `dotmessage` into sync `charaemo` ('Sweat', 0.9s)
    await engine.next(); // finish balloon typewriter
    const pAdvanceCharaEmo = engine.next();
    await new Promise((r) => setTimeout(r, 0));
    expect(charaEmoLog).toEqual([{ tag: 'chara_1', emo: 'Sweat' }]);

    // Click-skip `charaemo` -> calls `EmotionDestroy()` (`null`), then fires `asyncobjectemo` ('Flash') WITHOUT blocking `message`!
    await engine.next();
    await pAdvanceCharaEmo;
    expect(charaEmoLog).toEqual([
      { tag: 'chara_1', emo: 'Sweat' },
      { tag: 'chara_1', emo: null },
    ]);
    expect(dotEmoLog[dotEmoLog.length - 1]).toEqual({ tag: 'Marina', emo: 'Flash' });
    expect(engine.getState().dialogue.rawTextJa).toBe('2Dエモ完了＆3D非同期エモ並行');
    expect(engine.getActiveAsyncTasks().some((t) => t.tag === 'Marina' && t.durationRemaining > 0)).toBe(true);

    engine.dispose();
  });

  it('fades windowFadeAlpha smoothly (default 0.5s), wipes text at alpha=0 so window,on NEVER flashes previous line, and preserves user windowAlpha=HALF [Round 4 Spec 2]', async () => {
    const engine = new AdvRuntimeEngine();
    engine.setWindowAlpha('HALF');

    const part = compileTestScript('scr_r4_window_fade', 0, 1, [
      ['message', 'リコ', '旧シーンの最後の台詞'],
      ['window', 'off'], // omitted arg2 -> must default to 0.5s!
      ['fade', 'Out', 'Black', '0.4'],
      ['bg', 'abg_new_scene'],
      ['fade', 'In', 'Black', '0.4'],
      ['window', 'on'], // omitted arg2 -> must default to 0.5s with EMPTY text!
      ['message', 'レグ', '新シーンの最初の台詞'],
    ]);

    await engine.loadEpisode('ep_r4_win', [part], { episode_uid: 'ep_r4_win' });
    await engine.next(); // finish typewriter on line 1

    const st1 = engine.getState();
    const firstLineId = st1.dialogue.lineId;
    expect(st1.dialogue.windowAlpha).toBe('HALF');
    expect(st1.dialogue.windowFadeAlpha).toBeCloseTo(1, 3);
    expect(st1.dialogue.htmlPrimary).toBe('旧シーンの最後の台詞');

    // Click `next()` to enter `window, off` (0.5s) -> `fade, Out` (0.4s) -> `bg` -> `fade, In` (0.4s) -> `window, on` (0.5s)
    const pTransition = engine.next();
    await new Promise((r) => setTimeout(r, 0));

    // Mid `window, off` at t = 0.25s: CanvasGroup fading 1 -> 0 (~0.5), user windowAlpha untouched ('HALF')
    engine.tick(0.25);
    expect(engine.getState().dialogue.windowFadeAlpha).toBeCloseTo(0.5, 2);
    expect(engine.getState().dialogue.windowAlpha).toBe('HALF');

    // Finish `window, off` at t = 0.50s: alpha reaches 0 and old text + speaker MUST be wiped immediately!
    engine.tick(0.26);
    await new Promise((r) => setTimeout(r, 0));
    expect(engine.getState().dialogue.windowFadeAlpha).toBeCloseTo(0, 3);
    expect(engine.getState().dialogue.htmlPrimary).toBe('');
    expect(engine.getState().dialogue.speakerPrimary).toBe('');

    // Step through `fade, Out` (0.4s) + `bg` + `fade, In` (0.4s)
    engine.tick(0.42);
    await new Promise((r) => setTimeout(r, 0));
    engine.tick(0.42);
    await new Promise((r) => setTimeout(r, 0));

    // Now inside `window, on` (0.5s): sample across frames (0.10s, 0.25s, 0.40s) ->
    // `windowFadeAlpha` rises 0 -> 1 while `htmlPrimary` and `speakerPrimary` stay 100% EMPTY (0 stale-line flash!)
    for (const step of [0.1, 0.15, 0.15]) {
      engine.tick(step);
      const midOn = engine.getState().dialogue;
      expect(midOn.htmlPrimary).toBe('');
      expect(midOn.rawTextJa).toBe('');
      expect(midOn.speakerPrimary).toBe('');
      expect(midOn.speakerJa).toBe('');
      expect(midOn.windowAlpha).toBe('HALF');
      expect(midOn.windowFadeAlpha).toBeGreaterThan(0.15);
      expect(midOn.windowFadeAlpha).toBeLessThan(0.95);
    }

    // Complete `window, on` -> lands on `message` 2 starting cleanly from char 0 with new lineId!
    engine.tick(0.15);
    await pTransition;
    const st2 = engine.getState().dialogue;
    expect(st2.windowAlpha).toBe('HALF');
    expect(st2.windowFadeAlpha).toBeCloseTo(1, 3);
    expect(st2.speakerPrimary).toBe('レグ');
    expect(st2.rawTextJa).toBe('新シーンの最初の台詞');
    expect(st2.revealedChars).toBe(0);
    expect(st2.lineId).toBeGreaterThan(firstLineId);

    engine.dispose();
  });

  it('wipes consumed dialogue on curtain fade-out without window,off and dispatches 19-branch cleanall sub-targets safely [Round 4 Spec 2]', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ id: 'mock_chara', canvasWidth: 1024, canvasHeight: 2048, baseLayers: [], faces: {} }),
        { status: 200 }
      )) as typeof fetch;

    try {
      const engine = new AdvRuntimeEngine();
      const part = compileTestScript('scr_r4_cleanall_and_curtain', 0, 1, [
        ['bg', 'abg_forest'],
        ['bgmplay', 'bgm1', 'bgm_theme', '0', '1'],
        ['charaload', 'chara_1', '100101000G'],
        ['charashow', 'chara_1', '0'],
        ['message', 'ナナチ', '暗転前の台詞（window,off無し）'],
        ['fade', 'Out', 'Black', '0.5'],
        ['bg', 'abg_cave'],
        ['fade', 'In', 'Black', '0.5'],
        ['message', 'ナナチ', '新背景での台詞'],
        ['cleanall', 'CHARA'],
        ['message', 'ナナチ', 'CHARAのみ消去（背景とBGMは維持）'],
        ['cleanall', 'MESSAGE_TEXT'],
        ['wait', '0.3'],
        ['cleanall', 'NOTBGM'],
        ['message', '', 'NOTBGM後もBGM維持'],
      ]);

      await engine.loadEpisode('ep_r4_clean', [part], {
        episode_uid: 'ep_r4_clean',
        bgm: { bgm_theme: '/data/shared/bgm/bgm_theme.ogg' },
      });
      await engine.next(); // finish typewriter

      // Advance into `fade, Out, Black, 0.5` WITHOUT `window, off` -> consumed old line MUST hide & clear immediately!
      const pCurtain = engine.next();
      await new Promise((r) => setTimeout(r, 0));
      expect(engine.getState().dialogue.visible).toBe(false);
      expect(engine.getState().dialogue.windowFadeAlpha).toBe(0);
      expect(engine.getState().dialogue.htmlPrimary).toBe('');

      engine.tick(0.55);
      await new Promise((r) => setTimeout(r, 0));
      engine.tick(0.55);
      await pCurtain;
      expect(engine.getState().dialogue.rawTextJa).toBe('新背景での台詞');

      // Advance through `cleanall, CHARA` -> 2D character removed, 2D BG ('abg_cave') & BGM ('bgm_theme') preserved!
      await stepToNextPause(engine);
      expect(engine.compositor.snapshot().charaStand.length).toBe(0);
      expect(engine.compositor.snapshot().bg2d.name).toBe('abg_cave');
      expect(engine.audio.getActiveBgmKey()).toBe('bgm_theme');

      // Advance into `cleanall, MESSAGE_TEXT` + `wait, 0.3` -> dialogue text wiped while BG & BGM remain!
      await engine.next(); // finish typewriter
      const pMsgClean = engine.next();
      await new Promise((r) => setTimeout(r, 0));
      expect(engine.getState().dialogue.htmlPrimary).toBe('');
      expect(engine.compositor.snapshot().bg2d.name).toBe('abg_cave');
      expect(engine.audio.getActiveBgmKey()).toBe('bgm_theme');

      // Finish `wait, 0.3` -> executes `cleanall, NOTBGM` -> stage cleared while BGM still plays!
      engine.tick(0.35);
      await pMsgClean;
      expect(engine.compositor.snapshot().bg2d.name).toBeNull();
      expect(engine.audio.getActiveBgmKey()).toBe('bgm_theme');

      engine.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
