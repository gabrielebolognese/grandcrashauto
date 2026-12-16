import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { LOOK_VARIANT, ROAD_STYLE_PRESETS, VARIANT_COUNT, roadStyle } from './styles';
// T4 hook (B27-b): the B27 blackout wave / city cut (NEON_UNIFORMS, written by the neoncity feature) darkens the roads
import { NEON_UNIFORMS } from '../../terrain/neon/shader';

export { NEON_FORK, NEON_KIND_LAMP, NEON_KIND_PAVE, NEON_KIND_SOLID, NEON_KIND_TUBE, NEON_MINOR, NEON_VARIANT } from './styles';

/**
 * R02 · the neon road material (B23 / B26 / B27 roads; ASK from T4). One MeshStandardMaterial, created once at init:
 *  - black glass pavement (style `pavement[0]`, roughness 0.12, dielectric: the neon sky and the retro sun mirror in it)
 *  - lines drawn in the shader from the vertex `aNeon` (s along the route, lateral l, edge-line offset a1, kind code):
 *    inner / outer edge lines (solid), lane separators (6 m dashes every 18 m), country centre lines (3 m every 9 m),
 *    all in the vertex colour = the B23 colour district (blended across district borders)
 *  - comets: light pulses running along every line WITH the traffic of their side at `pulseSpeed` (B23: 60 m/s), a
 *    slower soft trail down each lane centre; tubes (barrier tops, parapets) carry the same pulses, lamps glow steady
 *  - blast ripples (`NeonRoadFx.blast`): a bright ring racing out through the road's light (every explosion; the B23
 *    bass drop at 300 m/s like the grid) + the beat: the lines throb on the realm's kick drum (T4's `neon.sfx`)
 * Pulses use s (arc length) and LOCAL blast centres written every frame: floating-origin safe without uOrigin.
 * Quality low: static pulses. Code = kind (0 pavement, 1 tube, 2 lamp, 3 solid) + 4 × minor road + 8 × fork zone (no
 * lines) + 16 × variant.
 *
 * R02 (all styles): the same material draws every PATTERN road look, one variant per style look (styles.ts
 * LOOK_VARIANT): 1 candy (3 m red / white diagonal stripes, banded canes, lollipop glow), 2 ice (translucent blue cells,
 * white cracks, frosted shoulders), 3 crystal (pink / cyan facets, glowing seams + lines, sparkles; arch blocks glow at
 * night and crack with a glowing fracture net before they burst: `NeonRoadFx.crack`), 4 plank (boards, gaps, grain;
 * chain-bridge decks sway in the wind in the vertex shader: aNeon.z < 0 = sway weight). One program, no new materials:
 * the second colour of each pattern is `uSAlt[variant]` (from the presets). Patterns run on s (arc length, wrapped
 * every 2 km) / lateral / world height: floating-origin safe.
 */

export const NEON_ROAD_UNIFORMS = {
  /** a0 / lane width of highways, a0 / lane width of country roads */
  uNLane: { value: new THREE.Vector4(1.7, 3.6, 0, 3.4) },
  /** pulse speed (m/s), pulse spacing (m), animate (0 / 1), intensity */
  uNParam: { value: new THREE.Vector4(60, 90, 1, 1) },
  /** beat throb (0..1, decays) */
  uNBeat: { value: 0 },
  uNGlass: { value: new THREE.Color(0x0a0a12) },
  /** blast ripples: LOCAL x, z, front radius (m), strength (0 = off) */
  uNBlast: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
  /** R02: second pattern colour per variant (linear) */
  uSAlt: { value: Array.from({ length: VARIANT_COUNT }, () => new THREE.Vector3(1, 1, 1)) },
  /** R02: sway amplitude (0 = off), unused, animate (0 / 1), matte (1 = quality low: crystal opaque matte) */
  uSParam: { value: new THREE.Vector4(1, 0, 1, 0) },
  /** R02: crystal fracture glow: LOCAL x, z, radius (m), strength (0 = off) */
  uSCrack: { value: [new THREE.Vector4(), new THREE.Vector4()] },
  /** R02: the floating-origin offset mod 4096 (exact: shifts are multiples of 128 m) for world-anchored patterns */
  uSOrig: { value: new THREE.Vector2() },
};

