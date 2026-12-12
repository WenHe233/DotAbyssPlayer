import * as THREE from 'three';
import type { SkeletonMeshMaterialParametersCustomizer } from '@esotericsoftware/spine-threejs';
import type { DotStageMaterialDesc } from '../types/contracts';

/**
 * Extended v8 material descriptor fields exported by `extract_dot3d.py` (`DOT_SCENE_SCHEMA_VERSION = 8`).
 * Declared locally to avoid cross-worker edits on `contracts.ts`.
 */
export interface DotStageMaterialDescV8 extends DotStageMaterialDesc {
  effectMode?: number; // 0=NONE, 1=TRANSITION, 2=DISTORTION, 3=MOSAIC, 4=SHINE
  maskMode?: number; // 0=OFF, 1=ON, 2=INVERT
  maskValue?: number;
  emissionMapMode?: number; // 0=OFF, 1=ON
  rampMode?: number; // 0=OFF, 1=ON
  colorMaskMode?: number; // 0=OFF, 1=ON
  ruleAngle?: number; // radians (`cb0[11].z`)
  dotNovelRuleValue?: number;
  noAlpha?: number | boolean;
  noAlphaValue?: number;
  mosaicValue?: number;
  effectColorValue?: number;
  shineColor?: [number, number, number, number];
  rampColor?: [number, number, number, number];
  sortingLayer?: number;
  sortingOrder?: number;
  textures: DotStageMaterialDesc['textures'] & {
    colorMask?: string;
    ramp?: string;
  };
}

const COMMON_VERT = `
attribute vec4 color;
varying vec2 vUv;
varying vec4 vVertColor;
void main() {
  vUv = uv;
  vVertColor = (color.r > 1.5 || color.g > 1.5 || color.b > 1.5 || color.a > 1.5)
    ? (color / 255.0)
    : color;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/**
 * Exact DXBC-disassembled vertex shader (`VERT #0..#56` lines 615-624) for `Abyss/MultiEffectUnlit`:
 * `_Tex01` (`vRuleUv`) rotates & scales strictly around `(0.5, 0.5)`, while all other UV sets use `uv * ST.xy + ST.zw`.
 */
const MULTI_EFFECT_VERT = `
attribute vec4 color;
uniform vec4 uMainTexST;
uniform vec4 uRuleTexST;
uniform vec4 uColorMaskTexST;
uniform vec4 uMaskTexST;
uniform vec4 uEmissionTexST;
uniform float uRuleAngle;
varying vec2 vMainUv;
varying vec2 vRuleUv;
varying vec2 vColorMaskUv;
varying vec2 vMaskUv;
varying vec2 vEmissionUv;
varying vec4 vVertColor;

void main() {
  vVertColor = (color.r > 1.5 || color.g > 1.5 || color.b > 1.5 || color.a > 1.5)
    ? (color / 255.0)
    : color;
  vec2 centered = uv - vec2(0.5, 0.5);
  float s = sin(uRuleAngle);
  float c = cos(uRuleAngle);
  vec2 rotated = vec2(c * centered.x - s * centered.y, s * centered.x + c * centered.y);
  vRuleUv = rotated * uRuleTexST.xy + uRuleTexST.zw + vec2(0.5, 0.5);
  vMainUv = uv * uMainTexST.xy + uMainTexST.zw;
  vColorMaskUv = uv * uColorMaskTexST.xy + uColorMaskTexST.zw;
  vMaskUv = uv * uMaskTexST.xy + uMaskTexST.zw;
  vEmissionUv = uv * uEmissionTexST.xy + uEmissionTexST.zw;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/**
 * Exact DXBC-disassembled YIQ-HSV color matrix from `Abyss/MultiEffectUnlit` & `Abyss/UnlitMapRGBRender`.
 * `hsv = vec3(hueDeg, sat, val)`:
 *   rad = _Hue * 0.0174532925, V = _Val, VSU = V * _Sat * cos(rad), VSW = V * _Sat * sin(rad)
 */
const GLSL_YIQ_HSV_FUNC = `
vec3 applyAbyssYiqHsv(vec3 c, vec3 hsv) {
  float rad = hsv.x * 0.0174532925;
  float V = hsv.z;
  float VSU = V * hsv.y * cos(rad);
  float VSW = V * hsv.y * sin(rad);
  return vec3(
    (0.299 * V + 0.701 * VSU + 0.168 * VSW) * c.r + (0.587 * V - 0.587 * VSU + 0.330 * VSW) * c.g + (0.114 * V - 0.114 * VSU - 0.497 * VSW) * c.b,
    (0.299 * V - 0.299 * VSU - 0.328 * VSW) * c.r + (0.587 * V + 0.413 * VSU + 0.035 * VSW) * c.g + (0.114 * V - 0.114 * VSU + 0.292 * VSW) * c.b,
    (0.299 * V - 0.300 * VSU + 1.250 * VSW) * c.r + (0.587 * V - 0.588 * VSU - 1.050 * VSW) * c.g + (0.114 * V + 0.886 * VSU - 0.203 * VSW) * c.b
  );
}
`;

const UNLIT_MAP_FRAG = `
uniform sampler2D uMainTex;
uniform sampler2D uMaskTex;
uniform float uHasMainTex;
uniform float uHasMaskTex;
uniform vec4 uMainTexST;
uniform vec4 uMaskTexST;
uniform vec4 uBaseColor;
uniform vec4 uGlobalBgColor;
uniform float uColorMode;
uniform vec3 uHsv;
uniform float uAlphaClip;
uniform float uCutoff;
uniform float uOpacity;
varying vec2 vUv;
varying vec4 vVertColor;
${GLSL_YIQ_HSV_FUNC}

