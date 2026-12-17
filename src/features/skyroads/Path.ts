import * as THREE from 'three';

/**
 * T2-N15 · Road model (pure maths, no scene access). A road is built from a `RoadSpec` (ABSOLUTE control points +
 * optional per-point roll + elements + an ending) into a `RoadPath`: a centreline resampled every `step` m with an
 * up vector per sample (banking, loops, corkscrews, the real roll of a paved flight path) and per-sample flags.
 * The same spec always gives the same path (share codes rebuild identical roads).
 */

export type ElementKind = 'loop' | 'corkscrew' | 'gap' | 'boost';
export type Ending = 'kicker' | 'wall' | 'into' | 'none';

export interface ElementSpec {
  kind: ElementKind;
  /** Where along the base path, 0..1. */
  at: number;
  /** Gap / corkscrew / boost length (m). */
  len?: number;
  /** Loop radius (m). */
  r?: number;
}

export interface RoadSpec {
  /** ABSOLUTE x, y, z control points (y = deck top). */
  ctrl: number[];
  /** Optional roll per control point (rad, unwrapped; + = deck up tilts toward the right). Absent = auto banking. */
  rolls?: number[];
  /** The control points ARE the samples (a paved road): no spline, no re-spacing. */
  raw?: boolean;
  elements: ElementSpec[];
  ending: Ending;
  /** ABSOLUTE target of an 'into' ending. */
  into?: { x: number; y: number; z: number } | null;
  /** Kicker angle override (deg). */
  kickDeg?: number;
}

export const F_GAP = 1;
export const F_BOOST = 2;
export const F_LOOP = 4;
export const F_CORK = 8;
export const F_KICK = 16;
export const F_WALL = 32;

export interface RoadPath {
  n: number;
  /** ABSOLUTE centreline (deck top), 3 per sample. */
  p: Float64Array;
  /** Unit up (deck normal), 3 per sample. */
  u: Float32Array;
  /** Unit tangent, 3 per sample. */
  t: Float32Array;
  /** Per-sample flags F_*. */
  f: Uint8Array;
  /** Loop radius at loop samples (else 0). */
  lr: Float32Array;
  /** Cumulative length (m). */
  s: Float32Array;
  len: number;
  maxY: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface PathOpts {
  step: number;
  width: number;
  maxLen: number;
  bankSpeed: number;
  bankMaxDeg: number;
  kickerLen: number;
  kickerDeg: number;
}

const G = 9.81;
const TAU = Math.PI * 2;
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();

interface Base {
  x: number[];
  y: number[];
  z: number[];
  roll: number[];
  len: number;
}

/** Control points → base samples every `step` m (spline) or as-is (raw), with a roll per sample. */
function baseOf(spec: RoadSpec, o: PathOpts): Base {
  const c = spec.ctrl;
  const nc = Math.floor(c.length / 3);
  const b: Base = { x: [], y: [], z: [], roll: [], len: 0 };
  if (nc < 2) {
    if (nc === 1) {
      b.x.push(c[0]);
      b.y.push(c[1]);
      b.z.push(c[2]);
      b.roll.push(spec.rolls?.[0] ?? 0);
    }
    return b;
  }
  if (spec.raw) {
    for (let i = 0; i < nc; i++) {
      b.x.push(c[i * 3]);
      b.y.push(c[i * 3 + 1]);
      b.z.push(c[i * 3 + 2]);
      b.roll.push(spec.rolls?.[i] ?? NaN);
    }
  } else {
    // relative to the first point (precision), centripetal Catmull-Rom
    const ox = c[0], oy = c[1], oz = c[2];
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i < nc; i++) pts.push(new THREE.Vector3(c[i * 3] - ox, c[i * 3 + 1] - oy, c[i * 3 + 2] - oz));
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
    const L = curve.getLength();
    const n = Math.max(2, Math.ceil(L / o.step) + 1);
    const lens = curve.getLengths(Math.max(200, nc * 40));
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      curve.getPointAt(u, _a);
      b.x.push(_a.x + ox);
      b.y.push(_a.y + oy);
      b.z.push(_a.z + oz);
      if (spec.rolls && spec.rolls.length === nc) {
        // roll by control index: invert arc length → t → segment
        const t = curve.getUtoTmapping(u, u * L);
        const f = t * (nc - 1);
        const k = Math.min(nc - 2, Math.floor(f));
        const w = f - k;
        b.roll.push(spec.rolls[k] * (1 - w) + spec.rolls[k + 1] * w);
      } else b.roll.push(NaN);
    }
    void lens;
  }
  // auto banking where no roll was given
  const n = b.x.length;
  const autoRoll: number[] = new Array(n).fill(0);
  const v2 = o.bankSpeed * o.bankSpeed;
  const cap = (o.bankMaxDeg * Math.PI) / 180;
  for (let i = 1; i < n - 1; i++) {
    const h0 = Math.atan2(b.x[i] - b.x[i - 1], b.z[i] - b.z[i - 1]);
    const h1 = Math.atan2(b.x[i + 1] - b.x[i], b.z[i + 1] - b.z[i]);
    let dh = h1 - h0;
    while (dh > Math.PI) dh -= TAU;
    while (dh < -Math.PI) dh += TAU;
    const ds = Math.max(0.5, Math.sqrt((b.x[i + 1] - b.x[i - 1]) ** 2 + (b.z[i + 1] - b.z[i - 1]) ** 2) / 2);
    // heading + = toward +X from +Z = turning LEFT (yaw convention: right = (-cos, 0, sin)) → bank left = negative roll
    const k = -dh / ds;
    autoRoll[i] = Math.max(-cap, Math.min(cap, Math.atan((v2 * k) / G)));
  }
  // smooth ±5
  for (let i = 0; i < n; i++) {
    if (!Number.isNaN(b.roll[i])) continue;
    let s = 0, m = 0;
    for (let j = Math.max(0, i - 5); j <= Math.min(n - 1, i + 5); j++) {
      s += autoRoll[j];
      m++;
    }
    b.roll[i] = m ? s / m : 0;
  }
  let L = 0;
  for (let i = 1; i < n; i++) L += Math.sqrt((b.x[i] - b.x[i - 1]) ** 2 + (b.y[i] - b.y[i - 1]) ** 2 + (b.z[i] - b.z[i - 1]) ** 2);
  b.len = L;
  return b;
}