const VERT_PARS = /* glsl */ `
attribute vec4 aNeon;
varying vec4 vNeon;
varying vec2 vNPos;
varying float vNY;
uniform float uTime;
uniform vec3 uWind;
uniform vec4 uSParam;
`;

const VERT_MAIN = /* glsl */ `
{
  // R02 chain bridges: plank decks + chains sway in the wind (aNeon.z < 0 = sway weight; physics stays fixed)
  float nC = floor(aNeon.w + 0.5);
  if (uSParam.x > 0.0 && aNeon.z < 0.0 && nC >= 64.0 && nC < 80.0) {
    float sw = -aNeon.z * uSParam.x;
    float ph = uTime * 1.15 + aNeon.x * 0.011;
    vec2 wd = dot(uWind.xz, uWind.xz) > 0.0001 ? normalize(uWind.xz) : vec2(0.7071, 0.7071);
    transformed.xz += wd * (sin(ph) * 0.42 + sin(ph * 2.3 + 1.7) * 0.08) * sw;
    transformed.y += sin(ph * 0.9 + 0.6) * 0.14 * sw;
  }
}
vNeon = aNeon;
vec4 nWP = modelMatrix * vec4(transformed, 1.0);
vNPos = nWP.xz;
vNY = nWP.y;
`;

const FRAG_PARS = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec4 uNLane;
uniform vec4 uNParam;
uniform float uNBeat;
uniform vec3 uNGlass;
uniform vec4 uNBlast[4];
varying vec4 vNeon;
varying vec2 vNPos;
varying float vNY;
uniform vec3 uSAlt[${VARIANT_COUNT}];
uniform vec4 uSParam;
uniform vec4 uSCrack[2];
uniform vec2 uSOrig;
uniform vec4 uNeonCut;
uniform vec4 uNeonCutB;
uniform vec4 uNeonCity;
// T4 hook (B27-b): city power 0..1 (+ a spark band riding the blackout front), mirrors the B23 grid's nPw
float nRoadPower(float s) {
  float p = 1.0;
  if (uNeonCutB.w > 0.5) {
    float d = length(vNPos - uNeonCut.xy);
    float r = min(uNeonCut.w, max(0.0, uTime - uNeonCut.z) * uNeonCutB.z);
    float inside = 1.0 - smoothstep(r - 40.0, r, d);
    float h = fract(sin(floor(s / 40.0) * 12.9898 + 4.1) * 43758.5453);
    float rt = uTime - (uNeonCutB.x + h * uNeonCutB.y);
    float on = rt < 0.0 ? 0.0 : (rt < 0.7 ? step(0.45, fract(sin(h * 91.7 + floor(uTime * 22.0)) * 43758.5453)) * 1.4 : 1.0);
    p = mix(1.0, on, inside) + (1.0 - smoothstep(0.0, 30.0, abs(d - r))) * step(r, uNeonCut.w - 1.0) * 3.0;
  }
  if (uNeonCity.w > 0.0) p *= 1.0 - uNeonCity.w * (1.0 - smoothstep(uNeonCity.z, uNeonCity.z + 250.0, length(vNPos - uNeonCity.xy)));
  return p;
}

float nBand(float d, float hw, float aa) {
  return 1.0 - smoothstep(hw - aa, hw + aa, d);
}


