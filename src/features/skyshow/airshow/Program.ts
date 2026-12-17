import * as THREE from 'three';
import { formationSlots, type Slot } from '../../formation/shapes';

/**
 * Y14 · the air show PROGRAM: time-parameterised paths in the SHOW FRAME (x = u along the crowd line, y = h height
 * over the show ground, z = w toward the crowd). Pure (no ctx): rebuilt only when the team size changes.
 * A manoeuvre gives every ROLE (0 = the lead, 1.. the others in their current order) either a slot around a leader
 * path (formation: rigid, the whole formation loops and rolls as one) or its own path (heart lobes, bomb-burst rays,
 * the mirror / opposition pairs), plus when its smoke is on and in which colour. Paths are flown at constant speed.
 */

export type ManName = 'diamond' | 'arrow' | 'loop' | 'roll' | 'heart' | 'bombburst' | 'mirror' | 'opposition' | 'finale';
export const MAN_NAMES: readonly ManName[] = ['diamond', 'arrow', 'loop', 'roll', 'heart', 'bombburst', 'mirror', 'opposition', 'finale'];
export const MAN_LABEL: Record<ManName, string> = {
  diamond: 'Diamond pass', arrow: 'Arrow pass', loop: 'Formation loop', roll: 'Formation barrel roll', heart: 'Smoke heart + arrow',
  bombburst: 'Vertical bomb-burst', mirror: 'Mirror pass', opposition: 'Opposition pass', finale: 'Finale: wall of fire',
};

/** Smoke colours (index into SMOKE_COLORS): coral, cream, aqua, red (heart), white. */
export const SMOKE_COLORS = [0xff7a6b, 0xfff4e0, 0x5cc8d6, 0xff3b4e, 0xffffff];

type V = [number, number, number];

interface Seg {
  kind: 0 | 1 | 2;
  s0: number;
  len: number;
  // line: a, d (unit); arc: c, e1, e2, R, th0, sweep; poly: pts + cumulative
  a: V;
  d: V;
  c: V;
  e1: V;
  e2: V;
  R: number;
  th0: number;
  sweep: number;
  pts: Float64Array | null;
  cum: Float64Array | null;
}

const ZV: V = [0, 0, 0];

/** A path in the show frame flown by arc length (extrapolated straight before its start and after its end). */
export class Path {
  readonly segs: Seg[] = [];
  len = 0;
  private sd = new THREE.Vector3();
  private ed = new THREE.Vector3();
  private sp = new THREE.Vector3();
  private ep = new THREE.Vector3();

  line(a: V, b: V): this {
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
    this.push({ kind: 0, s0: this.len, len: L, a, d: [dx / L, dy / L, dz / L], c: ZV, e1: ZV, e2: ZV, R: 0, th0: 0, sweep: 0, pts: null, cum: null });
    return this;
  }

  /** Arc: c + R (cos θ e1 + sin θ e2), θ from th0 over sweep (rad, signed). */
  arc(c: V, e1: V, e2: V, R: number, th0: number, sweep: number): this {
    this.push({ kind: 1, s0: this.len, len: Math.abs(sweep) * R, a: ZV, d: ZV, c, e1, e2, R, th0, sweep, pts: null, cum: null });
    return this;
  }

  /** Polyline (flat xyz). */
  poly(flat: number[]): this {
    const n = flat.length / 3;
    const pts = new Float64Array(flat);
    const cum = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      const dx = pts[i * 3] - pts[i * 3 - 3], dy = pts[i * 3 + 1] - pts[i * 3 - 2], dz = pts[i * 3 + 2] - pts[i * 3 - 1];
      cum[i] = cum[i - 1] + Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    this.push({ kind: 2, s0: this.len, len: cum[n - 1], a: ZV, d: ZV, c: ZV, e1: ZV, e2: ZV, R: 0, th0: 0, sweep: 0, pts, cum });
    return this;
  }

  private push(s: Seg): void {
    this.segs.push(s);
    this.len += s.len;
    // end caps for the extrapolation
    this.raw(0, this.sp);
    this.raw(Math.min(this.len, 0.5), this.sd).sub(this.sp).normalize();
    this.raw(this.len, this.ep);
    this.raw(Math.max(0, this.len - 0.5), this.ed);
    this.ed.subVectors(this.ep, this.ed).normalize();
  }

  /** Position at arc length s (show frame). */
  at(s: number, out: THREE.Vector3): THREE.Vector3 {
    if (s <= 0) return out.copy(this.sd).multiplyScalar(s).add(this.sp);
    if (s >= this.len) return out.copy(this.ed).multiplyScalar(s - this.len).add(this.ep);
    return this.raw(s, out);
  }