void main() {
  vec2 uv = vUv * uMainTexST.xy + uMainTexST.zw;
  vec4 texCol = uHasMainTex > 0.5 ? texture2D(uMainTex, uv) : vec4(1.0);
  if (uColorMode > 0.5) {
    texCol.rgb = clamp(applyAbyssYiqHsv(texCol.rgb, uHsv), 0.0, 4.0);
  }
  vec4 col = texCol * uBaseColor * vVertColor;
  if (uHasMaskTex > 0.5) {
    vec2 maskUv = vUv * uMaskTexST.xy + uMaskTexST.zw;
    vec4 m = texture2D(uMaskTex, maskUv);
    col.a *= m.r * m.a;
  }
  col.rgb *= uGlobalBgColor.rgb;
  col.a *= uGlobalBgColor.a * uOpacity;
  if (col.a < 0.02 || (uAlphaClip > 0.5 && col.a < uCutoff)) discard;
  gl_FragColor = col;
}
`;

const MAP_RGB_FRAG = `
uniform sampler2D uTex01;
uniform sampler2D uTex02;
uniform sampler2D uTex03;
uniform sampler2D uTex04;
uniform sampler2D uTex05;
uniform sampler2D uTex06;
uniform sampler2D uMask01;
uniform sampler2D uMask02;
uniform float uHasMask01;
uniform float uHasMask02;
uniform vec4 uTex01ST;
uniform vec4 uTex02ST;
uniform vec4 uTex03ST;
uniform vec4 uTex04ST;
uniform vec4 uTex05ST;
uniform vec4 uTex06ST;
uniform vec4 uMask01ST;
uniform vec4 uMask02ST;
uniform vec4 uTex01Color;
uniform vec4 uTex02Color;
uniform vec4 uTex03Color;
uniform vec4 uTex04Color;
uniform vec4 uTex05Color;
uniform vec4 uTex06Color;
uniform float uHasSlotHsv;
uniform vec3 uTex01Hsv;
uniform vec3 uTex02Hsv;
uniform vec3 uTex03Hsv;
uniform vec3 uTex04Hsv;
uniform vec3 uTex05Hsv;
uniform vec3 uTex06Hsv;
uniform float uColorMode;
uniform vec3 uHsv;
uniform float uBlurOffset;
uniform vec4 uBaseColor;
uniform vec4 uGlobalBgColor;
uniform float uAlphaClip;
uniform float uCutoff;
uniform float uOpacity;
varying vec2 vUv;
varying vec4 vVertColor;
${GLSL_YIQ_HSV_FUNC}

vec4 sampleSlotTex(sampler2D tex, vec2 baseUv, vec4 st, vec4 tint, vec3 hsv) {
  vec2 uv = baseUv * st.xy + st.zw;
  vec4 c;
  if (uBlurOffset > 0.00001) {
    vec2 o = vec2(uBlurOffset);
    c = 0.25 * (
      texture2D(tex, uv + vec2(-o.x, -o.y)) +
      texture2D(tex, uv + vec2(o.x, -o.y)) +
      texture2D(tex, uv + vec2(-o.x, o.y)) +
      texture2D(tex, uv + vec2(o.x, o.y))
    );
  } else {
    c = texture2D(tex, uv);
  }
  c *= tint;
  if (uHasSlotHsv > 0.5) {
    c.rgb = clamp(applyAbyssYiqHsv(c.rgb, hsv), 0.0, 4.0);
  }
  return c;
}

void main() {
  vec4 c1 = sampleSlotTex(uTex01, vUv, uTex01ST, uTex01Color, uTex01Hsv);
  vec4 outCol = c1;
  if (uHasMask01 > 0.5) {
    vec4 m1 = texture2D(uMask01, vUv * uMask01ST.xy + uMask01ST.zw);
    vec4 c2 = sampleSlotTex(uTex02, vUv, uTex02ST, uTex02Color, uTex02Hsv);
    vec4 c3 = sampleSlotTex(uTex03, vUv, uTex03ST, uTex03Color, uTex03Hsv);
    outCol = c1 * m1.r + c2 * m1.g + c3 * m1.b;
    float maskWeight = m1.r + m1.g + m1.b;
    if (uHasMask02 > 0.5) {
      vec4 m2 = texture2D(uMask02, vUv * uMask02ST.xy + uMask02ST.zw);
      vec4 c4 = sampleSlotTex(uTex04, vUv, uTex04ST, uTex04Color, uTex04Hsv);
      vec4 c5 = sampleSlotTex(uTex05, vUv, uTex05ST, uTex05Color, uTex05Hsv);
      vec4 c6 = sampleSlotTex(uTex06, vUv, uTex06ST, uTex06Color, uTex06Hsv);
      outCol = mix(outCol, c4, clamp(m2.r, 0.0, 1.0));
      outCol = mix(outCol, c5, clamp(m2.g, 0.0, 1.0));
      outCol = mix(outCol, c6, clamp(m2.b, 0.0, 1.0));
      maskWeight = clamp(maskWeight + m2.r + m2.g + m2.b, 0.0, 1.0);
    }
    outCol.a = clamp(maskWeight, 0.0, 1.0) * m1.a;
  }
  if (uColorMode > 0.5) {
    outCol.rgb = clamp(applyAbyssYiqHsv(outCol.rgb, uHsv), 0.0, 4.0);
  }
  outCol *= uBaseColor * vVertColor;
  outCol.rgb *= uGlobalBgColor.rgb;
  outCol.a *= uGlobalBgColor.a * uOpacity;
  if (outCol.a < 0.02 || (uAlphaClip > 0.5 && outCol.a < uCutoff)) discard;
  gl_FragColor = outCol;
}
`;

const MULTI_EFFECT_FRAG = `
uniform sampler2D uMainTex;
uniform sampler2D uRuleTex;
uniform sampler2D uColorMaskTex;
uniform sampler2D uRampTex;
uniform sampler2D uMaskTex;
uniform sampler2D uEmissionTex;
uniform float uHasMainTex;
uniform float uHasRuleTex;
uniform float uHasColorMaskTex;
uniform float uHasRampTex;
uniform float uHasMaskTex;
uniform float uHasEmissionTex;
uniform vec4 uMainTexColor;
uniform vec4 uShineColor;
uniform vec4 uRampColor;
uniform vec4 uEmissionColor;
uniform vec4 uGlobalBgColor;
uniform float uEffectMode;
uniform float uMaskMode;
uniform float uMaskValue;
uniform float uEmissionMapMode;
uniform float uRampMode;
uniform float uColorMaskMode;
uniform float uColorMode;
uniform vec3 uHsv;
uniform float uRuleValue;
uniform float uMosaicValue;
uniform float uBlurOffset;
uniform float uNoAlpha;
uniform float uNoAlphaValue;
uniform float uBlackKeyAlpha;
uniform float uAlphaClip;
uniform float uCutoff;
uniform float uForceOpaqueAlpha;
uniform float uOpacity;
varying vec2 vMainUv;
varying vec2 vRuleUv;
varying vec2 vColorMaskUv;
varying vec2 vMaskUv;
varying vec2 vEmissionUv;
varying vec4 vVertColor;
${GLSL_YIQ_HSV_FUNC}

