import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { takeSeeded } from '../../core/take';
import { TRAFFIC } from './config';
import { KINDS, MIX_CITY, MIX_HIGHWAY, MIX_PORT, pickKind, type KindId } from './kinds';
import { ROAD_HIGHWAY, ROAD_TOWN, type Junction, type Lane, type LaneNetwork, type Road, type Sample } from './Lanes';

/**
 * R04 traffic simulation: one SoA record per car (typed arrays, no per-frame allocation). Lane following on the
 * LaneNetwork (arc length p along a lane, lateral offset), IDM car following with reaction delay and weather-limited
 * braking, MOBIL-lite lane changes, signals (props' light phase) and give-way junctions, turning curves, panic,
 * crashes (→ physical near the player, virtual wrecks beyond), spawning/despawning around the focus. Positions are
 * ABSOLUTE (Float64): the floating origin never moves them.
 */

export const F_ALIVE = 1;
export const F_BRAKE = 2;
export const F_IND_L = 4;
export const F_IND_R = 8;
export const F_PANIC = 16;
export const F_REVERSE = 32;
/** virtual / static wreck (stopped forever, tilted) */
export const F_WRECK = 64;
/** a dynamic body drives the pose (not in lane lists) */
export const F_PHYS = 128;
export const F_KIN = 256;
export const F_CURVE = 512;
export const F_LC = 1024;
export const F_CONVOY = 2048;
export const F_CHAR = 4096;
export const F_GRANT = 8192;
/** hazard lights (broken down / jam head) */
export const F_HAZARD = 16384;
/** spawned by a command (jam/convoy/pileup): keep alive a while even out of range */
export const F_SCRIPTED = 32768;

export interface SimHooks {
  /** A crash near the player: make i physical (velocity in absolute frame). Returns false if not possible. */
  makePhysical(i: number, vx: number, vy: number, vz: number): boolean;
  /** Effects for a virtual crash at absolute (x, y, z), strength 0..1. */
  crashFx(x: number, y: number, z: number, strength: number): void;
  /** The car is about to be removed (release its body / render slot). */
  release(i: number): void;
  /** A car started honking (absolute position). */
  honk(x: number, y: number, z: number): void;
}

const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const wrapPi = (a: number) => {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
};

export class TrafficSim {
  readonly cap: number;
  // ── identity ──
  flags: Uint16Array;
  kind: Uint8Array;
  col: Float32Array;
  seed: Float32Array;
  // ── lane state ──
  lane: Int32Array;
  li: Int32Array;
  p: Float64Array;
  v: Float32Array;
  acc: Float32Array;
  v0f: Float32Array;
  react: Float32Array;
  reactT: Float32Array;
  lcFrom: Float32Array;
  lcT: Float32Array;
  lcCool: Float32Array;
  swerve: Float32Array;
  swerveTo: Float32Array;
  nextLane: Int32Array;
  panicT: Float32Array;
  crawlT: Float32Array;
  wreckT: Float32Array;
  /** damage 0..1+ (physical hits, blasts): tankers leak at 0.6, cars blow up at 1 */
  dmg: Float32Array;
  /** horn: honking time left, delay before the next honk (the cascade down a stuck queue) */
  honkT: Float32Array;
  honkD: Float32Array;
  // ── turning curve (absolute) ──
  cx0: Float64Array;
  cz0: Float64Array;
  cx1: Float64Array;
  cz1: Float64Array;
  cx2: Float64Array;
  cz2: Float64Array;
  cy0: Float32Array;
  cy2: Float32Array;
  cStart: Float32Array;
  cLen: Float32Array;
  // ── pose (absolute), prev for interpolation ──
  x: Float64Array;
  z: Float64Array;
  y: Float32Array;
  yaw: Float32Array;
  pitch: Float32Array;
  roll: Float32Array;
  px: Float64Array;
  pz: Float64Array;
  py: Float32Array;
  pyaw: Float32Array;
  /** pose blend (U-turns, merges): offset decaying over blendT */
  bx: Float32Array;
  bz: Float32Array;
  byaw: Float32Array;
  bT: Float32Array;
  /** wreck tilt (virtual crash) */
  tiltYaw: Float32Array;
  tiltRoll: Float32Array;
  /** distance² to the focus (refreshed every step) */
  d2: Float32Array;
  /** Z02: half length of each car (set with its kind: setKind): hot code reads it, no call returning a boxed double */
  halfL: Float32Array;
  /** R04 crush (TrafficApi.crush): 1 = folded flat (drawn at 35 % height above the sills, glass out, tyres flat,
   *  lights off; a dead wreck that never blows up). The flags word is full, so it lives here; reset by alloc. */
  crushed: Uint8Array;
  /** T2-N10 size ray (ASK-T2): the car's linear size (1 = its kind's). Box, render, halfL follow it; reset by spawn. */
  scale: Float32Array;

  count = 0;
  private free: number[] = [];
  time = 0;
  step = 0;
  /** focus + camera (absolute), set by the host every frame */
  fx = 0;
  fz = 0;
  camX = 0;
  camZ = 0;
  camFX = 0;
  camFZ = 1;
  /** player (absolute) + velocity, for the player-as-obstacle projection */
  playerX = 0;
  playerZ = 0;
  playerY = 0;
  playerVX = 0;
  playerVZ = 0;
  playerOn = false;
  /** effective radius (capped by the car budget) */
  rEff = 1000;
  radius = 1000;
  capCars = 300;
  perKm = 9;
  grip = 1;
  sight = 1e9;
  rushMult = 1;
  wrecks = 0;
  pileupSize = 0;
  pileupT = -999;
  /** ABSOLUTE bounds of the current pileup's crashes (the map's live mark); crashes > 500 m off its centre don't grow it. */
  pileupX0 = 0;
  pileupZ0 = 0;
  pileupX1 = 0;
  pileupZ1 = 0;
  /** reaction delay multiplier (clear weather 0.55, fog / rain / snow 1) */
  reactScale = 1;
  crashes = 0;
  simMs = 0;
  /** rubbernecking: wreck centres (absolute) refreshed 1 Hz */
  private wreckSpots: number[] = [];
  // spawn candidates
  private candRoads: Road[] = [];
  private candCum: number[] = [];
  /** Z02: entries in use (the arrays keep their storage: length = 0 freed it, every refresh regrew it) */
  private nCand = 0;
  private candTotal = 0;
  private refreshT = 0;
  private spawnAcc = 0;
  private fill = true;
  private tmp: Sample = { x: 0, z: 0, y: 0, tx: 0, tz: 0, bank: 0, grade: 0 };
  private tmp2: Sample = { x: 0, z: 0, y: 0, tx: 0, tz: 0, bank: 0, grade: 0 };
  private bins = new Float64Array(64);
  // leader search outputs
  private lGap = 0;
  private lV = 0;
  private lKind = 0;
  private lId = -1;
  private cRoad: Road[] = [];
  private cDir = new Int8Array(32);
  private cW = new Float32Array(32);
  /** Host hook: add scripted obstacles (blocked lanes) after the per-step rebuild. */
  extraObstacles: (() => void) | null = null;

  constructor(public net: LaneNetwork, cap: number, private hooks: SimHooks) {
    this.cap = cap;
    const F32 = () => new Float32Array(cap), F64 = () => new Float64Array(cap), I32 = () => new Int32Array(cap);
    this.flags = new Uint16Array(cap);
    this.kind = new Uint8Array(cap);
    this.col = new Float32Array(cap * 3);
    this.seed = F32();
    this.lane = I32().fill(-1);
    this.li = I32();
    this.p = F64();
    this.v = F32();
    this.acc = F32();
    this.v0f = F32();
    this.react = F32();
    this.reactT = F32();
    this.lcFrom = F32();
    this.lcT = F32();
    this.lcCool = F32();
    this.swerve = F32();
    this.swerveTo = F32();
    this.nextLane = I32().fill(-1);
    this.panicT = F32();
    this.crawlT = F32();
    this.wreckT = F32();
    this.dmg = F32();
    this.honkT = F32();
    this.honkD = F32();
    this.cx0 = F64();
    this.cz0 = F64();
    this.cx1 = F64();
    this.cz1 = F64();
    this.cx2 = F64();
    this.cz2 = F64();
    this.cy0 = F32();
    this.cy2 = F32();
    this.cStart = F32();
    this.cLen = F32();
    this.x = F64();
    this.z = F64();
    this.y = F32();
    this.yaw = F32();
    this.pitch = F32();
    this.roll = F32();
    this.px = F64();
    this.pz = F64();
    this.py = F32();
    this.pyaw = F32();
    this.bx = F32();
    this.bz = F32();
    this.byaw = F32();
    this.bT = F32();
    this.tiltYaw = F32();
    this.tiltRoll = F32();
    this.d2 = F32();
    this.halfL = F32();
    this.crushed = new Uint8Array(cap);
    this.scale = new Float32Array(cap).fill(1);
    for (let i = cap - 1; i >= 0; i--) this.free.push(i);
    net.onRemoveRoad = (r) => this.onRoadRemoved(r);
  }