  /** Last point / direction (show frame). */
  end(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.ep);
  }

  private raw(s: number, out: THREE.Vector3): THREE.Vector3 {
    const segs = this.segs;
    let g = segs[segs.length - 1];
    for (let i = 0; i < segs.length; i++) {
      if (s <= segs[i].s0 + segs[i].len) {
        g = segs[i];
        break;
      }
    }
    const t = Math.min(g.len, Math.max(0, s - g.s0));
    if (g.kind === 0) return out.set(g.a[0] + g.d[0] * t, g.a[1] + g.d[1] * t, g.a[2] + g.d[2] * t);
    if (g.kind === 1) {
      const th = g.th0 + (g.len > 0 ? (t / g.len) * g.sweep : 0);
      const c = Math.cos(th) * g.R, sn = Math.sin(th) * g.R;
      return out.set(g.c[0] + c * g.e1[0] + sn * g.e2[0], g.c[1] + c * g.e1[1] + sn * g.e2[1], g.c[2] + c * g.e1[2] + sn * g.e2[2]);
    }
    const cum = g.cum!, p = g.pts!;
    let i = 1;
    while (i < cum.length - 1 && cum[i] < t) i++;
    const f = cum[i] > cum[i - 1] ? (t - cum[i - 1]) / (cum[i] - cum[i - 1]) : 0;
    return out.set(p[i * 3 - 3] + (p[i * 3] - p[i * 3 - 3]) * f, p[i * 3 - 2] + (p[i * 3 + 1] - p[i * 3 - 2]) * f, p[i * 3 - 1] + (p[i * 3 + 2] - p[i * 3 - 1]) * f);
  }
}

export interface Manoeuvre {
  name: ManName;
  /** Duration (s) at the show speed. */
  T: number;
  /** Leader path of the formation roles (null = no formation role). */
  lead: Path | null;
  /** Extra roll of the formation frame at arc length s (barrel roll). */
  rollAt: ((s: number, len: number) => number) | null;
  /** Per role: its slot (formation roles) … */
  slots: Slot[];
  /** … or its own path, flown from `ownFrom[role]` s (before that: its formation slot), with an extra roll. */
  own: (Path | null)[];
  ownFrom: number[];
  ownRoll: number[];
  /** Per role: smoke on between these times (s) and its colour index. */
  smokeA: number[];
  smokeB: number[];
  smokeC: number[];
  /** Finale pyro: the cue time (s) and the wall (show frame u0 → u1 along w = wallW). */
  pyroAt: number;
  wallU0: number;
  wallU1: number;
  wallW: number;
  /** Heart (for the threading toast): centre (u, h) and half extents. */
  heart: { u: number; h: number; hu: number; hh: number; from: number } | null;
}

export interface ProgramOpts {
  /** Team size (roles). */
  n: number;
  /** Show speed (m/s): distances scale with speed / 140. */
  v: number;
  halfLen: number;
  crowdW: number;
  lat: number;
  depth: number;
}


function empty(name: ManName, n: number): Manoeuvre {
  const z = () => new Array<number>(n).fill(0);
  return {
    name, T: 0, lead: null, rollAt: null, slots: new Array(n).fill(null).map(() => ({ r: 0, u: 0, b: 0 })), own: new Array(n).fill(null), ownFrom: z(), ownRoll: z(),
    smokeA: new Array<number>(n).fill(-1), smokeB: new Array<number>(n).fill(-1), smokeC: z(), pyroAt: -1, wallU0: 0, wallU1: 0, wallW: 0, heart: null,
  };
}

/** Smoke on for every formation role over the middle of the pass, colours coral / cream / aqua by role. */
function passSmoke(m: Manoeuvre, a: number, b: number, color?: number): void {
  for (let r = 0; r < m.slots.length; r++) {
    if (m.own[r]) continue;
    m.smokeA[r] = a;
    m.smokeB[r] = b;
    m.smokeC[r] = color ?? r % 3;
  }
}

/** Formation slots of the roles WITHOUT their own path, the first of them = the leader of that group. */
function fill(m: Manoeuvre, shape: 'diamond' | 'v' | 'line', o: ProgramOpts): void {
  const free: number[] = [];
  for (let r = 0; r < o.n; r++) if (!m.own[r]) free.push(r);
  const S = formationSlots(shape, Math.max(1, free.length), o.lat, o.depth, shape === 'diamond' ? 6 : 4);
  for (let k = 0; k < free.length; k++) m.slots[free[k]] = S[k];
}