vec4 sampleMultiMain(vec2 uv) {
  if (uHasMainTex < 0.5) return vec4(1.0);
  if (uBlurOffset > 0.00001) {
    vec2 o = vec2(uBlurOffset);
    return 0.25 * (
      texture2D(uMainTex, uv + vec2(-o.x, -o.y)) +
      texture2D(uMainTex, uv + vec2( o.x, -o.y)) +
      texture2D(uMainTex, uv + vec2(-o.x,  o.y)) +
      texture2D(uMainTex, uv + vec2( o.x,  o.y))
    );
  }
  return texture2D(uMainTex, uv);
}

void main() {
  vec2 sampleMainUv = vMainUv;
  // _EffectMode == 2 (_EFFECTMODE_DISTORTION, e.g. CloudSmork): UV warp ONLY, zero alpha dissolve!
  if (uEffectMode > 1.5 && uEffectMode < 2.5 && uHasRuleTex > 0.5) {
    sampleMainUv = vMainUv + texture2D(uRuleTex, vRuleUv).xy * uRuleValue;
  } else if (uEffectMode > 2.5 && uEffectMode < 3.5) {
    // _EffectMode == 3 (_EFFECTMODE_MOSAIC): UV quantization ONLY, zero alpha dissolve!
    float mos = max(1.0, uMosaicValue);
    sampleMainUv = (floor(vMainUv * mos) + 0.5) / mos;
  }

  vec4 mainSample = sampleMultiMain(sampleMainUv);
  if (uColorMode > 0.5 && uColorMode < 1.5) {
    mainSample.rgb = clamp(applyAbyssYiqHsv(mainSample.rgb, uHsv), 0.0, 4.0);
  } else if (uColorMode >= 1.5 && uColorMode < 2.5) {
    float g = dot(mainSample.rgb, vec3(0.299, 0.587, 0.114));
    mainSample.rgb = vec3(g);
  } else if (uColorMode >= 2.5 && uColorMode < 3.5) {
    float g = dot(mainSample.rgb, vec3(0.299, 0.587, 0.114));
    mainSample.rgb = g * vec3(1.07, 0.88, 0.65);
  } else if (uColorMode >= 3.5) {
    mainSample.rgb = vec3(1.0) - mainSample.rgb;
  }

  if (uBlackKeyAlpha > 0.5 && uNoAlpha < 0.5 && uHasMaskTex < 0.5 && mainSample.a > 0.98) {
    float maxCh = max(mainSample.r, max(mainSample.g, mainSample.b));
    if (maxCh < 0.015) discard;
    mainSample.rgb /= max(maxCh, 0.001);
    mainSample.a = smoothstep(0.015, 0.08, maxCh) * maxCh;
  }

  vec3 baseRgb;
  float shineMask = 1.0;
  if (uColorMaskMode > 0.5 && uHasColorMaskTex > 0.5) {
    vec4 cm = texture2D(uColorMaskTex, vColorMaskUv);
    float wSub = smoothstep(0.0, 1.0, clamp(cm.b * vVertColor.b, 0.0, 1.0));
    float wMain = smoothstep(0.0, 1.0, clamp(1.0 - cm.b * vVertColor.b, 0.0, 1.0));
    vec3 tint = uMainTexColor.rgb * wSub + vec3(wMain);
    baseRgb = mainSample.rgb * vVertColor.rgb * tint;
    shineMask = cm.r * vVertColor.r;
  } else {
    baseRgb = mainSample.rgb * vVertColor.rgb * uMainTexColor.rgb;
  }
  float baseAlpha = mainSample.a * vVertColor.a * uMainTexColor.a;

  if (uAlphaClip > 0.5 && baseAlpha - uCutoff < 0.0) discard;

  if (uMaskMode > 0.5 && uHasMaskTex > 0.5) {
    vec4 m = texture2D(uMaskTex, vMaskUv);
    float maskFactor = (uMaskMode > 1.5) ? (1.0 - m.r) : m.r;
    // Exact Abyss/MultiEffectUnlit FRAG #7 (_MASKMODE_ON) DXBC: mul r0.x, r0.x, cb0[11].x; mul o0.w, r0.x, r0.y
    baseAlpha *= clamp(maskFactor * uMaskValue, 0.0, 1.0);
  }

  if (uEmissionMapMode > 0.5 && uHasEmissionTex > 0.5) {
    baseRgb += texture2D(uEmissionTex, vEmissionUv).rgb * uEmissionColor.rgb;
  }

  // _EffectMode == 0 (_EFFECTMODE_NONE): ignores uRuleTex & uRuleValue completely!
  // _EffectMode == 1 (_EFFECTMODE_TRANSITION, FRAG #1 & #14): exact DXBC hard dissolve (r - uRuleValue * 1.1 < 0)
  if (uEffectMode > 0.5 && uEffectMode < 1.5) {
    if (uHasRuleTex > 0.5) {
      float r = texture2D(uRuleTex, vRuleUv).r;
      if (r - uRuleValue * 1.1 < 0.0) discard;
      if (uRampMode > 0.5 && uHasRampTex > 0.5) {
        float rw = max(1e-4, smoothstep(0.0, 1.0, clamp(uRampColor.a, 0.0, 1.0)));
        float t = clamp((r - uRuleValue) / rw, 0.0, 1.0);
        if (t < 1.0) {
          baseRgb = texture2D(uRampTex, vec2(t, t)).rgb * uRampColor.rgb;
        }
      }
    } else if (uRuleValue * 1.1 > 1.0) {
      discard;
    }
  } else if (uEffectMode > 3.5 && uEffectMode < 4.5) {
    // _EffectMode == 4 (_EFFECTMODE_SHINE, FRAG #3 & #28): 5-instruction DXBC shine screen blend;
    // completely ignores uRuleValue (e.g. -0.87963 / -1.0) and NEVER modifies baseAlpha or discards!
    if (uHasRuleTex > 0.5) {
      vec3 S = texture2D(uRuleTex, vRuleUv).rgb * (uShineColor.rgb * shineMask);
      baseRgb = S + vec3(1.0) - (vec3(1.0) - baseRgb) * (vec3(1.0) - S * uShineColor.a);
    }
  }

  // _NoAlpha_ON (FRAG #56): luminance discard without runtime queue mutation
  if (uNoAlpha > 0.5 && dot(baseRgb, vec3(0.299, 0.587, 0.114)) < uNoAlphaValue) discard;

  baseRgb *= uGlobalBgColor.rgb;
  float outAlpha = (uForceOpaqueAlpha > 0.5 && uOpacity >= 0.999)
    ? 1.0
    : (baseAlpha * uGlobalBgColor.a * uOpacity);
  if (uForceOpaqueAlpha < 0.5 && outAlpha < 0.004) discard;
  gl_FragColor = vec4(baseRgb, outAlpha);
}
`;

let whiteFallbackTex: THREE.DataTexture | null = null;
export function getWhiteFallbackTexture(): THREE.DataTexture {
  if (!whiteFallbackTex) {
    whiteFallbackTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
    whiteFallbackTex.needsUpdate = true;
  }
  return whiteFallbackTex;
}

/** Pure TS evaluation of the DXBC YIQ-HSV color matrix (used in unit tests & CPU verification) */
export function evaluateAbyssYiqHsv(
  rgb: [number, number, number],
  hsv: [number, number, number]
): [number, number, number] {
  const rad = hsv[0] * 0.0174532925;
  const V = hsv[2];
  const VSU = V * hsv[1] * Math.cos(rad);
  const VSW = V * hsv[1] * Math.sin(rad);
  const [r, g, b] = rgb;
  return [
    (0.299 * V + 0.701 * VSU + 0.168 * VSW) * r +
      (0.587 * V - 0.587 * VSU + 0.33 * VSW) * g +
      (0.114 * V - 0.114 * VSU - 0.497 * VSW) * b,
    (0.299 * V - 0.299 * VSU - 0.328 * VSW) * r +
      (0.587 * V + 0.413 * VSU + 0.035 * VSW) * g +
      (0.114 * V - 0.114 * VSU + 0.292 * VSW) * b,
    (0.299 * V - 0.3 * VSU + 1.25 * VSW) * r +
      (0.587 * V - 0.588 * VSU - 1.05 * VSW) * g +
      (0.114 * V + 0.886 * VSU - 0.203 * VSW) * b,
  ];
}

/**
 * Pure TS evaluation of `Abyss/MultiEffectUnlit` DXBC vertex `ruleUv` (`(0.5, 0.5)` anchor rotation + scale)
 * and 5-mode pixel formula (`0=NONE, 1=TRANSITION, 2=DISTORTION, 3=MOSAIC, 4=SHINE` + `_NoAlpha_ON`).
 */
export function computeMultiEffectRuleUv(
  uv: [number, number],
  ruleTexST: [number, number, number, number],
  ruleAngleRad = 0
): [number, number] {
  const cx = uv[0] - 0.5;
  const cy = uv[1] - 0.5;
  const s = Math.sin(ruleAngleRad);
  const c = Math.cos(ruleAngleRad);
  const rx = c * cx - s * cy;
  const ry = s * cx + c * cy;
  return [rx * ruleTexST[0] + ruleTexST[2] + 0.5, ry * ruleTexST[1] + ruleTexST[3] + 0.5];
}

export function evaluateMultiEffectPixel(params: {
  effectMode: number;
  baseRgb: [number, number, number];
  baseAlpha: number;
  maskMode?: number;
  maskSampleR?: number;
  maskValue?: number;
  ruleSample?: [number, number, number, number];
  ruleValue?: number;
  shineColor?: [number, number, number, number];
  shineMask?: number;
  noAlpha?: boolean;
  noAlphaValue?: number;
}): { discarded: boolean; rgb: [number, number, number]; alpha: number } {
  let [rCol, gCol, bCol] = params.baseRgb;
  let alpha = params.baseAlpha;
  if ((params.maskMode ?? 0) > 0 && params.maskSampleR !== undefined) {
    const maskFactor = (params.maskMode ?? 0) > 1 ? 1.0 - params.maskSampleR : params.maskSampleR;
    const mv = params.maskValue ?? 1.0;
    alpha *= Math.max(0, Math.min(1, maskFactor * mv));
  }
  const ruleVal = params.ruleValue ?? 0;
  const rule = params.ruleSample;

  if (params.effectMode === 1) {
    if (rule) {
      if (rule[0] - ruleVal * 1.1 < 0) {
        return { discarded: true, rgb: [0, 0, 0], alpha: 0 };
      }
    } else if (ruleVal * 1.1 > 1.0) {
      return { discarded: true, rgb: [0, 0, 0], alpha: 0 };
    }
  } else if (params.effectMode === 4 && rule) {
    const sc = params.shineColor ?? [1, 1, 1, 1];
    const sm = params.shineMask ?? 1.0;
    const sx = rule[0] * sc[0] * sm;
    const sy = rule[1] * sc[1] * sm;
    const sz = rule[2] * sc[2] * sm;
    rCol = sx + 1 - (1 - rCol) * (1 - sx * sc[3]);
    gCol = sy + 1 - (1 - gCol) * (1 - sy * sc[3]);
    bCol = sz + 1 - (1 - bCol) * (1 - sz * sc[3]);
  }

  if (params.noAlpha) {
    const lum = 0.299 * rCol + 0.587 * gCol + 0.114 * bCol;
    if (lum < (params.noAlphaValue ?? 0.2)) {
      return { discarded: true, rgb: [0, 0, 0], alpha: 0 };
    }
  }
  return { discarded: false, rgb: [rCol, gCol, bCol], alpha };
}

export function createAbyssStageMaterial(
  rawDesc: DotStageMaterialDesc,
  resolveTex: (slotName?: string, slotKey?: string) => THREE.Texture | null,
  globalBgColorUniform: { value: THREE.Vector4 }
): THREE.ShaderMaterial {
  const desc = rawDesc as DotStageMaterialDescV8;
  const safeResolve = (slotName?: string, slotKey?: string): THREE.Texture | null =>
    slotName ? resolveTex(slotName, slotKey) : null;
  const white = getWhiteFallbackTexture();
  const baseCol = desc.color ?? [1, 1, 1, 1];
  const emCol = desc.emissionColor ?? [0, 0, 0, 0];
  const st = desc.mainTexST ?? [1, 1, 0, 0];
  const alphaClip = desc.alphaClip ? 1.0 : 0.0;
  const cutoff = desc.cutoff ?? 0.5;
  const isAlphaBlend =
    (desc.srcBlend === 5 && desc.dstBlend === 10) || /_AA($|_)/i.test(desc.name);
  const isAdditive = Boolean(
    desc.additive ||
      desc.dstBlend === 1 ||
      desc.dstBlend === 6 ||
      (desc.srcBlend === 5 && desc.dstBlend === 1) ||
      (desc.srcBlend === 1 && desc.dstBlend === 1)
  );
  const isExplicitBlend = Boolean(
    isAdditive || isAlphaBlend || (!desc.zWrite && !desc.alphaClip && desc.renderQueue >= 2500)
  );
  const baseDepthWrite = isAlphaBlend || isAdditive ? false : (desc.zWrite ?? !isExplicitBlend);

  const hsvArr = desc.hsv ?? [0, 1, 1];
  const hasNonIdentityHsv =
    Math.abs(hsvArr[0]) > 1e-4 || Math.abs(hsvArr[1] - 1) > 1e-4 || Math.abs(hsvArr[2] - 1) > 1e-4;
  const colorModeVal =
    desc.colorMode !== undefined ? Number(desc.colorMode) : hasNonIdentityHsv ? 1.0 : 0.0;
  const hsvVec = new THREE.Vector3(hsvArr[0], hsvArr[1], hsvArr[2]);

  if (desc.shader === 'UnlitMapRGB') {
    const t1 = safeResolve(desc.textures.tex01 || desc.textures.main, desc.textures.tex01 ? 'tex01' : 'main');
    const t2 = safeResolve(desc.textures.tex02, 'tex02');
    const t3 = safeResolve(desc.textures.tex03, 'tex03');
    const t4 = safeResolve(desc.textures.tex04, 'tex04');
    const t5 = safeResolve(desc.textures.tex05, 'tex05');
    const t6 = safeResolve(desc.textures.tex06, 'tex06');
    const m1 = safeResolve(desc.textures.mask01, 'mask01');
    const m2 = safeResolve(desc.textures.mask02, 'mask02');

    const pickST = (slot: string, fallback: [number, number, number, number]): THREE.Vector4 => {
      const s = desc.texSTs?.[slot] ?? fallback;
      return new THREE.Vector4(s[0], s[1], s[2], s[3]);
    };
    const pickCol = (slot: string): THREE.Vector4 => {
      const c = desc.texColors?.[slot] ?? [1, 1, 1, 1];
      return new THREE.Vector4(c[0], c[1], c[2], c[3]);
    };
    const slotHsvMap = desc.texHsvs ?? desc.slotHsvs;
    const pickSlotHsv = (slot: string): THREE.Vector3 => {
      const h = slotHsvMap?.[slot] ?? [0, 1, 1];
      return new THREE.Vector3(h[0], h[1], h[2]);
    };
    const hasAnySlotHsv = Boolean(
      slotHsvMap &&
        Object.values(slotHsvMap).some(
          (h) => Math.abs(h[0]) > 1e-4 || Math.abs(h[1] - 1) > 1e-4 || Math.abs(h[2] - 1) > 1e-4
        )
    );
    const blurOff =
      desc.blurToggle && (desc.blurIntensity ?? 0) > 0
        ? (desc.blurIntensity ?? 0) / Math.max(1, desc.blurScale ?? 1000)
        : 0.0;
    const unitST: [number, number, number, number] = [1, 1, 0, 0];

    const isPureOpaqueRgb =
      !isAdditive &&
      !isAlphaBlend &&
      !isExplicitBlend &&
      !m1 &&
      baseCol[3] >= 0.999 &&
      (desc.srcBlend === undefined || (desc.srcBlend === 1 && (desc.dstBlend ?? 0) === 0));
    const effBlending = isAdditive
      ? THREE.AdditiveBlending
      : isPureOpaqueRgb
        ? THREE.NoBlending
        : THREE.NormalBlending;

    // Unified single sorting queue (`transparent: true`) so Three.js never draws rq=1820/2000 opaque
    // layers ahead of rq=1802..1816 alpha-blended layers!
    const mat = new THREE.ShaderMaterial({
      vertexShader: COMMON_VERT,
      fragmentShader: MAP_RGB_FRAG,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: baseDepthWrite,
      depthTest: true,
      blending: effBlending,
      polygonOffset: !baseDepthWrite,
      polygonOffsetFactor: baseDepthWrite ? 0 : -1,
      polygonOffsetUnits: baseDepthWrite ? 0 : -1,
      uniforms: {
        uTex01: { value: t1 ?? white },
        uTex02: { value: t2 ?? white },
        uTex03: { value: t3 ?? white },
        uTex04: { value: t4 ?? white },
        uTex05: { value: t5 ?? white },
        uTex06: { value: t6 ?? white },
        uMask01: { value: m1 ?? white },
        uMask02: { value: m2 ?? white },
        uHasMask01: { value: m1 ? 1.0 : 0.0 },
        uHasMask02: { value: m2 ? 1.0 : 0.0 },
        uTex01ST: { value: pickST('tex01', st) },
        uTex02ST: { value: pickST('tex02', st) },
        uTex03ST: { value: pickST('tex03', st) },
        uTex04ST: { value: pickST('tex04', st) },
        uTex05ST: { value: pickST('tex05', st) },
        uTex06ST: { value: pickST('tex06', st) },
        uMask01ST: { value: pickST('mask01', unitST) },
        uMask02ST: { value: pickST('mask02', unitST) },
        uTex01Color: { value: pickCol('tex01') },
        uTex02Color: { value: pickCol('tex02') },
        uTex03Color: { value: pickCol('tex03') },
        uTex04Color: { value: pickCol('tex04') },
        uTex05Color: { value: pickCol('tex05') },
        uTex06Color: { value: pickCol('tex06') },
        uHasSlotHsv: { value: hasAnySlotHsv ? 1.0 : 0.0 },
        uTex01Hsv: { value: pickSlotHsv('tex01') },
        uTex02Hsv: { value: pickSlotHsv('tex02') },
        uTex03Hsv: { value: pickSlotHsv('tex03') },
        uTex04Hsv: { value: pickSlotHsv('tex04') },
        uTex05Hsv: { value: pickSlotHsv('tex05') },
        uTex06Hsv: { value: pickSlotHsv('tex06') },
        uColorMode: { value: colorModeVal > 0 ? 1.0 : 0.0 },
        uHsv: { value: hsvVec },
        uBlurOffset: { value: blurOff },
        uBaseColor: { value: new THREE.Vector4(baseCol[0], baseCol[1], baseCol[2], baseCol[3]) },
        uGlobalBgColor: globalBgColorUniform,
        uAlphaClip: { value: alphaClip },
        uCutoff: { value: cutoff },
        uOpacity: { value: 1.0 },
      },
    });
    mat.userData.isPureOpaque = isPureOpaqueRgb;
    mat.name = desc.name;
    return mat;
  }

  if (desc.shader === 'MultiEffect') {
    const mainSlotKey = desc.textures.main ? 'main' : 'tex01';
    const mainSlotName = desc.textures.main || desc.textures.tex01 || '';
    const mainT = safeResolve(mainSlotName, mainSlotKey);
    const ruleT = safeResolve(desc.textures.rule, 'rule');
    const colorMaskT = safeResolve(desc.textures.colorMask || desc.textures.tex02, 'colorMask');
    const rampT = safeResolve(desc.textures.ramp || desc.textures.tex03, 'ramp');
    const maskT = safeResolve(desc.textures.mask, 'mask');
    const emT = safeResolve(desc.textures.emission, 'emission');

    const ruleST = desc.texSTs?.rule ?? [1, 1, 0, 0];
    const colorMaskST = desc.texSTs?.colorMask ?? desc.texSTs?.tex02 ?? [1, 1, 0, 0];
    const maskST = desc.texSTs?.mask ?? [1, 1, 0, 0];
    const emST = desc.texSTs?.emission ?? st;

    const effectMode =
      desc.effectMode !== undefined ? Number(desc.effectMode) : ruleT ? 1.0 : 0.0;
    const maskMode =
      desc.maskMode !== undefined ? Number(desc.maskMode) : maskT ? 1.0 : 0.0;
    const emissionMapMode =
      desc.emissionMapMode !== undefined ? Number(desc.emissionMapMode) : emT ? 1.0 : 0.0;
    const rampMode =
      desc.rampMode !== undefined ? Number(desc.rampMode) : rampT ? 1.0 : 0.0;
    const colorMaskMode =
      desc.colorMaskMode !== undefined ? Number(desc.colorMaskMode) : 0.0;
    const noAlphaVal = desc.noAlpha ? 1.0 : 0.0;
    const noAlphaThresh = desc.noAlphaValue ?? 0.2;
    const shineCol = desc.shineColor ?? [1, 1, 1, 1];
    const rampCol = desc.rampColor ?? [1, 1, 1, 1];
    const blurOff =
      desc.blurToggle && (desc.blurIntensity ?? 0) > 0
        ? (desc.blurIntensity ?? 0) / Math.max(1, desc.blurScale ?? 1000)
        : 0.0;

    // Static filename-only check for unmasked non-opaque `*RGB` VFX sprites (`SlashRGB.webp`) — NO runtime async queue flip!
    const isRgbBlackKeyTex =
      !maskT &&
      !noAlphaVal &&
      !isAdditive &&
      (isExplicitBlend || !baseDepthWrite || desc.renderQueue >= 2500) &&
      /(?:^|[_0-9a-z-])rgb(?:$|[._0-9-])/i.test(mainSlotName);

    const hasMaskAlpha = maskMode > 0.5 && Boolean(maskT);
    const effDepthWrite = hasMaskAlpha || isRgbBlackKeyTex ? false : baseDepthWrite;
    const isPureOpaqueMulti =
      !isAdditive &&
      !isAlphaBlend &&
      !isExplicitBlend &&
      !hasMaskAlpha &&
      !isRgbBlackKeyTex &&
      baseCol[3] >= 0.999 &&
      (desc.srcBlend === undefined || (desc.srcBlend === 1 && (desc.dstBlend ?? 0) === 0));
    const effBlending = isAdditive
      ? THREE.AdditiveBlending
      : isPureOpaqueMulti
        ? THREE.NoBlending
        : THREE.NormalBlending;

    const mat = new THREE.ShaderMaterial({
      vertexShader: MULTI_EFFECT_VERT,
      fragmentShader: MULTI_EFFECT_FRAG,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: effDepthWrite,
      depthTest: true,
      blending: effBlending,
      polygonOffset: !effDepthWrite,
      polygonOffsetFactor: effDepthWrite ? 0 : -1,
      polygonOffsetUnits: effDepthWrite ? 0 : -1,
      uniforms: {
        uMainTex: { value: mainT ?? white },
        uRuleTex: { value: ruleT ?? white },
        uColorMaskTex: { value: colorMaskT ?? white },
        uRampTex: { value: rampT ?? white },
        uMaskTex: { value: maskT ?? white },
        uEmissionTex: { value: emT ?? white },
        uHasMainTex: { value: mainT ? 1.0 : 0.0 },
        uHasRuleTex: { value: ruleT ? 1.0 : 0.0 },
        uHasColorMaskTex: { value: colorMaskT ? 1.0 : 0.0 },
        uHasRampTex: { value: rampT ? 1.0 : 0.0 },
        uHasMaskTex: { value: maskT ? 1.0 : 0.0 },
        uHasEmissionTex: { value: emT ? 1.0 : 0.0 },
        uMainTexST: { value: new THREE.Vector4(st[0], st[1], st[2], st[3]) },
        uRuleTexST: { value: new THREE.Vector4(ruleST[0], ruleST[1], ruleST[2], ruleST[3]) },
        uColorMaskTexST: {
          value: new THREE.Vector4(colorMaskST[0], colorMaskST[1], colorMaskST[2], colorMaskST[3]),
        },
        uMaskTexST: { value: new THREE.Vector4(maskST[0], maskST[1], maskST[2], maskST[3]) },
        uEmissionTexST: { value: new THREE.Vector4(emST[0], emST[1], emST[2], emST[3]) },
        uMainTexColor: { value: new THREE.Vector4(baseCol[0], baseCol[1], baseCol[2], baseCol[3]) },
        uShineColor: {
          value: new THREE.Vector4(shineCol[0], shineCol[1], shineCol[2], shineCol[3]),
        },
        uRampColor: { value: new THREE.Vector4(rampCol[0], rampCol[1], rampCol[2], rampCol[3]) },
        uEmissionColor: { value: new THREE.Vector4(emCol[0], emCol[1], emCol[2], emCol[3]) },
        uGlobalBgColor: globalBgColorUniform,
        uEffectMode: { value: effectMode },
        uMaskMode: { value: maskMode },
        uMaskValue: { value: desc.maskValue ?? 1.0 },
        uEmissionMapMode: { value: emissionMapMode },
        uRampMode: { value: rampMode },
        uColorMaskMode: { value: colorMaskMode },
        uColorMode: { value: colorModeVal },
        uHsv: { value: hsvVec },
        uRuleAngle: { value: desc.ruleAngle ?? 0.0 },
        uRuleValue: { value: desc.ruleValue ?? 0.0 },
        uMosaicValue: { value: desc.mosaicValue ?? 1.0 },
        uBlurOffset: { value: blurOff },
        uNoAlpha: { value: noAlphaVal },
        uNoAlphaValue: { value: noAlphaThresh },
        uBlackKeyAlpha: { value: isRgbBlackKeyTex ? 1.0 : 0.0 },
        uAlphaClip: { value: alphaClip },
        uCutoff: { value: cutoff },
        uForceOpaqueAlpha: { value: isPureOpaqueMulti ? 1.0 : 0.0 },
        uOpacity: { value: 1.0 },
      },
    });
    mat.userData.isPureOpaque = isPureOpaqueMulti;
    mat.name = desc.name;
    return mat;
  }

  // Default: Abyss/UnlitMapRender & UnlitGradRender
  const mainSlotKey = desc.textures.main ? 'main' : 'tex01';
  const mainT = safeResolve(desc.textures.main || desc.textures.tex01, mainSlotKey);
  const maskT = safeResolve(desc.textures.mask, 'mask');
  const maskST = desc.texSTs?.mask ?? [1, 1, 0, 0];
  const hasMask = Boolean(maskT);
  const effDepthWrite = hasMask ? false : baseDepthWrite;
  const isPureOpaqueUnlit =
    !isAdditive &&
    !isAlphaBlend &&
    !isExplicitBlend &&
    !hasMask &&
    baseCol[3] >= 0.999 &&
    (desc.srcBlend === undefined || (desc.srcBlend === 1 && (desc.dstBlend ?? 0) === 0));
  const effBlending = isAdditive
    ? THREE.AdditiveBlending
    : isPureOpaqueUnlit
      ? THREE.NoBlending
      : THREE.NormalBlending;

  const mat = new THREE.ShaderMaterial({
    vertexShader: COMMON_VERT,
    fragmentShader: UNLIT_MAP_FRAG,
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: effDepthWrite,
    depthTest: true,
    blending: effBlending,
    polygonOffset: !effDepthWrite,
    polygonOffsetFactor: effDepthWrite ? 0 : -1,
    polygonOffsetUnits: effDepthWrite ? 0 : -1,
    uniforms: {
      uMainTex: { value: mainT ?? white },
      uMaskTex: { value: maskT ?? white },
      uHasMainTex: { value: mainT ? 1.0 : 0.0 },
      uHasMaskTex: { value: hasMask ? 1.0 : 0.0 },
      uMainTexST: { value: new THREE.Vector4(st[0], st[1], st[2], st[3]) },
      uMaskTexST: { value: new THREE.Vector4(maskST[0], maskST[1], maskST[2], maskST[3]) },
      uBaseColor: { value: new THREE.Vector4(baseCol[0], baseCol[1], baseCol[2], baseCol[3]) },
      uGlobalBgColor: globalBgColorUniform,
      uColorMode: { value: colorModeVal > 0 ? 1.0 : 0.0 },
      uHsv: { value: hsvVec },
      uAlphaClip: { value: alphaClip },
      uCutoff: { value: cutoff },
      uOpacity: { value: 1.0 },
    },
  });
  mat.userData.isPureOpaque = isPureOpaqueUnlit;
  mat.name = desc.name;
  return mat;
}

export interface SpineSharedMaterialUniforms {
  uTintColor: { value: THREE.Vector4 }; // additive/tint RGBA (0,0,0,1 = normal)
  uOpacity: { value: number };
  uMaterialMode: { value: number }; // 0=Normal, 1=Hologram, 2=MotionBlur
  uMaterialValue: { value: number };
  uTime: { value: number };
}

/**
 * Customizer for `@esotericsoftware/spine-threejs` `SkeletonMesh` supporting:
 * - Premultiplied Alpha (`pma: true` in `.atlas`, zero dark fringes!)
 * - `Normal (0)`, `Hologram (1)`, and `MotionBlur (2)` material modes (`dotchangematerial`)
 * - Character tinting & alpha fading (`dotcharacolor`, `objectshow`, `objecthide`)
 */
export function createSpineDotMaterialCustomizer(
  shared: SpineSharedMaterialUniforms
): SkeletonMeshMaterialParametersCustomizer {
  return (params: THREE.ShaderMaterialParameters) => {
    params.transparent = true;
    params.depthWrite = false;
    params.depthTest = true;
    params.side = THREE.DoubleSide;
    params.premultipliedAlpha = true;
    params.blending = THREE.CustomBlending;
    params.blendSrc = THREE.OneFactor;
    params.blendDst = THREE.OneMinusSrcAlphaFactor;
    params.blendSrcAlpha = THREE.OneFactor;
    params.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;

    params.uniforms = {
      ...(params.uniforms || {}),
      uTintColor: shared.uTintColor,
      uOpacity: shared.uOpacity,
      uMaterialMode: shared.uMaterialMode,
      uMaterialValue: shared.uMaterialValue,
      uTime: shared.uTime,
    };

    params.fragmentShader = `
      uniform sampler2D map;
      uniform vec4 uTintColor;
      uniform float uOpacity;
      uniform float uMaterialMode;
      uniform float uMaterialValue;
      uniform float uTime;
      varying vec2 vUv;
      varying vec4 vColor;

      void main(void) {
        vec4 tex = texture2D(map, vUv);
        if (uMaterialMode > 1.5) {
          // Mode 2: MotionBlur horizontal multi-tap ghosting
          float off = 0.012 * clamp(uMaterialValue, 0.0, 2.0);
          vec4 t1 = texture2D(map, vUv + vec2(-off, 0.0));
          vec4 t2 = texture2D(map, vUv + vec2(off, 0.0));
          tex = tex * 0.5 + (t1 + t2) * 0.25;
        }
        // Premultiplied alpha vertex color modulation
        vec4 col = tex * vColor;
        // Apply additive/override tint rgb weighted by tint intensity while preserving PMA invariant
        col.rgb = mix(col.rgb, uTintColor.rgb * col.a, clamp(1.0 - uTintColor.a, 0.0, 1.0));
        if (uMaterialMode > 0.5 && uMaterialMode < 1.5) {
          // Mode 1: Hologram cyan scanline interference
          float scan = 0.78 + 0.22 * sin(gl_FragCoord.y * 1.35 + uTime * 9.0);
          float lum = dot(col.rgb, vec3(0.299, 0.587, 0.114));
          vec3 holo = vec3(0.18, 0.88, 1.0) * (lum * 1.25 + 0.08 * col.a) * scan;
          col.rgb = mix(col.rgb, holo, clamp(uMaterialValue, 0.0, 1.0));
          col *= 0.88;
        }
        col *= clamp(uOpacity, 0.0, 1.0);
        if (col.a < 0.004) discard;
        gl_FragColor = col;
      }
    `;
  };
}

// ============================================================================
// Dual-Pass Kawase Depth-of-Field Background Blur (`dotbgblur`)
// Blurs ONLY the 3D background stage room while foreground Spine actors stay sharp!
// ============================================================================

const BLUR_QUAD_VERT = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const KAWASE_BLUR_FRAG = `
uniform sampler2D uTex;
uniform vec2 uTexelSize;
uniform float uOffset;
varying vec2 vUv;