  halfLen(i: number): number {
    return this.halfL[i];
  }

  /** Set car i's kind (and its half length). */
  setKind(i: number, kindIdx: number): void {
    this.kind[i] = kindIdx;
    this.halfL[i] = KINDS[kindIdx].len * 0.5 * this.scale[i];
  }

  isAlive(i: number): boolean {
    return (this.flags[i] & F_ALIVE) !== 0;
  }

  // ───────────────────────────── lane lists ─────────────────────────────
  private insert(i: number, lane: Lane): void {
    if (lane.n >= lane.ids.length) {
      const g = new Int32Array(lane.ids.length * 2);
      g.set(lane.ids);
      lane.ids = g;
    }
    const p = this.p[i];
    let lo = 0, hi = lane.n;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (this.p[lane.ids[m]] < p) lo = m + 1;
      else hi = m;
    }
    for (let k = lane.n; k > lo; k--) {
      lane.ids[k] = lane.ids[k - 1];
      this.li[lane.ids[k]] = k;
    }
    lane.ids[lo] = i;
    this.li[i] = lo;
    lane.n++;
    this.lane[i] = lane.id;
  }

  private detach(i: number): void {
    const lid = this.lane[i];
    if (lid < 0) return;
    const lane = this.net.lanes[lid];
    this.lane[i] = -1;
    if (!lane) return;
    let k = this.li[i];
    if (lane.ids[k] !== i) {
      k = -1;
      for (let q = 0; q < lane.n; q++) if (lane.ids[q] === i) k = q;
      if (k < 0) return;
    }
    for (let q = k; q < lane.n - 1; q++) {
      lane.ids[q] = lane.ids[q + 1];
      this.li[lane.ids[q]] = q;
    }
    lane.n--;
  }

  /** Take car i out of the lane lists (it became physical). */
  detachPublic(i: number): void {
    this.detach(i);
    this.nextLane[i] = -1;
  }

  private sortLanes(): void {
    const P = this.p;
    for (const lane of this.net.lanes) {
      if (!lane || lane.n === 0) continue;
      const ids = lane.ids;
      for (let a = 1; a < lane.n; a++) {
        const id = ids[a];
        const pv = P[id];
        let b = a - 1;
        while (b >= 0 && P[ids[b]] > pv) {
          ids[b + 1] = ids[b];
          b--;
        }
        ids[b + 1] = id;
      }
      for (let a = 0; a < lane.n; a++) this.li[ids[a]] = a;
    }
  }

  // ───────────────────────────── alloc / release ─────────────────────────────
  alloc(kindIdx: number): number {
    const i = this.free.pop();
    if (i === undefined) return -1;
    this.flags[i] = F_ALIVE;
    this.scale[i] = 1;
    this.setKind(i, kindIdx);
    const k = KINDS[kindIdx];
    const c = k.palette[Math.floor(Math.random() * k.palette.length)];
    this.col[i * 3] = ((c >> 16) & 255) / 255;
    this.col[i * 3 + 1] = ((c >> 8) & 255) / 255;
    this.col[i * 3 + 2] = (c & 255) / 255;
    this.seed[i] = Math.random();
    this.v0f[i] = (TRAFFIC.idm.driverMin + Math.random() * (TRAFFIC.idm.driverMax - TRAFFIC.idm.driverMin)) * (k.heavy ? TRAFFIC.idm.heavyFactor : 1);
    this.react[i] = TRAFFIC.idm.reactMin + Math.random() * (TRAFFIC.idm.reactMax - TRAFFIC.idm.reactMin);
    this.reactT[i] = 0;
    this.acc[i] = 0;
    this.lcT[i] = 1;
    this.lcFrom[i] = 0;
    this.lcCool[i] = 2 + Math.random() * 4;
    this.swerve[i] = this.swerveTo[i] = 0;
    this.panicT[i] = 0;
    this.crawlT[i] = 0;
    this.wreckT[i] = 0;
    this.dmg[i] = 0;
    this.crushed[i] = 0;
    this.honkT[i] = 0;
    this.honkD[i] = 0;
    this.bT[i] = 0;
    this.tiltYaw[i] = this.tiltRoll[i] = 0;
    this.nextLane[i] = -1;
    this.lane[i] = -1;
    this.count++;
    return i;
  }

  remove(i: number): void {
    if (!(this.flags[i] & F_ALIVE)) return;
    this.hooks.release(i);
    this.detach(i);
    if (this.flags[i] & F_WRECK) this.wrecks = Math.max(0, this.wrecks - 1);
    this.flags[i] = 0;
    this.nextLane[i] = -1;
    this.count--;
    this.free.push(i);
  }

  clearAll(): void {
    for (let i = 0; i < this.cap; i++) if (this.flags[i] & F_ALIVE) this.remove(i);
    this.wrecks = 0;
    this.pileupSize = 0;
    this.fill = true;
  }

  /** T6 hook (FR-0027): a seeded take: every ordinary car anew (wrecks and scripted blocks stay), the same ones each time. */
  reseed(): void {
    for (let i = 0; i < this.cap; i++) if (this.flags[i] & F_ALIVE && !(this.flags[i] & (F_WRECK | F_PHYS | F_SCRIPTED))) this.remove(i);
    this.free.sort((a, b) => b - a);
    this.spawnAcc = 0;
    this.step = 0;
    this.refill();
  }

  private onRoadRemoved(r: Road): void {
    for (const lane of r.lanes) while (lane.n > 0) this.remove(lane.ids[lane.n - 1]);
    for (let i = 0; i < this.cap; i++) {
      const nl = this.nextLane[i];
      if (nl >= 0 && this.net.lanes[nl]?.road === r) this.nextLane[i] = -1;
    }
  }

  /** Place car i on a lane at progress p (speed v) and plan its next turn. */
  place(i: number, lane: Lane, p: number, v: number): void {
    this.detach(i);
    this.p[i] = p;
    this.v[i] = v;
    this.insert(i, lane);
    this.flags[i] &= ~(F_CURVE | F_LC | F_GRANT);
    this.lcT[i] = 1;
    this.planNext(i);
    this.pose(i);
    this.px[i] = this.x[i];
    this.pz[i] = this.z[i];
    this.py[i] = this.y[i];
    this.pyaw[i] = this.yaw[i];
  }

  // ───────────────────────────── junction choice ─────────────────────────────
  private planNext(i: number): void {
    this.nextLane[i] = -1;
    this.flags[i] &= ~F_CURVE;
    const lane = this.net.lanes[this.lane[i]];
    if (!lane) return;
    const r = lane.road;
    const J = lane.dir > 0 ? r.jB : r.jA;
    const iEnd = lane.dir > 0 ? r.n : 0;
    const ax = r.tx[iEnd] * lane.dir, az = r.tz[iEnd] * lane.dir;
    const long = KINDS[this.kind[i]].len > 9.5;
    const cRoad = this.cRoad;
    cRoad.length = 0;
    let total = 0;
    for (const e of J.ends) {
      if (e.road === r && e.atB === lane.dir > 0) continue;
      const dir = e.atB ? -1 : 1;
      if (this.net.lanesIn(e.road, dir) === 0 || !e.road.alive) continue;
      const k = e.atB ? e.road.n : 0;
      const dx = e.road.tx[k] * dir, dz = e.road.tz[k] * dir;
      const dot = ax * dx + az * dz;
      // S05-b: town T-junctions turn square (in / out of the cross streets) like city corners
      const town = r.kind === ROAD_TOWN || e.road.kind === ROAD_TOWN;
      const fast = !town && (r.kind === ROAD_HIGHWAY || e.road.kind === ROAD_HIGHWAY || r.vmax > 22 || e.road.vmax > 22);
      if (dot < (fast ? 0.35 : -0.35)) continue;
      if (long && e.road.kind !== ROAD_HIGHWAY && e.road.vmax < 20 && KINDS[this.kind[i]].id !== 'bus') continue;
      if (e.road.kind === ROAD_TOWN && KINDS[this.kind[i]].len > 7) continue; // no trucks / buses into a cul-de-sac
      const w = e.road.kind === ROAD_TOWN ? 1 : e.road.knot ? 2 : dot > 0.85 ? 6 : 2; // T5-N01: a quarter take each knot ramp
      if (cRoad.length >= 32) break; // (T5-N08: a toll plaza's cut junction fans out to ~22 booth roads)
      this.cDir[cRoad.length] = dir;
      this.cW[cRoad.length] = w;
      cRoad.push(e.road);
      total += w;
    }
    if (!cRoad.length) {
      // S05-b: the cul-de-sac at the end of a town street: turn round onto the other lane
      if ((r.kind === ROAD_TOWN || r.port) && J.ends.length === 1) {
        const back = this.net.lane(r, -lane.dir, 0);
        this.nextLane[i] = back ? back.id : -1;
      }
      return;
    }
    let t = Math.random() * total;
    let pc = 0;
    for (let c = 0; c < cRoad.length; c++) {
      pc = c;
      if (t < this.cW[c]) break;
      t -= this.cW[c];
    }
    const pick = { road: cRoad[pc], dir: this.cDir[pc] };
    const n = this.net.lanesIn(pick.road, pick.dir);
    const k = pick.dir > 0 ? 0 : pick.road.n;
    const dx = pick.road.tx[k] * pick.dir, dz = pick.road.tz[k] * pick.dir;
    const dot = ax * dx + az * dz;
    const cross = az * dx - ax * dz; // < 0: right turn
    let idx = Math.min(lane.idx, n - 1);
    if (dot < 0.85) idx = cross < 0 ? n - 1 : 0;
    if (r.knot && !pick.road.knot) idx = n - 1; // T5-N01: off a knot ramp into the outer lane
    const nl = this.net.lane(pick.road, pick.dir, idx);
    this.nextLane[i] = nl ? nl.id : -1;
  }

  /** Build the turning curve for the transition lane → nextLane (called shortly before the curve starts). */
  private buildCurve(i: number, lane: Lane, nl: Lane): void {
    const J = lane.dir > 0 ? lane.road.jB : lane.road.jA;
    const t = this.tmp, u = this.tmp2;
    // lateral mismatch at the node → curve reach
    this.net.lanePoint(lane, lane.road.L, 0, t);
    this.net.lanePoint(nl, 0, 0, u);
    const mdx = t.x - u.x, mdz = t.z - u.z;
    const mis = Math.sqrt(mdx * mdx + mdz * mdz);
    let R = Math.max(J.box, Math.min(22, mis * 3));
    if (R < 0.5) return;
    const Rin = Math.min(R, lane.road.L * 0.45), Rout = Math.min(R, nl.road.L * 0.45);
    this.net.lanePoint(lane, lane.road.L - Rin, 0, t);
    this.net.lanePoint(nl, Rout, 0, u);
    this.cx0[i] = t.x;
    this.cz0[i] = t.z;
    this.cy0[i] = t.y;
    this.cx2[i] = u.x;
    this.cz2[i] = u.z;
    this.cy2[i] = u.y;
    // control point: intersection of the two tangent lines (fallback: midpoint)
    const d1x = t.tx, d1z = t.tz, d2x = u.tx, d2z = u.tz;
    const den = d1x * d2z - d1z * d2x;
    let mx = (t.x + u.x) / 2, mz = (t.z + u.z) / 2;
    if (Math.abs(den) > 0.05) {
      const qx = u.x - t.x, qz = u.z - t.z;
      const a = (qx * d2z - qz * d2x) / den;
      if (a > 0 && a < (Rin + Rout) * 1.2) {
        mx = t.x + d1x * a;
        mz = t.z + d1z * a;
      }
    }
    if (nl.road === lane.road) {
      // S05-b: a U-turn in a cul-de-sac: swing out past the road end (the tangents are parallel)
      mx = (t.x + u.x) / 2 + d1x * Rin * 2.2;
      mz = (t.z + u.z) / 2 + d1z * Rin * 2.2;
    }
    this.cx1[i] = mx;
    this.cz1[i] = mz;
    this.cStart[i] = lane.road.L - Rin;
    this.cLen[i] = Rin + Rout;
    this.flags[i] |= F_CURVE;
  }

  // ───────────────────────────── signals & give-way ─────────────────────────────
  /** The props' traffic lights run on GLOBAL_UNIFORMS.uTime (engine time): obey exactly the light you see. */
  signalTime(): number {
    const t = GLOBAL_UNIFORMS.uTime.value;
    return t > 0 ? t : this.time;
  }

  /**
   * Distance from the car centre to where it must stop at the end of its lane, or Infinity, into `sdOut`. Z02: `toEnd`
   * comes in through `sdEnd` and the result goes out through a field: a double passed to / returned from a call that
   * is not inlined is boxed (a heap number per car per frame; 110–180 kB/s in the allocation profile).
   */
  private sdEnd = 0.5;
  private sdOut = 0.5;
  private stopDistance(i: number, lane: Lane): void {
    const toEnd = this.sdEnd;
    this.sdOut = Infinity;
    const r = lane.road;
    const J: Junction = lane.dir > 0 ? r.jB : r.jA;
    // S05-b: at a town T-junction only the cross street stops (the main street has priority)
    const townStop = J.townT && r.kind === ROAD_TOWN;
    if (!J.signal && !J.yieldAll && !townStop) return;
    if (this.flags[i] & F_GRANT) return;
    const d = toEnd - J.box - 1.2 - this.halfL[i];
    if (d < -1) return; // already past the line
    if (J.signal) {
      const iEnd = lane.dir > 0 ? r.n : 0;
      const st = this.net.signalStateAt(J, Math.abs(r.tx[iEnd]) > Math.abs(r.tz[iEnd])); // (Z02: sigTime set per step)
      if (st === 0) return;
      if (st === 1) {
        const v = this.v[i];
        if (d < (v * v) / (2 * TRAFFIC.idm.b) * 0.9) return; // too late to stop on amber: go
      }
      this.sdOut = Math.max(0, d) + this.halfL[i];
      return;
    }
    // give-way / stop-sign: stop at the line, then go when the junction is free
    if (d < 2.5 && this.v[i] < 1.2) {
      const now = this.time;
      const free = (J.holdUntil < now || J.holdLane === lane.id) && (!townStop || this.mainClear(J));
      const hogging = J.holdLane === lane.id && now - J.holdSince > 7 && now - J.deniedAt < 1;
      if (free && !hogging) {
        if (J.holdLane !== lane.id) J.holdSince = now;
        J.holdLane = lane.id;
        J.holdUntil = now + 2.6;
        this.flags[i] |= F_GRANT;
        return;
      }
      J.deniedAt = now;
    }
    this.sdOut = Math.max(0, d) + this.halfL[i];
  }

  /** S05-b: no main-street car within ~3 s of a town T-junction (or still crossing it): the cross street may pull out. */
  private mainClear(J: Junction): boolean {
    for (let e = 0; e < J.ends.length; e++) {
      const end = J.ends[e];
      const r2 = end.road;
      if (r2.kind === ROAD_TOWN) continue;
      const dirIn = end.atB ? 1 : -1;
      const nIn = this.net.lanesIn(r2, dirIn);
      for (let k = 0; k < nIn; k++) {
        const l = this.net.lane(r2, dirIn, k);
        if (!l || l.n === 0) continue;
        const f = l.ids[l.n - 1];
        const toEnd = r2.L - this.p[f];
        if (toEnd > -6 && toEnd < 5 + this.v[f] * 3.2) return false;
      }
      const nOut = this.net.lanesIn(r2, -dirIn);
      for (let k = 0; k < nOut; k++) {
        const l = this.net.lane(r2, -dirIn, k);
        if (l && l.n > 0 && this.p[l.ids[0]] < 8) return false;
      }
    }
    return true;
  }

  // ───────────────────────────── leader search ─────────────────────────────
  private findLeader(i: number, lane: Lane): void {
    const p = this.p[i];
    const half = this.halfL[i];
    let gap = Infinity, lv = 0, kind = 0, lid = -1;
    const k = this.li[i];
    if (k + 1 < lane.n) {
      const j = lane.ids[k + 1];
      gap = this.p[j] - p - half - this.halfL[j];
      lv = this.v[j];
      kind = 1;
      lid = j;
    }
    for (let o = 0; o < lane.nObs; o++) {
      const op = lane.obsP[o];
      if (op < p - half) continue;
      const g = op - p - half - lane.obsH[o];
      if (g < gap) {
        gap = g;
        lv = lane.obsV[o];
        kind = 3;
        lid = -1;
      }
    }
    const c = lane.closures;
    for (let q = 0; q < c.length; q += 2) {
      if (c[q + 1] <= p) continue;
      if (c[q] > p) {
        const g = c[q] - p - half;
        if (g < gap) {
          gap = g;
          lv = 0;
          kind = 5;
          lid = -1;
        }
      }
      break;
    }
    // fog: cars and obstacles beyond sight are invisible (lights and closures are signposted)
    if ((kind === 1 || kind === 3) && gap > this.sight) {
      gap = Infinity;
      kind = 0;
    }
    if (kind !== 1) {
      const toEnd = lane.road.L - p;
      // look across the junction as far as a careful driver would: stopping distance + 3 s + margin
      const v = this.v[i];
      const look = 45 + v * 3 + (v * v) / (2 * TRAFFIC.idm.b);
      if (toEnd < look && toEnd < gap + 5) {
        this.sdEnd = toEnd;
        this.stopDistance(i, lane);
        const sd = this.sdOut;
        if (sd < Infinity) {
          const g = sd - half;
          if (g < gap) {
            gap = g;
            lv = 0;
            kind = 4;
            lid = -1;
          }
        }
        const nlId = this.nextLane[i];
        if (nlId >= 0) {
          const nl = this.net.lanes[nlId];
          if (nl && nl.n > 0) {
            const j = nl.ids[0];
            const g = toEnd + this.p[j] - half - this.halfL[j];
            if (g < gap && g < this.sight) {
              gap = g;
              lv = this.v[j];
              kind = 2;
              lid = j;
            }
          }
          if (nl) {
            for (let o = 0; o < nl.nObs; o++) {
              const g = toEnd + nl.obsP[o] - half - nl.obsH[o];
              if (g < gap && g < this.sight) {
                gap = g;
                lv = nl.obsV[o];
                kind = 3;
                lid = -1;
              }
            }
          }
        } else {
          const g = toEnd - half - 1.5;
          if (g < gap) {
            gap = g;
            lv = 0;
            kind = 6;
            lid = -1;
          }
        }
      }
    }
    // zipper: front cars of other lanes feeding the same next lane go first when they are closer to the merge
    if (kind !== 1 && this.nextLane[i] >= 0) {
      const toEnd = lane.road.L - p;
      if (toEnd < 70) {
        const nlId = this.nextLane[i];
        const J = lane.dir > 0 ? lane.road.jB : lane.road.jA;
        for (let e = 0; e < J.ends.length; e++) {
          const end = J.ends[e];
          const r2 = end.road;
          const dir2 = end.atB ? 1 : -1;
          const n2 = this.net.lanesIn(r2, dir2);
          for (let k2 = 0; k2 < n2; k2++) {
            const l2 = this.net.lane(r2, dir2, k2);
            if (!l2 || l2 === lane || l2.n === 0) continue;
            const f2 = l2.ids[l2.n - 1];
            if (this.nextLane[f2] !== nlId || this.flags[f2] & (F_PHYS | F_WRECK)) continue;
            const toEnd2 = r2.L - this.p[f2];
            if (this.v[f2] < 1 && toEnd2 > J.box + 2) continue; // waiting at its own line: not merging yet
            if (toEnd2 < toEnd || (toEnd2 === toEnd && f2 < i)) {
              const g = toEnd - toEnd2 - half - this.halfL[f2];
              if (g < gap) {
                gap = g;
                lv = this.v[f2];
                kind = 2;
                lid = f2;
              }
            }
          }
        }
      }
    }
    this.lGap = gap;
    this.lV = lv;
    this.lKind = kind;
    this.lId = lid;
  }

  /**
   * IDM acceleration of a car at speed iV wanting iV0 behind a leader at gap iGap driving iVl → iAcc. Z02: in / out
   * through fields (idm / desiredSpeed run per car per frame and per lane-change check: a double passed to or
   * returned from a call that is not inlined is boxed).
   */
  private iV = 0.5;
  private iV0 = 0.5;
  private iGap = 0.5;
  private iVl = 0.5;
  private iAcc = 0.5;
  private dsOut = 0.5;
  private idm(heavy: boolean): void {
    const v = this.iV, v0 = this.iV0, gap = this.iGap, vl = this.iVl;
    const I = TRAFFIC.idm;
    const a = heavy ? I.aHeavy : I.a;
    const T = heavy ? I.THeavy : I.T;
    let acc: number;
    if (v0 < 0.3) acc = v > 0.3 ? -Math.max(I.b, v / TRAFFIC.panic.stopTime) : -v * 4;
    else {
      const r = v / v0;
      acc = a * (1 - r * r * r * r);
    }
    if (gap < 1e6) {
      const sStar = I.s0 + Math.max(0, v * T + (v * (v - vl)) / (2 * Math.sqrt(a * I.b)));
      const g = Math.max(gap, 0.1);
      acc -= a * (sStar / g) * (sStar / g);
    }
    this.iAcc = acc;
  }

  /** Desired speed of car i on lane → dsOut. */
  private desiredSpeed(i: number, lane: Lane): void {
    let v0 = lane.road.vmax * this.v0f[i] * this.rushMult;
    // S05-b: town streets: crawl into the cul-de-sac turn and out of it; slow down to turn into a cross street
    const rd = lane.road;
    if (rd.kind === ROAD_TOWN) {
      const p = this.p[i];
      if (lane.dir > 0) {
        const toEnd = rd.L - p;
        if (toEnd < 30) v0 = Math.min(v0, 2.2 + toEnd * 0.2);
      } else if (p < 10) v0 = Math.min(v0, 3.5);
    } else if (this.nextLane[i] >= 0) {
      const nl = this.net.lanes[this.nextLane[i]];
      if (nl && nl.road.kind === ROAD_TOWN) {
        const toEnd = rd.L - this.p[i];
        if (toEnd < 50) v0 = Math.min(v0, 4.5 + toEnd * 0.3);
      }
    }
    if (this.crawlT[i] > 0 || TRAFFIC.density === 'jam') v0 = Math.min(v0, (TRAFFIC.jamCrawlKmh / 3.6) * this.v0f[i]);
    if (this.flags[i] & (F_PANIC | F_WRECK | F_HAZARD)) v0 = 0;
    // rubbernecking: slow down near a wreck on another lane / the other carriageway
    if (this.wreckSpots.length && v0 > 8) {
      const R = TRAFFIC.rubberR;
      for (let k = 0; k < this.wreckSpots.length; k += 2) {
        const dx = this.x[i] - this.wreckSpots[k], dz = this.z[i] - this.wreckSpots[k + 1];
        if (dx * dx + dz * dz < R * R) {
          v0 = Math.max(6, v0 * TRAFFIC.rubberFactor);
          break;
        }
      }
    }
    this.dsOut = v0;
  }

  // ───────────────────────────── the step ─────────────────────────────
  update(dt: number): void {
    const t0 = performance.now();
    this.time += dt;
    this.step++;
    this.net.sigTime = this.signalTime();
    this.refreshT -= dt;
    if (this.refreshT <= 0) {
      this.refreshT = 1;
      this.refresh();
    }
    this.sortLanes();
    this.buildObstacles();
    const I = TRAFFIC.idm;
    const maxBrake = I.maxBrake * this.grip;
    const fx = this.fx, fz = this.fz;
    // 1. accelerations
    for (let i = 0; i < this.cap; i++) {
      const f = this.flags[i];
      if (!(f & F_ALIVE)) continue;
      const dxF = this.x[i] - fx, dzF = this.z[i] - fz;
      this.d2[i] = dxF * dxF + dzF * dzF;
      if (f & F_PHYS) continue;
      const lid = this.lane[i];
      if (lid < 0) continue;
      const lane = this.net.lanes[lid];
      if (!lane) continue;
      if (f & F_WRECK) {
        this.acc[i] = 0;
        this.v[i] = 0;
        continue;
      }
      this.findLeader(i, lane);
      const heavy = KINDS[this.kind[i]].heavy;
      this.desiredSpeed(i, lane);
      this.iV = this.v[i];
      this.iV0 = this.dsOut;
      this.iGap = this.lGap;
      this.iVl = this.lV;
      this.idm(heavy);
      let a = this.iAcc;
      if (f & F_REVERSE) a = 0;
      // reaction delay: a sudden need to brake hard is acted on only after the driver notices (longer in bad
      // weather); an imminent collision (time to impact < 1.1 s) is reflex, no delay
      if (a < this.acc[i] - 2.5 && a < -2) {
        if (this.reactT[i] <= 0 && this.acc[i] > -1) this.reactT[i] = this.react[i] * this.reactScale;
      }
      if (this.reactT[i] > 0) {
        this.reactT[i] -= dt;
        const closing = this.v[i] - this.lV;
        if (closing <= 0 || this.lGap / closing > 1.1) a = Math.max(a, Math.min(this.acc[i], 0.5));
        else this.reactT[i] = 0;
      }
      if (a < -maxBrake) a = -maxBrake;
      this.acc[i] = a;
      if (a < -0.6 || (this.v[i] < 0.5 && this.lGap < 8)) this.flags[i] |= F_BRAKE;
      else this.flags[i] &= ~F_BRAKE;
      // crash check against the same-lane leader / an obstacle (fresh spawns just tuck in behind)
      this.wreckT[i] += dt;
      if ((this.lKind === 1 || this.lKind === 3) && this.lGap < 0.25) {
        const closing = this.v[i] - this.lV;
        if (this.wreckT[i] < 4) {
          if (closing > 0) this.v[i] = Math.max(0, this.lV);
        } else if (closing > 1.5) this.crash(i, this.lKind === 1 ? this.lId : -1, closing);
      }
    }
    // 2. integrate + transitions
    for (let i = 0; i < this.cap; i++) {
      const f = this.flags[i];
      if (!(f & F_ALIVE) || f & (F_PHYS | F_WRECK)) continue;
      const lid = this.lane[i];
      if (lid < 0) continue;
      let lane = this.net.lanes[lid];
      if (!lane) {
        this.remove(i);
        continue;
      }
      this.px[i] = this.x[i];
      this.pz[i] = this.z[i];
      this.py[i] = this.y[i];
      this.pyaw[i] = this.yaw[i];
      let v = this.v[i];
      if (f & F_REVERSE) {
        v = -2.5;
        this.panicT[i] -= dt;
        if (this.panicT[i] < TRAFFIC.panic.duration - 2.2) this.uTurn(i);
      } else {
        v += this.acc[i] * dt;
        if (v < 0) v = 0;
      }
      this.v[i] = v;
      this.p[i] += v * dt;
      if (this.p[i] < 0) this.p[i] = 0;
      // timers
      if (this.lcT[i] < 1) {
        this.lcT[i] = Math.min(1, this.lcT[i] + dt / TRAFFIC.mobil.duration);
        if (this.lcT[i] >= 1) this.flags[i] &= ~(F_LC | F_IND_L | F_IND_R);
      }
      if (this.lcCool[i] > 0) this.lcCool[i] -= dt;
      if (this.crawlT[i] > 0) this.crawlT[i] -= dt;
      if (f & F_PANIC) {
        this.panicT[i] -= dt;
        if (this.panicT[i] <= 0) {
          this.flags[i] &= ~(F_PANIC | F_HAZARD);
          this.swerveTo[i] = 0;
        }
      }
      const sw = this.swerve[i], swt = this.swerveTo[i];
      if (sw !== swt) this.swerve[i] = sw + Math.sign(swt - sw) * Math.min(Math.abs(swt - sw), 1.6 * dt);
      if (this.bT[i] > 0) this.bT[i] = Math.max(0, this.bT[i] - dt);
      // turning curve
      const nl = this.nextLane[i] >= 0 ? this.net.lanes[this.nextLane[i]] : null;
      if (nl && !(f & F_CURVE) && this.p[i] > lane.road.L - 26) this.buildCurve(i, lane, nl);
      // end of lane
      if (this.p[i] >= lane.road.L) {
        const blocked = nl && nl.n > 0 ? this.p[nl.ids[0]] - this.halfL[nl.ids[0]] - this.halfL[i] - (this.p[i] - lane.road.L) < 0.3 : false;
        if (nl && nl.road.alive && blocked) {
          this.p[i] = lane.road.L - 0.01;
          this.v[i] = 0;
        } else if (nl && nl.road.alive) {
          const over = this.p[i] - lane.road.L;
          this.detach(i);
          this.p[i] = over;
          this.insert(i, nl);
          if (this.flags[i] & F_CURVE) this.cStart[i] -= lane.road.L;
          this.flags[i] &= ~F_GRANT;
          lane = nl;
          const keepCurve = this.flags[i] & F_CURVE;
          this.planNext(i);
          this.flags[i] |= keepCurve;
        } else {
          // dead end: recycle out of sight, otherwise wait at the end
          if (!this.visible(this.x[i], this.z[i], 60)) {
            this.remove(i);
            continue;
          }
          this.p[i] = lane.road.L;
          this.v[i] = 0;
        }
      }
      if (this.flags[i] & F_CURVE && this.p[i] - this.cStart[i] > this.cLen[i]) this.flags[i] &= ~F_CURVE;
      this.pose(i);
    }
    // 3. horns: the cascade down stuck queues
    if (this.step % 20 === 0) this.hornWaves();
    for (let i = 0; i < this.cap; i++) {
      if (!(this.flags[i] & F_ALIVE)) continue;
      if (this.honkT[i] > 0) this.honkT[i] -= dt;
      const d = this.honkD[i];
      if (d > 0) {
        const nd = d - dt;
        this.honkD[i] = nd;
        if (nd <= 0) {
          this.honkT[i] = 0.35 + Math.random() * 0.5;
          this.hooks.honk(this.x[i], this.y[i], this.z[i]);
        }
      }
    }
    // 4. lane changes (staggered ~1 Hz per car)
    const phase = this.step % 30;
    for (let i = phase; i < this.cap; i += 30) {
      const f = this.flags[i];
      if (!(f & F_ALIVE) || f & (F_PHYS | F_WRECK | F_LC | F_PANIC | F_CONVOY | F_REVERSE)) continue;
      if (this.lcCool[i] > 0) continue;
      this.mobil(i);
    }
    // 4. spawn / despawn
    this.maintain(dt);
    this.simMs = this.simMs * 0.9 + (performance.now() - t0) * 0.1;
  }

  // ───────────────────────────── horn cascade ─────────────────────────────
  /** A queue stopped behind a wreck / a blocked lane honks progressively backward (a wave of horns + flashing
   * headlights running down the jam). Checked 3×/s. */
  private hornWaves(): void {
    const lanes = this.net.lanes;
    const tick = 20 / 60;
    for (let q = 0; q < lanes.length; q++) {
      const lane = lanes[q];
      if (!lane || lane.n < 3) {
        if (lane) {
          lane.stuck = 0;
          lane.lastWave = -99;
        }
        continue;
      }
      const f = lane.ids[lane.n - 1], b = lane.ids[lane.n - 2];
      const blocked = this.flags[f] & (F_WRECK | F_HAZARD) || (lane.nObs > 0 && this.v[f] < 0.5);
      if (!blocked || this.v[b] > 0.6 || this.d2[b] > 600 * 600) {
        lane.stuck = 0;
        lane.lastWave = -99;
        continue;
      }
      lane.stuck += tick;
      if (lane.stuck < 2.5 || lane.stuck - lane.lastWave < 7 + Math.random() * 4) continue;
      lane.lastWave = lane.stuck;
      let k = 0;
      for (let m = lane.n - 1; m >= 0 && k < 16; m--) {
        const j = lane.ids[m];
        if (this.flags[j] & (F_WRECK | F_PHYS)) continue;
        this.honkD[j] = 0.05 + k * 0.28 + Math.random() * 0.12;
        k++;
      }
    }
  }

  // ───────────────────────────── pose ─────────────────────────────
  pose(i: number): void {
    const lane = this.net.lanes[this.lane[i]];
    if (!lane) return;
    const lt = this.lcT[i];
    const lcK = lt < 1 ? (lt <= 0 ? 1 : 1 - lt * lt * (3 - 2 * lt)) : 0;
    const extra = this.lcFrom[i] * lcK + this.swerve[i];
    let yawOff = 0;
    if (this.flags[i] & F_CURVE && this.p[i] >= this.cStart[i]) {
      const u = Math.min(1, (this.p[i] - this.cStart[i]) / Math.max(0.1, this.cLen[i]));
      const a = 1 - u;
      const x0 = this.cx0[i], z0 = this.cz0[i], x1 = this.cx1[i], z1 = this.cz1[i], x2 = this.cx2[i], z2 = this.cz2[i];
      let x = a * a * x0 + 2 * a * u * x1 + u * u * x2;
      let z = a * a * z0 + 2 * a * u * z1 + u * u * z2;
      let tx = 2 * a * (x1 - x0) + 2 * u * (x2 - x1), tz = 2 * a * (z1 - z0) + 2 * u * (z2 - z1);
      const tl = Math.sqrt(tx * tx + tz * tz) || 1; // (Z02: no Math.hypot in per-frame code: it allocates)
      tx /= tl;
      tz /= tl;
      if (extra) {
        x += -tz * extra;
        z += tx * extra;
      }
      this.x[i] = x;
      this.z[i] = z;
      this.y[i] = this.cy0[i] + (this.cy2[i] - this.cy0[i]) * u;
      this.yaw[i] = Math.atan2(tx, tz);
      this.pitch[i] = 0;
      this.roll[i] = 0;
    } else {
      // Lanes.lanePoint (+ sample) written out here: this runs per car per frame and a call taking the doubles p /
      // extra (not inlined) boxed them (Z02: ~210 kB/s in the allocation profile). Keep it in step with Lanes.sample.
      const r = lane.road, dir = lane.dir;
      const pp = this.p[i];
      const s = dir > 0 ? pp : r.L - pp;
      const f = Math.max(0, Math.min(r.n - 1e-6, s / r.ds));
      const k = Math.floor(f), u = f - k;
      let x = r.x[k] + (r.x[k + 1] - r.x[k]) * u;
      let z = r.z[k] + (r.z[k + 1] - r.z[k]) * u;
      let y = r.y[k] + (r.y[k + 1] - r.y[k]) * u;
      let tx = r.tx[k] + (r.tx[k + 1] - r.tx[k]) * u, tz = r.tz[k] + (r.tz[k + 1] - r.tz[k]) * u;
      const tl = Math.sqrt(tx * tx + tz * tz) || 1;
      tx /= tl;
      tz /= tl;
      const bank = r.bank ? r.bank[k] + (r.bank[k + 1] - r.bank[k]) * u : 0;
      const grade = (r.y[k + 1] - r.y[k]) / r.ds;
      if (s < 0) {
        x += r.tx[0] * s;
        z += r.tz[0] * s;
      } else if (s > r.L) {
        x += r.tx[r.n] * (s - r.L);
        z += r.tz[r.n] * (s - r.L);
      }
      const l = dir * (lane.lat + extra); // signed lateral in the +s frame
      x += -tz * l;
      z += tx * l;
      y -= bank * l;
      this.x[i] = x;
      this.z[i] = z;
      this.y[i] = y;
      if (lcK > 0) {
        // heading follows the lateral drift of a lane change
        const dl = (this.lcFrom[i] * 6 * lt * (1 - lt)) / TRAFFIC.mobil.duration;
        yawOff = -Math.atan2(dl, Math.max(2, this.v[i]));
      }
      this.yaw[i] = Math.atan2(tx * dir, tz * dir) + yawOff;
      this.pitch[i] = -Math.atan(grade * dir);
      this.roll[i] = bank * dir * 0.8;
    }
    if (this.bT[i] > 0) {
      const k = this.bT[i] / 1.2;
      this.x[i] += this.bx[i] * k;
      this.z[i] += this.bz[i] * k;
      this.yaw[i] += this.byaw[i] * k;
    }
  }

  // ───────────────────────────── lane change (MOBIL-lite) ─────────────────────────────
  private mobil(i: number): void {
    const lane = this.net.lanes[this.lane[i]];
    if (!lane) return;
    const r = lane.road;
    const n = this.net.lanesIn(r, lane.dir);
    if (n < 2) return;
    const p = this.p[i];
    if (p > r.L - 70 || p < 8) return;
    const M = TRAFFIC.mobil, I = TRAFFIC.idm;
    const heavy = KINDS[this.kind[i]].heavy;
    const v = this.v[i];
    const half = this.halfL[i];
    this.desiredSpeed(i, lane);
    const v0 = this.dsOut;
    // forced: a closure ahead in this lane
    let forced = 0;
    const c = lane.closures;
    for (let q = 0; q < c.length; q += 2) if (c[q + 1] > p && c[q] - p < 320) forced = 3;
    for (let o = 0; o < lane.nObs; o++) if (lane.obsP[o] > p && lane.obsP[o] - p < 150 && lane.obsV[o] < 2) forced = Math.max(forced, 2.5);
    const accCur = this.acc[i];
    let best = -1, bestGain = M.gain;
    for (let side = -1; side <= 1; side += 2) {
      const idx = lane.idx + side;
      if (idx < 0 || idx >= n) continue;
      const tl = this.net.lane(r, lane.dir, idx);
      if (!tl) continue;
      let closed = false;
      for (let q = 0; q < tl.closures.length; q += 2) if (tl.closures[q] < p + 90 && tl.closures[q + 1] > p - 15) closed = true;
      if (closed) continue;
      // neighbours in the target lane (binary search)
      let lo = 0, hi = tl.n;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (this.p[tl.ids[m]] < p) lo = m + 1;
        else hi = m;
      }
      const lead = lo < tl.n ? tl.ids[lo] : -1;
      const fol = lo > 0 ? tl.ids[lo - 1] : -1;
      let gapL = Infinity, vL = v;
      if (lead >= 0) {
        gapL = this.p[lead] - p - half - this.halfL[lead];
        vL = this.v[lead];
      }
      for (let o = 0; o < tl.nObs; o++) {
        const g = tl.obsP[o] - p - half - tl.obsH[o];
        if (tl.obsP[o] > p - half - tl.obsH[o] && g < gapL) {
          gapL = g;
          vL = tl.obsV[o];
        }
      }
      let gapF = Infinity;
      if (fol >= 0) gapF = p - this.p[fol] - half - this.halfL[fol];
      if (gapL < I.s0 + 1 || gapF < I.s0 + 1.5) continue;
      this.iV = v;
      this.iV0 = v0;
      this.iGap = gapL;
      this.iVl = vL;
      this.idm(heavy);
      const accNew = this.iAcc;
      let folGain = 0;
      if (fol >= 0 && !(this.flags[fol] & (F_WRECK | F_PHYS))) {
        const vf = this.v[fol];
        let v0f = vf;
        if (this.net.lanes[this.lane[fol]]) {
          this.desiredSpeed(fol, tl);
          v0f = this.dsOut;
        }
        this.iV = vf;
        this.iV0 = v0f;
        this.iGap = gapF;
        this.iVl = v;
        this.idm(KINDS[this.kind[fol]].heavy);
        const accFolNew = this.iAcc;
        if (accFolNew < -M.safeDecel) continue;
        folGain = accFolNew - this.acc[fol];
      }
      const bias = side > 0 ? 0.12 : -0.08; // keep right unless overtaking
      const gain = accNew - accCur + M.politeness * folGain + bias + forced;
      if (gain > bestGain) {
        bestGain = gain;
        best = idx;
      }
    }
    if (best < 0) return;
    const tl = this.net.lane(r, lane.dir, best)!;
    const oldLat = lane.lat + this.lcFrom[i] * (this.lcT[i] < 1 ? 1 - smooth(this.lcT[i]) : 0);
    this.detach(i);
    this.insert(i, tl);
    this.lcFrom[i] = oldLat - tl.lat;
    this.lcT[i] = 0;
    this.lcCool[i] = M.cooldown + Math.random() * 3;
    this.flags[i] |= F_LC | (best > lane.idx ? F_IND_R : F_IND_L);
    this.flags[i] &= ~F_CURVE;
    this.planNext(i);
  }

  // ───────────────────────────── events ─────────────────────────────
  private crash(i: number, j: number, closing: number): void {
    const lane = this.net.lanes[this.lane[i]];
    if (!lane) return;
    this.crashes++;
    const now = this.time;
    if (now - this.pileupT > 45) this.pileupSize = 0;
    this.pileupT = now;
    const cx = this.x[i], cz = this.z[i];
    if (this.pileupSize === 0) {
      this.pileupX0 = this.pileupX1 = cx;
      this.pileupZ0 = this.pileupZ1 = cz;
    } else if (Math.abs(cx - (this.pileupX0 + this.pileupX1) * 0.5) < 500 && Math.abs(cz - (this.pileupZ0 + this.pileupZ1) * 0.5) < 500) {
      this.pileupX0 = Math.min(this.pileupX0, cx);
      this.pileupZ0 = Math.min(this.pileupZ0, cz);
      this.pileupX1 = Math.max(this.pileupX1, cx);
      this.pileupZ1 = Math.max(this.pileupZ1, cz);
    }
    this.pileupSize++;
    // near the player: real physics
    if (this.d2[i] < 380 * 380) {
      this.pose(i);
      const t = this.tmp;
      this.net.lanePoint(lane, this.p[i], 0, t);
      if (this.hooks.makePhysical(i, t.tx * this.v[i], 0, t.tz * this.v[i])) return;
    }
    // virtual crash: stop dead, slewed sideways, a puff of smoke
    this.toWreck(i, Math.min(1, closing / 14));
    if (j >= 0 && this.flags[j] & F_ALIVE && !(this.flags[j] & (F_PHYS | F_WRECK))) {
      if (closing > 7 && this.v[j] < 3) this.toWreck(j, Math.min(1, closing / 20));
      else this.v[j] = Math.max(this.v[j], Math.min(this.v[i], this.v[j] + closing * 0.4));
    }
  }

  toWreck(i: number, strength: number): void {
    if (this.flags[i] & F_WRECK) return;
    this.flags[i] |= F_WRECK | F_HAZARD;
    this.flags[i] &= ~(F_BRAKE | F_LC | F_IND_L | F_IND_R | F_CURVE | F_REVERSE);
    this.wrecks++;
    this.wreckT[i] = 0;
    this.v[i] = 0;
    this.acc[i] = 0;
    const s = (this.seed[i] - 0.5) * 2;
    this.tiltYaw[i] = s * (0.2 + 0.5 * strength);
    this.tiltRoll[i] = (Math.random() - 0.5) * 0.12 * strength;
    this.yaw[i] += this.tiltYaw[i];
    this.roll[i] += this.tiltRoll[i];
    this.pyaw[i] = this.yaw[i];
    this.hooks.crashFx(this.x[i], this.y[i], this.z[i], strength);
  }

  /** Panic: brake to 0 within 2 s, swerve to the shoulder, some reverse and turn back. */
  panicAt(ax: number, az: number, radius: number): number {
    const P = TRAFFIC.panic;
    let n = 0;
    const r2 = radius * radius;
    for (let i = 0; i < this.cap; i++) {
      const f = this.flags[i];
      if (!(f & F_ALIVE) || f & (F_PHYS | F_WRECK)) continue;
      const dx = this.x[i] - ax, dz = this.z[i] - az;
      if (dx * dx + dz * dz > r2) continue;
      n++;
      if (f & F_PANIC) {
        this.panicT[i] = Math.max(this.panicT[i], P.duration * 0.6);
        continue;
      }
      this.flags[i] |= F_PANIC | F_HAZARD;
      this.panicT[i] = P.duration * (0.8 + Math.random() * 0.4);
      this.reactT[i] = Math.random() * 0.5;
      const lane = this.net.lanes[this.lane[i]];
      const nLanes = lane ? this.net.lanesIn(lane.road, lane.dir) : 1;
      const side = lane && nLanes > 1 && lane.idx === 0 ? -0.6 : 1;
      this.swerveTo[i] = side * P.swerve * (0.6 + Math.random() * 0.4);
      if (Math.random() < P.reverseChance && lane && this.net.lanesIn(lane.road, -lane.dir) > 0 && !KINDS[this.kind[i]].heavy) {
        this.flags[i] |= F_REVERSE;
      }
    }
    return n;
  }

  private uTurn(i: number): void {
    this.flags[i] &= ~F_REVERSE;
    const lane = this.net.lanes[this.lane[i]];
    if (!lane) return;
    const r = lane.road;
    const ol = this.net.lane(r, -lane.dir, 0);
    if (!ol) return;
    const ox = this.x[i], oz = this.z[i], oyaw = this.yaw[i];
    const p = Math.max(0, Math.min(r.L, r.L - this.p[i]));
    for (let q = 0; q < ol.n; q++) if (Math.abs(this.p[ol.ids[q]] - p) < this.halfL[ol.ids[q]] + this.halfL[i] + 3) return;
    this.place(i, ol, p, 2);
    this.swerveTo[i] = 0;
    this.swerve[i] = 0;
    this.bx[i] = ox - this.x[i];
    this.bz[i] = oz - this.z[i];
    this.byaw[i] = wrapPi(oyaw - this.yaw[i]);
    this.bT[i] = 1.2;
    this.pose(i);
  }

  // ───────────────────────────── obstacles (physical cars, the player) ─────────────────────────────
  // (Z02: the obstacle goes in through fields, the hit comes back in net.hitS / hitL / hitD: no double arguments)
  private oX = 0.5;
  private oZ = 0.5;
  private oVX = 0.5;
  private oVZ = 0.5;
  private oHalf = 0.5;
  private oWid = 0.5;
  private readonly onProject = (r: Road): void => {
    const net = this.net;
    const s = net.hitS, l = net.hitL, d = net.hitD;
    if (d > 30) return;
    for (let q = 0; q < r.lanes.length; q++) {
      const lane = r.lanes[q];
      const latL = lane.dir * l; // lateral right of this lane's travel direction
      if (Math.abs(latL - lane.lat) > r.laneW * 0.5 + this.oWid * 0.5) continue;
      if (lane.nObs >= lane.obsP.length) continue;
      const p = lane.dir > 0 ? s : r.L - s;
      const k = Math.min(r.n, Math.max(0, Math.round(s / r.ds)));
      const vAlong = (this.oVX * r.tx[k] + this.oVZ * r.tz[k]) * lane.dir;
      lane.obsP[lane.nObs] = p;
      lane.obsV[lane.nObs] = Math.max(0, vAlong);
      lane.obsH[lane.nObs] = this.oHalf;
      lane.nObs++;
    }
  };

  /** Register the obstacle in oX / oZ / oVX / oVZ / oHalf / oWid on the lanes within 30 m. */
  private regObstacle(): void {
    const net = this.net;
    net.qx = this.oX;
    net.qz = this.oZ;
    net.qR = 30;
    net.projectQ(this.onProject);
  }

  private buildObstacles(): void {
    const lanes = this.net.lanes;
    for (let q = 0; q < lanes.length; q++) if (lanes[q]) lanes[q].nObs = 0;
    if (this.playerOn) {
      this.oX = this.playerX;
      this.oZ = this.playerZ;
      this.oVX = this.playerVX;
      this.oVZ = this.playerVZ;
      this.oHalf = 2.3;
      this.oWid = 2;
      this.regObstacle();
    }
    this.extraObstacles?.();
    for (let i = 0; i < this.cap; i++) {
      if ((this.flags[i] & (F_ALIVE | F_PHYS)) !== (F_ALIVE | F_PHYS)) continue;
      if (this.d2[i] > 700 * 700) continue;
      const k = KINDS[this.kind[i]];
      this.oX = this.x[i];
      this.oZ = this.z[i];
      this.oVX = (this.x[i] - this.px[i]) * 60;
      this.oVZ = (this.z[i] - this.pz[i]) * 60;
      this.oHalf = k.len * 0.5;
      this.oWid = k.wid;
      this.regObstacle();
    }
  }

  // ───────────────────────────── spawning ─────────────────────────────
  visible(ax: number, az: number, near: number): boolean {
    const dx = ax - this.camX, dz = az - this.camZ;
    const d2 = dx * dx + dz * dz;
    if (d2 < near * near) return true;
    if (d2 > TRAFFIC.spawnHidden * TRAFFIC.spawnHidden) return false;
    return dx * this.camFX + dz * this.camFZ > -10;
  }

  /** 1 Hz: candidate roads within the radius, effective radius under the car cap, rubbernecking spots. */
  private refresh(): void {
    const R = this.radius;
    const bins = this.bins;
    bins.fill(0);
    const binW = R / bins.length;
    this.nCand = 0;
    this.candTotal = 0;
    const per = this.perKm * this.rushMult;
    for (const r of this.net.roads) {
      if (!r || !r.alive) continue;
      const dx = Math.max(r.minX - this.fx, 0, this.fx - r.maxX), dz = Math.max(r.minZ - this.fz, 0, this.fz - r.maxZ);
      r.inLen = 0;
      if (dx * dx + dz * dz > R * R) continue;
      const lanes = r.nF + r.nB;
      const step = Math.max(1, Math.round(16 / r.ds));
      // (Z02: summed in a local: a double stored into a road's field per sample allocated ~200 kB per refresh)
      let inLen = 0;
      const fx = this.fx, fz = this.fz, sl = step * r.ds;
      for (let i = 0; i <= r.n; i += step) {
        const ex = r.x[i] - fx, ez = r.z[i] - fz;
        const d = Math.sqrt(ex * ex + ez * ez);
        if (d > R) continue;
        inLen += sl * r.dens; // T5-N01: knot ramps are busier
        bins[Math.min(bins.length - 1, Math.floor(d / binW))] += sl * lanes * r.dens;
      }
      r.inLen = inLen;
    }
    // effective radius: cars concentrate near the player when the budget is short
    let cum = 0, lenEff = 0;
    this.rEff = R;
    for (let b = 0; b < bins.length; b++) {
      cum += (bins[b] * per) / 1000;
      lenEff += bins[b];
      if (cum > this.capCars) {
        this.rEff = Math.max(250, (b + 1) * binW);
        break;
      }
    }
    this.lenEff = lenEff;
    for (const r of this.net.roads) {
      if (!r || !r.alive || r.inLen <= 0) continue;
      this.candTotal += r.inLen * (r.nF + r.nB);
      this.candRoads[this.nCand] = r;
      this.candCum[this.nCand] = this.candTotal;
      this.nCand++;
    }
    if (takeSeeded()) {
      // T6 hook (FR-0027): roads in the order of their place, not of the streaming
      const c = this.candRoads.slice(0, this.nCand).sort((a, b) => a.minX - b.minX || a.minZ - b.minZ || a.maxX - b.maxX || a.maxZ - b.maxZ);
      this.candTotal = 0;
      for (let k = 0; k < c.length; k++) {
        this.candRoads[k] = c[k];
        this.candCum[k] = this.candTotal += c[k].inLen * (c[k].nF + c[k].nB);
      }
    }
    // wreck spots for rubbernecking
    this.wreckSpots.length = 0;
    for (let i = 0; i < this.cap && this.wreckSpots.length < 16; i++) {
      if (this.flags[i] & F_ALIVE && this.flags[i] & (F_WRECK | F_PHYS)) this.wreckSpots.push(this.x[i], this.z[i]);
    }
  }

  /** Target car count: density × lane length within the effective radius, capped. */
  target(): number {
    return Math.min(this.capCars, Math.round((this.lenEff * this.perKm * this.rushMult) / 1000));
  }
  private lenEff = 0;

  private maintain(dt: number): void {
    // despawn (a slice per step)
    const lim = this.rEff + TRAFFIC.despawnExtra;
    const lim2 = lim * lim;
    const s0 = (this.step * 37) % this.cap;
    for (let q = 0; q < 48; q++) {
      const i = (s0 + q) % this.cap;
      const f = this.flags[i];
      if (!(f & F_ALIVE)) continue;
      if (f & (F_WRECK | F_PHYS) && !(f & F_SCRIPTED) && this.wreckT[i] > TRAFFIC.towAfter && !this.visible(this.x[i], this.z[i], 90)) {
        this.remove(i);
        continue;
      }
      if (this.d2[i] > (f & F_PHYS ? lim2 * 1.4 : lim2)) this.remove(i);
    }
    if (this.perKm <= 0) return;
    const want = this.target();
    if (this.count >= want || !this.nCand) {
      this.fill = false;
      return;
    }
    // spawn: a burst on start/teleport (hidden check off), then a few per second out of sight
    const deficit = want - this.count;
    let n = 0;
    if (this.fill) n = Math.min(deficit, 40); // (Z02: 120 per step made a 13 ms frame after teleports: ~3 steps now)
    else {
      this.spawnAcc += dt * Math.max(4, deficit * 0.6);
      n = Math.min(deficit, Math.floor(this.spawnAcc));
      this.spawnAcc -= n;
    }
    let tries = 0;
    for (let k = 0; k < n && tries < n * 4 + 8; tries++) if (this.spawnRandom(!this.fill)) k++;
    if (this.fill && this.count >= want * 0.92) this.fill = false;
  }

  /** Request a refill burst (teleport, density change). */
  refill(): void {
    this.fill = true;
    this.refreshT = 0;
  }

  private spawnRandom(hidden: boolean): boolean {
    if (!this.candTotal) return false;
    const u = Math.random() * this.candTotal;
    let lo = 0, hi = this.nCand - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (this.candCum[m] < u) lo = m + 1;
      else hi = m;
    }
    const r = this.candRoads[lo];
    if (!r?.alive) return false;
    const nl = r.nF + r.nB;
    const li = Math.floor(Math.random() * nl);
    const lane = r.lanes[li];
    if (!lane) return false;
    if (r.L < 40) return false;
    const p = 6 + Math.random() * Math.max(1, r.L - 34);
    const t = this.net.lanePoint(lane, p, 0, this.tmp);
    const dx = t.x - this.fx, dz = t.z - this.fz;
    if (dx * dx + dz * dz > this.rEff * this.rEff) return false;
    if (hidden && this.visible(t.x, t.z, 80)) return false;
    if (!hidden && dx * dx + dz * dz < 14 * 14) return false;
    const mix = r.mix ?? (r.port ? MIX_PORT : r.kind === ROAD_HIGHWAY || r.vmax > 25 ? MIX_HIGHWAY : MIX_CITY);
    const kind = pickKind(mix, Math.random());
    if (r.kind === ROAD_TOWN && KINDS[kind.index].len > 7) return false; // S05-b: cars and vans in the cul-de-sacs
    return this.spawnAt(lane, p, kind.index, -1) >= 0;
  }

  /** Spawn kind at (lane, p) if there is room. v < 0 = a safe speed for the gap. Returns the car id or −1. */
  spawnAt(lane: Lane, p: number, kindIdx: number, v: number, minGap = -1): number {
    const half = KINDS[kindIdx].len * 0.5;
    for (let q = 0; q < lane.closures.length; q += 2) if (p + half > lane.closures[q] - 6 && p - half < lane.closures[q + 1] + 6) return -1;
    // neighbours
    let lo = 0, hi = lane.n;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (this.p[lane.ids[m]] < p) lo = m + 1;
      else hi = m;
    }
    const lead = lo < lane.n ? lane.ids[lo] : -1;
    const fol = lo > 0 ? lane.ids[lo - 1] : -1;
    const vmax = lane.road.vmax;
    const need = minGap >= 0 ? minGap : Math.max(TRAFFIC.idm.s0 + 2, vmax * 0.9);
    let gapL = Infinity;
    if (lead >= 0) gapL = this.p[lead] - p - half - this.halfL[lead];
    if (fol >= 0 && p - this.p[fol] - half - this.halfL[fol] < need * 0.8) return -1;
    if (gapL < need) return -1;
    const i = this.alloc(kindIdx);
    if (i < 0) return -1;
    let sp = v;
    if (sp < 0) {
      sp = vmax * this.v0f[i] * (0.75 + Math.random() * 0.2);
      if (lead >= 0) {
        const vl = this.v[lead];
        // as if the leader might stop: a comfortable stop in the gap, plus part of its speed
        sp = Math.min(sp, Math.sqrt(6 * Math.max(0, gapL - TRAFFIC.idm.s0 - 1)) + 0.7 * vl);
      }
      if (this.perKm >= 50) sp = Math.min(sp, TRAFFIC.jamCrawlKmh / 3.6);
    }
    this.place(i, lane, p, Math.max(0, sp));
    return i;
  }

  // ───────────────────────────── queries ─────────────────────────────
  /** Car ids within r of absolute (ax, az) into out; returns the count. */
  queryNear(ax: number, az: number, r: number, out: number[]): number {
    out.length = 0;
    const r2 = r * r;
    for (let i = 0; i < this.cap; i++) {
      if (!(this.flags[i] & F_ALIVE)) continue;
      const dx = this.x[i] - ax, dz = this.z[i] - az;
      if (dx * dx + dz * dz <= r2) out.push(i);
    }
    return out.length;
  }

  kindId(i: number): KindId {
    return KINDS[this.kind[i]].id;
  }
}