// ----- R02: pattern road looks (variants 1..4) -----
float sHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}
// cellular noise, periodic in cells (per.x, per.y): x = F1, y = F2 - F1 (seams), z = hash of the nearest cell
// (periodic so the pattern never jumps where s wraps or where the floating origin moves the local frame)
vec3 sCell(vec2 p, vec2 per) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float d1 = 8.0;
  float d2 = 8.0;
  float h = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 ci = mod(i + g, per);
      vec2 o = vec2(sHash(ci), sHash(ci + 17.31));
      vec2 r = g + o - f;
      float d = dot(r, r);
      if (d < d1) {
        d2 = d1;
        d1 = d;
        h = sHash(ci + 41.7);
      } else if (d < d2) d2 = d;
    }
  }
  d1 = sqrt(d1);
  return vec3(d1, sqrt(d2) - d1, h);
}
// painted-line mask of a pavement (edge lines, inner edge, dashed lane separators / country centre line)
float sLines(float s, float l, float a1, float minor) {
  float al = abs(l);
  float aa = max(fwidth(l), 0.003) * 0.75;
  vec2 lane = minor > 0.5 ? uNLane.zw : uNLane.xy;
  float lw = 0.11;
  float edgeO = nBand(abs(al - a1), lw, aa);
  float inner = nBand(abs(al - lane.x), lw, aa);
  if (minor > 0.5) inner *= step(fract(s / 9.0), 0.34);
  float u = (al - lane.x) / lane.y;
  float k = floor(u + 0.5);
  float K = (a1 - lane.x) / lane.y;
  float sep = nBand(abs(u - k) * lane.y, lw * 0.8, aa) * step(0.5, k) * step(k, K - 0.5) * step(fract(s / 18.0), 0.333);
  return max(max(edgeO, inner), sep);
}
// one stripe band 0..1 of x (period 1, half red half white), antialiased
float sStripe(float x) {
  float aa = clamp(fwidth(x), 0.001, 0.25);
  return smoothstep(0.25 - aa, 0.25 + aa, abs(fract(x) - 0.5));
}
void styleSurf(vec3 col, float code, float kind, float v, out vec3 dif, out float rough, out vec3 emit) {
  float s = vNeon.x;
  float l = vNeon.y;
  float a1 = vNeon.z;
  // s wrapped every 1800 m: 0.9 m planks, 0.3 / 0.42 cells and the sparkle grid all repeat exactly there
  float sm = mod(s, 1800.0);
  // ABSOLUTE xz wrapped every 4096 m (uSOrig = origin offset mod 4096): world-anchored cells (crystal blocks, cracks)
  vec2 wq = vNPos + uSOrig;
  float minor = mod(floor(code / 4.0), 2.0);
  float fork = mod(floor(code / 8.0), 2.0);
  float anim = uSParam.z;
  float night = uNight;
  vec3 alt = v < 1.5 ? uSAlt[1] : (v < 2.5 ? uSAlt[2] : (v < 3.5 ? uSAlt[3] : uSAlt[4]));
  dif = col;
  rough = 0.5;
  emit = vec3(0.0);
  if (v < 1.5) {
    // candy: 3 m red / white diagonal stripes, a cream edge line; canes + lamps banded by height
    if (kind < 0.5) {
      float red = sStripe((s + l * 0.8) / 6.0);
      float edge = nBand(abs(abs(l) - a1), 0.12, max(fwidth(l), 0.003)) * (1.0 - fork);
      dif = mix(alt, col, red * (1.0 - edge));
      rough = 0.24;
    } else {
      float red = sStripe((vNY + s * 0.35) / 0.5);
      dif = mix(alt, col, red);
      rough = 0.28;
      if (kind > 1.5 && kind < 2.5) {
        emit = dif * (0.7 + 1.5 * night);
        dif *= 0.45;
      }
    }
  } else if (v < 2.5) {
    // ice: translucent cells over a deep blue, white cracks, frosted shoulders
    if (kind < 0.5) {
      vec3 c = sCell(vec2(sm, l) * 0.3, vec2(540.0, 1e4));
      float crack = 1.0 - smoothstep(0.0, 0.04 + fwidth(c.y), c.y);
      vec3 deep = mix(alt, col, 0.4 + 0.6 * c.z);
      float frost = smoothstep(a1 - 1.8, a1 + 0.4, abs(l));
      float m = max(crack * 0.85, frost * 0.7);
      dif = mix(deep, vec3(0.9, 0.96, 1.0), m);
      rough = mix(0.04, 0.5, max(frost, crack * 0.4));
      emit = (alt * 0.5 + col * 0.15) * night * 0.12 + vec3(0.45, 0.75, 1.0) * crack * night * 0.18;
    } else if (kind > 1.5 && kind < 2.5) {
      emit = col * (0.8 + 1.4 * night);
      dif = col * 0.3;
    } else {
      vec3 c = sCell(vec2(sm * 0.7, vNY * 0.9), vec2(1260.0, 1e4));
      dif = mix(col, alt, 0.35 * c.z) * (0.85 + 0.25 * c.z);
      rough = 0.07;
      emit = col * 0.06 * night;
    }
  } else if (v < 3.5) {
    // crystal: pink / cyan facets, glowing seams and lines, sparkles; blocks glow at night and crack before they burst
    float matte = uSParam.w;
    if (kind < 0.5) {
      vec3 c = sCell(vec2(sm, l) * 0.42, vec2(756.0, 1e4));
      float seam = 1.0 - smoothstep(0.0, 0.05 + fwidth(c.y), c.y);
      vec3 facet = mix(col, alt, c.z) * (0.7 + 0.45 * fract(c.z * 7.13));
      float lines = sLines(s, l, a1, minor) * (1.0 - fork);
      dif = mix(facet, vec3(1.0), lines * 0.8);
      rough = mix(0.06, 0.55, matte);
      vec2 gp = floor(vec2(sm, l) * 3.0);
      float spark = pow(sHash(gp + floor(uTime * 3.0 + sHash(gp) * 3.0) * 0.37), 70.0) * 4.0 * anim * (1.0 - matte);
      emit = mix(col, alt, c.z) * seam * (0.18 + 0.9 * night) + vec3(1.0, 0.94, 1.0) * lines * (0.35 + 1.2 * night) + vec3(1.0) * spark;
    } else if (kind < 1.5) {
      float run = pow(fract((s - uTime * 12.0 * anim) / 35.0), 6.0);
      dif = col * 0.5;
      rough = 0.1;
      emit = col * (0.5 + 1.1 * night) * (1.0 + 0.8 * run);
    } else if (kind < 2.5) {
      dif = col * 0.35;
      rough = 0.1;
      emit = col * (1.0 + 1.6 * night);
    } else {
      vec3 c = sCell(vec2((wq.x + wq.y) * 0.75, vNY * 0.9), vec2(3072.0, 1e4));
      float seam = 1.0 - smoothstep(0.0, 0.06 + fwidth(c.y), c.y);
      dif = mix(col, alt, c.z * 0.45) * (0.8 + 0.4 * c.z);
      rough = mix(0.05, 0.5, matte);
      emit = dif * (0.12 + 0.55 * night) + col * seam * (0.15 + 0.8 * night);
      // fracture net: blasts on crystal bridges crack them with glowing lines before they burst
      for (int k = 0; k < 2; k++) {
        vec4 q = uSCrack[k];
        if (q.w > 0.0) {
          float d = length(vNPos - q.xy);
          vec3 f = sCell(vec2(wq.x * 0.75, wq.y * 0.75 + vNY), vec2(3072.0, 3072.0));
          float fr = (1.0 - smoothstep(0.0, 0.07 + fwidth(f.y), f.y)) * (1.0 - smoothstep(q.z * 0.55, q.z, d));
          emit += vec3(1.0, 0.92, 1.0) * fr * q.w * 4.0;
        }
      }
    }
  } else {
    // plank: boards across the road (0.9 m), staggered seams, gaps, grain; chains / posts plain
    if (kind < 0.5) {
      float ps = sm / 0.9;
      float id = floor(ps);
      float f = fract(ps);
      float aa = clamp(fwidth(ps), 0.001, 0.2);
      float gap = smoothstep(0.0, 0.07 + aa, f) * (1.0 - smoothstep(0.93 - aa, 1.0, f));
      float lb = (l + sHash(vec2(id, 3.0)) * 3.5) / 3.5;
      float lf = fract(lb);
      gap *= smoothstep(0.0, 0.025, lf) * (1.0 - smoothstep(0.975, 1.0, lf));
      float h = sHash(vec2(id, floor(lb)));
      float grain = 0.92 + 0.08 * sin(l * 9.0 + h * 40.0);
      dif = mix(alt, col * (0.72 + 0.45 * h) * grain, gap);
      rough = 0.85;
    } else if (kind > 1.5 && kind < 2.5) {
      dif = col * 0.3;
      emit = col * (0.6 + 1.4 * night);
    } else {
      rough = 0.55;
    }
  }
}

