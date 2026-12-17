import { Rng } from '../../core/rng';

/**
 * B20 · Clockwork plains: the PURE mechanism layout (no imports but the seeded Rng: the def's height / shade and the
 * live module src/features/biome-clockwork both read it; never import terrain/gen/field.ts here, see the T4 notes).
 *
 * Two lattices, ABSOLUTE coordinates, salts 7700+:
 *  - regular cells of `CW.cell` (2 km): 2–6 mechanisms each (turntable gears, meshing turntable pairs, upright
 *    cogwheels in slots, piston presses, pendulum gates over their own steel road, drawbridges over a canyon on their
 *    own road, small clock towers). Every footprint lies INSIDE its cell (margin = reach), so one point only ever
 *    looks at its own cell: the def's height() costs one memo lookup + a few distance checks;
 *  - landmark cells of `CW.lmCell` (6 km, three regular cells wide, aligned): one landmark each (the grand Clock
 *    Tower, Pendulum Road, the Mainspring, the Orrery, the Gear Bridge). Regular mechanisms keep clear of it.
 *
 * Motion is a pure function of the mechanism clock t (seconds): `gearAngle`, `pistonLift`, `pendulumAngle`,
 * `bridgeAngle`. Phase = hash(seed, id) · period, so two clients at the same t see the same poses.
 * Conventions: yaw about +Y, forward f = (sin yaw, cos yaw), across s = (cos yaw, −sin yaw); u = d·f, v = d·s.
 * Gear angles rotate about +Y the three.js way (θ turns +X toward −Z); a world direction (dx, dz) has the angle
 * atan2(−dz, dx) in that convention (used for the meshing offsets).
 */

export const CW = {
  /** Plains level (m): high enough that the 200 m wheel slots keep their floors above the sea. */
  plain: 230,
  cell: 2000,
  lmCell: 6000,
  /** Pendulum gravity (spec: period 2π√(L/g), g = 14 → 20–29 s for 150–300 m). */
  g: 14,
  /** Pendulum amplitude (rad, 40°). */
  swing: 0.6981,
  /** Turntable disc thickness (m) and the gap ring around its tooth tips. */
  ttThick: 4,
  ttGap: 1.2,
  /** Half width of the steel roads (m). */
  roadHalf: 15,
  /** Clearance each side of an upright wheel in its slot (m). */
  slotPad: 5,
  /** Drawbridge canyon depth (m) and max leaf angle (rad, 70°). */
  canyonDepth: 46,
  bridgeMax: 1.22,
  /** Drawbridge cycle (s): down until 30, rising 30–35, raised 35–55, lowering 55–60. */
  bridgeCycle: 60,
  /** Raised plinths under clock towers / the Mainspring (m above the plain). */
  plinth: 8,
  /** Bob bottom clearance over the road at the bottom of the swing (m). */
  bobClear: 1.2,
} as const;

/** Mechanism kinds. */
export const MK = { turntable: 0, cogwheel: 1, piston: 2, pendulum: 3, drawbridge: 4, clock: 5, mainspring: 6, orrery: 7, road: 8 } as const;
export const MK_NAMES = ['turntable', 'cogwheel', 'piston', 'pendulum', 'drawbridge', 'clock tower', 'mainspring', 'orrery', 'road'] as const;

/** Piston variants: head radius × stroke (the frame geometry is built per variant). */
export const PISTON_R = [11, 17, 25] as const;
export const PISTON_STROKE = [36, 56, 76] as const;
/** Pendulum lengths (frame + rod per variant). */
export const PEND_L = [160, 200, 240, 280] as const;
/** Gear tooth counts with a geometry each (turntables: solid discs, cogwheels: spoked wheels). */
export const TT_TEETH = [12, 24, 36] as const;
export const COG_TEETH = [24, 36] as const;

