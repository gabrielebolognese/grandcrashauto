import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { roadStyle } from './styles';
// T4 hook (B27-b): the B27 blackout wave / city cut (NEON_UNIFORMS, written by the neoncity feature) darkens the roads
import { NEON_UNIFORMS } from '../../terrain/neon/shader';

export { NEON_FORK, NEON_KIND_LAMP, NEON_KIND_PAVE, NEON_KIND_TUBE, NEON_MINOR } from './styles';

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
 * Quality low: static pulses. Code = kind (0 pavement, 1 tube, 2 lamp) + 4 × minor road + 8 × fork zone (no lines).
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
};

const VERT_PARS = /* glsl */ `
attribute vec4 aNeon;
varying vec4 vNeon;
varying vec2 vNPos;
`;

const VERT_MAIN = /* glsl */ `
vNeon = aNeon;
vNPos = (modelMatrix * vec4(transformed, 1.0)).xz;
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

vec3 neonRoadEmit(vec3 col) {
  float s = vNeon.x;
  float l = vNeon.y;
  float a1 = vNeon.z;
  float code = floor(vNeon.w + 0.5);
  float kind = mod(code, 4.0);
  float minor = mod(floor(code / 4.0), 2.0);
  float fork = floor(code / 8.0);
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
    shader.uniforms.uNeonCut = NEON_UNIFORMS.uNeonCut; // T4 hook (B27-b)
    shader.uniforms.uNeonCutB = NEON_UNIFORMS.uNeonCutB;
    shader.uniforms.uNeonCity = NEON_UNIFORMS.uNeonCity;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERT_MAIN}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <color_fragment>', '#include <color_fragment>\nfloat nKindF = mod(floor(vNeon.w + 0.5), 4.0);\ndiffuseColor.rgb = nKindF < 0.5 ? uNGlass : vColor.rgb * 0.08;')
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = nKindF < 0.5 ? 0.12 : 0.35;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += neonRoadEmit(vColor.rgb);');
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

  constructor(private ctx: GameContext) {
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

  update(realDt: number): void {
    const U = NEON_ROAD_UNIFORMS;
    const H = CONFIG.highway;
    U.uNLane.value.set(H.medianHalf + H.innerShoulder, H.laneW, 0, H.country.laneW);
    const st = roadStyle('neon');
    const low = (this.ctx.quality as { level?: string } | undefined)?.level === 'low';
    U.uNParam.value.set(st.pulseSpeed, st.pulseSpacing, low ? 0 : 1, 1);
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
    for (const r of this.rip) r.t0 = -1e9;
    for (const u of NEON_ROAD_UNIFORMS.uNBlast.value) u.set(0, 0, 0, 0);
    this.beat = 0;
  }
}

/** The glass colour of the neon style (linear) into the uniform (once at init: styles are static). */
export function initNeonRoadUniforms(): void {
  NEON_ROAD_UNIFORMS.uNGlass.value.set(roadStyle('neon').pavement[0]);
}