vec3 neonRoadEmit(vec3 col) {
  float s = vNeon.x;
  float l = vNeon.y;
  float a1 = vNeon.z;
  float code = floor(vNeon.w + 0.5);
  float kind = mod(code, 4.0);
  float minor = mod(floor(code / 4.0), 2.0);
  float fork = mod(floor(code / 8.0), 2.0);
  float side = l >= 0.0 ? 1.0 : -1.0;
  float sp = s * side;
  float t = uTime * uNParam.x * uNParam.z;
  float spacing = max(uNParam.y, 1.0);
  vec3 hot = mix(col, vec3(1.0), 0.6);
  float night = mix(0.5, 1.0, uNight) * uNParam.w;
  float throb = 1.0 + 0.55 * uNBeat;
  float rip = 0.0;
  for (int i = 0; i < 4; i++) {
    vec4 b = uNBlast[i];
    if (b.w > 0.0) {
      float x = (length(vNPos - b.xy) - b.z) / 9.0;
      rip += b.w * exp(-x * x);
    }
  }
  if (kind > 0.5) {
    // 1 = light tube (pulses with the traffic of its side), 2 = steady lamp
    float pulse = kind < 1.5 ? pow(fract((sp - t) / spacing + 0.21), 12.0) : 0.0;
    return (col * (kind < 1.5 ? 1.5 * throb : 2.4) + hot * pulse * 4.0 + hot * rip * 2.5) * night * nRoadPower(s);
  }
  float al = abs(l);
  float aa = max(fwidth(l), 0.003) * 0.75;
  vec2 lane = minor > 0.5 ? uNLane.zw : uNLane.xy;
  float lw = 0.11;
  float edgeO = nBand(abs(al - a1), lw, aa);
  float innerB = nBand(abs(al - lane.x), lw, aa);
  float inner = minor > 0.5 ? innerB * step(fract(s / 9.0), 0.34) : innerB;
  float u = (al - lane.x) / lane.y;
  float k = floor(u + 0.5);
  float K = (a1 - lane.x) / lane.y;
  float sepB = nBand(abs(u - k) * lane.y, lw * 0.8, aa) * step(0.5, k) * step(k, K - 0.5);
  float sep = sepB * step(fract(s / 18.0), 0.333);
  float on = 1.0 - fork;
  float lines = max(max(edgeO, inner), sep) * on;
  // comets: one train per line, running with the traffic of its side (the gaps of dashed lines carry them too)
  float head = pow(fract((sp - t) / spacing + k * 0.37 + (side > 0.0 ? 0.0 : 0.5)), 14.0);
  float track = max(max(edgeO, innerB), sepB) * on;
  // soft light trails down each lane centre (slower, longer trains)
  float lc = fract(u) - 0.5;
  float inLane = step(0.0, u) * step(u, K);
  float trail = exp(-lc * lc * 18.0) * inLane * on * pow(fract((sp - t * 0.85) / (spacing * 1.9) + floor(u) * 0.61 + 0.13), 7.0);
  vec3 e = col * lines * 1.6 * throb + hot * head * track * 4.5 + col * trail * 0.45;
  e += hot * rip * (0.22 + lines * 2.5);
  return e * night * nRoadPower(s);
}
`;

export function createNeonRoadMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.12,
    metalness: 0,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
  });
  mat.name = 'highway-neon';
  const U = NEON_ROAD_UNIFORMS;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.uniforms.uNLane = U.uNLane;
    shader.uniforms.uNParam = U.uNParam;
    shader.uniforms.uNBeat = U.uNBeat;
    shader.uniforms.uNGlass = U.uNGlass;
    shader.uniforms.uNBlast = U.uNBlast;
    shader.uniforms.uSAlt = U.uSAlt;
    shader.uniforms.uSParam = U.uSParam;
    shader.uniforms.uSCrack = U.uSCrack;
    shader.uniforms.uSOrig = U.uSOrig;
    shader.uniforms.uWind = GLOBAL_UNIFORMS.uWind;
    shader.uniforms.uNeonCut = NEON_UNIFORMS.uNeonCut; // T4 hook (B27-b)
    shader.uniforms.uNeonCutB = NEON_UNIFORMS.uNeonCutB;
    shader.uniforms.uNeonCity = NEON_UNIFORMS.uNeonCity;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERT_MAIN}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
float nCodeF = floor(vNeon.w + 0.5);
float nKindF = mod(nCodeF, 4.0);
float nVarF = floor(nCodeF / 16.0);
vec3 sDif = vColor.rgb;
float sRough = 0.5;
vec3 sEmit = vec3(0.0);
if (nVarF < 0.5) {
  sDif = nKindF < 0.5 ? uNGlass : vColor.rgb * 0.08;
  sRough = nKindF < 0.5 ? 0.12 : 0.35;
} else styleSurf(vColor.rgb, nCodeF, nKindF, nVarF, sDif, sRough, sEmit);
diffuseColor.rgb = sDif;`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = sRough;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += nVarF < 0.5 ? neonRoadEmit(vColor.rgb) : sEmit;');
  };
  mat.customProgramCacheKey = () => 'gca-neon-road';
  return mat;
}