export interface Mech {
  /** Stable key ('c<i>_<j>_<k>' or 'L<I>_<J>_<k>'). */
  key: string;
  /** Hash id (phases, sounds). */
  id: number;
  kind: number;
  /** ABSOLUTE centre (turntable / cogwheel axle, piston axis, pendulum pivot foot, bridge centre, tower foot). */
  ax: number;
  az: number;
  /** Base level (m): the plain, or a plinth top. */
  y: number;
  yaw: number;
  /**
   * Main size (m): turntable / cogwheel pitch radius · piston head radius · pendulum length (pivot → bob centre) ·
   * drawbridge half span (one leaf) · clock tower height · mainspring height · orrery arm reach · road half length.
   */
  r: number;
  /**
   * Second size (m): gear thickness · piston stroke · bob radius · canyon half length · (clock: unused) · coil radius ·
   * orrery column height · (road: unused).
   */
  h: number;
  /** Geometry variant: tooth count (gears) · variant index (piston = rIdx · 3 + sIdx, pendulum = L index). */
  vi: number;
  /** rad/s (gears, orrery, mainspring ratchet). */
  speed: number;
  /** s (piston, pendulum, drawbridge). */
  period: number;
  /** s (timed things) or rad (gears). */
  phase: number;
  /** Meshing: θ = off + ratio · θ(master). */
  master: Mech | null;
  ratio: number;
  off: number;
  /** Footprint radius from the centre (m). */
  reach: number;
  /** Landmark role ('' = a regular mechanism). */
  lm: '' | 'clock' | 'mainspring' | 'orrery' | 'gearbridge' | 'pendulumroad';
  name: string;
  /** Roads: timing marks (u offsets of the hazards along it). */
  marks: number[] | null;
}

export interface Landmark {
  key: string;
  kind: 'clock' | 'pendulumroad' | 'mainspring' | 'orrery' | 'gearbridge';
  name: string;
  ax: number;
  az: number;
  yaw: number;
  reach: number;
  mechs: Mech[];
}

const TAU = Math.PI * 2;

/** Tooth addendum relative to the pitch radius. */
export function addendum(teeth: number): number {
  return (Math.PI / teeth) * 0.62;
}

/** Tooth tip radius (m). */
export function tipRadius(m: Mech): number {
  return m.r * (1 + addendum(m.vi));
}

