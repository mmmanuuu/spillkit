import type { Shader, UniformMap } from '../types';
import { hexToRgb } from '../utils/color';

export interface OceanOptions {
  /** Liquid color. Default `#3d9ad9`. */
  color?: string;
  /** Interior background. Default `#ffffff`. */
  background?: string;
  /** Wave travel speed. Default `0.5`. */
  speed?: number;
  /**
   * How thick / syrupy the liquid feels (0 = watery ripples, 1 = heavy swells).
   * Default `0.4`.
   */
  viscosity?: number;
  /** Number of waves around the inner edge (capped at 16). Default `5`. */
  waves?: number;
  /**
   * Colored rim thickness as a fraction of half the short axis (0–1).
   * Default `0.18`.
   */
  seaLevel?: number;
  /** Wave height relative to `seaLevel`. Default `0.65`. */
  amplitude?: number;
}

const MAX_WAVES = 16;

/**
 * Gooey liquid rim: a wavy free surface travels around the inner edge.
 * Shared inverse-square potential keeps crests round and merging.
 */
const shade = /* glsl */ `
uniform float uTime;
uniform vec2  uResolution;
uniform vec3  uColor;
uniform vec3  uBackground;
uniform float uSpeed;
uniform float uViscosity;
uniform float uWaves;
uniform float uSeaLevel;
uniform float uAmplitude;

float hash11(float n) {
  return fract(sin(n * 127.1) * 43758.5453123);
}

float angDist(float a, float b) {
  return atan(sin(a - b), cos(a - b));
}

float edgeDistPx(vec2 uv) {
  if (uMaskEnabled > 0.5) {
    return max(-spillMaskSD(gl_FragCoord.xy), 0.0);
  }
  float dUv = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  return dUv * min(uResolution.x, uResolution.y);
}

float halfMinPx() {
  if (uMaskEnabled > 0.5) {
    return min(uMaskRect.z, uMaskRect.w) * 0.5;
  }
  return min(uResolution.x, uResolution.y) * 0.5;
}

float meta(float d2, float radius) {
  float r2 = radius * radius;
  return r2 / (d2 + r2 * 0.08);
}

vec4 spillShade(vec2 uv) {
  float visc = clamp(uViscosity, 0.0, 1.0);
  float sea = clamp(uSeaLevel, 0.02, 0.85);
  float n = clamp(floor(uWaves + 0.5), 1.0, 16.0);
  float t = uTime * uSpeed;

  float halfMin = max(halfMinPx(), 1.0);
  float distPx = edgeDistPx(uv);
  float depth = distPx / halfMin;

  vec2 centerPx = uMaskEnabled > 0.5
    ? uMaskRect.xy + uMaskRect.zw * 0.5
    : uResolution * 0.5;
  vec2 fromC = gl_FragCoord.xy - centerPx;
  // Aspect-correct so each side of a rect gets a fair share of waves.
  vec2 hs = uMaskEnabled > 0.5 ? uMaskRect.zw * 0.5 : uResolution * 0.5;
  vec2 pn = fromC / max(hs, vec2(1.0));
  float ang = atan(pn.y, pn.x);

  // Viscosity rounds and merges; amplitude stays mostly independent.
  float amp = clamp(uAmplitude, 0.0, 1.5) * mix(1.0, 0.78, visc);
  float harm = mix(0.48, 0.12, visc);
  float t1 = t;
  float t2 = t * mix(1.4, 0.5, visc);
  float t3 = t * mix(0.58, 0.18, visc);

  float sub = max(floor(n * 0.5 + 0.5), 1.0);
  float wave =
      sin(ang * n + t1) * 0.70 +
      sin(ang * n * 2.0 - t2 + 1.17) * harm +
      sin(ang * sub + t3 + 2.31) * mix(0.22, 0.14, visc);

  // Higher harmonic only — still a multiple of the wave count.
  float chatter = mix(0.18, 0.03, visc);
  wave += sin(ang * n * 3.0 - t2 * 1.1 + 0.4) * chatter;

  // Soften peaks when viscous — goo does not spike.
  float wave01 = clamp(wave * 0.5 + 0.5, 0.0, 1.0);
  wave01 = pow(wave01, mix(0.78, 1.55, visc));
  float disp = (wave01 - 0.5) * 2.0 * amp;

  float seaDepth = max(sea + disp * sea, sea * 0.22);

  // Sea as a soft potential band so the inner contour stays gooey.
  float dSea = max(depth - seaDepth, 0.0);
  float seaRadius = sea * mix(0.28, 0.62, visc);
  float field = meta(dSea * dSea, seaRadius);
  field += step(depth, seaDepth) * 1.35;

  // Crest blobs ride the free surface and merge with the sea.
  float spacing = 6.28318530718 / n;
  float crestDepth = seaDepth * mix(0.62, 0.84, visc);
  float crestRad = mix(0.20, 0.36, visc);

  for (int i = 0; i < 16; i++) {
    float fi = float(i);
    float active = step(fi, n - 0.5);

    float jitter = (hash11(fi * 13.7 + 2.4) - 0.5) * mix(0.18, 0.04, visc);
    float crestAng = (1.5707963 + 6.28318530718 * fi - t1) / n + jitter * spacing;

    float da = angDist(ang, crestAng) / spacing;
    float dd = (depth - crestDepth) / max(sea, 0.04);
    vec2 q = vec2(da, dd * mix(0.55, 0.28, visc));
    field += active * meta(dot(q, q), crestRad);
  }

  float threshold = 1.15;
  float aa = max(fwidth(field), 1e-4);
  float liquid = smoothstep(threshold - aa, threshold + aa, field);

  // 0 at the outer wall, 1 at the free surface.
  float u = clamp(depth / max(seaDepth, 1e-4), 0.0, 1.0);

  float dw =
      n * cos(ang * n + t1) * 0.70 +
      n * 2.0 * cos(ang * n * 2.0 - t2 + 1.17) * harm +
      sub * cos(ang * sub + t3 + 2.31) * mix(0.22, 0.14, visc);
  float slope = dw * amp * 0.18;

  // Pool surface: height rises toward the inner lip, modulated by wave crests.
  float lip = smoothstep(0.0, 0.82, u) * (1.0 - 0.25 * smoothstep(0.82, 1.0, u));
  float height = lip * mix(0.55, 0.9, wave01);

  float nx = min(uResolution.x, uResolution.y) * 0.02;
  vec2 g = vec2(dFdx(height), dFdy(height));
  vec3 N = normalize(vec3(-g * nx - vec2(slope, 0.0) * 0.4, 1.0));
  vec3 L = normalize(vec3(0.3, 0.6, 0.75));
  vec3 Hvec = normalize(L + vec3(0.0, 0.0, 1.0));
  float ndl = 0.62 + 0.38 * max(dot(N, L), 0.0);
  float spec = pow(max(dot(N, Hvec), 0.0), mix(48.0, 18.0, visc));
  spec *= mix(0.85, 0.35, visc) * smoothstep(0.35, 1.0, u);
  float fres = pow(1.0 - max(N.z, 0.0), 2.0);

  vec3 trough = uColor * 0.55;
  vec3 crestCol = mix(uColor, vec3(1.0), 0.2);
  vec3 body = mix(trough, crestCol, wave01);
  body *= ndl;
  body = mix(body * 0.78, body, u);

  float caustic = 0.5 + 0.5 * sin(ang * n * 1.35 + t1 * 1.15 + depth * 9.0);
  body += uColor * caustic * mix(0.14, 0.04, visc) * u;

  float meniscus =
    smoothstep(threshold + 0.5, threshold, field) *
    smoothstep(threshold - 0.8, threshold, field);

  vec3 lit = body + uColor * fres * 0.22 + vec3(1.0) * spec;
  lit = mix(lit, mix(uColor, vec3(1.0), 0.55), smoothstep(0.7, 1.0, u) * 0.28);
  lit = mix(lit, mix(uColor, vec3(1.0), 0.72), meniscus * 0.65);

  vec3 col = mix(uBackground, lit, liquid);
  return vec4(col, 1.0);
}
`;

export function ocean(options: OceanOptions = {}): Shader {
  const waves = Math.max(1, Math.min(MAX_WAVES, Math.round(options.waves ?? 5)));

  const uniforms: UniformMap = {
    uTime: 0,
    uResolution: [1, 1],
    uColor: hexToRgb(options.color ?? '#3d9ad9'),
    uBackground: hexToRgb(options.background ?? '#ffffff'),
    uSpeed: options.speed ?? 0.5,
    uViscosity: options.viscosity ?? 0.4,
    uWaves: waves,
    uSeaLevel: options.seaLevel ?? 0.18,
    uAmplitude: options.amplitude ?? 0.65,
  };

  return {
    shade,
    uniforms,
    update(t, u) {
      u.uTime = t;
    },
  };
}