/** A tiny geometry with the neon attribute set (position, normal, colour, aNeon) for the boot warm-up. */
export function neonWarmGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, -900, 0, 0.01, -900, 0, 0, -900, 0.01]), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9).fill(1), 3));
  g.setAttribute('aNeon', new THREE.BufferAttribute(new Float32Array(12), 4));
  return g;
}

interface Ripple {
  ax: number;
  az: number;
  /** game time it started */
  t0: number;
  speed: number;
  life: number;
  k: number;
}

/**
 * Drives the neon road uniforms: lane geometry from CONFIG, the style's pulse speed / glass colour, quality (static
 * pulses on low), blast ripples (ABSOLUTE centres → LOCAL every frame) and the beat throb.
 */
export class NeonRoadFx {
  private rip: Ripple[] = [];
  private beat = 0;
  /** R02: crystal fracture glows (ABSOLUTE centre, start, life) */
  private cracks = [
    { ax: 0, az: 0, r: 0, t0: -1e9, life: 0 },
    { ax: 0, az: 0, r: 0, t0: -1e9, life: 0 },
  ];

  constructor(private ctx: GameContext) {
    ROAD_FX = this;
    for (let i = 0; i < 4; i++) this.rip.push({ ax: 0, az: 0, t0: -1e9, speed: 160, life: 0, k: 0 });
    ctx.events.on('explosion', ({ position, radius }) => {
      const o = ctx.origin.offset;
      this.blast(position.x + o.x, position.z + o.z, radius);
    });
    // T4's B23 bass drop: the roads ripple with the grid (300 m/s), the kick drum makes the lines throb
    ctx.events.on('neon.drop', ({ position, size }) => {
      const o = ctx.origin.offset;
      this.blast(position.x + o.x, position.z + o.z, Math.max(60, size), 300, 4);
    });
    // R02: world-anchored patterns follow the floating origin in the same frame
    ctx.events.on('originShift', ({ offset }) => {
      NEON_ROAD_UNIFORMS.uSOrig.value.set(((offset.x % 4096) + 4096) % 4096, ((offset.z % 4096) + 4096) % 4096);
    });
    ctx.events.on('neon.sfx', ({ kind, gain }) => {
      if (kind === 'kick') this.beat = Math.max(this.beat, Math.min(1, 0.45 + gain));
      else if (kind === 'drop') this.beat = 1;
    });
  }

