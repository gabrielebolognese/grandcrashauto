/**
 * C05 birds · the flight math, written TWICE on purpose: GLSL (BIRD_GLSL, the vertex shader moves every bird) and
 * TypeScript (birdPos, the CPU mirror the knock / strike / hit tests use to know where a bird IS when the shockwave,
 * a plane or a car reaches it). Both must stay operation-for-operation identical, or a knocked bird starts its fall
 * from a point a few metres off where it was drawn. Pure module: no THREE, no ctx.
 *
 * A bird's position = f(time, flock params, slot hash): starling murmurations (a time-warped ball that folds and
 * twists), circling gulls / pigeons, goose V formations; ground flocks (pigeons, beach gulls) blend between a pecking
 * spot and the air pattern (flushT / landT); up to 3 scatter bursts push birds away from a threat and let them
 * re-form. Knocked birds leave this function: they fly a ballistic arc with drag stored per instance (ABSOLUTE x/z).
 */

export const MAXF = 8;
export const KIND_STARLING = 0;
export const KIND_GULL = 1;
export const KIND_GOOSE = 2;
export const KIND_PIGEON = 3;
/** Seconds between the two samples of the shader's finite-difference heading. */
export const HEAD_DT = 0.06;
/** Gravity of falling birds (m/s²). */
export const BIRD_G = 9.81;

/** What the uniforms of one flock hold (CPU copy, LOCAL coordinates). */
export interface FlockParams {
  cx: number;
  cy: number;
  cz: number;
  R: number;
  kind: number;
  seed: number; // integer 0..65535 (hash salt)
  start: number; // first instance slot
  size: number; // wingspan (m)
  vx: number;
  vy: number;
  vz: number;
  heading: number; // geese: formation yaw
  /** Scatter bursts: origin LOCAL x/y/z, start time, strength (0 = slot unused). */
  sx: Float64Array;
  sy: Float64Array;
  sz: Float64Array;
  st: Float64Array;
  sk: Float64Array;
  groundY: number;
  flushT: number; // ground flocks: take-off time (far future = grounded, far past = airborne)
  landT: number; // landing start (< flushT = none)
  phase: number; // seed phase (radians)
}

export function newFlockParams(): FlockParams {
  return {
    cx: 0, cy: 0, cz: 0, R: 40, kind: 0, seed: 1, start: 0, size: 0.4, vx: 0, vy: 0, vz: 0, heading: 0,
    sx: new Float64Array(3), sy: new Float64Array(3), sz: new Float64Array(3), st: new Float64Array(3), sk: new Float64Array(3),
    groundY: 0, flushT: -1e6, landT: -2e6, phase: 0,
  };
}

// ───────────────────────────── TypeScript mirror ─────────────────────────────
const TAU = 6.2831853;

export function bHash(x: number): number {
  x = x >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b);
  x ^= x >>> 16;
  return x >>> 0;
}

/** 24-bit exact random in [0, 1) (identical in GLSL). */
export function bRnd(id: number, k: number): number {
  return (bHash((Math.imul(id, 0x9e3779b9) + Math.imul(k, 0x85ebca6b)) >>> 0) >>> 8) / 16777216;
}

/** The per-bird hash id (slot + flock seed). */
export const birdId = (slot: number, seed: number): number => (slot ^ (seed << 12)) >>> 0;

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Shared per-call randoms (no allocation). */
const R6 = new Float64Array(7);
function rands(id: number): Float64Array {
  for (let k = 0; k < 7; k++) R6[k] = bRnd(id, k);
  return R6;
}

interface V3 {
  x: number;
  y: number;
  z: number;
}

function murmur(o: V3, ux: number, uy: number, uz: number, t: number, s: number): void {
  let x = ux, y = uy, z = uz;
  x += 0.42 * Math.sin(1.9 * y + 0.23 * t + s);
  y += 0.3 * Math.sin(2.3 * z + 0.19 * t + 2.0 * s);
  z += 0.42 * Math.sin(1.7 * x + 0.29 * t + 3.0 * s);
  x += 0.2 * Math.sin(3.7 * z + 0.41 * t + 4.0 * s);
  z += 0.2 * Math.sin(3.1 * y + 0.37 * t + 5.0 * s);
  const a = 0.21 * t + s + 1.2 * y;
  const c = Math.cos(a), n = Math.sin(a);
  const rx = c * x - n * z, rz = n * x + c * z;
  o.x = rx * (1.35 + 0.35 * Math.sin(0.11 * t + s));
  o.y = y * (0.42 + 0.2 * Math.sin(0.13 * t + 2.0 * s));
  o.z = rz * (0.9 + 0.3 * Math.sin(0.087 * t + 3.0 * s));
}

