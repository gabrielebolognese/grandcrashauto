import { Vector4 } from 'three';
import type { WaterInfo } from '../../terrain/gen/water';

/**
 * T4-N04 · Rift: tiny hooks read by T3's ground / road / foliage patch (src/world/env/wet.ts), the ocean
 * (src/world/env/Ocean.ts) and `terrain.waterInfo` (src/terrain/Terrain.ts). Only `three` imports here (safe from
 * src/world + src/terrain).
 *
 * The gap is ANALYTIC: rift i is a frame (anchor LOCAL, unit axis), a range [s0, s1] along the axis, a centre line
 * c(s) = Σ amp·sin(freq·s + phase) (3 sines) and a width w(s, t) = Wnow · smoothstep(clock − |s| / seam) / T ·
 * taper(s), jagged per side by a hash per `cell` metres (linear between cells). Every patched ground material
 * DISCARDS its fragments inside the gap (the terrain, the city ground, roads, decks and trees vanish there), the
 * chasm mesh (rift/Chasm.ts) computes its walls from the SAME GLSL, and the physics uses the CPU twin below
 * (`riftEdges`, float32-exact hash). Uniform writes only: opening, closing and origin shifts never re-upload a byte.
 */

export const RIFT_MAX = 2;

const v4 = (): Vector4 => new Vector4();

/** Shared uniform objects (spread into every material that tests the gap). */
export const RIFT_UNIFORMS = {
  /** anchor LOCAL x, z (the unzip origin, s = 0), axis dx, dz (unit). */
  uRiftA: { value: [v4(), v4()] },
  /** s0, s1 (range along the axis), taper length (m), on (0 / 1). */
  uRiftB: { value: [v4(), v4()] },
  /** clock (s since the unzip), T (open seconds), W now (width × close factor), seam speed (m/s). */
  uRiftC: { value: [v4(), v4()] },
  /** jag cell (m), hash seed offset, lateral reach (|n| beyond it = never in the gap), wall depth (m). */
  uRiftD: { value: [v4(), v4()] },
  /** 3 sines per rift (index i·3 + k): amplitude (m), frequency (rad/m), phase, 0. */
  uRiftW: { value: [v4(), v4(), v4(), v4(), v4(), v4()] },
};

/** GLSL: `bool riftHole(vec2 localXZ)` + helpers (riftCentre / riftWidth / riftJag / riftEdges). */
export const RIFT_GLSL = /* glsl */ `
uniform vec4 uRiftA[2];
uniform vec4 uRiftB[2];
uniform vec4 uRiftC[2];
uniform vec4 uRiftD[2];
uniform vec4 uRiftW[6];
float riftHash(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}
float riftCentre(int i, float s) {
  vec4 a = uRiftW[i * 3];
  vec4 b = uRiftW[i * 3 + 1];
  vec4 c = uRiftW[i * 3 + 2];
  return a.x * sin(a.y * s + a.z) + b.x * sin(b.y * s + b.z) + c.x * sin(c.y * s + c.z);
}
float riftOpen(int i, float s) {
  vec4 C = uRiftC[i];
  float u = clamp((C.x - abs(s) / C.w) / C.y, 0.0, 1.0);
  return u * u * (3.0 - 2.0 * u);
}
float riftTaper(int i, float s) {
  vec4 B = uRiftB[i];
  return smoothstep(0.0, B.z, s - B.x) * smoothstep(0.0, B.z, B.y - s);
}
float riftJag(int i, float s, float side) {
  float f = s / uRiftD[i].x;
  float k = floor(f);
  f -= k;
  float o = uRiftD[i].y + 20000.0 + (side > 0.0 ? 7919.0 : 0.0);
  return 0.8 + 0.4 * mix(riftHash(k + o), riftHash(k + 1.0 + o), f);
}
vec2 riftEdges(int i, float s) {
  float c = riftCentre(i, s);
  float w = 0.5 * uRiftC[i].z * riftOpen(i, s) * riftTaper(i, s);
  return vec2(c - w * riftJag(i, s, -1.0), c + w * riftJag(i, s, 1.0));
}
bool riftHole(vec2 xz) {
  for (int i = 0; i < 2; i++) {
    if (uRiftB[i].w < 0.5) continue;
    vec2 d = xz - uRiftA[i].xy;
    float s = dot(d, uRiftA[i].zw);
    if (s <= uRiftB[i].x || s >= uRiftB[i].y) continue;
    float n = dot(d, vec2(-uRiftA[i].w, uRiftA[i].z));
    if (abs(n) > uRiftD[i].z) continue;
    vec2 e = riftEdges(i, s);
    if (n > e.x && n < e.y) return true;
  }
  return false;
}
`;