  /** A ripple from an ABSOLUTE point (radius = the blast's, m). */
  blast(ax: number, az: number, radius: number, speed = 160, life = 0): void {
    const now = GLOBAL_UNIFORMS.uTime.value;
    let best = this.rip[0];
    for (const r of this.rip) if (r.t0 < best.t0) best = r;
    best.ax = ax;
    best.az = az;
    best.t0 = now;
    best.speed = speed;
    best.life = life > 0 ? life : Math.min(4, 1.6 + radius / 25);
    best.k = Math.min(1.8, 0.55 + radius / 22);
  }

  /** R02: a glowing fracture net on crystal blocks within `radius` m of an ABSOLUTE point, for `life` s (the shatter). */
  crack(ax: number, az: number, radius: number, life = 1.2): void {
    const now = GLOBAL_UNIFORMS.uTime.value;
    const c = this.cracks[0].t0 < this.cracks[1].t0 ? this.cracks[0] : this.cracks[1];
    c.ax = ax;
    c.az = az;
    c.r = radius;
    c.t0 = now;
    c.life = life;
  }

  update(realDt: number): void {
    const U = NEON_ROAD_UNIFORMS;
    const H = CONFIG.highway;
    U.uNLane.value.set(H.medianHalf + H.innerShoulder, H.laneW, 0, H.country.laneW);
    const st = roadStyle('neon');
    const low = (this.ctx.quality as { level?: string } | undefined)?.level === 'low';
    U.uNParam.value.set(st.pulseSpeed, st.pulseSpacing, low ? 0 : 1, 1);
    // R02: chain-bridge sway grows with the wind (off on low), crystal sparkles / matte, fracture glows
    const w = GLOBAL_UNIFORMS.uWind.value;
    const wind = Math.sqrt(w.x * w.x + w.z * w.z);
    U.uSParam.value.set(low ? 0 : Math.min(1.2, 0.45 + wind / 10), 0, low ? 0 : 1, low ? 1 : 0);
    {
      const now = GLOBAL_UNIFORMS.uTime.value;
      const o = this.ctx.origin.offset;
      U.uSOrig.value.set(((o.x % 4096) + 4096) % 4096, ((o.z % 4096) + 4096) % 4096);
      for (let i = 0; i < 2; i++) {
        const c = this.cracks[i], u = U.uSCrack.value[i];
        const age = now - c.t0;
        if (age < 0 || age > c.life) {
          if (u.w !== 0) u.set(0, 0, 0, 0);
          continue;
        }
        // the net spreads out from the hit, flickers, then flares just before the burst
        const k = age / c.life;
        u.set(c.ax - o.x, c.az - o.z, c.r * Math.min(1, 0.25 + k * 1.4), (0.6 + 0.4 * Math.sin(age * 40)) * (0.5 + k * 1.2));
      }
    }
    this.beat = Math.max(0, this.beat - realDt * 3.2);
    U.uNBeat.value = this.beat;
    const now = GLOBAL_UNIFORMS.uTime.value;
    const o = this.ctx.origin.offset;
    for (let i = 0; i < 4; i++) {
      const r = this.rip[i];
      const u = U.uNBlast.value[i];
      const age = now - r.t0;
      if (age < 0 || age > r.life) {
        if (u.w !== 0) u.set(0, 0, 0, 0);
        continue;
      }
      const f = 1 - age / r.life;
      u.set(r.ax - o.x, r.az - o.z, age * r.speed, r.k * f * f);
    }
  }