const _m = { x: 0, y: 0, z: 0 };

/** Air pattern position (no ground blend, no scatter). */
function airPos(o: V3, f: FlockParams, li: number, t: number, r: Float64Array): void {
  const kind = f.kind;
  if (kind < 0.5) {
    const a = r[0] * TAU, z = r[1] * 2.0 - 1.0, q = Math.sqrt(Math.max(0, 1 - z * z)), rr = Math.pow(r[2], 0.33333);
    murmur(_m, q * Math.cos(a) * rr, z * rr, q * Math.sin(a) * rr, t, f.phase);
    o.x = f.cx + f.R * _m.x + 0.8 * Math.sin(2.1 * t + r[3] * TAU);
    o.y = f.cy + f.R * _m.y + 0.48 * Math.sin(1.7 * t + r[4] * TAU);
    o.z = f.cz + f.R * _m.z + 0.8 * Math.cos(2.3 * t + r[5] * TAU);
  } else if (kind < 1.5 || kind > 2.5) {
    const big = kind < 1.5 ? 1.0 : 0.0;
    const rad = f.R * (0.35 + 0.65 * r[0]) + (1.0 - big) * 6.0;
    const dir = r[1] < 0.8 ? 1.0 : -1.0;
    const w = (dir * (9.0 + (7.0 - 9.0) * big + 3.0 * r[2])) / rad;
    const th = r[3] * TAU + w * t;
    const cx = f.cx + 0.3 * f.R * Math.sin(0.05 * t + r[4] * TAU);
    const cz = f.cz + 0.3 * f.R * Math.cos(0.043 * t + r[5] * TAU);
    o.x = cx + rad * Math.cos(th);
    o.y = f.cy + (r[4] - 0.5) * (0.3 + 0.3 * big) * f.R + (1.5 + 2.5 * big) * Math.sin(0.37 * t + r[0] * TAU);
    o.z = cz + rad * Math.sin(th);
  } else {
    const v = Math.floor(li / 25.0);
    const k = li - v * 25.0;
    const rank = Math.floor((k + 1.0) * 0.5);
    const side = k - 2.0 * Math.floor(k / 2.0) > 0.5 ? 1.0 : -1.0;
    const sh = Math.sin(f.heading), ch = Math.cos(f.heading);
    const back = rank * 2.9 + v * 34.0;
    const vs = v - 2.0 * Math.floor(v / 2.0) > 0.5 ? 1.0 : -1.0;
    const lat = side * rank * 2.3 + vs * v * 16.0 + 0.4 * Math.sin(0.8 * t + r[0] * TAU);
    o.x = f.cx - sh * back - ch * lat;
    o.y = f.cy + 0.35 * Math.sin(0.6 * t + r[1] * TAU) + v * 3.0;
    o.z = f.cz - ch * back + sh * lat;
  }
}

/** 0 = on the ground, 1 = flying (ground flocks blend; air flocks have flushT far in the past → 1). */
export function airness(f: FlockParams, t: number, r4: number, r5: number): number {
  const a = smooth(0.0, 1.3, t - f.flushT - r4 * 0.4);
  const b = f.landT > f.flushT ? smooth(0.0, 3.5, t - f.landT - r5 * 2.5) : 0.0;
  return a * (1.0 - b);
}

const _a = { x: 0, y: 0, z: 0 };

/**
 * Where bird `slot` of flock f is at time t (LOCAL), before any knock: the CPU twin of bPos() in BIRD_GLSL.
 * Returns the airness (0 ground .. 1 air).
 */
