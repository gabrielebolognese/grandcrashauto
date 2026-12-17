import * as THREE from 'three';
import { hash2 } from '../../terrain/gen/noise';

/**
 * B08 · sea ice shared between the ocean shader (Ocean.ts: one branch, compiled at warm-up), the environment (camera
 * biome weight) and the arctic live module (src/features/biome-arctic: crack mask, ice tiles, cracks, floes).
 * LEAF module (three + a pure hash): no feature / terrain-runtime imports.
 *
 *  - `uIce` x = visible ice amount 0..1 (camera biome `water.ice` weight, smoothed, × the live module being on),
 *    y = vertical lift of the ice surface (m), z = crack glow (a fresh quake's cracks glow cold-blue, fades), w = 0.
 *  - `uCrack` 256² R8 CRACK MASK (1 texel = 2 m, ABSOLUTE toroidal addressing: texel (floor(ax/2) mod N, …)):
 *    0 = solid ice, ~140 = a crack line, 255 = open water. `uCrackWin` = its valid window (LOCAL minX, minZ, size,
 *    valid), `uCrackOrg` = origin mod size (uv = (xz + org) / size, RepeatWrapping).
 *  - `uLeads` 64² RGBA seeded noise: leads (open black water, ~5 % of the ice) are contour lines of R (90 m texels) +
 *    G (31 m) opened where B (400 m texels) gates them; A = wind-polished patches. `leadAt()` is the CPU twin (same
 *    bytes, same bilinear filter) so the ice tiles match the picture.
 */

export const LEAD = {
  n: 64,
  s1: 90,
  s2: 31,
  s3: 400,
  width: 0.032,
  gateLo: 0.56,
  gateHi: 0.7,
};

/** Runtime switches (written by the arctic module and the environment). */
export const SEA_ICE = {
  /** the arctic live module runs (else no ice is drawn: there would be no physics under it) */
  live: false,
  /** smoothed camera ice weight (env) */
  weight: 0,
  /** LOCAL: intact sea ice under (x, z) right now (the ice tiles stand there). Terrain / water / buoyancy ask it. */
  solidAt: null as null | ((x: number, z: number) => boolean),
  /** the ice top (m above the body level) */
  top: 0.12,
  /** LOCAL: the ice top where the frozen sea is (even far from the ice tiles: teleport / spawn arrivals), else null. */
  groundAt: null as null | ((x: number, z: number) => number | null),
};

let leadsTex: THREE.DataTexture | null = null;
let leadsBytes: Uint8Array | null = null;
let leadsSeed = NaN;

/** The seeded leads noise texture (rebuilt when the seed changes). */
export function leadsTexture(seed: number): THREE.DataTexture {
  if (leadsTex && leadsSeed === seed) return leadsTex;
  const N = LEAD.n;
  const data = leadsBytes && leadsSeed === seed ? leadsBytes : new Uint8Array(N * N * 4);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const k = (j * N + i) * 4;
      data[k] = Math.floor(hash2(seed, i, j, 9101) * 256);
      data[k + 1] = Math.floor(hash2(seed, i, j, 9102) * 256);
      data[k + 2] = Math.floor(hash2(seed, i, j, 9103) * 256);
      data[k + 3] = Math.floor(hash2(seed, i, j, 9104) * 256);
    }
  }
  leadsBytes = data;
  leadsSeed = seed;
  if (!leadsTex) {
    leadsTex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
    leadsTex.wrapS = leadsTex.wrapT = THREE.RepeatWrapping;
    leadsTex.magFilter = THREE.LinearFilter;
    leadsTex.minFilter = THREE.LinearFilter;
    leadsTex.generateMipmaps = false;
    leadsTex.colorSpace = THREE.NoColorSpace;
    leadsTex.name = 'env.seaIce.leads';
  } else leadsTex.image.data = data;
  leadsTex.needsUpdate = true;
  return leadsTex;
}

/** Bilinear sample of channel `ch` at ABSOLUTE (ax, az) with `s` m texels (the GPU's LinearFilter + Repeat). */
function sampleLeads(ax: number, az: number, s: number, ch: number): number {
  const d = leadsBytes;
  if (!d) return 0.5;
  const N = LEAD.n;
  const px = ax / s - 0.5;
  const pz = az / s - 0.5;
  const fx0 = Math.floor(px);
  const fz0 = Math.floor(pz);
  const fx = px - fx0;
  const fz = pz - fz0;
  const i0 = ((fx0 % N) + N) % N;
  const j0 = ((fz0 % N) + N) % N;
  const i1 = (i0 + 1) % N;
  const j1 = (j0 + 1) % N;
  const a = d[(j0 * N + i0) * 4 + ch];
  const b = d[(j0 * N + i1) * 4 + ch];
  const c = d[(j1 * N + i0) * 4 + ch];
  const e = d[(j1 * N + i1) * 4 + ch];
  return ((a + (b - a) * fx) * (1 - fz) + (c + (e - c) * fx) * fz) / 255;
}

/** CPU twin of the shader's leads: 1 = open water (a lead) at ABSOLUTE (ax, az), 0 = ice. */
export function leadAt(ax: number, az: number): number {
  const gate = sampleLeads(ax, az, LEAD.s3, 2);
  if (gate <= LEAD.gateLo) return 0;
  const g = gate >= LEAD.gateHi ? 1 : (gate - LEAD.gateLo) / (LEAD.gateHi - LEAD.gateLo);
  const gs = g * g * (3 - 2 * g);
  const f = 0.7 * sampleLeads(ax, az, LEAD.s1, 0) + 0.3 * sampleLeads(ax, az, LEAD.s2, 1);
  const w = LEAD.width * gs;
  return Math.abs(f - 0.5) < w ? 1 : 0;
}