/** Up from a tangent + roll (rad about the tangent, + = toward the right), into `out`. */
export function upFromRoll(tx: number, ty: number, tz: number, roll: number, prev: THREE.Vector3 | null, out: THREE.Vector3): THREE.Vector3 {
  // world up orthogonalised against the tangent
  _a.set(-tx * ty, 1 - ty * ty, -tz * ty);
  if (_a.lengthSq() < 1e-4) {
    if (prev) _a.copy(prev).addScaledVector(_b.set(tx, ty, tz), -(prev.x * tx + prev.y * ty + prev.z * tz));
    if (_a.lengthSq() < 1e-6) _a.set(1, 0, 0);
  }
  _a.normalize();
  // right = T × U
  _c.set(ty * _a.z - tz * _a.y, tz * _a.x - tx * _a.z, tx * _a.y - ty * _a.x);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  return out.set(_a.x * cr + _c.x * sr, _a.y * cr + _c.y * sr, _a.z * cr + _c.z * sr).normalize();
}

/** Build the final path. */
export function buildPath(spec: RoadSpec, o: PathOpts): RoadPath {
  const b = baseOf(spec, o);
  const nb = b.x.length;
  const P: number[] = [];
  const U: number[] = []; // NaN x = derive from roll
  const R: number[] = []; // roll for derived ups
  const Fl: number[] = [];
  const LR: number[] = [];
  const push = (x: number, y: number, z: number, ux: number, uy: number, uz: number, roll: number, f: number, lr: number) => {
    P.push(x, y, z);
    U.push(ux, uy, uz);
    R.push(roll);
    Fl.push(f);
    LR.push(lr);
  };
  // base arc length per sample
  const bs: number[] = [0];
  for (let i = 1; i < nb; i++) bs.push(bs[i - 1] + Math.sqrt((b.x[i] - b.x[i - 1]) ** 2 + (b.y[i] - b.y[i - 1]) ** 2 + (b.z[i] - b.z[i - 1]) ** 2));
  const els = spec.elements
    .map((e) => ({ ...e, s: Math.max(0, Math.min(1, e.at)) * b.len }))
    .sort((x, y) => x.s - y.s);
  // per-base-sample modifiers
  const ySh = new Float64Array(nb); // gap lift / landing
  const corkA = new Float64Array(nb).fill(NaN); // corkscrew phase
  const corkR = new Float64Array(nb);
  const fl = new Uint8Array(nb);
  const loopAt = new Map<number, number>(); // base index → loop radius (inserted AFTER that sample)
  for (const e of els) {
    const i0 = idxAt(bs, e.s);
    if (e.kind === 'loop') {
      const r = Math.max(12, Math.min(40, e.r ?? 22));
      let k = i0;
      while (loopAt.has(k) && k < nb - 1) k++;
      loopAt.set(k, r);
    } else if (e.kind === 'boost') {
      const L = Math.max(8, Math.min(120, e.len ?? 20));
      for (let i = i0; i < nb && bs[i] < e.s + L; i++) fl[i] |= F_BOOST;
    } else if (e.kind === 'corkscrew') {
      const L = Math.max(80, Math.min(140, e.len ?? 110));
      const rc = 7;
      for (let i = i0; i < nb && bs[i] <= e.s + L; i++) {
        const u = (bs[i] - e.s) / L;
        const sm = u * u * (3 - 2 * u); // ease in / out of the roll
        corkA[i] = sm * TAU;
        corkR[i] = rc;
        fl[i] |= F_CORK;
      }
    } else if (e.kind === 'gap') {
      const L = Math.max(20, Math.min(300, e.len ?? 120));
      const al = ((12 + (13 * (L - 20)) / 280) * Math.PI) / 180;
      const vd = Math.max(30, Math.sqrt((G * L) / Math.sin(2 * al)));
      const lip = 20;
      const hLip = lip * Math.tan(al) * 0.5;
      const vx = vd * Math.cos(al), vy = vd * Math.sin(al);
      for (let i = 0; i < nb; i++) {
        const d = bs[i] - e.s;
        if (d >= -lip && d < 0) {
          const q = d + lip;
          ySh[i] += (q * q * Math.tan(al)) / (2 * lip); // pitch ramps 0 → α
        } else if (d >= 0 && d < L) {
          const t = d / vx;
          ySh[i] += hLip + vy * t - 0.5 * G * t * t;
          fl[i] |= F_GAP;
        } else if (d >= L && d < L + 20) {
          const q = d - L;
          ySh[i] += hLip - 0.6 - q * Math.tan(al) * (1 - q / 40);
        } else if (d >= L + 20 && d < L + 100) {
          const h0 = hLip - 0.6 - 20 * Math.tan(al) * 0.5;
          const q = (d - L - 20) / 80;
          ySh[i] += h0 * (1 - q * q * (3 - 2 * q));
        }
      }
    }
  }
  // walk
  let ox = 0, oz = 0;
  const up = new THREE.Vector3();
  for (let i = 0; i < nb; i++) {
    const x = b.x[i] + ox, y = b.y[i] + ySh[i], z = b.z[i] + oz;
    if (!Number.isNaN(corkA[i])) {
      tangentBase(b, i, _b);
      upFromRoll(_b.x, _b.y, _b.z, b.roll[i], null, up);
      // right = T × U
      const rx = _b.y * up.z - _b.z * up.y, ry = _b.z * up.x - _b.x * up.z, rz = _b.x * up.y - _b.y * up.x;
      const ph = corkA[i], rc = corkR[i];
      const a = 1 - Math.cos(ph), s = Math.sin(ph);
      push(
        x + rc * (up.x * a + rx * s), y + rc * (up.y * a + ry * s), z + rc * (up.z * a + rz * s),
        Math.cos(ph) * up.x - s * rx, Math.cos(ph) * up.y - s * ry, Math.cos(ph) * up.z - s * rz,
        0, fl[i], 0,
      );
    } else push(x, y, z, NaN, 0, 0, b.roll[i], fl[i], 0);
    const lr = loopAt.get(i);
    if (lr !== undefined) {
      tangentBase(b, i, _b);
      // loops are vertical: forward = the horizontal heading
      let fx = _b.x, fz = _b.z;
      const fl2 = Math.sqrt(fx * fx + fz * fz) || 1;
      fx /= fl2;
      fz /= fl2;
      const rx = -fz, rz = fx; // right = F × Y = (-fz, 0, fx)
      const shift = o.width + 3;
      const N = Math.max(16, Math.ceil((TAU * lr) / o.step));
      for (let k = 1; k <= N; k++) {
        const th = (TAU * k) / N;
        const sh = (shift * k) / N;
        const sx = Math.sin(th), cx = 1 - Math.cos(th);
        push(
          x + fx * lr * sx + rx * sh, y + lr * cx, z + fz * lr * sx + rz * sh,
          -fx * sx, Math.cos(th), -fz * sx,
          0, F_LOOP, lr,
        );
      }
      ox += rx * shift;
      oz += rz * shift;
    }
  }
  let n = P.length / 3;
  // length cap
  let acc = 0;
  for (let i = 1; i < n; i++) {
    acc += Math.sqrt((P[i * 3] - P[i * 3 - 3]) ** 2 + (P[i * 3 + 1] - P[i * 3 - 2]) ** 2 + (P[i * 3 + 2] - P[i * 3 - 1]) ** 2);
    if (acc > o.maxLen) {
      n = i;
      break;
    }
  }
  // ending
  const end = spec.ending;
  if (end === 'into' && spec.into && n > 30) {
    const k0 = n - 26;
    const sx = P[k0 * 3], sy = P[k0 * 3 + 1], sz = P[k0 * 3 + 2];
    tangentArr(P, n, k0, _b);
    _c.set(spec.into.x - sx, spec.into.y - sy, spec.into.z - sz);
    const dist = _c.length();
    _c.normalize();
    const L = Math.min(100, Math.max(40, dist - 40));
    const m = n - 1 - k0;
    for (let j = 1; j <= m; j++) {
      const u = j / m;
      // Hermite from (start, T·L) to (start + dir·L, dir·L)
      const h00 = 2 * u * u * u - 3 * u * u + 1, h10 = u * u * u - 2 * u * u + u, h01 = -2 * u * u * u + 3 * u * u, h11 = u * u * u - u * u;
      const ex = sx + _c.x * L, ey = sy + _c.y * L, ez = sz + _c.z * L;
      const k = (k0 + j) * 3;
      P[k] = h00 * sx + h10 * _b.x * L + h01 * ex + h11 * _c.x * L;
      P[k + 1] = h00 * sy + h10 * _b.y * L + h01 * ey + h11 * _c.y * L;
      P[k + 2] = h00 * sz + h10 * _b.z * L + h01 * ez + h11 * _c.z * L;
      U[k] = NaN;
      R[k0 + j] = 0;
      Fl[k0 + j] &= ~(F_LOOP | F_CORK);
    }
  }
  if ((end === 'kicker' || end === 'into') && n > 4) {
    const deg = spec.kickDeg ?? (end === 'into' ? 10 : o.kickerDeg);
    const L = Math.min(o.kickerLen, (n - 1) * o.step * 0.3);
    const ta = Math.tan((deg * Math.PI) / 180);
    // distance from the end, along the path
    let d = 0;
    for (let i = n - 1; i > 0 && d < L; i--) {
      d += Math.sqrt((P[i * 3] - P[i * 3 - 3]) ** 2 + (P[i * 3 + 2] - P[i * 3 - 1]) ** 2);
    }
    let q = 0;
    for (let i = n - 1, dd = 0; i > 0 && dd < L; i--) {
      const seg = Math.sqrt((P[i * 3] - P[i * 3 - 3]) ** 2 + (P[i * 3 + 2] - P[i * 3 - 1]) ** 2);
      q = L - dd; // distance into the kicker at sample i
      P[i * 3 + 1] += (q * q * ta) / (2 * L);
      Fl[i] |= F_KICK;
      dd += seg;
    }
    void d;
  }
  if (end === 'wall' && n > 1) Fl[n - 1] |= F_WALL;
  // frames
  const out: RoadPath = {
    n,
    p: new Float64Array(n * 3),
    u: new Float32Array(n * 3),
    t: new Float32Array(n * 3),
    f: new Uint8Array(n),
    lr: new Float32Array(n),
    s: new Float32Array(n),
    len: 0,
    maxY: -Infinity,
    minX: Infinity,
    maxX: -Infinity,
    minZ: Infinity,
    maxZ: -Infinity,
  };
  for (let i = 0; i < n * 3; i++) out.p[i] = P[i];
  const prev = new THREE.Vector3(0, 1, 0);
  let havePrev = false;
  for (let i = 0; i < n; i++) {
    tangentArr(P, n, i, _b);
    out.t[i * 3] = _b.x;
    out.t[i * 3 + 1] = _b.y;
    out.t[i * 3 + 2] = _b.z;
    if (Number.isNaN(U[i * 3])) upFromRoll(_b.x, _b.y, _b.z, R[i], havePrev ? prev : null, up);
    else {
      up.set(U[i * 3], U[i * 3 + 1], U[i * 3 + 2]);
      up.addScaledVector(_b, -up.dot(_b));
      if (up.lengthSq() < 1e-6) up.copy(prev);
      up.normalize();
    }
    prev.copy(up);
    havePrev = true;
    out.u[i * 3] = up.x;
    out.u[i * 3 + 1] = up.y;
    out.u[i * 3 + 2] = up.z;
    out.f[i] = Fl[i];
    out.lr[i] = LR[i];
    if (i > 0) out.s[i] = out.s[i - 1] + Math.sqrt((P[i * 3] - P[i * 3 - 3]) ** 2 + (P[i * 3 + 1] - P[i * 3 - 2]) ** 2 + (P[i * 3 + 2] - P[i * 3 - 1]) ** 2);
    const y = P[i * 3 + 1];
    if (y > out.maxY) out.maxY = y;
    const x = P[i * 3], z = P[i * 3 + 2];
    if (x < out.minX) out.minX = x;
    if (x > out.maxX) out.maxX = x;
    if (z < out.minZ) out.minZ = z;
    if (z > out.maxZ) out.maxZ = z;
  }
  out.len = n ? out.s[n - 1] : 0;
  return out;
}