/** Heart half-lobe (right, x ≥ 0) from the cusp to the bottom point: flat xyz (u, h, 0), scale s m per unit. */
function lobe(s: number, u0: number, hb: number, sign: number, w: number): number[] {
  const out: number[] = [];
  const N = 56;
  for (let i = 0; i <= N; i++) {
    const t = (Math.PI * i) / N;
    const x = 16 * Math.sin(t) ** 3;
    const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
    out.push(u0 + sign * x * s, hb + (y + 17) * s, w);
  }
  return out;
}

export function buildProgram(o: ProgramOpts): Manoeuvre[] {
  const n = Math.max(1, o.n);
  const k = o.v / 140;
  const L = o.halfLen * k;
  const v = o.v;
  const W = o.crowdW * k;
  const out: Manoeuvre[] = [];

  // 1 · diamond pass at 60 m
  {
    const m = empty('diamond', n);
    m.lead = new Path().line([-L, 60, 0], [L, 60, 0]);
    fill(m, 'diamond', o);
    m.T = m.lead.len / v;
    passSmoke(m, m.T * 0.15, m.T * 0.85);
    out.push(m);
  }
  // 2 · arrow pass, back the other way
  {
    const m = empty('arrow', n);
    m.lead = new Path().line([L, 90, 0], [-L, 90, 0]);
    fill(m, 'v', o);
    m.T = m.lead.len / v;
    passSmoke(m, m.T * 0.2, m.T * 0.8, 1);
    out.push(m);
  }
  // 3 · formation loop (radius 450 m at jet speed)
  {
    const m = empty('loop', n);
    const R = 450 * k, h0 = 110;
    m.lead = new Path()
      .line([-L, h0, 0], [0, h0, 0])
      .arc([0, h0 + R, 0], [0, -1, 0], [1, 0, 0], R, 0, Math.PI * 2)
      .line([0, h0, 0], [L, h0, 0]);
    fill(m, 'diamond', o);
    m.T = m.lead.len / v;
    passSmoke(m, (L * 0.6) / v, (L + Math.PI * 2 * R + L * 0.4) / v);
    out.push(m);
  }
  // 4 · formation barrel roll
  {
    const m = empty('roll', n);
    m.lead = new Path().line([L, 160, 0], [-L, 160, 0]);
    m.rollAt = (s, len) => Math.PI * 2 * THREE.MathUtils.smoothstep(s / len, 0.36, 0.64);
    fill(m, 'diamond', o);
    m.T = m.lead.len / v;
    passSmoke(m, m.T * 0.25, m.T * 0.75, 2);
    out.push(m);
  }
  // 5 · heart (roles 1 + 2 draw it, role 3 threads the arrow; the rest pass high behind)
  if (n >= 3) {
    const m = empty('heart', n);
    const s = 17 * k, hb = 260 * k, r = 160 * k, hl = Math.max(45, hb - r - 20 * k), r2 = 120 * k;
    const cuspH = hb + 22 * s;
    for (const [role, sign, w] of [[1, 1, -7], [2, -1, 7]] as const) {
      const p = new Path()
        .line([-L, hl, w], [-r, hl, w])
        .arc([-r, hl + r, w], [0, -1, 0], [1, 0, 0], r, 0, Math.PI / 2)
        .line([0, hl + r, w], [0, cuspH, w])
        .poly(lobe(s, 0, hb, sign, w))
        // out of the dive, away from each other
        .arc([sign * r2, hb, w], [-sign, 0, 0], [0, -1, 0], r2, 0, Math.PI / 2)
        .line([sign * r2, hb - r2, w], [sign * (L + r2), hb - r2, w]);
      m.own[role] = p;
      const sOn = L - r + (Math.PI / 2) * r + (cuspH - hl - r);
      m.smokeA[role] = sOn / v;
      m.smokeB[role] = (sOn + p.segs[3].len) / v;
      m.smokeC[role] = 3;
    }
    const tDone = m.smokeB[1];
    if (n >= 4) {
      // the arrow: through the heart's centre, 12° up, crossing it 2 s after the lobes close
      const hc = hb + 14 * s, tan = Math.tan((12 * Math.PI) / 180);
      const u0 = -0.8 * L, h0 = hc + u0 * tan;
      const lead = v * (tDone + 2) - (-u0) / Math.cos((12 * Math.PI) / 180);
      const p = new Path()
        .line([u0 - Math.max(50, lead), h0, 0], [u0, h0, 0])
        .line([u0, h0, 0], [0.8 * L, hc + 0.8 * L * tan, 0]);
      m.own[3] = p;
      const sA = p.segs[0].len;
      m.smokeA[3] = (sA + 0.3 * L) / v;
      m.smokeB[3] = (sA + p.segs[1].len) / v;
      m.smokeC[3] = 1;
    }
    m.lead = new Path().line([-L, 480 * k + 120, -700 * k], [L, 480 * k + 120, -700 * k]);
    fill(m, 'v', o);
    let T = m.lead.len / v;
    for (const p of m.own) if (p) T = Math.max(T, p.len / v);
    m.T = Math.min(T, tDone + 14);
    m.heart = { u: 0, h: hb + 9 * s, hu: 17 * s, hh: 16 * s, from: tDone };
    out.push(m);
  }
  // 6 · vertical bomb-burst in coral, cream and aqua
  {
    const m = empty('bombburst', n);
    const r = 250 * k, h0 = 70, hs = 620 * k + 80;
    m.lead = new Path()
      .line([-L, h0, 0], [-r, h0, 0])
      .arc([-r, h0 + r, 0], [0, -1, 0], [1, 0, 0], r, 0, Math.PI / 2)
      .line([0, h0 + r, 0], [0, hs + 400, 0]);
    fill(m, 'diamond', o);
    const sSplit = L - r + (Math.PI / 2) * r + (hs - h0 - r);
    const tSplit = sSplit / v;
    const r3 = 260 * k;
    // the split point of each role: its slot on the climbing formation
    const P = new THREE.Vector3();
    for (let role = 0; role < n; role++) {
      formationPoint(m, role, sSplit, P, v);
      const psi = (role * Math.PI * 2) / n + Math.PI; // role 0 goes back over the top
      const dx = Math.cos(psi), dz = Math.sin(psi);
      // arc 135° in the vertical plane of psi: up → over → 45° down
      const c: V = [P.x + dx * r3, P.y, P.z + dz * r3];
      const e1: V = [-dx, 0, -dz];
      const e2: V = [0, 1, 0];
      const th1 = (Math.PI * 3) / 4;
      const p = new Path().arc(c, e1, e2, r3, 0, th1);
      const q = new THREE.Vector3();
      p.end(q);
      // then a 45° dive to 300 m, a 45° pull-out, straight away
      const drop = Math.max(60, q.y - (220 * k + 80));
      const run = drop;
      const q2: V = [q.x + dx * run, q.y - drop, q.z + dz * run];
      p.line([q.x, q.y, q.z], q2);
      const r4 = 200 * k;
      // centre of the pull-out: perpendicular to the dive (down-forward) direction, above it
      const c4: V = [q2[0] + dx * r4 * Math.SQRT1_2, q2[1] + r4 * Math.SQRT1_2, q2[2] + dz * r4 * Math.SQRT1_2];
      p.arc(c4, [-dx * Math.SQRT1_2, -Math.SQRT1_2, -dz * Math.SQRT1_2], [dx * Math.SQRT1_2, -Math.SQRT1_2, dz * Math.SQRT1_2], r4, 0, Math.PI / 4);
      const q3 = new THREE.Vector3();
      p.end(q3);
      p.line([q3.x, q3.y, q3.z], [q3.x + dx * 2 * L, q3.y, q3.z + dz * 2 * L]);
      m.own[role] = p;
      m.ownFrom[role] = tSplit;
      m.smokeA[role] = tSplit - 3;
      m.smokeB[role] = tSplit + (p.segs[0].len + p.segs[1].len) / v;
      m.smokeC[role] = role % 3;
    }
    m.T = tSplit + (Math.PI * 0.75 * r3 + 600 * k + 400) / v;
    out.push(m);
  }
  // 7 · mirror pass: the lead inverted 7 m over role 1, canopy to canopy
  if (n >= 2) {
    const m = empty('mirror', n);
    m.own[0] = new Path().line([L, 107, 0], [-L, 107, 0]);
    m.ownRoll[0] = Math.PI;
    m.own[1] = new Path().line([L, 100, 0], [-L, 100, 0]);
    for (const r of [0, 1]) {
      m.smokeA[r] = 0.25 * ((2 * L) / v);
      m.smokeB[r] = 0.75 * ((2 * L) / v);
      m.smokeC[r] = 4;
    }
    m.lead = new Path().line([L * 1.2, 320, -600 * k], [-L, 320, -600 * k]);
    fill(m, 'line', o);
    m.T = (2 * L) / v;
    out.push(m);
  }
  // 8 · opposition pass, 15 m apart, over the crowd line
  if (n >= 2) {
    const m = empty('opposition', n);
    m.own[0] = new Path().line([-L, 45, W - 7.5], [L, 45, W - 7.5]);
    m.own[1] = new Path().line([L, 45, W + 7.5], [-L, 45, W + 7.5]);
    m.smokeA[0] = m.smokeA[1] = 0.2 * ((2 * L) / v);
    m.smokeB[0] = m.smokeB[1] = 0.8 * ((2 * L) / v);
    m.smokeC[0] = 0;
    m.smokeC[1] = 2;
    m.lead = new Path().line([-L, 380, -650 * k], [L, 380, -650 * k]);
    fill(m, 'line', o);
    m.T = (2 * L) / v;
    out.push(m);
  }
  // 9 · finale: an arrow over a 400 m wall of fire along the show line
  {
    const m = empty('finale', n);
    m.lead = new Path().line([-L, 150, -30 * k], [L, 150, -30 * k]);
    fill(m, 'v', o);
    m.T = m.lead.len / v;
    passSmoke(m, m.T * 0.1, m.T * 0.9);
    m.pyroAt = (L - 280) / v;
    m.wallU0 = -200;
    m.wallU1 = 200;
    m.wallW = -110 * k;
    out.push(m);
  }
  return out;
}