  clear(): void {
    for (const c of this.cracks) c.t0 = -1e9;
    for (const u of NEON_ROAD_UNIFORMS.uSCrack.value) u.set(0, 0, 0, 0);
    for (const r of this.rip) r.t0 = -1e9;
    for (const u of NEON_ROAD_UNIFORMS.uNBlast.value) u.set(0, 0, 0, 0);
    this.beat = 0;
  }
}

let ROAD_FX: NeonRoadFx | null = null;
/** R02: a glowing fracture net on the crystal blocks around an ABSOLUTE point (the bridges feature: shatter). */
export function crackRoads(ax: number, az: number, radius: number, life = 1.2): void {
  ROAD_FX?.crack(ax, az, radius, life);
}

/** The glass colour of the neon style (linear) into the uniform (once at init: styles are static). */
export function initNeonRoadUniforms(): void {
  NEON_ROAD_UNIFORMS.uNGlass.value.set(roadStyle('neon').pavement[0]);
  // R02: the second pattern colour of every variant (the preset that owns that look)
  const c = new THREE.Color();
  for (const st of Object.values(ROAD_STYLE_PRESETS)) {
    const v = LOOK_VARIANT[st.look];
    if (v === undefined || v < 0) continue;
    c.set(st.accent);
    NEON_ROAD_UNIFORMS.uSAlt.value[v].set(c.r, c.g, c.b);
  }
}