/** The 2×2 blank crack mask (the uniform's value while no arctic module owns a real one). */
export const BLANK_CRACK = blankMask();

function blankMask(): THREE.DataTexture {
  // 4×4 R8: rows of 4 bytes keep WebGL's default unpack alignment happy
  const t = new THREE.DataTexture(new Uint8Array(16), 4, 4, THREE.RedFormat, THREE.UnsignedByteType);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  t.colorSpace = THREE.NoColorSpace;
  t.needsUpdate = true;
  t.name = 'env.seaIce.blank';
  return t;
}

/** Shared uniform objects (both ocean materials hold these same objects). */
export const SEA_ICE_UNIFORMS = {
  uIce: { value: new THREE.Vector4(0, 0, 0, 0) },
  uCrack: { value: BLANK_CRACK as THREE.Texture },
  uCrackWin: { value: new THREE.Vector4(0, 0, 512, 0) },
  uCrackOrg: { value: new THREE.Vector2() },
  // far crack mask (B08: 16 m texels, ~4 km around you: a big quake's network seen from the air)
  uCrackFar: { value: BLANK_CRACK as THREE.Texture },
  uCrackFarWin: { value: new THREE.Vector4(0, 0, 4096, 0) },
  uCrackFarOrg: { value: new THREE.Vector2() },
  uLeads: { value: null as THREE.Texture | null },
  uLeadOrg: { value: new THREE.Vector4() },
  uLeadOrg2: { value: new THREE.Vector2() },
};

const pmod = (v: number, m: number) => ((v % m) + m) % m;

/** Per frame (Ocean.update): toroidal offsets from the floating origin (double precision on the CPU). */
export function updateSeaIceOrigin(ox: number, oz: number): void {
  const U = SEA_ICE_UNIFORMS;
  const N = LEAD.n;
  U.uLeadOrg.value.set(pmod(ox, N * LEAD.s1), pmod(oz, N * LEAD.s1), pmod(ox, N * LEAD.s2), pmod(oz, N * LEAD.s2));
  U.uLeadOrg2.value.set(pmod(ox, N * LEAD.s3), pmod(oz, N * LEAD.s3));
  const size = U.uCrackWin.value.z;
  U.uCrackOrg.value.set(pmod(ox, size), pmod(oz, size));
  const fsize = U.uCrackFarWin.value.z;
  U.uCrackFarOrg.value.set(pmod(ox, fsize), pmod(oz, fsize));
}

/** GLSL: ice amount + open water / crack line at a LOCAL point (fragment shader; fp = pixel footprint in metres). */
export const GLSL_SEA_ICE = /* glsl */ `
uniform vec4 uIce;
uniform sampler2D uCrack;
uniform vec4 uCrackWin;
uniform vec2 uCrackOrg;
uniform sampler2D uCrackFar;
uniform vec4 uCrackFarWin;
uniform vec2 uCrackFarOrg;
uniform sampler2D uLeads;
uniform vec4 uLeadOrg;
uniform vec2 uLeadOrg2;
// x = open water 0..1, y = crack line 0..1, z = polished patch 0..1
vec3 seaIceAt(vec2 xz, float fp) {
  const float N = ${LEAD.n.toFixed(1)};
  float gate = textureLod(uLeads, (xz + uLeadOrg2) / (N * ${LEAD.s3.toFixed(1)}), 0.0).b;
  float f = 0.7 * textureLod(uLeads, (xz + uLeadOrg.xy) / (N * ${LEAD.s1.toFixed(1)}), 0.0).r
          + 0.3 * textureLod(uLeads, (xz + uLeadOrg.zw) / (N * ${LEAD.s2.toFixed(1)}), 0.0).g;
  float polish = textureLod(uLeads, (xz + uLeadOrg.xy) / (N * ${(LEAD.s1 * 0.5).toFixed(1)}), 0.0).a;
  float lw = ${LEAD.width.toFixed(4)} * smoothstep(${LEAD.gateLo.toFixed(3)}, ${LEAD.gateHi.toFixed(3)}, gate);
  float aa = max(fp * 0.0045, 1e-4);
  float open = (1.0 - smoothstep(lw - aa, lw + aa, abs(f - 0.5))) * min(1.0, lw / aa + 0.02);
  float crack = 0.0;
  float inWin = 0.0;
  if (uCrackWin.w > 0.5) {
    vec2 cw = (xz - uCrackWin.xy) / uCrackWin.z;
    vec2 ce = min(cw, 1.0 - cw);
    inWin = smoothstep(0.0, 0.05, min(ce.x, ce.y));
    if (inWin > 0.0) {
      float m = textureLod(uCrack, (xz + uCrackOrg) / uCrackWin.z, 0.0).r;
      float o2 = smoothstep(0.78, 0.93, m);
      open = mix(open, o2, inWin);
      crack = smoothstep(0.12, 0.42, m) * (1.0 - o2) * inWin;
    }
  }
  if (uCrackFarWin.w > 0.5 && inWin < 0.999) {
    vec2 fw = (xz - uCrackFarWin.xy) / uCrackFarWin.z;
    vec2 fe = min(fw, 1.0 - fw);
    float inFar = smoothstep(0.0, 0.05, min(fe.x, fe.y)) * (1.0 - inWin);
    if (inFar > 0.0) {
      float m = textureLod(uCrackFar, (xz + uCrackFarOrg) / uCrackFarWin.z, 0.0).r;
      float o3 = smoothstep(0.78, 0.93, m) * inFar;
      open = max(open, o3);
      crack = max(crack, smoothstep(0.08, 0.4, m) * (1.0 - o3) * inFar);
    }
  }
  return vec3(open, crack, smoothstep(0.55, 0.85, polish));
}
`;