function idxAt(cum: number[], s: number): number {
  let lo = 0, hi = cum.length - 1;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (cum[m] < s) lo = m + 1;
    else hi = m;
  }
  return lo;
}

function tangentBase(b: Base, i: number, out: THREE.Vector3): THREE.Vector3 {
  const n = b.x.length;
  const a = Math.max(0, i - 1), c = Math.min(n - 1, i + 1);
  out.set(b.x[c] - b.x[a], b.y[c] - b.y[a], b.z[c] - b.z[a]);
  if (out.lengthSq() < 1e-9) out.set(0, 0, 1);
  return out.normalize();
}

function tangentArr(P: ArrayLike<number>, n: number, i: number, out: THREE.Vector3): THREE.Vector3 {
  const a = Math.max(0, i - 1), c = Math.min(n - 1, i + 1);
  out.set(P[c * 3] - P[a * 3], P[c * 3 + 1] - P[a * 3 + 1], P[c * 3 + 2] - P[a * 3 + 2]);
  if (out.lengthSq() < 1e-9) out.set(0, 0, 1);
  return out.normalize();
}

/** Index of the sample nearest to ABSOLUTE (x, y, z), searching ±`win` around `hint` (hint < 0 = everything). */
export function nearestSample(path: RoadPath, x: number, y: number, z: number, hint: number, win: number): number {
  const n = path.n;
  let a = 0, b = n - 1;
  if (hint >= 0) {
    a = Math.max(0, hint - win);
    b = Math.min(n - 1, hint + win);
  }
  let best = -1, bd = Infinity;
  const p = path.p;
  const stride = hint >= 0 ? 1 : 2;
  for (let i = a; i <= b; i += stride) {
    const dx = p[i * 3] - x, dy = p[i * 3 + 1] - y, dz = p[i * 3 + 2] - z;
    const d = dx * dx + dy * dy + dz * dz;
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  if (stride === 2 && best >= 0) return nearestSample(path, x, y, z, best, 2);
  return best;
}