function hashId(seed: number, a: number, b: number, c: number, salt: number): number {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(c | 0, 0x1b873593) ^ Math.imul(seed | 0, 0x9e3779b1) ^ Math.imul(salt | 0, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return h >>> 0;
}
const frac01 = (id: number) => (id % 100003) / 100003;

function mech(key: string, id: number, kind: number, ax: number, az: number, yaw: number, r: number, h: number): Mech {
  return { key, id, kind, ax, az, y: CW.plain, yaw, r, h, vi: 0, speed: 0, period: 0, phase: 0, master: null, ratio: 1, off: 0, reach: r, lm: '', name: '', marks: null };
}

/** World-direction angle (the gear angle convention). */
const dirAngle = (dx: number, dz: number) => Math.atan2(-dz, dx);

/** Make b mesh with a (b's centre already placed at pitch distance). */
function meshWith(a: Mech, b: Mech): void {
  const beta = dirAngle(b.ax - a.ax, b.az - a.az);
  const k = a.vi / b.vi;
  b.master = a;
  b.ratio = -k;
  b.off = beta + Math.PI + Math.PI / b.vi + k * beta;
  b.speed = -a.speed * k;
}

// ─────────────────────────────── motion (pure) ───────────────────────────────

/** Gear / orrery / ratchet angle (rad) at mechanism time t. */
export function gearAngle(m: Mech, t: number): number {
  if (m.master) return m.off + m.ratio * gearAngle(m.master, t);
  return m.phase + m.speed * t;
}

/** The root of a meshing chain (whose clock drives it). */
export function rootOf(m: Mech): Mech {
  let r = m;
  while (r.master) r = r.master;
  return r;
}

/** Piston timing (s): rise, hold, fall, dwell. */
function pistonTimes(m: Mech): [number, number, number, number] {
  const dwell = 1;
  const fall = 0.55 + m.h / 150;
  const rise = (m.period - dwell - fall) * 0.55;
  const hold = m.period - dwell - fall - rise;
  return [rise, hold, fall, dwell];
}

/** Piston head bottom above the ground (m): stroke at the top, 0 at the bottom (1 s dwell). Eased rise, slam down. */
export function pistonLift(m: Mech, t: number): number {
  const P = m.period;
  let tau = (t + m.phase) % P;
  if (tau < 0) tau += P;
  const [rise, hold, fall] = pistonTimes(m);
  if (tau < rise) {
    const s = tau / rise;
    return m.h * s * s * (3 - 2 * s);
  }
  tau -= rise;
  if (tau < hold) return m.h;
  tau -= hold;
  if (tau < fall) {
    const s = tau / fall;
    return m.h * (1 - s * s);
  }
  return 0;
}

/** Piston head velocity (m/s, + = up), from the same curve. */
export function pistonVel(m: Mech, t: number): number {
  return (pistonLift(m, t + 0.02) - pistonLift(m, t - 0.02)) / 0.04;
}

/** Seconds until the piston head next reaches the bottom (0 while it dwells there). */
export function pistonDownIn(m: Mech, t: number): number {
  const P = m.period;
  let tau = (t + m.phase) % P;
  if (tau < 0) tau += P;
  const [rise, hold, fall] = pistonTimes(m);
  const hit = rise + hold + fall;
  if (tau >= hit) return 0;
  return hit - tau;
}

/** Pendulum angle (rad, + = toward +s) at mechanism time t. */
export function pendulumAngle(m: Mech, t: number): number {
  return CW.swing * Math.sin((TAU * (t + m.phase)) / m.period);
}

/** Seconds until the bob next sweeps through the bottom (over the road centre). */
export function pendulumDownIn(m: Mech, t: number): number {
  const half = m.period / 2;
  let tau = (t + m.phase) % half;
  if (tau < 0) tau += half;
  return tau < 1e-3 ? 0 : half - tau;
}

/** Drawbridge leaf angle (rad, 0 = down / drivable, CW.bridgeMax = raised). */
export function bridgeAngle(m: Mech, t: number): number {
  const P = CW.bridgeCycle;
  let tau = (t + m.phase) % P;
  if (tau < 0) tau += P;
  const ease = (s: number) => s * s * (3 - 2 * s);
  if (tau < 30) return 0;
  if (tau < 35) return CW.bridgeMax * ease((tau - 30) / 5);
  if (tau < 55) return CW.bridgeMax;
  return CW.bridgeMax * (1 - ease((tau - 55) / 5));
}

/** Seconds until the drawbridge starts rising (0 while it is up or moving). */
export function bridgeRiseIn(m: Mech, t: number): number {
  const P = CW.bridgeCycle;
  let tau = (t + m.phase) % P;
  if (tau < 0) tau += P;
  return tau < 30 ? 30 - tau : 0;
}

// ─────────────────────────────── generation ───────────────────────────────

const LM_KINDS: Landmark['kind'][] = ['clock', 'pendulumroad', 'mainspring', 'orrery', 'gearbridge'];
const LM_CDF = [0.34, 0.54, 0.69, 0.84, 1];
const LM_REACH: Record<Landmark['kind'], number> = { clock: 150, pendulumroad: 860, mainspring: 170, orrery: 300, gearbridge: 640 };
const LM_NAMES: Record<Landmark['kind'], string> = { clock: 'Clock Tower', pendulumroad: 'Pendulum Road', mainspring: 'The Mainspring', orrery: 'The Orrery', gearbridge: 'Gear Bridge' };

function road(key: string, id: number, ax: number, az: number, yaw: number, half: number, marks: number[]): Mech {
  const m = mech(key, id, MK.road, ax, az, yaw, half, 0);
  m.reach = half + CW.roadHalf + 12;
  m.marks = marks;
  return m;
}

function pendulum(key: string, id: number, ax: number, az: number, yaw: number, li: number, rng: Rng): Mech {
  const L = PEND_L[li];
  const m = mech(key, id, MK.pendulum, ax, az, yaw, L, 13 + li * 2 + rng.next() * 3);
  m.vi = li;
  m.period = TAU * Math.sqrt(L / CW.g);
  m.phase = frac01(id) * m.period;
  m.reach = L * Math.sin(CW.swing) + m.h + 30;
  return m;
}

function genLandmark(I: number, J: number, seed: number): Landmark {
  const rng = Rng.from(seed, I, J, 7710);
  const p = rng.next();
  let kind: Landmark['kind'] = 'clock';
  for (let k = 0; k < LM_KINDS.length; k++) {
    if (p < LM_CDF[k]) {
      kind = LM_KINDS[k];
      break;
    }
  }
  const C = CW.lmCell;
  const reach = LM_REACH[kind];
  const margin = reach + 80;
  const ax = I * C + margin + rng.next() * (C - 2 * margin);
  const az = J * C + margin + rng.next() * (C - 2 * margin);
  const yaw = rng.next() * TAU;
  const key = `L${I}_${J}`;
  const mechs: Mech[] = [];
  const fx = Math.sin(yaw);
  const fz = Math.cos(yaw);
  const id = (k: number) => hashId(seed, I, J, k, 7711);
  if (kind === 'clock') {
    const m = mech(`${key}_0`, id(0), MK.clock, ax, az, yaw, 300 + rng.next() * 40, 0);
    m.y = CW.plain + CW.plinth;
    m.reach = reach;
    m.lm = 'clock';
    m.name = 'Clock Tower';
    mechs.push(m);
  } else if (kind === 'mainspring') {
    const m = mech(`${key}_0`, id(0), MK.mainspring, ax, az, yaw, 200, 46);
    m.y = CW.plain + 5;
    m.speed = 0.05;
    m.phase = frac01(id(0)) * TAU;
    m.reach = reach;
    m.lm = 'mainspring';
    m.name = 'The Mainspring';
    mechs.push(m);
  } else if (kind === 'orrery') {
    const m = mech(`${key}_0`, id(0), MK.orrery, ax, az, yaw, 200, 150);
    m.y = CW.plain + 3;
    m.speed = 0.045;
    m.phase = frac01(id(0)) * TAU;
    m.reach = reach;
    m.lm = 'orrery';
    m.name = 'The Orrery';
    mechs.push(m);
  } else if (kind === 'pendulumroad') {
    // a 1.6 km straight steel road with six pendulum gates 240 m apart, phases staggered into a timing puzzle
    const marks: number[] = [];
    for (let k = 0; k < 6; k++) marks.push(-600 + k * 240);
    const rd = road(`${key}_r`, id(99), ax, az, yaw, 820, marks);
    rd.lm = 'pendulumroad';
    rd.name = 'Pendulum Road';
    mechs.push(rd);
    for (let k = 0; k < 6; k++) {
      const u = marks[k];
      const li = 1 + Math.floor(rng.next() * 3);
      const m = pendulum(`${key}_${k}`, id(k), ax + fx * u, az + fz * u, yaw, li, rng);
      m.phase = (k * 0.19 + rng.next() * 0.05) * m.period;
      m.lm = 'pendulumroad';
      m.name = `Pendulum Road gate ${k + 1}`;
      mechs.push(m);
    }
  } else {
    // gear bridge: five meshing 140 m turntables in a line, steel approaches at both ends
    const r = 70;
    const n = 5;
    const step = 2 * r;
    const first = -((n - 1) / 2) * step;
    const rd = road(`${key}_r`, id(99), ax, az, yaw, (n / 2) * step + 170, []);
    rd.lm = 'gearbridge';
    rd.name = 'Gear Bridge';
    mechs.push(rd);
    let prev: Mech | null = null;
    for (let k = 0; k < n; k++) {
      const u = first + k * step;
      const m = mech(`${key}_${k}`, id(k), MK.turntable, ax + fx * u, az + fz * u, yaw, r, CW.ttThick);
      m.vi = 24;
      m.reach = r * (1 + addendum(24)) + 30;
      m.lm = 'gearbridge';
      m.name = 'Gear Bridge';
      if (prev) meshWith(prev, m);
      else {
        m.speed = (rng.next() < 0.5 ? -1 : 1) * 0.07;
        m.phase = frac01(m.id) * TAU;
      }
      mechs.push(m);
      prev = m;
    }
  }
  return { key, kind, name: LM_NAMES[kind], ax, az, yaw, reach, mechs };
}

/** Regular kinds: cumulative weights. */
const KIND_CDF: [number, string][] = [
  [0.28, 'pair'],
  [0.36, 'turntable'],
  [0.52, 'cogwheel'],
  [0.76, 'piston'],
  [0.88, 'pendulum'],
  [0.95, 'drawbridge'],
  [1, 'clock'],
];

/** Candidate mechanisms of one kind around (0, 0) (centres offset later), returns their group reach. */
function makeKind(kind: string, key: string, seed: number, i: number, j: number, k: number, rng: Rng): Mech[] {
  const id = (s: number) => hashId(seed, i, j, k * 8 + s, 7701);
  const yaw = rng.next() * TAU;
  const fx = Math.sin(yaw);
  const fz = Math.cos(yaw);
  switch (kind) {
    case 'pair':
    case 'turntable': {
      const teeth = rng.next() < 0.6 ? 24 : 36;
      // Ø 40–300 m: bigger ones turn slower
      const r = 20 + Math.pow(rng.next(), 1.4) * 130;
      const a = mech(`${key}_0`, id(0), MK.turntable, 0, 0, yaw, r, CW.ttThick);
      a.vi = teeth;
      a.speed = (rng.next() < 0.5 ? -1 : 1) * (0.12 - ((r - 20) / 130) * 0.09) * (0.85 + rng.next() * 0.3);
      a.phase = frac01(a.id) * TAU;
      a.reach = tipRadius(a) + 30;
      if (kind === 'turntable') return [a];
      const tb = teeth === 36 ? (rng.next() < 0.5 ? 24 : 12) : rng.next() < 0.5 ? 12 : 24;
      const rb = (r * tb) / teeth;
      const b = mech(`${key}_1`, id(1), MK.turntable, fx * (r + rb), fz * (r + rb), yaw, rb, CW.ttThick);
      b.vi = tb;
      b.reach = tipRadius(b) + 30;
      meshWith(a, b);
      // centre the pair on its midpoint
      const mx = b.ax / 2;
      const mz = b.az / 2;
      a.ax -= mx;
      a.az -= mz;
      b.ax -= mx;
      b.az -= mz;
      return [a, b];
    }
    case 'cogwheel': {
      const r = 50 + Math.pow(rng.next(), 1.2) * 150;
      const m = mech(`${key}_0`, id(0), MK.cogwheel, 0, 0, yaw, r, 16 + rng.next() * 14);
      m.vi = r > 110 ? 36 : 24;
      m.speed = (rng.next() < 0.5 ? -1 : 1) * (0.05 - ((r - 50) / 150) * 0.04);
      m.phase = frac01(m.id) * TAU;
      m.reach = tipRadius(m) + 50;
      return [m];
    }
    case 'piston': {
      const ri = Math.floor(rng.next() * 3);
      const si = Math.floor(rng.next() * 3);
      const m = mech(`${key}_0`, id(0), MK.piston, 0, 0, yaw, PISTON_R[ri], PISTON_STROKE[si]);
      m.vi = ri * 3 + si;
      m.period = 6 + rng.next() * 8;
      m.phase = frac01(m.id) * m.period;
      m.reach = m.r * 1.6 + 30;
      return [m];
    }
    case 'pendulum': {
      const li = Math.floor(rng.next() * 4);
      const p = pendulum(`${key}_0`, id(0), 0, 0, yaw, li, rng);
      const rd = road(`${key}_r`, id(1), 0, 0, yaw, 330, [0]);
      return [rd, p];
    }
    case 'drawbridge': {
      const span = 80 + Math.floor(rng.next() * 5) * 20;
      const m = mech(`${key}_0`, id(0), MK.drawbridge, 0, 0, yaw, span / 2, 230 + rng.next() * 100);
      m.period = CW.bridgeCycle;
      m.phase = frac01(m.id) * CW.bridgeCycle;
      m.reach = Math.max(m.h + 10, 360);
      const rd = road(`${key}_r`, id(1), 0, 0, yaw, 350, [0]);
      return [rd, m];
    }
    default: {
      const m = mech(`${key}_0`, id(0), MK.clock, 0, 0, yaw, 150 + rng.next() * 110, 0);
      m.y = CW.plain + CW.plinth;
      m.reach = m.r * 0.07 + 46;
      return [m];
    }
  }
}

function genCell(i: number, j: number, seed: number): Mech[] {
  const rng = Rng.from(seed, i, j, 7700);
  const C = CW.cell;
  const L = landmarkAt(Math.floor((i * C) / CW.lmCell), Math.floor((j * C) / CW.lmCell), seed);
  const n = 2 + Math.floor(rng.next() * 5);
  const out: Mech[] = [];
  const disks: number[] = [];
  for (let k = 0; k < n; k++) {
    const p = rng.next();
    let kind = 'clock';
    for (const [c, name] of KIND_CDF) {
      if (p < c) {
        kind = name;
        break;
      }
    }
    const group = makeKind(kind, `c${i}_${j}_${k}`, seed, i, j, k, rng);
    let reach = 0;
    for (const m of group) reach = Math.max(reach, len(m.ax, m.az) + m.reach);
    const margin = reach + 30;
    if (C - 2 * margin < 50) continue;
    for (let tries = 0; tries < 5; tries++) {
      const cx = i * C + margin + rng.next() * (C - 2 * margin);
      const cz = j * C + margin + rng.next() * (C - 2 * margin);
      if (len(cx - L.ax, cz - L.az) < reach + L.reach + 80) continue;
      let ok = true;
      for (let q = 0; q < disks.length; q += 3) {
        if (len(cx - disks[q], cz - disks[q + 1]) < reach + disks[q + 2] + 40) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      disks.push(cx, cz, reach);
      for (const m of group) {
        m.ax += cx;
        m.az += cz;
        out.push(m);
      }
      break;
    }
  }
  return out;
}

const len = (x: number, z: number) => Math.sqrt(x * x + z * z);

// ─────────────────────────────── memo ───────────────────────────────

const cellMemo = new Map<number, Mech[]>();
const lmMemo = new Map<number, Landmark>();
let memoSeed = NaN;
const keyOf = (i: number, j: number) => (i + 32768) * 65536 + (j + 32768);
let lastI = NaN;
let lastJ = NaN;
let lastCell: Mech[] | null = null;
let lastLI = NaN;
let lastLJ = NaN;
let lastLm: Landmark | null = null;

function checkSeed(seed: number): void {
  if (seed === memoSeed) return;
  cellMemo.clear();
  lmMemo.clear();
  memoSeed = seed;
  lastCell = null;
  lastLm = null;
}

/** The landmark of 6 km cell (I, J) (memoized per thread). */
export function landmarkAt(I: number, J: number, seed: number): Landmark {
  checkSeed(seed);
  if (I === lastLI && J === lastLJ && lastLm) return lastLm;
  const k = keyOf(I, J);
  let L = lmMemo.get(k);
  if (!L) {
    if (lmMemo.size > 600) lmMemo.clear();
    L = genLandmark(I, J, seed);
    lmMemo.set(k, L);
  }
  lastLI = I;
  lastLJ = J;
  lastLm = L;
  return L;
}

/** The regular mechanisms of 2 km cell (i, j) (memoized per thread). */
export function cellMechs(i: number, j: number, seed: number): Mech[] {
  checkSeed(seed);
  if (i === lastI && j === lastJ && lastCell) return lastCell;
  const k = keyOf(i, j);
  let c = cellMemo.get(k);
  if (!c) {
    if (cellMemo.size > 2400) cellMemo.clear();
    c = genCell(i, j, seed);
    cellMemo.set(k, c);
  }
  lastI = i;
  lastJ = j;
  lastCell = c;
  return c;
}

/** Every mechanism (regular + landmark) whose centre lies within the ABSOLUTE rectangle (pad it for footprints). */
export function mechsInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed: number, out: Mech[] = []): Mech[] {
  const C = CW.cell;
  for (let i = Math.floor(minX / C); i <= Math.floor(maxX / C); i++) {
    for (let j = Math.floor(minZ / C); j <= Math.floor(maxZ / C); j++) {
      for (const m of cellMechs(i, j, seed)) if (m.ax >= minX && m.ax <= maxX && m.az >= minZ && m.az <= maxZ) out.push(m);
    }
  }
  const L = CW.lmCell;
  for (let I = Math.floor(minX / L); I <= Math.floor(maxX / L); I++) {
    for (let J = Math.floor(minZ / L); J <= Math.floor(maxZ / L); J++) {
      for (const m of landmarkAt(I, J, seed).mechs) if (m.ax >= minX && m.ax <= maxX && m.az >= minZ && m.az <= maxZ) out.push(m);
    }
  }
  return out;
}

// ─────────────────────────────── ground (def height / shade) ───────────────────────────────

export const ZONE = { plain: 0, pad: 1, road: 2, pit: 3, slot: 4, plinth: 5, canyon: 6, anvil: 7 } as const;

export interface MechProbe {
  /** Shaped ground (m). */
  h: number;
  zone: number;
  /** Distance inside the zone from its edge (m). */
  edge: number;
  /** Coordinates along / across the zone's owner (roads: along the lane). */
  u: number;
  v: number;
  /** Road: 1 on a timing-mark stripe. */
  mark: number;
  /** Owner kind (−1 = none). */
  kind: number;
  /** Radius / extent of the owner (anvil ring, plinth half). */
  size: number;
}

export function newMechProbe(): MechProbe {
  return { h: 0, zone: 0, edge: 0, u: 0, v: 0, mark: 0, kind: -1, size: 0 };
}

const smooth = (a: number, b: number, x: number) => {
  const t = x <= a ? 0 : x >= b ? 1 : (x - a) / (b - a);
  return t * t * (3 - 2 * t);
};

function setZone(P: MechProbe, zone: number, edge: number, u: number, v: number, kind: number, size: number): void {
  P.zone = zone;
  P.edge = edge;
  P.u = u;
  P.v = v;
  P.kind = kind;
  P.size = size;
}

function applyMech(m: Mech, ax: number, az: number, P: MechProbe): void {
  const dx = ax - m.ax;
  const dz = az - m.az;
  if (dx > m.reach || dx < -m.reach || dz > m.reach || dz < -m.reach) return;
  const sy = Math.sin(m.yaw);
  const cy = Math.cos(m.yaw);
  const u = dx * sy + dz * cy;
  const v = dx * cy - dz * sy;
  switch (m.kind) {
    case MK.turntable: {
      const d = len(dx, dz);
      const tip = tipRadius(m);
      if (d < tip + CW.ttGap) {
        P.h = m.y - CW.ttThick - 0.6;
        setZone(P, ZONE.pit, tip + CW.ttGap - d, u, v, m.kind, tip);
      } else if (d < tip + 30) {
        P.h += (m.y - P.h) * (1 - smooth(tip + CW.ttGap, tip + 30, d));
        if (P.zone === ZONE.plain) setZone(P, ZONE.pad, tip + 30 - d, u, v, m.kind, tip);
      }
      return;
    }
    case MK.cogwheel: {
      const tip = tipRadius(m);
      const half = m.h / 2 + CW.slotPad;
      const au = Math.abs(u);
      const av = Math.abs(v);
      const out = Math.max(av - half, au - tip - 8, 0);
      if (out < 40) P.h += (m.y - P.h) * (1 - smooth(0, 40, out));
      if (av < half && au < tip + 8) {
        const R = tip + 8;
        const floor = m.y - Math.sqrt(Math.max(0, R * R - u * u)) - 3;
        if (floor < P.h) P.h = floor;
        setZone(P, ZONE.slot, Math.min(half - av, R - au), u, v, m.kind, half);
      } else if (out < 40 && P.zone === ZONE.plain) setZone(P, ZONE.pad, 40 - out, u, v, m.kind, half);
      return;
    }
    case MK.piston: {
      const d = len(dx, dz);
      const R = m.r * 1.6 + 24;
      if (d > R) return;
      P.h += (m.y - P.h) * (1 - smooth(R - 16, R, d));
      if (d < m.r + 5) setZone(P, ZONE.anvil, m.r + 5 - d, u, v, m.kind, m.r);
      else if (P.zone === ZONE.plain || P.zone === ZONE.pad) setZone(P, ZONE.pad, R - d, u, v, m.kind, m.r);
      return;
    }
    case MK.pendulum: {
      // pads under the two arches (the road itself is a separate MK.road)
      const au = Math.abs(u);
      const av = Math.abs(v);
      const out = Math.max(au - 34, av - CW.roadHalf - 26, 0);
      if (out < 14) {
        P.h += (m.y - P.h) * (1 - smooth(0, 14, out));
        if (P.zone === ZONE.plain) setZone(P, ZONE.pad, 14 - out, u, v, m.kind, 34);
      }
      return;
    }
    case MK.drawbridge: {
      const au = Math.abs(u);
      const av = Math.abs(v);
      const w = m.r - 3;
      if (au < w + 16 && av < m.h + 16) {
        const out = Math.max(au - w, av - m.h, 0);
        P.h += (m.y - P.h) * (1 - smooth(0, 16, out));
      }
      if (au < w && av < m.h) {
        const ends = smooth(0, 70, m.h - av);
        const floor = m.y - CW.canyonDepth * ends - 1;
        if (floor < P.h) P.h = floor;
        setZone(P, ZONE.canyon, Math.min(w - au, m.h - av), u, v, m.kind, w);
      }
      return;
    }
    case MK.clock: {
      const half = m.r * 0.07 + 26;
      const out = Math.max(Math.abs(u) - half, Math.abs(v) - half, 0);
      if (out < 12) {
        P.h += (m.y - P.h) * (1 - smooth(0, 12, out));
        if (out <= 0) setZone(P, ZONE.plinth, half - Math.max(Math.abs(u), Math.abs(v)), u, v, m.kind, half);
        else if (P.zone === ZONE.plain) setZone(P, ZONE.pad, 12 - out, u, v, m.kind, half);
      }
      return;
    }
    case MK.mainspring:
    case MK.orrery: {
      const d = len(dx, dz);
      const half = m.kind === MK.mainspring ? m.h + 36 : 84;
      if (d < half + 14) {
        P.h += (m.y - P.h) * (1 - smooth(half, half + 14, d));
        if (d < half) setZone(P, ZONE.plinth, half - d, u, v, m.kind, half);
        else if (P.zone === ZONE.plain) setZone(P, ZONE.pad, half + 14 - d, u, v, m.kind, half);
      }
      return;
    }
    case MK.road: {
      const av = Math.abs(v);
      const au = Math.abs(u);
      if (au > m.r + 12) return;
      const out = Math.max(av - CW.roadHalf, au - m.r, 0);
      if (out < 12) P.h += (m.y - P.h) * (1 - smooth(0, 12, out));
      if (out <= 0 && (P.zone === ZONE.plain || P.zone === ZONE.pad)) {
        setZone(P, ZONE.road, CW.roadHalf - av, u, v, m.kind, m.r);
        P.mark = 0;
        const mk = m.marks;
        if (mk) {
          for (let q = 0; q < mk.length; q++) {
            const du = Math.abs(u - mk[q]);
            // two bands of stripes across the lane, 45–70 m before each hazard (both directions)
            if (du > 45 && du < 70 && ((du / 3) | 0) % 2 === 0) P.mark = 1;
          }
        }
      }
      return;
    }
  }
}

/**
 * Shape the ground at an ABSOLUTE point: `base` = the plain height there. Fills out (h, zone, …). One regular cell +
 * one landmark: footprints never cross their cell.
 */
export function mechProbe(ax: number, az: number, seed: number, base: number, out: MechProbe): MechProbe {
  out.h = base;
  out.zone = ZONE.plain;
  out.edge = 0;
  out.u = 0;
  out.v = 0;
  out.mark = 0;
  out.kind = -1;
  out.size = 0;
  const L = landmarkAt(Math.floor(ax / CW.lmCell), Math.floor(az / CW.lmCell), seed);
  // roads first (lowest priority zones), then the rest
  if (Math.abs(ax - L.ax) < L.reach && Math.abs(az - L.az) < L.reach) {
    for (const m of L.mechs) if (m.kind === MK.road) applyMech(m, ax, az, out);
    for (const m of L.mechs) if (m.kind !== MK.road) applyMech(m, ax, az, out);
  }
  const list = cellMechs(Math.floor(ax / CW.cell), Math.floor(az / CW.cell), seed);
  for (let k = 0; k < list.length; k++) if (list[k].kind === MK.road) applyMech(list[k], ax, az, out);
  for (let k = 0; k < list.length; k++) if (list[k].kind !== MK.road) applyMech(list[k], ax, az, out);
  return out;
}