export function birdPos(o: V3, slot: number, f: FlockParams, t: number): number {
  const r = rands(birdId(slot, f.seed));
  const li = slot - f.start;
  airPos(_a, f, li, t, r);
  const air = airness(f, t, r[4], r[5]);
  let x = _a.x, y = _a.y, z = _a.z;
  if (air < 1.0) {
    const rr = f.R * Math.sqrt(r[0]), a = r[1] * TAU;
    const gx = f.cx + rr * Math.cos(a) + 0.7 * Math.sin(0.21 * t + r[2] * TAU);
    const gz = f.cz + rr * Math.sin(a) + 0.7 * Math.cos(0.19 * t + r[3] * TAU);
    x = gx + (x - gx) * air;
    y = f.groundY + (y - f.groundY) * air;
    z = gz + (z - gz) * air;
  }
  // scatter bursts
  let dx = 0, dy = 0, dz = 0;
  for (let k = 0; k < 3; k++) {
    const kk = f.sk[k];
    const tau = t - f.st[k];
    if (kk <= 0.0 || tau <= 0.0 || tau > 7.0) continue;
    const ex = x - f.sx[k], ey = y - f.sy[k], ez = z - f.sz[k];
    const L = Math.sqrt(ex * ex + ey * ey + ez * ez) + 0.001;
    const g = (kk * 18.0 * (tau / 0.8) * Math.exp(1.0 - tau / 0.8)) / (1.0 + L / 45.0);
    dx += (ex / L) * g;
    dy += (ey / L) * g + g * 0.35;
    dz += (ez / L) * g;
  }
  o.x = x + dx;
  o.y = y + dy;
  o.z = z + dz;
  return air;
}

/** Height of a knocked bird τ s after the knock (linear drag k, the shader's formula). */
export function fallY(y0: number, vy: number, k: number, tau: number): number {
  const e = Math.exp(-k * tau);
  return y0 + (vy * (1 - e)) / k + (BIRD_G / (k * k)) * (1 - e) - (BIRD_G / k) * tau;
}

/** Horizontal travel factor (1 − e^(−kτ)) / k. */
export const fallXZ = (k: number, tau: number): number => (1 - Math.exp(-k * tau)) / k;

/** Seconds until a knocked bird reaches height gy (bisection; 0.05 when it starts below). */
export function landTime(y0: number, vy: number, k: number, gy: number): number {
  // search the DESCENDING crossing: from the apex (a bird knocked off the ground first flies up)
  let lo = vy > 0 ? Math.log(1 + (vy * k) / BIRD_G) / k : 0;
  if (fallY(y0, vy, k, lo) <= gy + 0.05) return Math.max(0.05, lo);
  let hi = Math.max(lo + 1, 40);
  if (fallY(y0, vy, k, hi) > gy) return hi;
  for (let i = 0; i < 22; i++) {
    const m = (lo + hi) * 0.5;
    if (fallY(y0, vy, k, m) > gy) lo = m;
    else hi = m;
  }
  return Math.max(0.05, (lo + hi) * 0.5);
}