// ───────────────────────────── evaluation ─────────────────────────────
const _p0 = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _acc = new THREE.Vector3();
const _g = new THREE.Vector3(0, 9.81, 0);

/** Frame of a path at arc length s (show frame): position P, forward F, up U (coordinated: lift = accel + g), right R. */
export interface Frame {
  P: THREE.Vector3;
  F: THREE.Vector3;
  U: THREE.Vector3;
  R: THREE.Vector3;
}

export function pathFrame(p: Path, s: number, v: number, roll: number, out: Frame): Frame {
  const h = Math.max(1.5, v * 0.12);
  p.at(s - h, _p0);
  p.at(s, out.P);
  p.at(s + h, _p2);
  out.F.subVectors(_p2, _p0);
  const fl = out.F.length();
  if (fl < 1e-6) out.F.set(1, 0, 0);
  else out.F.divideScalar(fl);
  // acceleration at speed v: (p0 − 2p + p2) / dt², dt = h / v
  const dt = h / Math.max(1, v);
  _acc.copy(_p0).addScaledVector(out.P, -2).add(_p2).divideScalar(dt * dt).add(_g);
  _acc.addScaledVector(out.F, -_acc.dot(out.F));
  if (_acc.lengthSq() < 1e-4) _acc.set(0, 1, 0).addScaledVector(out.F, -out.F.y);
  out.U.copy(_acc).normalize();
  if (roll !== 0) out.U.applyAxisAngle(out.F, roll);
  out.R.crossVectors(out.F, out.U);
  return out;
}

