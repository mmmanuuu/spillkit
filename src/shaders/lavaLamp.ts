import type { Shader, UniformMap } from '../types';
import { hexToRgb } from '../utils/color';

export interface LavaLampOptions {
  /** Lava / blob color. Default `#66a2ec`. */
  color?: string;
  /** Interior background. Default `#ffffff`. */
  background?: string;
  /** Fluid movement speed. Default `0.45`. */
  speed?: number;
  /**
   * How reluctant blobs are to leave the sea (0 = free rise/fall, 1 = rim only).
   * Default `0.35`.
   */
  viscosity?: number;
  /** Random scale spread around `bubbleSize` (0–1). Default `0.45`. */
  sizeVariation?: number;
  /** Base metaball radius in UV units. Default `0.11`. */
  bubbleSize?: number;
  /** Number of blobs (capped at 16). Default `7`. */
  count?: number;
  /**
   * Colored rim thickness as a fraction of half the short axis (0–1).
   * Default `0.14`.
   */
  seaLevel?: number;
}

const MAX_BLOBS = 16;

/**
 * Flat 2D lava lamp: SDF rim sea + inverse-square metaballs.
 * Sea and blobs share one potential so separation forms gooey necks.
 */
const shade = /* glsl */ `
uniform float uTime;
uniform vec2  uResolution;
uniform vec3  uColor;
uniform vec3  uBackground;
uniform float uSpeed;
uniform float uViscosity;
uniform float uSizeVariation;
uniform float uBubbleSize;
uniform float uCount;
uniform float uSeaLevel;

float hash11(float n) {
  return fract(sin(n * 127.1) * 43758.5453123);
}

// Rise → linger → fall. 0 at sea, 1 at deepest inward.
float lavaCycle(float p) {
  float rise = smoothstep(0.04, 0.42, p);
  float fall = 1.0 - smoothstep(0.55, 0.94, p);
  return min(rise, fall);
}

// UV distance from center to unit-square edge along dir.
float rayToUvEdge(vec2 dir) {
  float tx = dir.x > 0.0 ? 0.5 / max(dir.x, 1e-5) : 0.5 / max(-dir.x, 1e-5);
  float ty = dir.y > 0.0 ? 0.5 / max(dir.y, 1e-5) : 0.5 / max(-dir.y, 1e-5);
  return min(tx, ty);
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

// Inverse-square metaball kernel (shared by sea + blobs).
float meta(float d2, float radius) {
  float r2 = radius * radius;
  return r2 / (d2 + r2 * 0.08);
}

vec4 spillShade(vec2 uv) {
  float t = uTime * uSpeed;
  float visc = clamp(uViscosity, 0.0, 1.0);
  float emerge = 1.0 - visc;
  float sea = clamp(uSeaLevel, 0.02, 0.85);

  float halfMin = max(halfMinPx(), 1.0);
  float distPx = edgeDistPx(uv);
  // Normalized depth: 0 at outer edge, ~1 toward center.
  float depth = distPx / halfMin;

  vec2 centerPx = uMaskEnabled > 0.5
    ? uMaskRect.xy + uMaskRect.zw * 0.5
    : uResolution * 0.5;
  vec2 fromC = gl_FragCoord.xy - centerPx;
  float ang = atan(fromC.y, fromC.x);

  // Smooth surface-tension wobble — low-frequency sines only (no noisy spikes).
  float waveAmp = sea * mix(0.22, 0.05, visc);
  float wave =
      sin(ang * 2.0 + t * 0.65) * 0.55 +
      sin(ang * 3.0 - t * 0.4 + 1.3) * 0.30 +
      sin(ang * 1.0 + t * 0.22 + 0.7) * 0.15;
  float seaDepth = max(sea + wave * waveAmp, sea * 0.35);

  // Sea as a soft potential band (same kernel family as blobs → gooey merge).
  float dSea = max(depth - seaDepth, 0.0);
  float seaRadius = sea * 0.65;
  float field = meta(dSea * dSea, seaRadius);
  // Solid fill inside the rim — hard cut; outer contour comes from the shared field.
  field += step(depth, seaDepth) * 1.35;

  float aspect = uResolution.x / max(uResolution.y, 1.0);
  float n = clamp(floor(uCount + 0.5), 0.0, 16.0);
  // Short-axis UV inset scale so blob travel matches seaDepth units.
  float uvHalfMin = 0.5 * min(1.0, 1.0 / aspect);

  for (int i = 0; i < 16; i++) {
    float fi = float(i);
    float active = step(fi, n - 0.5);

    float seed = fi * 19.17 + 3.1;
    float baseAngle = hash11(seed) * 6.2831853;
    float drift = (hash11(seed + 1.3) - 0.5) * 0.22 * emerge;
    float angle = baseAngle + t * drift;

    float phaseSpeed = mix(0.1, 0.42, hash11(seed + 2.7)) * mix(0.2, 1.0, emerge);
    float phase = fract(hash11(seed + 4.1) + t * phaseSpeed);

    // Ease travel so blobs linger while detaching (gooey neck phase).
    float cycle = lavaCycle(phase);
    float travel = pow(cycle, mix(1.0, 1.8, visc)) * emerge;
    travel *= mix(1.0, 0.06, visc * visc);

    // Screen-space angle → UV direction (keeps motion radial, shapes circular).
    vec2 dirUv = normalize(vec2(cos(angle) / aspect, sin(angle)));
    float edgeR = rayToUvEdge(dirUv);

    // Inset from the outer edge in UV — flat band, no perspective warp.
    float maxInset = min(edgeR * 0.85, uvHalfMin * 0.95);
    float seaInset = clamp(seaDepth * uvHalfMin, 0.0, maxInset * 0.9);
    float deepInset = mix(maxInset * 0.45, maxInset * 0.72, hash11(seed + 5.9));
    float inset = mix(seaInset * 0.55, deepInset, travel);

    vec2 pos = vec2(0.5) + dirUv * (edgeR - inset);

    float sizeRand = hash11(seed + 7.2);
    float size = uBubbleSize * mix(1.0 - uSizeVariation, 1.0 + uSizeVariation, sizeRand);
    size *= mix(0.4, 1.0, emerge + 0.2);

    // Screen-isotropic distance (flat circles, no center stretch).
    vec2 q = vec2((uv.x - pos.x) * aspect, uv.y - pos.y);
    field += active * meta(dot(q, q), size);

    // Attachment tether at the sea surface — thins out as the blob pulls away.
    float tether = (1.0 - smoothstep(0.0, 0.5, travel)) * emerge;
    float attachInset = seaInset * 0.85;
    vec2 attachPos = vec2(0.5) + dirUv * (edgeR - attachInset);
    vec2 qa = vec2((uv.x - attachPos.x) * aspect, uv.y - attachPos.y);
    float tetherSize = size * mix(1.15, 0.55, travel);
    field += active * tether * meta(dot(qa, qa), tetherSize);
  }

  // Crisp iso-edge with ~1px AA (gooey shape from the field, not a soft ramp).
  float threshold = 1.15;
  float aa = max(fwidth(field), 1e-4);
  float lava = smoothstep(threshold - aa, threshold + aa, field);

  vec3 col = mix(uBackground, uColor, lava);
  return vec4(col, 1.0);
}
`;

export function lavaLamp(options: LavaLampOptions = {}): Shader {
  const count = Math.max(0, Math.min(MAX_BLOBS, Math.round(options.count ?? 7)));

  const uniforms: UniformMap = {
    uTime: 0,
    uResolution: [1, 1],
    uColor: hexToRgb(options.color ?? '#66a2ec'),
    uBackground: hexToRgb(options.background ?? '#ffffff'),
    uSpeed: options.speed ?? 0.45,
    uViscosity: options.viscosity ?? 0.35,
    uSizeVariation: options.sizeVariation ?? 0.45,
    uBubbleSize: options.bubbleSize ?? 0.11,
    uCount: count,
    uSeaLevel: options.seaLevel ?? 0.14,
  };

  return {
    shade,
    uniforms,
    update(t, u) {
      u.uTime = t;
    },
  };
}