// ───────────────────────────── GLSL (vertex shader) ─────────────────────────────
/** Declarations + functions, injected before main() of the birds' MeshLambertMaterial. */
export const BIRD_GLSL_HEAD = /* glsl */ `
uniform float uBirdT;
uniform float uPixK;
uniform float uLie;
uniform vec3 uOrigin;
uniform vec4 uFA[${MAXF}];
uniform vec4 uFB[${MAXF}];
uniform vec4 uFC[${MAXF}];
uniform vec4 uFD[${MAXF}];
uniform vec4 uFE[${MAXF}];
uniform vec4 uFF[${MAXF}];
uniform vec4 uFG[${MAXF}];
uniform vec4 uFH[${MAXF}];
uniform vec3 uPal[20];
uniform vec3 uStoneCol;
attribute vec4 aSlot;
attribute vec4 aKnockA;
attribute vec4 aKnockB;
attribute float aRegion;
varying vec3 vBirdCol;

uint bHash(uint x) {
  x ^= x >> 16u;
  x *= 0x7feb352du;
  x ^= x >> 15u;
  x *= 0x846ca68bu;
  x ^= x >> 16u;
  return x;
}
float bRnd(uint id, uint k) {
  return float(bHash(id * 0x9e3779b9u + k * 0x85ebca6bu) >> 8u) * (1.0 / 16777216.0);
}
vec3 bMurmur(vec3 u, float t, float s) {
  float x = u.x, y = u.y, z = u.z;
  x += 0.42 * sin(1.9 * y + 0.23 * t + s);
  y += 0.3 * sin(2.3 * z + 0.19 * t + 2.0 * s);
  z += 0.42 * sin(1.7 * x + 0.29 * t + 3.0 * s);
  x += 0.2 * sin(3.7 * z + 0.41 * t + 4.0 * s);
  z += 0.2 * sin(3.1 * y + 0.37 * t + 5.0 * s);
  float a = 0.21 * t + s + 1.2 * y;
  float c = cos(a), n = sin(a);
  float rx = c * x - n * z, rz = n * x + c * z;
  return vec3(rx * (1.35 + 0.35 * sin(0.11 * t + s)), y * (0.42 + 0.2 * sin(0.13 * t + 2.0 * s)), rz * (0.9 + 0.3 * sin(0.087 * t + 3.0 * s)));
}
vec3 bAir(int fi, float li, float t, float r0, float r1, float r2, float r3, float r4, float r5) {
  vec4 A = uFA[fi];
  float kind = uFB[fi].x;
  float R = A.w;
  if (kind < 0.5) {
    float a = r0 * 6.2831853, z = r1 * 2.0 - 1.0, q = sqrt(max(0.0, 1.0 - z * z)), rr = pow(r2, 0.33333);
    vec3 m = bMurmur(vec3(q * cos(a) * rr, z * rr, q * sin(a) * rr), t, uFH[fi].z);
    return vec3(A.x + R * m.x + 0.8 * sin(2.1 * t + r3 * 6.2831853), A.y + R * m.y + 0.48 * sin(1.7 * t + r4 * 6.2831853), A.z + R * m.z + 0.8 * cos(2.3 * t + r5 * 6.2831853));
  } else if (kind < 1.5 || kind > 2.5) {
    float big = kind < 1.5 ? 1.0 : 0.0;
    float rad = R * (0.35 + 0.65 * r0) + (1.0 - big) * 6.0;
    float dir = r1 < 0.8 ? 1.0 : -1.0;
    float w = (dir * (9.0 + (7.0 - 9.0) * big + 3.0 * r2)) / rad;
    float th = r3 * 6.2831853 + w * t;
    float cx = A.x + 0.3 * R * sin(0.05 * t + r4 * 6.2831853);
    float cz = A.z + 0.3 * R * cos(0.043 * t + r5 * 6.2831853);
    return vec3(cx + rad * cos(th), A.y + (r4 - 0.5) * (0.3 + 0.3 * big) * R + (1.5 + 2.5 * big) * sin(0.37 * t + r0 * 6.2831853), cz + rad * sin(th));
  }
  float v = floor(li / 25.0);
  float k = li - v * 25.0;
  float rank = floor((k + 1.0) * 0.5);
  float side = k - 2.0 * floor(k / 2.0) > 0.5 ? 1.0 : -1.0;
  float hd = uFC[fi].w;
  float sh = sin(hd), ch = cos(hd);
  float back = rank * 2.9 + v * 34.0;
  float vs = v - 2.0 * floor(v / 2.0) > 0.5 ? 1.0 : -1.0;
  float lat = side * rank * 2.3 + vs * v * 16.0 + 0.4 * sin(0.8 * t + r0 * 6.2831853);
  return vec3(A.x - sh * back - ch * lat, A.y + 0.35 * sin(0.6 * t + r1 * 6.2831853) + v * 3.0, A.z - ch * back + sh * lat);
}
float bAirness(int fi, float t, float r4, float r5) {
  vec4 H = uFH[fi];
  float a = smoothstep(0.0, 1.3, t - H.x - r4 * 0.4);
  float b = H.y > H.x ? smoothstep(0.0, 3.5, t - H.y - r5 * 2.5) : 0.0;
  return a * (1.0 - b);
}
vec3 bScatter(vec3 p, vec4 S, float kk, float t) {
  float tau = t - S.w;
  if (kk <= 0.0 || tau <= 0.0 || tau > 7.0) return vec3(0.0);
  vec3 e = p - S.xyz;
  float L = length(e) + 0.001;
  float g = (kk * 18.0 * (tau / 0.8) * exp(1.0 - tau / 0.8)) / (1.0 + L / 45.0);
  return (e / L) * g + vec3(0.0, g * 0.35, 0.0);
}
vec3 bPos(int fi, float li, float t, float r0, float r1, float r2, float r3, float r4, float r5, out float air) {
  vec3 p = bAir(fi, li, t, r0, r1, r2, r3, r4, r5);
  air = bAirness(fi, t, r4, r5);
  if (air < 1.0) {
    vec4 A = uFA[fi];
    float rr = A.w * sqrt(r0), a = r1 * 6.2831853;
    float gx = A.x + rr * cos(a) + 0.7 * sin(0.21 * t + r2 * 6.2831853);
    float gz = A.z + rr * sin(a) + 0.7 * cos(0.19 * t + r3 * 6.2831853);
    p = vec3(gx + (p.x - gx) * air, uFG[fi].w + (p.y - uFG[fi].w) * air, gz + (p.z - gz) * air);
  }
  vec4 G = uFG[fi];
  return p + bScatter(p, uFD[fi], G.x, t) + bScatter(p, uFE[fi], G.y, t) + bScatter(p, uFF[fi], G.z, t);
}
vec3 bRotAxis(vec3 v, vec3 k, float a) {
  float c = cos(a), s = sin(a);
  return v * c + cross(k, v) * s + k * dot(k, v) * (1.0 - c);
}
`;