const _fr: Frame = { P: new THREE.Vector3(), F: new THREE.Vector3(), U: new THREE.Vector3(), R: new THREE.Vector3() };

/** A formation role's point at leader arc length s (show frame). */
export function formationPoint(m: Manoeuvre, role: number, s: number, out: THREE.Vector3, v = 140): THREE.Vector3 {
  const lead = m.lead!;
  const roll = m.rollAt ? m.rollAt(s, lead.len) : 0;
  pathFrame(lead, s, v, roll, _fr);
  const sl = m.slots[role];
  return out.copy(_fr.P).addScaledVector(_fr.R, sl.r).addScaledVector(_fr.U, sl.u).addScaledVector(_fr.F, -sl.b);
}

/**
 * Pose of a role at manoeuvre time t (show frame): position + body frame (F forward, U up). Formation roles take the
 * leader frame (rigid formation), own-path roles their own (+ ownRoll).
 */
export function rolePose(m: Manoeuvre, role: number, t: number, v: number, out: Frame): Frame {
  const own = m.own[role];
  if (own && t >= m.ownFrom[role]) {
    pathFrame(own, (t - m.ownFrom[role]) * v, v, m.ownRoll[role], out);
    return out;
  }
  const lead = m.lead;
  if (!lead) {
    // own path before its start (never happens with ownFrom 0): extrapolated
    pathFrame(own!, (t - m.ownFrom[role]) * v, v, 0, out);
    return out;
  }
  const s = t * v;
  const roll = m.rollAt ? m.rollAt(s, lead.len) : 0;
  pathFrame(lead, s, v, roll, out);
  const sl = m.slots[role];
  out.P.addScaledVector(out.R, sl.r).addScaledVector(out.U, sl.u).addScaledVector(out.F, -sl.b);
  return out;
}

/** Is the smoke of a role on at manoeuvre time t? Colour index or −1. */
export function smokeOf(m: Manoeuvre, role: number, t: number): number {
  return m.smokeA[role] >= 0 && t >= m.smokeA[role] && t <= m.smokeB[role] ? m.smokeC[role] : -1;
}