void main() {
  vec2 d = uTexelSize * uOffset;
  vec4 sum = texture2D(uTex, vUv) * 0.20;
  sum += texture2D(uTex, vUv + vec2(-d.x, -d.y)) * 0.20;
  sum += texture2D(uTex, vUv + vec2( d.x, -d.y)) * 0.20;
  sum += texture2D(uTex, vUv + vec2(-d.x,  d.y)) * 0.20;
  sum += texture2D(uTex, vUv + vec2( d.x,  d.y)) * 0.20;
  gl_FragColor = sum;
}
`;

export class DotBgKawaseBlurPass {
  private rtA: THREE.WebGLRenderTarget;
  private rtB: THREE.WebGLRenderTarget;
  private quadScene: THREE.Scene;
  private quadCam: THREE.OrthographicCamera;
  private quadMat: THREE.ShaderMaterial;

  constructor(width = 640, height = 360) {
    const opts: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
    };
    this.rtA = new THREE.WebGLRenderTarget(Math.max(2, width), Math.max(2, height), opts);
    this.rtB = new THREE.WebGLRenderTarget(
      Math.max(2, Math.round(width * 0.5)),
      Math.max(2, Math.round(height * 0.5)),
      { ...opts, depthBuffer: false }
    );

    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.quadScene = new THREE.Scene();
    this.quadMat = new THREE.ShaderMaterial({
      vertexShader: BLUR_QUAD_VERT,
      fragmentShader: KAWASE_BLUR_FRAG,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      uniforms: {
        uTex: { value: this.rtA.texture },
        uTexelSize: { value: new THREE.Vector2(1 / Math.max(2, width), 1 / Math.max(2, height)) },
        uOffset: { value: 1.0 },
      },
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.quadMat);
    this.quadScene.add(quad);
  }

  public resize(width: number, height: number): void {
    const w = Math.max(2, Math.round(width));
    const h = Math.max(2, Math.round(height));
    this.rtA.setSize(w, h);
    this.rtB.setSize(Math.max(2, Math.round(w * 0.5)), Math.max(2, Math.round(h * 0.5)));
  }

  private savedClearColor = new THREE.Color();

  public renderBlurredBackground(
    renderer: THREE.WebGLRenderer,
    bgScene: THREE.Scene,
    camera: THREE.Camera,
    blurStrength: number
  ): void {
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.getClearColor(this.savedClearColor);
    const prevClearAlpha = renderer.getClearAlpha();

    // 1. Render background 3D room into full-res rtA (with transparent clear & depth testing)
    renderer.setRenderTarget(this.rtA);
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = true;
    renderer.clear(true, true, false);
    renderer.render(bgScene, camera);

    // 2. Downsample + Kawase pass 1 -> half-res rtB
    this.quadMat.uniforms.uTex.value = this.rtA.texture;
    this.quadMat.uniforms.uTexelSize.value.set(1 / this.rtA.width, 1 / this.rtA.height);
    this.quadMat.uniforms.uOffset.value = 0.75 + blurStrength * 1.75;
    renderer.setRenderTarget(this.rtB);
    renderer.clear(true, false, false);
    renderer.render(this.quadScene, this.quadCam);

    // 3. Upsample + Kawase pass 2 -> main screen framebuffer
    this.quadMat.uniforms.uTex.value = this.rtB.texture;
    this.quadMat.uniforms.uTexelSize.value.set(1 / this.rtB.width, 1 / this.rtB.height);
    this.quadMat.uniforms.uOffset.value = 0.75 + blurStrength * 2.25;
    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(this.savedClearColor, prevClearAlpha);
    renderer.autoClear = prevAutoClear;
    renderer.render(this.quadScene, this.quadCam);
  }

  public dispose(): void {
    this.rtA.dispose();
    this.rtB.dispose();
    this.quadMat.dispose();
  }
}