// ─────────────────────────── CPU twin (float32-exact hash) ───────────────────────────

const f32 = Math.fround;
const K1 = f32(0.1031);
const K2 = f32(33.33);
const fr = (x: number): number => f32(x - Math.floor(x));

export function riftHash(p: number): number {
  p = fr(f32(f32(p) * K1));
  p = f32(p * f32(p + K2));
  p = f32(p * f32(p + p));
  return fr(p);
}

/** Live numbers of one rift slot, mirrored into the uniforms (RiftSystem writes both). */
export interface RiftShapeLike {
  /** ABSOLUTE anchor. */
  ax: number;
  az: number;
  dx: number;
  dz: number;
  s0: number;
  s1: number;
  taperL: number;
  clock: number;
  T: number;
  Wnow: number;
  seam: number;
  cell: number;
  seedOff: number;
  reach: number;
  /** 3 × (amp, freq, phase). */
  wav: Float64Array;
}

export function riftCentre(r: RiftShapeLike, s: number): number {
  const w = r.wav;
  return w[0] * Math.sin(w[1] * s + w[2]) + w[3] * Math.sin(w[4] * s + w[5]) + w[6] * Math.sin(w[7] * s + w[8]);
}

const sstep = (a: number, b: number, x: number): number => {
  const t = x <= a ? 0 : x >= b ? 1 : (x - a) / (b - a);
  return t * t * (3 - 2 * t);
};

export function riftOpen(r: RiftShapeLike, s: number, clock = r.clock): number {
  const u = (clock - Math.abs(s) / r.seam) / r.T;
  const c = u <= 0 ? 0 : u >= 1 ? 1 : u;
  return c * c * (3 - 2 * c);
}

export function riftTaper(r: RiftShapeLike, s: number): number {
  return sstep(0, r.taperL, s - r.s0) * sstep(0, r.taperL, r.s1 - s);
}

export function riftJag(r: RiftShapeLike, s: number, side: number): number {
  let f = s / r.cell;
  const k = Math.floor(f);
  f -= k;
  const o = r.seedOff + 20000 + (side > 0 ? 7919 : 0);
  const a = riftHash(k + o), b = riftHash(k + 1 + o);
  return 0.8 + 0.4 * (a + (b - a) * f);
}

/** Lateral edges at s (relative to the axis; out[0] < out[1]); returns the current width (m). */
export function riftEdges(r: RiftShapeLike, s: number, out: Float64Array | number[]): number {
  const c = riftCentre(r, s);
  const w = 0.5 * r.Wnow * riftOpen(r, s) * riftTaper(r, s);
  out[0] = c - w * riftJag(r, s, -1);
  out[1] = c + w * riftJag(r, s, 1);
  return out[1] - out[0];
}

/**
 * terrain.waterInfo's last word inside a gap (T3 hook in Terrain.ts): the sea / a lake has no surface over the gap
 * except the rising fill (seaward reach of a "Pour the sea" rift), so ships fall in and the car never floats on air.
 */
export const RIFT_WATER: { fn: ((x: number, z: number, out: WaterInfo) => void) | null } = { fn: null };