/** Replaces <beginnormal_vertex>: poses the bird (world position, frame, wing flap) and rotates its normal. */
export const BIRD_GLSL_POSE = /* glsl */ `
vec3 objectNormal = vec3( normal );
vec3 bP = vec3(0.0);
vec3 bF = vec3(0.0, 0.0, 1.0);
vec3 bU = vec3(0.0, 1.0, 0.0);
vec3 bR = vec3(1.0, 0.0, 0.0);
float bFlap = 0.0;
float bFold = 1.0;
float bS = 0.0;
vBirdCol = vec3(1.0);
if (aSlot.x > -0.5) {
  int fi = int(aSlot.x + 0.5);
  vec4 B = uFB[fi];
  float t = uBirdT;
  uint id = uint(gl_InstanceID) ^ (uint(B.y + 0.5) << 12u);
  float r0 = bRnd(id, 0u), r1 = bRnd(id, 1u), r2 = bRnd(id, 2u), r3 = bRnd(id, 3u), r4 = bRnd(id, 4u), r5 = bRnd(id, 5u), r6 = bRnd(id, 6u);
  float kind = B.x;
  float li = float(gl_InstanceID) - B.z;
  bS = B.w * (0.85 + 0.3 * r6);
  float tk = aKnockA.w;
  // petrified (aSlot.y < 0): a rigid statue that drops like a rock, no flapping, a slow lazy spin, gone on landing (shattered)
  float stn = step(aSlot.y, -0.5);
  if (tk > 0.0 && t >= tk) {
    float tau = t - tk;
    float tl = aKnockB.w;
    float kd = max(0.05, aSlot.z);
    float tc = min(tau, tl);
    float e = exp(-kd * tc);
    bP = vec3(aKnockA.x - uOrigin.x, aKnockA.y, aKnockA.z - uOrigin.z) + aKnockB.xyz * (1.0 - e) / kd;
    bP.y += (9.81 / (kd * kd)) * (1.0 - e) - (9.81 / kd) * tc;
    if (tau < tl) {
      vec3 ax3 = normalize(vec3(r0 - 0.5, r1 - 0.5, r2 - 0.5) + vec3(0.0, 0.0, 0.01));
      float ang = (5.0 + 9.0 * r3) * tau * (1.0 - 0.85 * stn);
      bR = bRotAxis(vec3(1.0, 0.0, 0.0), ax3, ang);
      bU = bRotAxis(vec3(0.0, 1.0, 0.0), ax3, ang);
      bF = bRotAxis(vec3(0.0, 0.0, 1.0), ax3, ang);
      bFlap = 0.75 * sin(31.0 * tau + r5 * 6.2831853) * exp(-1.1 * tau) * (1.0 - stn);
    } else {
      float yw = r0 * 6.2831853;
      bF = vec3(sin(yw), 0.0, cos(yw));
      bR = vec3(cos(yw), 0.0, -sin(yw));
      bP.y += 0.03 + 0.02 * B.w;
      bFlap = -0.1;
      bS *= (1.0 - smoothstep(tl + uLie, tl + uLie + 3.0, tau)) * (1.0 - stn);
    }
  } else {
    float air;
    float air0;
    vec3 p1 = bPos(fi, li, t, r0, r1, r2, r3, r4, r5, air);
    vec3 p0 = bPos(fi, li, t - ${HEAD_DT.toFixed(3)}, r0, r1, r2, r3, r4, r5, air0) - uFC[fi].xyz * ${HEAD_DT.toFixed(3)};
    bP = p1;
    vec3 d = p1 - p0;
    if (air < 0.5) d.y = 0.0;
    float dl = length(d);
    bF = dl > 0.004 ? d / dl : vec3(sin(r0 * 6.2831853), 0.0, cos(r0 * 6.2831853));
    if (abs(bF.y) > 0.97) bF = normalize(vec3(bF.x + 0.05, bF.y, bF.z + 0.05));
    bR = normalize(cross(vec3(0.0, 1.0, 0.0), bF));
    bU = cross(bF, bR);
    float bank;
    float amp;
    float hz;
    if (kind < 0.5) {
      bank = 0.35 * sin(1.3 * t + r3 * 6.2831853);
      amp = 0.55 * (0.3 + 0.7 * step(0.0, sin(1.1 * t + r4 * 6.2831853)));
      hz = 9.0;
    } else if (kind < 1.5) {
      bank = (r1 < 0.8 ? -0.32 : 0.32) + 0.08 * sin(0.7 * t + r2 * 6.2831853);
      amp = 0.45 * smoothstep(0.45, 0.8, sin(0.45 * t + r2 * 6.2831853));
      hz = 2.6;
    } else if (kind < 2.5) {
      bank = 0.05 * sin(0.5 * t + r3 * 6.2831853);
      amp = 0.5;
      hz = 2.4;
    } else {
      bank = (r1 < 0.8 ? -0.28 : 0.28);
      amp = 0.6;
      hz = 6.0;
    }
    float sc = min(1.0, length(p1 - bAir(fi, li, t, r0, r1, r2, r3, r4, r5)) * 0.08);
    amp = mix(amp, 0.75, sc * air);
    bank *= air;
    vec3 rr = bR * cos(bank) + bU * sin(bank);
    bU = bU * cos(bank) - bR * sin(bank);
    bR = rr;
    // take-off / landing: hard flapping near the ground; on the ground wings folded, a peck now and then
    float gnd = 1.0 - air;
    amp = mix(amp, 0.0, smoothstep(0.6, 1.0, gnd)) + 0.5 * sin(3.1415927 * air);
    bFold = mix(1.0, 0.28, smoothstep(0.5, 1.0, gnd));
    bFlap = amp * sin(6.2831853 * hz * t + r5 * 6.2831853) + 0.08 * air;
    if (gnd > 0.5) {
      float pk = 0.55 * smoothstep(0.82, 0.97, sin(2.3 * t + r4 * 20.0));
      vec3 f2 = bF * cos(pk) - bU * sin(pk);
      bU = bU * cos(pk) + bF * sin(pk);
      bF = f2;
      bP.y += 0.06 * B.w;
    }
  }
  bS = max(bS, distance(bP, cameraPosition) * uPixK) * step(0.001, bS);
  int reg = int(aRegion + 0.5);
  vec3 col = uPal[int(kind + 0.5) * 5 + reg] * (0.84 + 0.32 * r6);
  vBirdCol = mix(mix(col, vec3(0.035, 0.028, 0.022), max(aSlot.y, 0.0)), uStoneCol * (0.85 + 0.3 * r6), stn);
}
vec3 bLp = position;
float bAx = abs(bLp.x);
if (bAx > 0.06) {
  float bSide = sign(bLp.x);
  float th = bFlap * (1.0 + 0.7 * (bAx - 0.06) / 0.44);
  bLp.z -= (1.0 - bFold) * bAx * 0.7;
  bLp.x *= bFold;
  float ca = cos(bSide * th), sa = sin(bSide * th);
  bLp = vec3(bLp.x * ca - bLp.y * sa, bLp.x * sa + bLp.y * ca, bLp.z);
  objectNormal = vec3(objectNormal.x * ca - objectNormal.y * sa, objectNormal.x * sa + objectNormal.y * ca, objectNormal.z);
}
objectNormal = bR * objectNormal.x + bU * objectNormal.y + bF * objectNormal.z;
vec3 bWorld = bP + (bR * bLp.x + bU * bLp.y + bF * bLp.z) * bS;
`;

/** Replaces <begin_vertex>. */
export const BIRD_GLSL_BEGIN = /* glsl */ `
vec3 transformed = bWorld;
`;
