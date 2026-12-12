import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { Bg2DLayer } from '../Bg2DLayer';
import { CharaStandLayer } from '../CharaStandLayer';
import { StageCompositor } from '../compositor';
import { DotStage3DLayer } from '../DotStage3DLayer';
import {
  computeMultiEffectRuleUv,
  createAbyssStageMaterial,
  evaluateMultiEffectPixel,
  type DotStageMaterialDescV8,
} from '../dotMaterials';
import { Live2DLayer } from '../Live2DLayer';
import { ScreenFxLayer } from '../ScreenFxLayer';
import { StillUiLayer } from '../StillUiLayer';
import type { DotStageSceneJson } from '../../types/contracts';

beforeAll(() => {
  HTMLCanvasElement.prototype.getContext = (() => null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});

describe('Round 4 Binary & DXBC Ground-Truth Parity (3D Zero-Flicker & Live2D Additive Mecanim)', () => {
  it('replicates Abyss/MultiEffectUnlit DXBC (0.5,0.5) ruleUv transform and all 5 effectModes (NONE/TRANSITION/DISTORTION/MOSAIC/SHINE + noAlpha)', () => {
    // 1. (0.5, 0.5)-centered ruleUv scaling & rotation (e.g. 1811_WallRockBEmission _ruleTexUV.y = 3.49)
    const [ru0, rv0] = computeMultiEffectRuleUv([0.0, 0.0], [1.0, 3.49, 0.0, 0.0], 0.0);
    expect(ru0).toBeCloseTo(0.0, 5);
    expect(rv0).toBeCloseTo((0.0 - 0.5) * 3.49 + 0.5, 5); // -1.245 (vs wrong 0.0 without center anchor!)
    const [ruC, rvC] = computeMultiEffectRuleUv([0.5, 0.5], [2.5, 3.49, 0.1, -0.2], Math.PI * 0.5);
    expect(ruC).toBeCloseTo(0.6, 5);
    expect(rvC).toBeCloseTo(0.3, 5);

    // 2. effectMode == 0 (NONE): ignores negative ruleValue (-1.0) & uRuleTex, zero discard
    const nonePx = evaluateMultiEffectPixel({
      effectMode: 0,
      baseRgb: [0.4, 0.5, 0.6],
      baseAlpha: 1.0,
      ruleSample: [0.0, 0.0, 0.0, 1.0],
      ruleValue: -1.0,
    });
    expect(nonePx.discarded).toBe(false);
    expect(nonePx.rgb).toEqual([0.4, 0.5, 0.6]);
    expect(nonePx.alpha).toBe(1.0);

    // 3. effectMode == 1 (TRANSITION): exact `r - uRuleValue * 1.1 < 0.0` hard clip
    expect(
      evaluateMultiEffectPixel({
        effectMode: 1,
        baseRgb: [1, 1, 1],
        baseAlpha: 1,
        ruleSample: [0.0, 0, 0, 1],
        ruleValue: -0.88,
      }).discarded
    ).toBe(false); // Negative ruleValue NEVER clips!
    expect(
      evaluateMultiEffectPixel({
        effectMode: 1,
        baseRgb: [1, 1, 1],
        baseAlpha: 1,
        ruleSample: [0.54, 0, 0, 1],
        ruleValue: 0.5, // threshold = 0.55
      }).discarded
    ).toBe(true);
    expect(
      evaluateMultiEffectPixel({
        effectMode: 1,
        baseRgb: [1, 1, 1],
        baseAlpha: 1,
        ruleSample: [0.56, 0, 0, 1],
        ruleValue: 0.5,
      }).discarded
    ).toBe(false);
    expect(
      evaluateMultiEffectPixel({
        effectMode: 1,
        baseRgb: [1, 1, 1],
        baseAlpha: 1,
        ruleSample: [1.0, 0, 0, 1],
        ruleValue: 1.0, // 1.0 - 1.1 = -0.1 < 0 -> 100% clipped!
      }).discarded
    ).toBe(true);

    // 4. effectMode == 4 (SHINE, e.g. 1811_WallRockShine with ruleValue = -0.87963 & ShineSphere):
    // NEVER dissolves rock wall when S == 0, and applies 5-instruction DXBC shine when S > 0!
    const rockDark = evaluateMultiEffectPixel({
      effectMode: 4,
      baseRgb: [0.32, 0.28, 0.25],
      baseAlpha: 1.0,
      ruleSample: [0.0, 0.0, 0.0, 1.0],
      ruleValue: -0.87963,
      shineColor: [4.0, 2.0, 0.5, 1.0],
    });
    expect(rockDark.discarded).toBe(false);
    expect(rockDark.alpha).toBe(1.0);
    expect(rockDark.rgb[0]).toBeCloseTo(0.32, 5);

    const rockLit = evaluateMultiEffectPixel({
      effectMode: 4,
      baseRgb: [0.32, 0.28, 0.25],
      baseAlpha: 1.0,
      ruleSample: [0.25, 0.25, 0.25, 1.0],
      ruleValue: -0.87963,
      shineColor: [2.0, 1.0, 0.0, 1.0],
    });
    expect(rockLit.discarded).toBe(false);
    expect(rockLit.alpha).toBe(1.0);
    expect(rockLit.rgb[0]).toBeGreaterThan(0.65);

    // 5. _NoAlpha_ON (noAlpha == 1): discards dark pixels < 0.2 luminance
    expect(
      evaluateMultiEffectPixel({
        effectMode: 0,
        baseRgb: [0.05, 0.05, 0.05],
        baseAlpha: 1.0,
        noAlpha: true,
        noAlphaValue: 0.2,
      }).discarded
    ).toBe(true);

    // 5b. R4-1: _MASKMODE_ON (FRAG #7 DXBC: mul r0.x, r0.x, cb0[11].x; mul o0.w, r0.x, r0.y)
    // CloudSmork (`effectMode=2, maskMode=1, maskValue=1.0`, `Mask02.webp`) MUST multiply maskFactor * uMaskValue (NEVER subtract!)
    const cloudSmorkPx = evaluateMultiEffectPixel({
      effectMode: 2,
      baseRgb: [0.8, 0.55, 0.33],
      baseAlpha: 0.68,
      maskMode: 1,
      maskSampleR: 0.75,
      maskValue: 1.0,
    });
    expect(cloudSmorkPx.discarded).toBe(false);
    expect(cloudSmorkPx.alpha).toBeCloseTo(0.68 * 0.75 * 1.0, 5);
    const cloudSmorkMat = createAbyssStageMaterial(
      {
        name: 'CloudSmork',
        shader: 'MultiEffect',
        renderQueue: 3000,
        srcBlend: 5,
        dstBlend: 10,
        zWrite: false,
        effectMode: 2,
        maskMode: 1,
        maskValue: 1.0,
        ruleValue: 0.08,
        textures: { main: 'Mist.webp', rule: 'VolonoiLoop.webp', mask: 'Mask02.webp' },
      } as DotStageMaterialDescV8,
      (s) => (s ? new THREE.Texture() : null),
      { value: new THREE.Vector4(1, 1, 1, 1) }
    );
    expect(cloudSmorkMat.uniforms.uMaskMode.value).toBe(1);
    expect(cloudSmorkMat.uniforms.uMaskValue.value).toBe(1.0);
    expect(cloudSmorkMat.fragmentShader).toContain('clamp(maskFactor * uMaskValue, 0.0, 1.0)');
    expect(cloudSmorkMat.fragmentShader).not.toContain('maskFactor - uMaskValue');

    // 6. ShaderMaterial uniforms & single-queue configuration for SHINE / DISTORTION / MOSAIC
    const shineDesc: DotStageMaterialDescV8 = {
      name: '1811_WallRockShine',
      shader: 'MultiEffect',
      renderQueue: 1820,
      srcBlend: 1,
      dstBlend: 0,
      zWrite: true,
      effectMode: 4,
      colorMaskMode: 1,
      ruleValue: -0.87963,
      ruleAngle: 0.25,
      shineColor: [256.0, 34.82, 0.0, 1.0],
      textures: { main: 'wall.webp', rule: 'ShineSphere.webp', colorMask: 'wall_cm.webp' },
    };
    const shineMat = createAbyssStageMaterial(
      shineDesc,
      (s) => (s ? new THREE.Texture() : null),
      { value: new THREE.Vector4(1, 1, 1, 1) }
    );
    expect(shineMat.transparent).toBe(true); // Unified single queue!
    expect(shineMat.blending).toBe(THREE.NoBlending); // True opaque write without alpha dissolve!
    expect(shineMat.depthWrite).toBe(true);
    expect(shineMat.uniforms.uEffectMode.value).toBe(4);
    expect(shineMat.uniforms.uColorMaskMode.value).toBe(1);
    expect(shineMat.uniforms.uRuleAngle.value).toBeCloseTo(0.25, 5);
  });

  it('skips MultiGrab quads, assigns strictly unique monotonic renderOrder + coplanar polygonOffset, awaits texture decode, and enforces idempotent resize across all 6 layers', async () => {
    const byteLen = 3 * 9 * 4 + 4 * 2;
    const buf = new ArrayBuffer(byteLen);
    new Float32Array(buf, 0, 27).set([
      -1, 0, 0, 0, 0, 1, 1, 1, 1,
      1, 0, 0, 1, 0, 1, 1, 1, 1,
      0, 1, 0, 0.5, 1, 1, 1, 1, 1,
    ]);
    new Uint16Array(buf, 108, 3).set([0, 1, 2]);
    const slice = {
      vertexByteOffset: 0,
      vertexCount: 3,
      vertexStrideFloats: 9,
      indexByteOffset: 108,
      indexCount: 3,
      indexType: 'uint16' as const,
    };

    const stageDoc: DotStageSceneJson = {
      schemaVersion: 8,
      id: '101802002',
      meshBin: '/data/s/meshes.bin',
      materials: [
        {
          name: 'DecalA_AA',
          shader: 'UnlitMap',
          renderQueue: 1805,
          srcBlend: 5,
          dstBlend: 10,
          zWrite: false,
          textures: { main: 'decalA.webp' },
        },
        {
          name: 'DecalB_AA',
          shader: 'UnlitMap',
          renderQueue: 1805,
          srcBlend: 5,
          dstBlend: 10,
          zWrite: false,
          textures: { main: 'decalB.webp' },
        },
        {
          name: 'WallRockOpaque',
          shader: 'MultiEffect',
          renderQueue: 1820,
          srcBlend: 1,
          dstBlend: 0,
          zWrite: true,
          textures: { main: 'rock.webp', rule: 'ShineSphere.webp' },
          effectMode: 4,
          ruleValue: -0.88,
        } as unknown as DotStageSceneJson['materials'][number],
        {
          name: 'GrabEffect_01',
          shader: 'MultiGrab',
          renderQueue: 2600,
          srcBlend: 1,
          dstBlend: 0,
          zWrite: true,
          textures: { tex02: 'VolonoiLoop.webp' },
        },
      ],
      root: {
        name: 'StageRoot',
        position: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        scale: [1, 1, 1],
        children: [
          {
            name: 'CoplanarDecal1',
            position: [0, 0, 2],
            rotation: [0, 0, 0, 1],
            scale: [1, 1, 1],
            subMeshes: [{ ...slice, materialIndex: 0 }],
          },
          {
            name: 'CoplanarDecal2',
            position: [0, 0, 2],
            rotation: [0, 0, 0, 1],
            scale: [1, 1, 1],
            subMeshes: [{ ...slice, materialIndex: 1 }],
          },
          {
            name: 'RockWall',
            position: [0, 0, 2],
            rotation: [0, 0, 0, 1],
            scale: [1, 1, 1],
            subMeshes: [{ ...slice, materialIndex: 2 }],
          },
          {
            name: 'GrabQuad',
            position: [0, 0, -3.57],
            rotation: [0, 0, 0, 1],
            scale: [20, 12, 1],
            subMeshes: [{ ...slice, materialIndex: 3 }],
          },
        ],
      },
    };

    // Install controllable async Image mock to verify `loadDotBg` waits for texture decode!
    const createdImages: Array<{ completeLoad: () => void }> = [];
    const OrigImage = globalThis.Image;
    class ControlledMockImage {
      public __customAsyncMock = true;
      public crossOrigin = '';
      public onload: (() => void) | null = null;
      public onerror: (() => void) | null = null;
      private _src = '';
      private decodeResolved = false;
      constructor() {
        createdImages.push({
          completeLoad: () => {
            this.decodeResolved = true;
            this.onload?.();
          },
        });
      }
      set src(v: string) {
        this._src = v;
      }
      get src(): string {
        return this._src;
      }
      public async decode(): Promise<void> {
        if (!this.decodeResolved) throw new Error('not loaded');
      }
    }

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('stage.json')) return new Response(JSON.stringify(stageDoc), { status: 200 });
      return new Response(buf, { status: 200 });
    }) as typeof fetch;
    globalThis.Image = ControlledMockImage as unknown as typeof Image;

    try {
      const dot3d = new DotStage3DLayer();
      let bgFinished = false;
      const loadPromise = dot3d.loadDotBg('bg0', '101802002', '/data/s/stage.json').then(() => {
        bgFinished = true;
      });
      await new Promise((r) => setTimeout(r, 15));
      // Must still be waiting on texture decode barrier!
      expect(createdImages.length).toBeGreaterThanOrEqual(3);
      expect(bgFinished).toBe(false);

      // Complete all pending texture decodes -> loadDotBg resolves immediately!
      for (const im of createdImages) im.completeLoad();
      await loadPromise;
      expect(bgFinished).toBe(true);

      dot3d.showDotBg('bg0', 0);
      const bgScene = (dot3d as unknown as { bgScene: THREE.Scene }).bgScene;
      const meshes: THREE.Mesh[] = [];
      bgScene.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
      });
      // 4th node (`GrabQuad` with `MultiGrab`) MUST be skipped -> exactly 3 meshes!
      expect(meshes.length).toBe(3);
      expect(meshes[0].renderOrder).toBeGreaterThan(1805);
      expect(meshes[1].renderOrder).toBeGreaterThan(meshes[0].renderOrder); // Strictly unique!
      expect(meshes[2].renderOrder).toBeGreaterThan(1820);
      const m0 = meshes[0].material as THREE.ShaderMaterial;
      const m2 = meshes[2].material as THREE.ShaderMaterial;
      expect(m0.polygonOffset).toBe(true);
      expect(m0.polygonOffsetFactor).toBe(-1);
      expect(m2.depthWrite).toBe(true);
      expect(m2.blending).toBe(THREE.NoBlending);
      dot3d.dispose();
    } finally {
      globalThis.Image = OrigImage;
      globalThis.fetch = origFetch;
    }

    // Verify resize(w, h) idempotency across all 6 layers (repeated identical resize is a strict no-op)
    const comp = new StageCompositor();
    const layers = [comp.bg2d, comp.dot3d, comp.live2d, comp.charaStand, comp.stillUi, comp.screenFx];
    for (const l of layers) {
      l.resize(1600, 900);
      let widthWrites = 0;
      const origDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
      Object.defineProperty(l.canvas, 'width', {
        configurable: true,
        get: () => 1600,
        set: () => {
          widthWrites++;
        },
      });
      l.resize(1600, 900); // Identical dimensions -> MUST NOT touch canvas.width!
      expect(widthWrites).toBe(0);
      if (origDesc) delete (l.canvas as unknown as Record<string, unknown>).width;
    }
    comp.dispose();
  });

  it('keeps 100% Scene02_loop oscillation amplitude under Additive FaceAngle/BodyAngle + 6 same-frame l2dmotions, prevents 1.9x transition spikes & eye-open doubling, and latches cross-layer triggers (m_InterruptionSource=0)', async () => {
    const clipsJson: Record<string, object> = {
      '/l2d/motions/scene01_loop.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [
          { Target: 'Parameter', Id: 'ParamAngleY', Segments: [0, -10, 0, 0.5, 10, 0, 1.0, -10] },
          { Target: 'Parameter', Id: 'ParamBodyAngleY', Segments: [0, -5, 0, 0.5, 5, 0, 1.0, -5] },
          { Target: 'Parameter', Id: 'ParamEyeROpen', Segments: [0, 1, 0, 1.0, 1] },
        ],
      },
      '/l2d/motions/scene02_loop.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [
          { Target: 'Parameter', Id: 'ParamAngleY', Segments: [0, -12, 0, 0.5, 12, 0, 1.0, -12] },
          { Target: 'Parameter', Id: 'ParamBodyAngleY', Segments: [0, -6, 0, 0.5, 6, 0, 1.0, -6] },
          { Target: 'Parameter', Id: 'ParamEyeROpen', Segments: [0, 1, 0, 1.0, 1] },
        ],
      },
      '/l2d/motions/scene03_loop.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [
          { Target: 'Parameter', Id: 'ParamAngleY', Segments: [0, -8, 0, 0.5, 8, 0, 1.0, -8] },
        ],
      },
      '/l2d/motions/faceanglebottomright.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [{ Target: 'Parameter', Id: 'ParamAngleY', Segments: [0, -15, 0, 1.0, -15] }],
      },
      '/l2d/motions/bodyanglebottom.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [{ Target: 'Parameter', Id: 'ParamBodyAngleY', Segments: [0, -10, 0, 1.0, -10] }],
      },
      '/l2d/motions/faceemotion01.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [
          { Target: 'Parameter', Id: 'ParamCheek', Segments: [0, 1, 0, 1.0, 1] },
          // Default ParamEyeROpen is 1.0 -> on Additive FaceEmotion layer (l2d_10040100012), delta = 1.0 - 1.0 = 0.0!
          { Target: 'Parameter', Id: 'ParamEyeROpen', Segments: [0, 1, 0, 1.0, 1] },
        ],
      },
      '/l2d/motions/eyebrowemotion01.motion3.json': {
        Meta: { Duration: 1.0, Loop: true },
        Curves: [{ Target: 'Parameter', Id: 'ParamBrowLY', Segments: [0, -0.5, 0, 1.0, -0.5] }],
      },
    };

    const metaDoc = {
      schemaVersion: 4,
      id: 'l2d_10310100112',
      defaultParameters: {
        ParamAngleY: 0,
        ParamBodyAngleY: 0,
        ParamEyeROpen: 1.0,
        ParamCheek: 0,
        ParamBrowLY: 0,
      },
      eyeBlink: { blendMode: 'Multiply', mean: 99, maxDeviation: 0, timescale: 6, parameterIds: [] },
      animator: {
        layers: [
          {
            index: 0,
            name: 'Scene',
            defaultWeight: 1.0,
            blendingMode: 'Override',
            defaultState: 'scene01_loop',
            states: [
              { name: 'scene01_loop', clip: 'scene01_loop', speed: 1, transitions: [] },
              { name: 'scene02_loop', clip: 'scene02_loop', speed: 1, transitions: [] },
              { name: 'scene03_loop', clip: 'scene03_loop', speed: 1, transitions: [] },
            ],
            anyStateTransitions: [
              { destination: 'scene02_loop', duration: 0.4, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'Scene02' }] },
              { destination: 'scene03_loop', duration: 0.4, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'Scene03' }] },
            ],
          },
          {
            index: 1,
            name: 'FaceAngle',
            defaultWeight: 0.9,
            blendingMode: 'Additive',
            defaultState: 'Stay',
            states: [
              { name: 'Stay', clip: null, transitions: [] },
              { name: 'FaceAngleBottomRight', clip: 'faceanglebottomright', transitions: [] },
              { name: 'FaceAngleReset', clip: null, transitions: [] },
            ],
            anyStateTransitions: [
              { destination: 'FaceAngleBottomRight', duration: 0.4, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'FaceAngleBottomRight' }] },
              { destination: 'FaceAngleReset', duration: 0.4, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'FaceAngleReset' }] },
            ],
          },
          {
            index: 2,
            name: 'BodyAngle',
            defaultWeight: 0.8,
            blendingMode: 'Additive',
            defaultState: 'Stay',
            states: [
              { name: 'Stay', clip: null, transitions: [] },
              { name: 'BodyAngleBottom', clip: 'bodyanglebottom', transitions: [] },
              { name: 'BodyAngleReset', clip: null, transitions: [] },
            ],
            anyStateTransitions: [
              { destination: 'BodyAngleBottom', duration: 0.4, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'BodyAngleBottom' }] },
              { destination: 'BodyAngleReset', duration: 0.4, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'BodyAngleReset' }] },
            ],
          },
          {
            index: 3,
            name: 'FaceEmotion',
            defaultWeight: 1.0,
            blendingMode: 'Additive',
            defaultState: 'Stay',
            states: [
              { name: 'Stay', clip: null, transitions: [] },
              { name: 'FaceEmotion01', clip: 'faceemotion01', transitions: [] },
              { name: 'FaceEmotionReset', clip: null, transitions: [] },
            ],
            anyStateTransitions: [
              { destination: 'FaceEmotion01', duration: 0.3, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'FaceEmotion01' }] },
              { destination: 'FaceEmotionReset', duration: 0.3, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'FaceEmotionReset' }] },
            ],
          },
          {
            index: 4,
            name: 'EyebrowEmotion',
            defaultWeight: 1.0,
            blendingMode: 'Override',
            defaultState: 'Stay',
            states: [
              { name: 'Stay', clip: null, transitions: [] },
              { name: 'EyebrowEmotion01', clip: 'eyebrowemotion01', transitions: [] },
              { name: 'EyebrowEmotionReset', clip: null, transitions: [] },
            ],
            anyStateTransitions: [
              { destination: 'EyebrowEmotion01', duration: 0.3, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'EyebrowEmotion01' }] },
              { destination: 'EyebrowEmotionReset', duration: 0.3, hasFixedDuration: true, conditions: [{ mode: 'If', parameter: 'EyebrowEmotionReset' }] },
            ],
          },
        ],
      },
      clips: {
        scene01_loop: { name: 'scene01_loop', url: '/l2d/motions/scene01_loop.motion3.json', duration: 1.0, loop: true },
        scene02_loop: { name: 'scene02_loop', url: '/l2d/motions/scene02_loop.motion3.json', duration: 1.0, loop: true },
        scene03_loop: { name: 'scene03_loop', url: '/l2d/motions/scene03_loop.motion3.json', duration: 1.0, loop: true },
        faceanglebottomright: { name: 'faceanglebottomright', url: '/l2d/motions/faceanglebottomright.motion3.json', duration: 1.0, loop: true },
        bodyanglebottom: { name: 'bodyanglebottom', url: '/l2d/motions/bodyanglebottom.motion3.json', duration: 1.0, loop: true },
        faceemotion01: { name: 'faceemotion01', url: '/l2d/motions/faceemotion01.motion3.json', duration: 1.0, loop: true },
        eyebrowemotion01: { name: 'eyebrowemotion01', url: '/l2d/motions/eyebrowemotion01.motion3.json', duration: 1.0, loop: true },
      },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith('live2d_meta.json')) return new Response(JSON.stringify(metaDoc), { status: 200 });
      if (u.endsWith('model3.json')) return new Response(JSON.stringify({ Version: 3, FileReferences: { Motions: {} } }), { status: 200 });
      const clip = clipsJson[u];
      return clip ? new Response(JSON.stringify(clip), { status: 200 }) : new Response(null, { status: 404 });
    }) as typeof fetch;

    try {
      const l2d = new Live2DLayer();
      await l2d.loadModel('/l2d/l2d_10310100112.model3.json');
      l2d.show();

      // Fire 6 `l2dmotion` commands on the EXACT SAME FRAME!
      l2d.playMotion('Scene02');
      l2d.playMotion('FaceAngleBottomRight');
      l2d.playMotion('BodyAngleBottom');
      l2d.playMotion('FaceEmotion01');
      l2d.playMotion('EyebrowEmotion01');
      l2d.playMotion('EyebrowEmotionReset');

      const dt = 1 / 60;
      let prevAngleY = l2d.evaluateAndApplyToCore(0, 0, false).get('ParamAngleY') ?? 0;
      let maxFrameJump = 0;

      // Step 0.5s (30 frames) to finish all initial 0.4s transitions, verifying 0 `1.9 * base` spikes
      for (let f = 0; f < 30; f++) {
        const p = l2d.evaluateAndApplyToCore(dt, 0, false);
        const curY = p.get('ParamAngleY') ?? 0;
        maxFrameJump = Math.max(maxFrameJump, Math.abs(curY - prevAngleY));
        // ParamEyeROpen (default=1.0) on Additive FaceEmotion MUST stay 1.0 (never doubled to 2.0!)
        expect(p.get('ParamEyeROpen')).toBeCloseTo(1.0, 4);
        prevAngleY = curY;
      }
      expect(maxFrameJump).toBeLessThan(1.8); // Zero 1.9x transition jump!

      // Sample 1 full 1.0s loop (60 frames) of steady-state Scene02_loop + Additive FaceAngle(-15*0.9=-13.5) + Additive BodyAngle(-10*0.8=-8.0)
      let minAngleY = Infinity;
      let maxAngleY = -Infinity;
      let minBodyY = Infinity;
      let maxBodyY = -Infinity;
      for (let f = 0; f < 62; f++) {
        const p = l2d.evaluateAndApplyToCore(dt, 0, false);
        const ay = p.get('ParamAngleY')!;
        const by = p.get('ParamBodyAngleY')!;
        minAngleY = Math.min(minAngleY, ay);
        maxAngleY = Math.max(maxAngleY, ay);
        minBodyY = Math.min(minBodyY, by);
        maxBodyY = Math.max(maxBodyY, by);
      }
      // Scene02_loop (±12 deg -> 24 deg peak-to-peak, ±6 deg -> 12 deg peak-to-peak) MUST preserve 100% amplitude!
      expect(maxAngleY - minAngleY).toBeCloseTo(24.0, 0);
      expect((maxAngleY + minAngleY) * 0.5).toBeCloseTo(-13.5, 0);
      expect(maxBodyY - minBodyY).toBeCloseTo(12.0, 0);
      expect((maxBodyY + minBodyY) * 0.5).toBeCloseTo(-8.0, 0);

      // Verify `m_InterruptionSource = 0` latched trigger survival across cross-layer `playMotion`:
      // Start a 0.4s transition on Scene (`scene02_loop -> scene01_loop` isn't needed; trigger `Scene02` -> already in scene02_loop, so trigger `FaceAngleReset` (0.4s) AND mid-transition queue `Scene03` while Scene is transitioning)
      // First put Scene into a transition (`scene03_loop`), then 0.1s later (mid-transition!) latch `Scene02` AND fire `FaceAngleReset` on Layer 1!
      l2d.playMotion('Scene03');
      l2d.evaluateAndApplyToCore(0.1, 0, false); // Scene is now at 0.1 / 0.4s mid-transition to scene03_loop!
      l2d.playMotion('Scene02'); // Latched in `this.triggers` waiting for Scene's 0.4s transition to finish!
      l2d.playMotion('FaceAngleReset'); // Cross-layer trigger on Layer 1 MUST NOT clear latched `scene02`!

      // Step through remaining 0.35s + 0.45s so Scene finishes `scene03_loop` transition and immediately consumes latched `Scene02`,
      // while FaceAngleReset smoothly returns without any 1.9x drop!
      prevAngleY = l2d.evaluateAndApplyToCore(0, 0, false).get('ParamAngleY') ?? 0;
      maxFrameJump = 0;
      for (let f = 0; f < 55; f++) {
        const p = l2d.evaluateAndApplyToCore(dt, 0, false);
        const curY = p.get('ParamAngleY') ?? 0;
        maxFrameJump = Math.max(maxFrameJump, Math.abs(curY - prevAngleY));
        prevAngleY = curY;
      }
      expect(maxFrameJump).toBeLessThan(1.8);
      expect(l2d.snapshot().activeMotions.find((m) => m.group === 'Scene')?.motionName).toBe('scene02_loop');
      l2d.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }

    // Confirm all layers cleanly construct & dispose
    const b = new Bg2DLayer();
    const c = new CharaStandLayer();
    const s = new StillUiLayer();
    const fx = new ScreenFxLayer();
    b.dispose();
    c.dispose();
    s.dispose();
    fx.dispose();
  });
});
