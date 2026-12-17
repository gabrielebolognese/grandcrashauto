import * as THREE from 'three';
import { CONFIG } from '../config';
import { Rng, hashString } from '../core/rng';
import type { GameContext, SkyPlaneInfo } from '../game/contracts';
import type { TaskHandle } from '../core/Tasks';
import { type PartDamageKind, type PlaneTypeId, JET_TYPES } from '../plane/types';
import { airportCellKnown, airportSiteAtCell, airportSiteById, externalSitesInRect, HOME_SITE, CELL as APT_CELL, type AirportSite } from '../features/airports/gen';
import { SKY_ALT, SKY_LABEL, SKY_SPEED, skyScale, type AirTraffic, type SkyPlane } from './AirTraffic';
import type { ISkyTraffic, SkyAdopt, SkyCtrl, SkyFlightInfo } from './skyTraffic';
import { SkyFlyover } from './SkyFlyover';
import { nearCamera, naturalHeightAbs } from './ground';
import { len2, len3 } from '../core/math';

/** Route points per flight (departure, ≤ 2 doglegs, destination; a circuit: here, upwind, crosswind, base, fix, join). */
const MAXP = 6;
/** Synthetic corridor fixes: one per 16 km cell (seeded), used where no airport is known. */
const CELL = 16000;
/** ASK-T1-mxrd933p: external airport sources (titan strips, islands…) are scanned and cached in tiles of this size (m). */
const EXT_TILE = 10000;
const tileKey = (ti: number, tj: number): number => (ti + 1e5) * 2e5 + (tj + 1e5);

/**
 * One flight of the busy sky (P04). Pure data: the position is analytic, `s = s0 + speed·(t − t0)` along a straight
 * polyline of ABSOLUTE points, altitude `min(cruise, depAlt + 0.12·s, arrAlt + 0.06·(len − s))` held above the terrain.
 * While it is REAL (`real`), the plane flies the same route and the data follows the plane.
 */
export interface Flight {
  id: number;
  live: boolean;
  /** Index in SkyFlights.live (swap-remove). */
  li: number;
  type: PlaneTypeId;
  flightNo: string;
  from: string;
  dest: string;
  pax: number;
  name: string;
  /** Route polyline (ABSOLUTE): points, cumulative length at each point, unit direction + yaw of each leg. */
  px: number[];
  pz: number[];
  cl: number[];
  dx: number[];
  dz: number[];
  yaw: number[];
  n: number;
  len: number;
  s0: number;
  t0: number;
  speed: number;
  cruise: number;
  depAlt: number;
  arrAlt: number;
  /** The route ends at a real airport (the profile climbs / descends there, no terrain floor near it). */
  depApt: boolean;
  arrApt: boolean;
  // ── live state (ABSOLUTE x/z, y = absolute altitude) ──
  s: number;
  seg: number;
  x: number;
  z: number;
  y: number;
  hdg: number; // yaw (0 = +Z)
  pitch: number;
  /** Terrain floor (absolute y) and the sky time of its next sample. */
  floor: number;
  floorAt: number;
  /** 2D distance to the focus (m), refreshed at 4 Hz. */
  dist: number;
  pinnedUntil: number;
  real: SkyPlane | null;
  /** Drawn as an impostor (SkyImpostors), assigned at 4 Hz. */
  imp: boolean;
  /** Sky time it appeared (impostors grow in). */
  born: number;
  /** ASK-T2 (T2-N10): its size (× model) after a size ray / skyTraffic.setScale; re-applied on promote. */
  scale?: number;
  // ── Slice C: airports ──
  /** 0 cruise (analytic) · 1 departure (take-off roll + 8° climb-out, integrated) · 2 approach + landing (integrated) ·
   * 3 vectored (P04-b: joining the queue, a go-around circuit, a divert; pursuit along its route, integrated). */
  mode: 0 | 1 | 2 | 3;
  /** Speed now in an airport phase (m/s). */
  v: number;
  /** The runway of an airport phase (null in cruise). */
  rw: Runway | null;
  /** Gear, flaps and landing lights down (1) / up (0). */
  gear: number;
  /** Parked after the roll-out until this sky time (−1 = still rolling). */
  parkT: number;
  /** Mid-air chain depth (a plane hit by the debris of the one ahead: 1, 2, 3). */
  chainD: number;
  // ── P04-b: joining the queue, go-arounds, diverts ──
  /** Destination airport id ('' = a corridor fix): cruise flights join its approach queue. */
  arrId: string;
  /** The join was tried (no runway / no slot: it flies on). */
  joinTried: boolean;
  /** Mode 3 (vectored: join / circuit / divert): the leg the pursuit is on, the join distance on final (m from the
   * threshold), what happens at the end (0 = join the final → mode 2, 1 = cruise on → mode 0), its level (abs y),
   * its speed target (m/s), the sky time it started. */
  jk: number;
  dj: number;
  jEnd: 0 | 1;
  lvl: number;
  vT: number;
  t3: number;
  /** Go-arounds flown and why the last one ('blocked' = something on the runway, 'spacing' = too close behind). */
  ga: number;
  why: string;
  /** Visual bank (Euler z, YXZ: negative = left wing down), smoothed. */
  bank: number;
  /** Mode 3 vertical speed (m/s), acceleration limited (the go-around pitch-up). */
  vy: number;
  /** Speed command on final from the sequencer (0 = its approach speed). */
  vCmd: number;
  /** Departure: route distance where it rotated (−1 = still on the ground). */
  rotS: number;
  /** Reroutes (seed salt), last low-pass roar (sky time), the go-around flyover played. */
  rr: number;
  roarT: number;
  fxDone: boolean;
  /** Z02: a promotion (2) / demotion (1) waiting in the ctx.tasks queue (0 = none). */
  qOp: number;
  /** Z07: queued for demotion because the real tier shrank (phone / quality drop), not for its distance. */
  overCap: boolean;
}

/** An airport runway in use by the sky (landing / take-off direction into the wind). ABSOLUTE. */
export interface Runway {
  id: string;
  name: string;
  kind: string;
  /** Landing threshold = take-off start, the direction both use (unit), length, elevation. */
  tx: number;
  tz: number;
  dx: number;
  dz: number;
  len: number;
  elev: number;
  /** Sky time the direction was picked (re-picked into the wind when idle), next departure. */
  dirT: number;
  nextDep: number;
  n: number;
  /** The circuit side (+1 right of the landing direction, −1 left): go-arounds turn this way. */
  side: number;
  /** Something on the runway (4 Hz): along-distance of the nearest blocker from the threshold (1e9 = clear), the sky
   * time it was last seen, whether it is you. */
  blockA: number;
  blockT: number;
  byPlayer: boolean;
  /** Go-arounds and queue joins so far (agent). */
  gaN: number;
  joinN: number;
  /** Sequencer stamp (dedupe per tick). */
  seq: number;
}

/** One airport the sky uses (agent `traffic airports`). */
export interface SkyStream {
  id: string;
  name: string;
  heading: number;
  final: { id: number; out: number }[];
  takeoff: number[];
  parked: number[];
  joining: number[];
  circuit: number[];
  diverting: number[];
  blocked: boolean;
  you: boolean;
  goArounds: number;
  joins: number;
}

interface Node {
  x: number;
  z: number;
  name: string;
  elev: number;
  apt: boolean;
  /** Airport id ('' = corridor fix). */
  id: string;
}

interface KnownAirport {
  id: string;
  x: number;
  z: number;
  name: string;
  elev: number;
  kind: string;
}

type MixKind = PlaneTypeId | 'jet';
// P07: the Packhorse freighter flies 4 % of the traffic
const MIX: readonly MixKind[] = ['airliner', 'jumbo', 'bizjet', 'prop', 'jet', 'cargo'];
const MIX_W: readonly number[] = [0.38, 0.2, 0.2, 0.12, 0.06, 0.04];
/** Leg lengths before / after the point it is spawned at (m), per kind. */
const LEG: Record<PlaneTypeId, [number, number]> = {
  prop: [6000, 22000], bizjet: [12000, 40000], airliner: [14000, 45000], jumbo: [28000, 70000],
  viper: [15000, 50000], hammerhead: [15000, 50000], wraith: [20000, 60000], bomber: [20000, 60000],
  cargo: [14000, 45000], seaplane: [5000, 18000], flyingboat: [20000, 60000], glider: [3000, 9000], gyre: [20000, 60000],
};
const PAX: Record<PlaneTypeId, [number, number]> = { prop: [1, 6], bizjet: [2, 14], airliner: [110, 220], jumbo: [280, 520], viper: [1, 1], hammerhead: [1, 2], wraith: [1, 1], bomber: [4, 6], cargo: [3, 5], seaplane: [1, 4], flyingboat: [120, 260], glider: [1, 1], gyre: [12, 13] };
const AIRLINES = ['SW', 'CL', 'TW', 'PG', 'LX', 'BX', 'MK', 'CU', 'AQ', 'PX', 'DV', 'HZ'];
const CALLSIGN: Record<string, string> = { viper: 'VIPER', hammerhead: 'HAMMER', wraith: 'GHOST', bomber: 'CROW', cargo: 'PACK', gyre: 'SPECTRE' };
const PLACE_A = ['Cloud', 'Neon', 'Glass', 'Ember', 'Moon', 'Vapor', 'Titan', 'Lantern', 'Copper', 'Violet', 'Aurora', 'Thunder', 'Mirror', 'Coral', 'Saffron', 'Hollow', 'Velvet', 'Storm', 'Amber', 'Echo', 'Opal', 'Salt', 'Cobalt', 'Paper'];
const PLACE_B = ['Atoll', 'Reach', 'Bay', 'Spires', 'Mesa', 'Fjord', 'Harbour', 'Plateau', 'Gardens', 'Steppe', 'Falls', 'Keys', 'Crown', 'Basin', 'Point', 'Shelf', 'Isles', 'Canyon', 'Dunes', 'Haven'];
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

const TYPE_IDX: Record<PlaneTypeId, number> = { prop: 0, bizjet: 1, airliner: 2, jumbo: 3, viper: 4, hammerhead: 5, wraith: 6, bomber: 7, cargo: 8, seaplane: 9, flyingboat: 10, glider: 11, gyre: 12 };
/** Impostor types (P06: the bomber too, so a called run shows from the horizon; random traffic never picks it). */
export const SKY_TYPES: readonly PlaneTypeId[] = ['prop', 'bizjet', 'airliner', 'jumbo', 'viper', 'hammerhead', 'wraith', 'bomber', 'cargo', 'seaplane', 'flyingboat', 'glider', 'gyre'];

const byDist = (a: Flight, b: Flight) => a.dist - b.dist;
/** Approach speed (m/s) per type; take-off rotation at 0.95 × it. */
const VAPP: Record<PlaneTypeId, number> = { prop: 38, bizjet: 62, airliner: 70, jumbo: 78, viper: 74, hammerhead: 76, wraith: 74, bomber: 76, cargo: 62, seaplane: 34, flyingboat: 76, glider: 24, gyre: 66 };
const GLIDE = Math.tan((3 * Math.PI) / 180);
const CLIMB = Math.tan((8 * Math.PI) / 180);
/** Touchdown past the threshold (m), roll-out deceleration, take-off acceleration (m/s²), taxi speed (m/s). */
const TD = 300;
const DECEL = 2.5;
const ACCEL = 2.2;
const TAXI = 9;
/** P04-b: cruise flights to an airport with a runway join its approach queue this far before it (m; props closer). */
const JOIN_AT = 16000;
const JOIN_AT_PROP = 9000;
/** Join point on final: never closer to the threshold than this (m); the final approach fix is FAF before it. */
const DJ_MIN = 6000;
const FAF = 2500;
/** Circuit: downwind leg offset (m), upwind past the runway end (m), height above the runway (m). */
const CIRC_W = 3200;
const CIRC_UP = 1600;
const CIRC_H: Record<PlaneTypeId, number> = { prop: 320, bizjet: 450, airliner: 480, jumbo: 560, viper: 520, hammerhead: 520, wraith: 520, bomber: 520, cargo: 450, seaplane: 300, flyingboat: 520, glider: 300, gyre: 480 };
/** Max turn rate while vectored (rad/s). */
const TURN: Record<PlaneTypeId, number> = { prop: 0.1, bizjet: 0.075, airliner: 0.062, jumbo: 0.052, viper: 0.11, hammerhead: 0.1, wraith: 0.11, bomber: 0.055, cargo: 0.07, seaplane: 0.1, flyingboat: 0.05, glider: 0.12, gyre: 0.07 };
/** Go-around: an arrival this close to the threshold (m) with something on the runway goes around (≈ 38 m up: a balked
 * landing that thunders ~90 m over whoever sits on the runway numbers). */
const GA_DECIDE = 450;
/** Spacing on final: closer than this behind the plane ahead (m) = go around. */
const GA_SPACING = 650;
const byOut = (a: Flight, b: Flight) => a.cl[1] - a.s - (b.cl[1] - b.s);
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();
/** Reused Rapier getter target (no target = a new object per call); read at once, never kept across calls. */
const _bt = { x: 0, y: 0, z: 0 };
const ZERO_V = { x: 0, y: 0, z: 0 };

function newFlight(): Flight {
  const arr = () => new Array<number>(MAXP).fill(0);
  return {
    id: 0, live: false, li: -1, type: 'airliner', flightNo: '', from: '', dest: '', pax: 0, name: '',
    px: arr(), pz: arr(), cl: arr(), dx: arr(), dz: arr(), yaw: arr(), n: 0, len: 0,
    s0: 0, t0: 0, speed: 150, cruise: 2000, depAlt: 2000, arrAlt: 2000, depApt: false, arrApt: false,
    s: 0, seg: 0, x: 0, z: 0, y: 0, hdg: 0, pitch: 0, floor: 0, floorAt: 0, dist: 0, pinnedUntil: 0, real: null, imp: false, born: 0,
    mode: 0, v: 0, rw: null, gear: 0, parkT: -1, chainD: 0,
    arrId: '', joinTried: false, jk: 0, dj: 0, jEnd: 0, lvl: 0, vT: 0, t3: 0, ga: 0, why: '', bank: 0, vy: 0, vCmd: 0, rotS: -1, rr: 0, roarT: -99, fxDone: false, qOp: 0, overCap: false,
  };
}

const wrapA = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/** A fantasy destination for a corridor fix (seeded). */
function placeName(r: Rng): string {
  return `${PLACE_A[Math.floor(r.next() * PLACE_A.length)]} ${PLACE_B[Math.floor(r.next() * PLACE_B.length)]}`;
}

/**
 * P04 · BUSY SKIES. Hundreds of flights between airports across the endless world, in three tiers by distance from
 * the camera: REAL planes (< 6 km promote, > 7.6 km demote: AirTraffic), IMPOSTORS (instanced LOD-2 meshes + strobes
 * out to 25 km: SkyImpostors) and DATA (positions only, out to 20–40 km: the map, targeting, the agent). Ids are stable
 * and shared by every tier; any action pins a flight (promoted now, kept real 120 s). Also the `ctx.skyTraffic` API.
 */
export class SkyFlights implements ISkyTraffic {
  /** Live flights (any tier). */
  readonly live: Flight[] = [];
  private free: Flight[] = [];
  private ids = new Map<number, Flight>();
  private nextId = 1;
  private spawnN = 0;
  /** Sky clock (s of game time while playing). */
  t = 0;
  private manageT = 0;
  private initial = true;
  private holds: number[] = [];
  private sorted: Flight[] = [];
  private typeCount = new Int32Array(SKY_TYPES.length);
  private apts: KnownAirport[] = [];
  private aptT = 0;
  private home: KnownAirport | null = null;
  private floorIdx = 0;
  private A: Node = { x: 0, z: 0, name: '', elev: 0, apt: false, id: '' };
  private B: Node = { x: 0, z: 0, name: '', elev: 0, apt: false, id: '' };
  // P04-b sequencer: runways in use, one runway's final queue, where you are (LOCAL), pursuit scratch values
  private rwUsed: Runway[] = [];
  private q: Flight[] = [];
  private seqN = 0;
  private me = new THREE.Vector3();
  private meOk = false;
  private pu = 0;
  private pd = 0;
  private qx = 0;
  private qz = 0;
  private gaToastT = -99;
  private wx = new Array<number>(MAXP).fill(0);
  private wz = new Array<number>(MAXP).fill(0);
  // the contract list (missiles.sky): pooled infos, rebuilt once per frame
  private infos: SkyPlaneInfo[] = [];
  private infoPool: SkyPlaneInfo[] = [];
  private stamp = 0;
  private infoStamp = -1;
  private realN = 0;
  private impN = 0;
  // Slice C: airports
  private runways = new Map<string, Runway | null>();
  private streamT = 1;
  private rests = new Map<PlaneTypeId, number>();
  private chains: { id: number; at: number; depth: number }[] = [];
  private nearApts: { a: KnownAirport; d: number }[] = [];
  private saved: { data: { density: number }; update(fn: (d: { density: number }) => void): void } | null = null;
  private readonly flyover: SkyFlyover;

  constructor(
    private ctx: GameContext,
    private traffic: AirTraffic,
    /** Damage, board and mid-air chains need the missile system (strike, modes, fx); set by MissileSystem. */
    private hooks: { damage(p: SkyPlane, part: string, energy: number, kind?: PartDamageKind): void; beforeBoard(): void; chain(p: SkyPlane, depth: number): void },
  ) {
    this.flyover = new SkyFlyover(ctx);
  }

  init(): void {
    try {
      this.saved = this.ctx.save.feature('skytraffic', { density: CONFIG.missiles.traffic.density });
      const d = Number(this.saved.data.density);
      if (Number.isFinite(d)) CONFIG.missiles.traffic.density = Math.max(0, Math.min(3, d));
    } catch {
      /* no save: config default */
    }
  }

  // ───────────────────────────── tiers ─────────────────────────────
  get density(): number {
    return CONFIG.missiles.traffic.density;
  }

  set density(v: number) {
    const d = Math.max(0, Math.min(3, Number.isFinite(v) ? v : 1));
    CONFIG.missiles.traffic.density = d;
    this.saved?.update((s) => (s.density = d));
    this.manageT = 0; // apply at once
  }

  get count(): { flights: number; real: number; impostors: number } {
    return { flights: this.live.length + this.adoptedCount(), real: this.traffic.planes.length, impostors: this.impN };
  }

  private adoptedCount(): number {
    let n = 0;
    for (const p of this.traffic.planes) if (!p.flight) n++;
    return n;
  }

  /** Z07: real-plane seats at use time (phones × phoneCount, ≥ 2; pins come on top). */
  private realCap(q: 'low' | 'medium' | 'high'): number {
    const T = CONFIG.missiles.traffic;
    return this.ctx.quality.isMobile ? Math.max(2, Math.round(T.count[q] * T.phoneCount)) : T.count[q];
  }

  /** Z07: promote radius (phones: impostors beyond ~2.5 km). */
  private promoteR(): number {
    const T = CONFIG.missiles.traffic;
    return this.ctx.quality.isMobile ? T.phonePromoteR : T.promoteR;
  }

  /** Z07: demote radius (phones shorter, always > the promote radius). */
  private demoteR(): number {
    const T = CONFIG.missiles.traffic;
    return this.ctx.quality.isMobile ? Math.max(T.phoneDemoteR, T.phonePromoteR + 400) : T.demoteR;
  }

  private level(): 'low' | 'medium' | 'high' {
    const l = this.ctx.quality.level;
    return l === 'low' || l === 'high' ? l : 'medium';
  }

  private alloc(): Flight {
    const f = this.free.pop() ?? newFlight();
    f.mode = 0;
    f.v = 0;
    f.rw = null;
    f.gear = 0;
    f.parkT = -1;
    f.chainD = 0;
    f.arrId = '';
    f.joinTried = false;
    f.jk = 0;
    f.dj = 0;
    f.jEnd = 0;
    f.ga = 0;
    f.why = '';
    f.bank = 0;
    f.vy = 0;
    f.vCmd = 0;
    f.rotS = -1;
    f.rr = 0;
    f.roarT = -99;
    f.fxDone = false;
    f.qOp = 0;
    f.overCap = false;
    return f;
  }

  private activate(f: Flight): void {
    f.live = true;
    f.li = this.live.length;
    this.live.push(f);
    this.ids.set(f.id, f);
    this.stamp++;
  }

  /** Remove a flight (its real plane, if any, must be gone or released first). */
  private kill(f: Flight): void {
    if (!f.live) return;
    const L = this.live;
    const i = f.li;
    const last = L[L.length - 1];
    L[i] = last;
    last.li = i;
    L.pop();
    f.live = false;
    f.li = -1;
    f.imp = false;
    if (f.real) f.real.flight = null;
    f.real = null;
    this.ids.delete(f.id);
    this.free.push(f);
    this.stamp++;
  }

  private pinnedF(f: Flight): boolean {
    return f.pinnedUntil > this.t || (!!f.real && this.traffic.isPinned(f.real));
  }

  // ───────────────────────────── routes ─────────────────────────────
  /** Build the route polyline from the first n points of wx / wz. */
  private setRoute(f: Flight, n: number): void {
    f.n = n;
    let L = 0;
    for (let i = 0; i < n; i++) {
      f.px[i] = this.wx[i];
      f.pz[i] = this.wz[i];
      f.cl[i] = L;
      if (i < n - 1) {
        const dx = this.wx[i + 1] - this.wx[i], dz = this.wz[i + 1] - this.wz[i];
        const l = Math.max(1, len2(dx, dz));
        f.dx[i] = dx / l;
        f.dz[i] = dz / l;
        f.yaw[i] = Math.atan2(dx, dz);
        L += l;
      } else {
        f.dx[i] = f.dx[Math.max(0, i - 1)];
        f.dz[i] = f.dz[Math.max(0, i - 1)];
        f.yaw[i] = f.yaw[Math.max(0, i - 1)];
      }
    }
    f.len = L;
    f.seg = 0;
  }

  /** The seeded corridor fix of the 16 km cell holding (x, z). */
  private synth(x: number, z: number, out: Node): Node {
    const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
    const r = Rng.from(CONFIG.game.seed, cx, cz, 0x5c17);
    out.x = (cx + 0.2 + 0.6 * r.next()) * CELL;
    out.z = (cz + 0.2 + 0.6 * r.next()) * CELL;
    out.name = placeName(r);
    out.elev = 0;
    out.apt = false;
    out.id = '';
    return out;
  }

  /** The route end near (x, z): a known airport within 9 km (usually), else the corridor fix of that cell. */
  private snap(x: number, z: number, r: Rng, homeOnly: boolean, out: Node): Node {
    let best: KnownAirport | null = null;
    let bd = 9000 * 9000;
    const list = this.apts;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (homeOnly && a !== this.home) continue;
      const d = (a.x - x) ** 2 + (a.z - z) ** 2;
      if (d < bd) {
        bd = d;
        best = a;
      }
    }
    const take = r.next() < 0.8;
    if (best && take) {
      out.x = best.x;
      out.z = best.z;
      out.name = best.name;
      out.elev = best.elev;
      out.apt = true;
      out.id = best.id;
      return out;
    }
    return this.synth(x, z, out);
  }

  /**
   * Known airports + home, refreshed every 5 s. ASK-T1-mxrd933p: no more `airports.listKnown` here — it runs the
   * registered external sources (titan branch strips, islands, table) over the whole ~130 km square in one call, and a
   * cold square (a far teleport into titan land) cost 0.4–1.8 s in one frame. Now: lattice cells = the placement memo
   * only (what the airport worker placed, a lookup), external sources = `EXT_TILE` tiles cached here, each cold tile
   * scanned in its own ctx.tasks slice (nearest first; re-scanned after 60 s for destroyed strips).
   */
  private refreshAirports(fx: number, fz: number): void {
    this.apts.length = 0;
    this.home = null;
    if (this.ctx.airports) {
      const r = Math.max(30, CONFIG.missiles.traffic.dataR[this.level()] / 1000 + 25) * 1000;
      try {
        const i0 = Math.floor((fx - r) / APT_CELL), i1 = Math.floor((fx + r) / APT_CELL);
        const j0 = Math.floor((fz - r) / APT_CELL), j1 = Math.floor((fz + r) / APT_CELL);
        for (let j = j0; j <= j1; j++)
          for (let i = i0; i <= i1; i++) {
            if (!airportCellKnown(i, j)) continue; // never placed on the main thread here
            const s = airportSiteAtCell(i, j); // memo hit
            if (s && len2(s.ax - fx, s.az - fz) <= r) this.apts.push(this.knownOf(s));
          }
      } catch {
        /* no lattice airports this time */
      }
      if (len2(HOME_SITE.ax - fx, HOME_SITE.az - fz) <= r) this.apts.push(this.knownOf(HOME_SITE));
      this.extTiles(fx, fz, r);
    }
    for (const k of this.apts) if (k.id === 'home') this.home = k;
    // the home airport is always known (pure constant: determinism of the first flights)
    if (!this.home) {
      this.home = { id: 'home', x: -2250, z: -250, name: 'Coastline International', elev: 1.2, kind: 'hub' };
      if (len2(this.home.x - fx, this.home.z - fz) < 80000) this.apts.push(this.home);
    }
  }

  // ── ASK-T1-mxrd933p: external airport sources by cached tiles, cold tiles in ctx.tasks slices ──
  private knownBy = new Map<string, KnownAirport>();
  private tileSites = new Map<number, { sites: KnownAirport[]; t: number }>();
  private tileQ: number[] = []; // flat (ti, tj) pairs, nearest first per refresh
  private tileQueued = new Set<number>();
  private tileJob: TaskHandle | null = null;
  private tileTmp: AirportSite[] = [];

  /** One KnownAirport per site id (pure sites: built once). */
  private knownOf(s: AirportSite): KnownAirport {
    let k = this.knownBy.get(s.id);
    if (!k) {
      k = { id: s.id, x: s.ax, z: s.az, name: s.name, elev: Number.isFinite(s.elevation) ? s.elevation : 0, kind: s.kind ?? 'regional' };
      if (this.knownBy.size > 3000) this.knownBy.clear();
      this.knownBy.set(s.id, k);
    }
    return k;
  }

  /** Cached external sites within r of the focus go into `apts`; missing / stale tiles are queued (nearest first). */
  private extTiles(fx: number, fz: number, r: number): void {
    const ti0 = Math.floor((fx - r) / EXT_TILE), ti1 = Math.floor((fx + r) / EXT_TILE);
    const tj0 = Math.floor((fz - r) / EXT_TILE), tj1 = Math.floor((fz + r) / EXT_TILE);
    // a new place: the old region's queue is pointless (its tiles stay cached if they were done)
    if (this.tileHead < this.tileQ.length) {
      let near = false;
      for (let q = this.tileHead; q + 1 < this.tileQ.length && !near; q += 2) near = this.tileQ[q] >= ti0 && this.tileQ[q] <= ti1 && this.tileQ[q + 1] >= tj0 && this.tileQ[q + 1] <= tj1;
      if (!near) {
        this.tileQ.length = 0;
        this.tileHead = 0;
        this.tileQueued.clear();
      }
    }
    const miss = this.tileTmpQ;
    miss.length = 0;
    for (let tj = tj0; tj <= tj1; tj++)
      for (let ti = ti0; ti <= ti1; ti++) {
        const key = tileKey(ti, tj);
        const e = this.tileSites.get(key);
        if (e) {
          for (const k of e.sites) if (len2(k.x - fx, k.z - fz) <= r) this.apts.push(k);
          if (this.t - e.t < 60) continue;
        }
        if (this.tileQueued.has(key)) continue;
        miss.push(ti, tj);
      }
    if (!miss.length) return;
    // nearest tiles first (the approach streams and route ends next to you get theirs first)
    const cx = fx / EXT_TILE - 0.5, cz = fz / EXT_TILE - 0.5;
    const order = this.tileOrder;
    order.length = 0;
    for (let q = 0; q < miss.length; q += 2) order.push(q);
    order.sort((a, b) => (miss[a] - cx) ** 2 + (miss[a + 1] - cz) ** 2 - ((miss[b] - cx) ** 2 + (miss[b + 1] - cz) ** 2));
    for (const q of order) {
      this.tileQ.push(miss[q], miss[q + 1]);
      this.tileQueued.add(tileKey(miss[q], miss[q + 1]));
    }
    const j = this.tileJob;
    if (!j || j.done || j.cancelled) this.tileJob = this.ctx.tasks.enqueue('missiles', this.runTiles);
  }
  private tileTmpQ: number[] = [];
  /** The highest terrain floor sampled lately (decays): a replacement flight's floor until its own sample. */
  private floorGuess = 0;
  private tileOrder: number[] = [];
  private tileHead = 0;

  /** ctx.tasks: one tile of the external sources per call (≤ ~1 ms of them, at least one). */
  private runTiles = (): boolean => {
    const t0 = performance.now();
    while (this.tileHead + 1 < this.tileQ.length) {
      const ti = this.tileQ[this.tileHead++], tj = this.tileQ[this.tileHead++];
      const key = tileKey(ti, tj);
      this.tileQueued.delete(key);
      const out = this.tileTmp;
      out.length = 0;
      try {
        externalSitesInRect(ti * EXT_TILE, tj * EXT_TILE, (ti + 1) * EXT_TILE, (tj + 1) * EXT_TILE, out);
      } catch {
        out.length = 0;
      }
      const prev = this.tileSites.get(key);
      const e = prev ?? { sites: [] as KnownAirport[], t: 0 };
      e.sites.length = 0;
      for (const s of out) if (Number.isFinite(s.ax) && Number.isFinite(s.az)) e.sites.push(this.knownOf(s));
      e.t = this.t;
      out.length = 0;
      if (!prev) {
        if (this.tileSites.size > 600) this.tileSites.delete(this.tileSites.keys().next().value!);
        this.tileSites.set(key, e);
      }
      if (performance.now() - t0 > 1) break;
    }
    if (this.tileHead + 1 < this.tileQ.length) return false;
    this.tileQ.length = 0;
    this.tileHead = 0;
    this.tileQueued.clear();
    return true;
  };

  /**
   * Pick a route that crosses the data disc around (fx, fz): a point P in the ring [rMin, R], a direction, its ends
   * behind / ahead (snapped to airports or corridor fixes), 0–2 doglegs; the flight starts where the route passes P.
   */
  private pickRoute(f: Flight, r: Rng, fx: number, fz: number, R: number, rMin: number, homeOnly: boolean): boolean {
    const u = r.next();
    const rad = Math.sqrt(rMin * rMin + (R * R - rMin * rMin) * u);
    const a = r.next() * Math.PI * 2;
    const Px = fx + Math.cos(a) * rad, Pz = fz + Math.sin(a) * rad;
    const th = r.next() * Math.PI * 2;
    const ux = Math.sin(th), uz = Math.cos(th);
    const [l0, l1] = LEG[f.type];
    const L1 = r.range(l0, l1), L2 = r.range(l0, l1);
    const A = this.snap(Px - ux * L1, Pz - uz * L1, r, homeOnly, this.A);
    let B = this.snap(Px + ux * L2, Pz + uz * L2, r, homeOnly, this.B);
    if (len2(B.x - A.x, B.z - A.z) < 8000) B = this.synth(Px + ux * (L2 + CELL), Pz + uz * (L2 + CELL), this.B);
    const ABx = B.x - A.x, ABz = B.z - A.z;
    const ABl = len2(ABx, ABz);
    if (ABl < 6000) return false;
    // 0–2 gentle doglegs (≤ 7 % of the length sideways)
    const nd = r.int(0, 2);
    const nx = -ABz / ABl, nz = ABx / ABl;
    this.wx[0] = A.x;
    this.wz[0] = A.z;
    let n = 1;
    for (let k = 1; k <= nd; k++) {
      const fr = nd === 1 ? r.range(0.35, 0.65) : k === 1 ? r.range(0.25, 0.42) : r.range(0.58, 0.75);
      const side = (r.next() * 2 - 1) * 0.07 * ABl;
      this.wx[n] = A.x + ABx * fr + nx * side;
      this.wz[n] = A.z + ABz * fr + nz * side;
      n++;
    }
    this.wx[n] = B.x;
    this.wz[n] = B.z;
    n++;
    this.setRoute(f, n);
    // where the route passes closest to P
    let bestS = 0, bd = Infinity;
    for (let i = 0; i < n - 1; i++) {
      const segL = f.cl[i + 1] - f.cl[i];
      const t = Math.max(0, Math.min(segL, (Px - f.px[i]) * f.dx[i] + (Pz - f.pz[i]) * f.dz[i]));
      const qx = f.px[i] + f.dx[i] * t, qz = f.pz[i] + f.dz[i] * t;
      const d = (qx - Px) ** 2 + (qz - Pz) ** 2;
      if (d < bd) {
        bd = d;
        bestS = f.cl[i] + t;
      }
    }
    // never spawned on the runway end of a route: ≥ 3 km out of a departure airport, ≥ 3.5 km before an arrival one
    f.s0 = Math.max(A.apt ? 3000 : 0, Math.min(f.len - (B.apt ? 3500 : 1500), bestS));
    f.from = A.name;
    f.dest = B.name;
    f.depApt = A.apt;
    f.arrApt = B.apt;
    f.depAlt = A.apt ? A.elev : f.cruise;
    f.arrAlt = B.apt ? B.elev : f.cruise;
    f.arrId = B.apt ? B.id : '';
    return f.len > (A.apt && B.apt ? 7000 : 3500);
  }

  /** A new flight: seeded by the spawn counter (a film with the same seed + commands gets the same traffic). */
  private spawnFlight(fx: number, fz: number, R: number, initial: boolean): void {
    const r = Rng.from(CONFIG.game.seed, this.spawnN++, 0x5c18);
    const kind = r.weighted(MIX, MIX_W);
    const jet = kind === 'jet';
    const type: PlaneTypeId = jet ? JET_TYPES[Math.floor(r.next() * JET_TYPES.length)] : kind;
    const f = this.alloc();
    f.type = type;
    const [a0, a1] = SKY_ALT[type];
    f.cruise = r.range(a0, a1);
    f.speed = SKY_SPEED[type] * r.range(0.92, 1.08);
    const rMin = initial ? 0 : CONFIG.missiles.traffic.demoteR + 400;
    let ok = false;
    for (let k = 0; k < 3 && !ok; k++) {
      ok = this.pickRoute(f, r, fx, fz, R, rMin, initial);
      if (ok && !initial) {
        // replacements appear beyond the real tier (no plane pops into existence next to you)
        this.evalAt(f, f.s0);
        if (len2(f.x - fx, f.z - fz) < CONFIG.missiles.traffic.demoteR) ok = false;
      }
    }
    if (!ok) {
      this.free.push(f);
      return;
    }
    // who and where to
    this.nameFlight(f, r);
    this.start(f, initial);
    if (jet) {
      // jets fly in pairs: the wingman 300 m off the lead's right side, a little behind
      const w = this.alloc();
      w.type = type;
      w.cruise = f.cruise + 60;
      w.speed = f.speed;
      w.pax = f.pax;
      w.flightNo = f.flightNo.replace(/-1$/, '-2');
      const n = f.n;
      const ABx = f.px[n - 1] - f.px[0], ABz = f.pz[n - 1] - f.pz[0];
      const l = Math.max(1, len2(ABx, ABz));
      // right of the direction of travel (forward (sin, cos) → right (−cos, sin) = (−uz, ux))
      const rx = -ABz / l, rz = ABx / l;
      for (let i = 0; i < n; i++) {
        this.wx[i] = f.px[i] + rx * 300;
        this.wz[i] = f.pz[i] + rz * 300;
      }
      this.setRoute(w, n);
      w.s0 = Math.max(0, f.s0 - 150);
      w.from = f.from;
      w.dest = f.dest;
      w.depApt = f.depApt;
      w.arrApt = f.arrApt;
      w.depAlt = f.depAlt;
      w.arrAlt = f.arrAlt;
      w.arrId = f.arrId;
      this.start(w, initial);
    }
  }

  /** Activate a flight at s0 now (id, name, position, altitude). */
  private start(f: Flight, initial: boolean): void {
    f.id = this.nextId++;
    f.name = `${SKY_LABEL[f.type]} · ${f.flightNo} · to ${f.dest}`;
    f.t0 = this.t;
    f.pinnedUntil = 0;
    f.scale = 1;
    f.real = null;
    f.imp = false;
    f.born = initial ? -99 : this.t;
    f.floor = 0;
    f.floorAt = 0;
    f.s = f.s0;
    f.seg = 0;
    if (f.mode !== 0) {
      // an airport phase: placed by its integrator (dt 0)
      this.evalAt(f, f.s0);
      this.stepAirport(f, 0);
      f.floorAt = 1e12;
    } else {
      this.evalAt(f, f.s0);
      if (initial) {
        f.floor = this.terrainFloor(f.x, f.z, f.hdg);
        f.floorAt = this.t + 3 + (f.id % 7) * 0.4;
      } else {
        // ASK-T1-mxrd933p: a teleport's refill (12 flights a tick, 2 cold terrain samples each) sampled in one frame;
        // the per-frame round robin (≤ 2 / frame) picks it up first instead. Replacements spawn ≥ 8 km out at cruise.
        f.floor = this.floorGuess;
        f.floorAt = 0;
      }
      f.y = this.targetAlt(f, f.s0);
      f.pitch = 0;
    }
    this.activate(f);
  }

  /** x / z / heading at route distance s (no altitude). */
  private evalAt(f: Flight, s: number): void {
    let i = f.seg;
    if (i > f.n - 2) i = Math.max(0, f.n - 2);
    while (i < f.n - 2 && s >= f.cl[i + 1]) i++;
    while (i > 0 && s < f.cl[i]) i--;
    f.seg = i;
    f.s = s;
    const u = s - f.cl[i];
    f.x = f.px[i] + f.dx[i] * u;
    f.z = f.pz[i] + f.dz[i] * u;
    f.hdg = f.yaw[i];
  }

  /** The altitude it wants at route distance s (absolute y): climb-out / cruise / descent, over the terrain floor. */
  targetAlt(f: Flight, s: number): number {
    let a = f.cruise;
    if (f.depApt) a = Math.min(a, f.depAlt + 0.12 * s);
    if (f.arrApt) a = Math.min(a, f.arrAlt + 0.06 * (f.len - s));
    const nearDep = f.depApt && s < 4000;
    const nearArr = f.arrApt && f.len - s < 4000;
    if (!nearDep && !nearArr) a = Math.max(a, f.floor);
    return a;
  }

  /**
   * The natural terrain under and 2.5 km ahead + 350 m. Z02: airport pads off — with them on, every sample in a new 1 km
   * bucket placed the airport cells around it on the main thread (a teleport's refill: 20–80 ms frames).
   */
  private terrainFloor(ax: number, az: number, yaw: number): number {
    const g0 = naturalHeightAbs(ax, az);
    const g1 = naturalHeightAbs(ax + Math.sin(yaw) * 2500, az + Math.cos(yaw) * 2500);
    return Math.max(0, g0, g1) + 350;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return;
    this.t += dt;
    this.traffic.now = this.t;
    this.stamp++;
    const off = ctx.origin.offset;
    const L = this.live;
    for (let i = L.length - 1; i >= 0; i--) {
      const f = L[i];
      const p = f.real;
      if (p) {
        if (p.gone || p.hit || p.flight !== f) {
          // hit: the wreck stays with AirTraffic, a new departure replaces the flight after 20 s
          if (p.hit) {
            this.holds.push(this.t + CONFIG.missiles.traffic.replaceS);
            ctx.events.emit('skytraffic.down', { id: f.id, type: f.type, flightNo: f.flightNo, dest: f.dest, pax: f.pax, ax: f.x, az: f.z });
            this.chainFrom(f);
          }
          if (p.flight === f) p.flight = null;
          f.real = null;
          this.kill(f);
          continue;
        }
        if (f.mode !== 0) {
          // take-off / approach / roll-out: the kinematic driver moves it every fixed step (kinFn)
          this.airportEnd(f);
          continue;
        }
        f.x = p.pos.x + off.x;
        f.z = p.pos.z + off.z;
        f.y = p.pos.y;
        f.hdg = p.yaw;
        // where along its route (altitude profile, arrival)
        const k = Math.max(0, Math.min(f.n - 2, p.wp - 1));
        const segL = f.cl[k + 1] - f.cl[k];
        const u = Math.max(0, Math.min(segL, (f.x - f.px[k]) * f.dx[k] + (f.z - f.pz[k]) * f.dz[k]));
        f.s = f.cl[k] + u;
        f.seg = k;
        if (p.limp === 0) p.alt = this.targetAlt(f, f.s);
        // P04-b: its airport ahead: it joins the approach queue (vectored + kinematic from here on)
        if (f.arrApt && !f.joinTried && f.len - f.s < (f.type === 'prop' ? JOIN_AT_PROP : JOIN_AT) && p.limp === 0 && !p.ctrl && !p.pilotless && p.id !== this.traffic.ramId) {
          f.v = Math.max(30, len2(p.vel.x, p.vel.z));
          f.bank = p.bank;
          // from the physics pose (p.pos is last frame's interpolated visual): the kinematic driver takes over seamlessly
          const b = this.traffic.body(p);
          if (b) {
            const bt = b.translation(_bt);
            f.x = bt.x + off.x;
            f.y = bt.y;
            f.z = bt.z + off.z;
          }
          if (this.tryJoin(f)) continue;
        }
        // the end of its route (a corridor fix, an airport it could not join): it flies on somewhere else
        if (f.len - f.s < 2500 && p.wp >= f.n - 1) this.reroute(f);
        continue;
      }
      if (f.mode !== 0) {
        this.stepAirport(f, dt);
        this.airportEnd(f);
        continue;
      }
      const s = f.s0 + f.speed * (this.t - f.t0);
      if (f.arrApt && !f.joinTried && f.len - s < (f.type === 'prop' ? JOIN_AT_PROP : JOIN_AT)) {
        this.evalAt(f, Math.min(s, f.len));
        f.v = f.speed;
        if (this.tryJoin(f)) continue;
      }
      if (s >= f.len - (f.arrApt ? 2500 : 0)) {
        // the end of its route: one you can see flies on somewhere else (no pop), the rest leave the sky (replaced)
        if (f.imp || f.dist < CONFIG.missiles.traffic.impostorR[this.level()]) {
          this.evalAt(f, Math.min(s, f.len));
          this.reroute(f);
        } else this.kill(f);
        continue;
      }
      this.evalAt(f, s);
      const want = this.targetAlt(f, s);
      const vy = Math.max(-12, Math.min(22, (want - f.y) * 0.3));
      f.y += vy * dt;
      f.pitch = Math.atan2(vy, f.speed);
      if (f.bank !== 0) f.bank = Math.abs(f.bank) < 0.002 ? 0 : f.bank * Math.max(0, 1 - dt * 1.2); // out of a climb-out turn
    }
    // terrain floors: ≤ 2 flights sampled per frame (round robin over the due ones)
    let n = Math.min(L.length, 12);
    let sampled = 0;
    while (n-- > 0 && sampled < 2 && L.length) {
      if (this.floorIdx >= L.length) this.floorIdx = 0;
      const f = L[this.floorIdx++];
      if (f.real || f.floorAt > this.t) continue;
      f.floor = this.terrainFloor(f.x, f.z, f.hdg);
      f.floorAt = this.t + 3;
      this.floorGuess = Math.max(f.floor, this.floorGuess - 40); // new flights start over the recent highest floors
      sampled++;
    }
    this.manageT -= ctx.engine.realDt || dt;
    if (this.manageT <= 0) {
      this.manageT = 0.25;
      this.manage();
    }
    // P04-b: low passes roar; the go-around you caused thunders over in slow-mo
    this.flyover.update(this.traffic.planes, this.t);
  }

  /** 4 Hz: distances, recycling, promotion / demotion (nearest first), impostor slots, keeping the count. */
  private manage(): void {
    const { ctx } = this;
    const T = CONFIG.missiles.traffic;
    const q = this.level();
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    let fx = cam.x + off.x, fz = cam.z + off.z;
    const R = T.dataR[q];
    const promoteR = this.promoteR();
    const demoteR = this.demoteR();
    this.aptT -= 0.25;
    if (this.aptT <= 0 || !this.home) {
      this.aptT = 5;
      this.refreshAirports(fx, fz);
    }
    // recycle flights that left the disc (data / impostor only: real ones are demoted first)
    const L = this.live;
    for (let i = L.length - 1; i >= 0; i--) {
      const f = L[i];
      f.dist = len2(f.x - fx, f.z - fz);
      if (!f.real && f.dist > R * 1.2 && !this.pinnedF(f)) this.kill(f);
    }
    // demote: intact, undamaged, unpinned real planes beyond demoteR. Z02: promotions / demotions run in ctx.tasks
    // slices (a teleport demoted the whole tier and promoted 3 planes in one frame: 38–77 ms)
    let realN = 0;
    for (let i = L.length - 1; i >= 0; i--) {
      const f = L[i];
      const p = f.real;
      if (!p) continue;
      if (f.qOp === 1) continue; // leaving already
      if (f.dist > demoteR && this.demotable(f)) this.queueOp(f, 1);
      else if (!this.pinnedF(f)) realN++;
    }
    // Z07: the tier shrank (quality / phone cap read at use time): the farthest extras go back to data
    const cap = this.realCap(q);
    for (let extra = realN - cap; extra > 0; extra--) {
      const far = this.farthestReal();
      if (!far) break;
      far.overCap = true;
      this.queueOp(far, 1);
      realN--;
    }
    // promote nearest first (≤ 3 per tick); a full tier swaps its farthest plane for a nearer flight
    const S = this.sorted;
    S.length = 0;
    for (let i = 0; i < L.length; i++) if (!L[i].real) S.push(L[i]);
    S.sort(byDist);
    for (let i = 0; i < S.length; i++) if (S[i].qOp === 2) realN++; // queued promotions hold their seats
    let made = 0;
    for (let i = 0; i < S.length && made < 3; i++) {
      const f = S[i];
      if (f.dist > promoteR) break;
      if (f.qOp === 2) continue;
      if (realN < cap) {
        this.queueOp(f, 2);
        realN++;
        made++;
        continue;
      }
      const far = this.farthestReal();
      if (far && far.dist > f.dist + 1500) {
        this.queueOp(far, 1);
        this.queueOp(f, 2);
        made++;
      } else break;
    }
    // impostor slots: the nearest non-real flights per type, within range
    const impR = T.impostorR[q];
    const impCap = T.impostorCap[q];
    this.typeCount.fill(0);
    let imp = 0;
    for (let i = 0; i < S.length; i++) {
      const f = S[i];
      if (f.real) {
        f.imp = false;
        continue;
      }
      const ti = TYPE_IDX[f.type];
      f.imp = f.dist < impR && this.typeCount[ti] < impCap;
      if (f.imp) {
        this.typeCount[ti]++;
        imp++;
      }
    }
    this.impN = imp;
    // keep the count: density × the quality's flights (a hit plane's slot waits 20 s)
    for (let i = this.holds.length - 1; i >= 0; i--) if (this.holds[i] <= this.t) this.holds.splice(i, 1);
    const target = Math.max(0, Math.round(T.flights[q] * this.density)) - this.holds.length;
    if (this.initial) {
      // the first flights around the start: focus snapped to a 1 km grid (same seed → same first flights)
      fx = Math.round(fx / 1000) * 1000;
      fz = Math.round(fz / 1000) * 1000;
    }
    // (airport streams come on top: only cruise flights count)
    let n0 = 0;
    for (let i = 0; i < L.length; i++) if (L[i].mode === 0) n0++;
    let budget = this.initial ? 4000 : 12; // Z02: a teleport's refill spreads over a few ticks
    while (n0 < target && budget-- > 0) {
      const before = L.length;
      this.spawnFlight(fx, fz, R, this.initial);
      n0 += L.length - before;
    }
    this.initial = false;
    // too many (density lowered): the farthest unpinned go first
    let excess = n0 - Math.max(0, target);
    for (let i = S.length - 1; i >= 0 && excess > 0; i--) {
      const f = S[i];
      if (!f.live || f.real || f.mode !== 0 || this.pinnedF(f)) continue;
      this.kill(f);
      excess--;
    }
    // airports: approach streams, landings, departures (Slice C), every 2 s; mid-air chains when due
    this.streamT -= 0.25;
    if (this.streamT <= 0) {
      this.streamT = 2;
      this.manageAirports(fx, fz);
    }
    this.runChains();
    // P04-b: blocked runways send arrivals around, the final queue keeps its spacing
    this.sequence();
    if (excess > 0 && this.density <= 0) {
      // sky off: the real ones leave too (unpinned, intact)
      for (let i = L.length - 1; i >= 0; i--) {
        const f = L[i];
        if (!f.real || this.pinnedF(f) || !this.demotable(f)) continue;
        const p = f.real;
        p.flight = null;
        f.real = null;
        this.kill(f);
        this.traffic.despawn(p);
      }
    }
    this.realN = realN;
  }

  private demotable(f: Flight): boolean {
    const p = f.real;
    return !!p && !p.hit && !!p.tracked.body && p.limp === 0 && p.tracked.brokenJoints.size === 0 && !this.pinnedF(f);
  }

  private farthestReal(): Flight | null {
    let best: Flight | null = null;
    for (const f of this.live) if (f.real && f.qOp !== 1 && this.demotable(f) && (!best || f.dist > best.dist)) best = f;
    return best;
  }

  // ── Z02: the 4 Hz tick only decides; promotions (visual, body, colliders, breakup tracking) and demotions run in
  // ctx.tasks slices, ~1 ms of them per frame (at least one) ──
  private opF: Flight[] = [];
  private opId: number[] = [];
  private opK: number[] = [];
  private opHead = 0;
  private opJob: TaskHandle | null = null;

  private queueOp(f: Flight, kind: 1 | 2): void {
    f.qOp = kind;
    this.opF.push(f);
    this.opId.push(f.id);
    this.opK.push(kind);
    const j = this.opJob;
    if (!j || j.done || j.cancelled) this.opJob = this.ctx.tasks.enqueue('missiles', this.runOps);
  }

  private runOps = (): boolean => {
    const t0 = performance.now();
    // the sky waits in menus / pause (a queued promotion would build a plane behind the pause screen)
    while (this.ctx.game.state === 'driving' && this.opHead < this.opF.length) {
      const i = this.opHead++;
      const f = this.opF[i];
      const k = this.opK[i];
      // recycled since (pooled flights get a new id) or already handled: skip
      if (!f.live || f.id !== this.opId[i] || f.qOp !== k) continue;
      f.qOp = 0;
      if (k === 1) {
        if (f.real && (f.dist > this.demoteR() || f.overCap) && this.demotable(f)) this.demote(f);
      } else if (!f.real && f.dist <= this.promoteR()) this.promote(f);
      f.overCap = false;
      if (performance.now() - t0 > 1) break;
    }
    if (this.opHead < this.opF.length) return false;
    this.opF.length = 0;
    this.opId.length = 0;
    this.opK.length = 0;
    this.opHead = 0;
    return true;
  };

  /** Data → real: the plane continues exactly where its flight was (position, heading, speed, altitude). */
  private promote(f: Flight): SkyPlane | null {
    if (f.real || !f.live) return f.real;
    const off = this.ctx.origin.offset;
    _p.set(f.x - off.x, f.y, f.z - off.z);
    let p: SkyPlane;
    try {
      const v = f.mode !== 0 ? Math.max(0, f.v) : f.speed;
      p = this.traffic.spawnAt(f.type, _p, f.hdg, v, f.y, f.id, { name: f.name, flight: f, wp: Math.min(f.n - 1, f.seg + 1), vy: v * Math.sin(f.pitch) });
    } catch (err) {
      console.error('[sky] promote failed', err);
      return null;
    }
    p.alt = f.mode === 0 ? this.targetAlt(f, f.s) : f.y;
    p.pinnedUntil = f.pinnedUntil;
    if (f.mode !== 0) {
      p.kin = this.kinFn; // runway roll / approach / landing: kinematic
      p.speed = Math.max(1, f.v);
    }
    this.traffic.setGear(p, f.gear);
    if (f.scale !== undefined && f.scale !== 1) this.traffic.rescale(p, f.scale);
    f.real = p;
    f.imp = false;
    this.stamp++;
    return p;
  }

  /** Real → data: re-anchored where the plane is now, the rest of its route unchanged. */
  private demote(f: Flight): void {
    const p = f.real;
    if (!p) return;
    if (f.mode !== 0) {
      // an airport phase keeps its own integrator: nothing to re-anchor
      p.flight = null;
      f.real = null;
      f.imp = true;
      this.traffic.despawn(p);
      this.stamp++;
      return;
    }
    const off = this.ctx.origin.offset;
    const ax = p.pos.x + off.x, az = p.pos.z + off.z;
    const k = Math.max(1, Math.min(f.n - 1, p.wp));
    let n = 0;
    this.wx[n] = ax;
    this.wz[n] = az;
    n++;
    for (let i = k; i < f.n && n < MAXP; i++) {
      this.wx[n] = f.px[i];
      this.wz[n] = f.pz[i];
      n++;
    }
    if (n < 2) {
      // nothing ahead: 20 km straight on
      this.wx[1] = ax + Math.sin(p.yaw) * 20000;
      this.wz[1] = az + Math.cos(p.yaw) * 20000;
      n = 2;
    }
    this.setRoute(f, n);
    f.s0 = 0;
    f.t0 = this.t;
    f.depApt = false;
    f.depAlt = p.pos.y;
    f.y = p.pos.y;
    f.pitch = 0;
    this.evalAt(f, 0);
    f.floor = this.terrainFloor(f.x, f.z, f.hdg);
    f.floorAt = this.t + 3;
    p.flight = null;
    f.real = null;
    f.imp = true; // drawn as an impostor from this frame (the next 4 Hz tick re-checks the slots)
    this.traffic.despawn(p);
    this.stamp++;
  }

  // ───────────────────────────── Slice C: airports ─────────────────────────────
  /** Height of the root (centre of mass) above the wheels' contact with the gear down. */
  private restOf(type: PlaneTypeId): number {
    let r = this.rests.get(type);
    if (r === undefined) {
      r = 2.5;
      try {
        const pf = this.ctx.planeModels as unknown as { template?: (t: PlaneTypeId) => { gear: { wheel: THREE.Vector3; radius: number }[] } };
        const tpl = pf.template?.(type);
        let low = Infinity;
        for (const g of tpl?.gear ?? []) low = Math.min(low, g.wheel.y - g.radius);
        if (Number.isFinite(low)) r = -low;
      } catch {
        /* default */
      }
      this.rests.set(type, r);
    }
    return r;
  }

  private usesRunway(rw: Runway): boolean {
    for (const f of this.live) if (f.rw === rw) return true;
    return false;
  }

  /** The runway the sky uses at an airport (the longest, landing + taking off into the wind), null = none (altiports). */
  private runwayOf(id: string): Runway | null {
    const rw = this.runways.get(id);
    if (rw === null) return null;
    if (rw && (this.t - rw.dirT < 300 || this.usesRunway(rw))) return rw;
    let site: ReturnType<typeof airportSiteById> = null;
    try {
      site = airportSiteById(id);
    } catch {
      site = null;
    }
    if (!site || site.kind === 'altiport' || !site.runways?.length) {
      this.runways.set(id, null);
      return null;
    }
    let best = site.runways[0];
    for (const r of site.runways) if (r.length > best.length) best = r;
    const h = (best.headingDeg * Math.PI) / 180;
    let dx = Math.sin(h), dz = -Math.cos(h);
    const w = this.ctx.env.wind;
    if (id === 'home') {
      // the home runway points at the city: always land from the sea (eastward), never skim the towers on final
      if (dx < 0) {
        dx = -dx;
        dz = -dz;
      }
    } else if (w && w.x * dx + w.z * dz > 0.3) {
      dx = -dx;
      dz = -dz;
    }
    const half = best.length / 2;
    const next: Runway = rw ?? {
      id, name: site.name, kind: site.kind, tx: 0, tz: 0, dx: 0, dz: 0, len: 0, elev: 0, dirT: 0, nextDep: this.t + 6, n: 0,
      side: hashString(id) & 1 ? 1 : -1, blockA: 1e9, blockT: -99, byPlayer: false, gaN: 0, joinN: 0, seq: 0,
    };
    next.tx = best.ax - dx * half;
    next.tz = best.az - dz * half;
    next.dx = dx;
    next.dz = dz;
    next.len = best.length;
    next.elev = site.elevation;
    next.dirT = this.t;
    // home: circuits on the north side (left of the eastward landing), never over downtown or out over the bay
    if (id === 'home') next.side = dx >= 0 ? -1 : 1;
    this.runways.set(id, next);
    if (this.runways.size > 96) {
      for (const [k, v] of this.runways) {
        if (v && this.usesRunway(v)) continue;
        this.runways.delete(k);
        break;
      }
    }
    return next;
  }

  /** Every 2 s: the approach queues (2–5 planes on final, 2.4–3.8 km apart) and departures at the nearest airports. */
  private manageAirports(fx: number, fz: number): void {
    const T = CONFIG.missiles.traffic;
    const d = this.density;
    if (d <= 0) return;
    const near = this.nearApts;
    near.length = 0;
    for (const a of this.apts) {
      const dd = len2(a.x - fx, a.z - fz);
      if (dd < T.streamR) near.push({ a, d: dd });
    }
    near.sort((x, y) => x.d - y.d);
    const want = Math.max(2, Math.min(5, Math.round(2 + d)));
    const spacing = this.spacing();
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    for (let k = 0; k < near.length && k < T.maxStreams; k++) {
      const rw = this.runwayOf(near[k].a.id);
      if (!rw) continue;
      // the queue: planes on final + the ones joining it / flying a circuit back to it (P04-b)
      let n = 0, back = 0;
      for (const f of this.live) {
        if (f.rw !== rw) continue;
        if (f.mode === 2) {
          const out = f.cl[1] - f.s;
          if (out > 0) {
            n++;
            back = Math.max(back, out);
          }
        } else if (f.mode === 3 && f.jEnd === 0) n++;
      }
      if (n < want) {
        let dist = n === 0 ? 7000 : back + spacing;
        // not onto a joiner's slot: when it merges there, this one must be a spacing ahead or behind
        for (let it = 0; it < 3; it++) {
          let moved = false;
          for (const f of this.live) {
            if (f.rw !== rw || f.mode !== 3 || f.jEnd !== 0) continue;
            const vapp = VAPP[f.type];
            const tj = Math.max(0, f.len - f.s) / Math.max(40, f.v);
            if (Math.abs(dist - vapp * tj - f.dj) < spacing) {
              dist = f.dj + spacing + vapp * tj;
              moved = true;
            }
          }
          if (!moved) break;
        }
        if (dist <= T.finalMax) this.spawnArrival(rw, dist);
      }
      if (this.t >= rw.nextDep) {
        rw.nextDep = this.t + (45 + 55 * ((rw.n * 0.618) % 1)) / Math.max(0.5, d);
        // not on top of you: a jumbo popping up on the runway next to the camera
        const camD = len2(rw.tx - off.x - cam.x, rw.tz - off.z - cam.z);
        if (camD > 1200 && this.runwayClear(rw)) this.spawnDeparture(rw);
      }
    }
  }

  private runwayClear(rw: Runway): boolean {
    if (this.t - rw.blockT < 4) return false; // something on it (you, your plane, a wreck)
    for (const f of this.live) {
      if (f.rw !== rw) continue;
      if (f.mode === 1 && f.s < rw.len + 1500) return false; // still rolling / just airborne
      if (f.mode === 2 && f.parkT < 0 && f.cl[1] - f.s < 5000) return false;
      if (f.mode === 3 && f.ga > 0 && f.jk === 0) return false; // a go-around climbing out over it
    }
    return true;
  }

  /** Spacing on final by density (m): holiday rush packs them in. */
  private spacing(): number {
    const d = this.density;
    return d >= 3 ? 2400 : d >= 2 ? 3000 : 3800;
  }

  /** What flies from / into this runway: jets at air bases, jumbos on long runways, props on short strips. */
  private airportType(rw: Runway, r: Rng): PlaneTypeId {
    if (rw.kind === 'military' || rw.kind === 'desert') return r.weighted<PlaneTypeId>(['viper', 'hammerhead', 'wraith', 'bizjet', 'airliner'], [0.3, 0.25, 0.15, 0.15, 0.15]);
    if (rw.len >= 2100) return r.weighted<PlaneTypeId>(['airliner', 'jumbo', 'bizjet'], [0.5, 0.3, 0.2]);
    if (rw.len >= 1500) return r.weighted<PlaneTypeId>(['airliner', 'bizjet', 'prop'], [0.45, 0.35, 0.2]);
    return r.weighted<PlaneTypeId>(['prop', 'bizjet'], [0.65, 0.35]);
  }

  /** Flight number / callsign / registration and people on board. */
  private nameFlight(f: Flight, r: Rng): void {
    const type = f.type;
    const [p0, p1] = PAX[type];
    f.pax = r.int(p0, p1);
    if (type === 'viper' || type === 'hammerhead' || type === 'wraith') f.flightNo = `${CALLSIGN[type]} ${r.int(1, 9)}-1`;
    else if (type === 'airliner' || type === 'jumbo') f.flightNo = `${AIRLINES[Math.floor(r.next() * AIRLINES.length)]} ${r.int(type === 'jumbo' ? 1 : 100, type === 'jumbo' ? 99 : 989)}`;
    else f.flightNo = `GC-${LETTERS[Math.floor(r.next() * LETTERS.length)]}${LETTERS[Math.floor(r.next() * LETTERS.length)]}${LETTERS[Math.floor(r.next() * LETTERS.length)]}`;
  }

  /** A plane at the back of the approach queue, `dist` m out on the extended centre line, on the 3° glide path. */
  private spawnArrival(rw: Runway, dist: number): Flight {
    const r = Rng.from(CONFIG.game.seed, hashString(rw.id), rw.n++, 0x5c19);
    const type = this.airportType(rw, r);
    const f = this.alloc();
    f.type = type;
    f.mode = 2;
    f.rw = rw;
    const vapp = VAPP[type];
    f.v = vapp;
    f.speed = vapp;
    f.cruise = rw.elev + 15 + dist * GLIDE;
    const roll = Math.max(150, Math.min(rw.len - TD - 150, (vapp * vapp - TAXI * TAXI) / (2 * DECEL)));
    const side = r.next() < 0.5 ? 1 : -1;
    const px = -rw.dz * side, pz = rw.dx * side;
    this.wx[0] = rw.tx - rw.dx * dist;
    this.wz[0] = rw.tz - rw.dz * dist;
    this.wx[1] = rw.tx;
    this.wz[1] = rw.tz;
    this.wx[2] = rw.tx + rw.dx * (TD + roll);
    this.wz[2] = rw.tz + rw.dz * (TD + roll);
    this.wx[3] = this.wx[2] + rw.dx * 60 + px * 75;
    this.wz[3] = this.wz[2] + rw.dz * 60 + pz * 75;
    this.setRoute(f, 4);
    f.s0 = 0;
    f.depApt = false;
    f.arrApt = true;
    f.depAlt = f.cruise;
    f.arrAlt = rw.elev;
    f.arrId = rw.id;
    f.joinTried = true;
    f.from = placeName(r);
    f.dest = rw.name;
    f.y = f.cruise;
    this.nameFlight(f, r);
    this.start(f, false);
    return f;
  }

  /** A take-off: the runway start, +2.2 m/s², rotation at Vr, an 8° climb-out, then a cruise flight to somewhere. */
  private spawnDeparture(rw: Runway): void {
    const r = Rng.from(CONFIG.game.seed, hashString(rw.id), rw.n++, 0x5c1a);
    const type = this.airportType(rw, r);
    const f = this.alloc();
    f.type = type;
    f.mode = 1;
    f.rw = rw;
    f.v = 0;
    const [a0, a1] = SKY_ALT[type];
    f.cruise = Math.max(r.range(a0, a1), rw.elev + 900);
    f.speed = SKY_SPEED[type] * r.range(0.95, 1.05);
    // past the runway end the climb-out goes straight on (home: a 70° turn north, away from the city)
    const ex = rw.tx + rw.dx * rw.len, ez = rw.tz + rw.dz * rw.len;
    const cy = Math.atan2(rw.dx, rw.dz) + (rw.id === 'home' ? (70 * Math.PI) / 180 : 0);
    const cx = ex + Math.sin(cy) * 4000, cz = ez + Math.cos(cy) * 4000;
    const ang = cy + r.range(-1.2, 1.2);
    const far = r.range(25000, 60000);
    const B = this.snap(cx + Math.sin(ang) * far, cz + Math.cos(ang) * far, r, false, this.B);
    this.wx[0] = rw.tx;
    this.wz[0] = rw.tz;
    this.wx[1] = ex;
    this.wz[1] = ez;
    this.wx[2] = cx;
    this.wz[2] = cz;
    this.wx[3] = B.x;
    this.wz[3] = B.z;
    this.setRoute(f, 4);
    f.s0 = 0;
    f.depApt = true;
    f.depAlt = rw.elev + this.restOf(type);
    f.arrApt = B.apt;
    f.arrAlt = B.apt ? B.elev : f.cruise;
    f.arrId = B.apt ? B.id : '';
    f.from = rw.name;
    f.dest = B.name;
    f.y = f.depAlt;
    this.nameFlight(f, r);
    this.start(f, false);
  }

  /**
   * The airport phases, integrated (both tiers; dt 0 = just place it): an approach flies the 3° glide path at its
   * approach speed (gear + landing lights below 700 m), flares, touches down 300 m past the threshold, rolls out at
   * −2.5 m/s² and turns off the runway; a departure rolls at +2.2 m/s², rotates at Vr, climbs at 8° (gear up at
   * 120 m) and becomes a cruise flight past the climb-out point.
   */
  private stepAirport(f: Flight, dt: number): void {
    const rw = f.rw;
    if (!rw) {
      f.mode = 0;
      return;
    }
    if (f.mode === 3) {
      this.stepVector(f, rw, dt);
      return;
    }
    const g = rw.elev + this.restOf(f.type);
    f.bank *= Math.max(0, 1 - dt * 1.5);
    if (f.mode === 2) {
      const sTh = f.cl[1], sTd = sTh + TD;
      if (f.parkT >= 0 || f.s >= f.len) f.v = 0;
      else if (f.s < sTd) {
        // the approach speed, or the sequencer's (stretching the gap behind the plane ahead)
        const vt = f.vCmd > 0 ? f.vCmd : VAPP[f.type];
        f.v = dt <= 0 ? vt : f.v + Math.max(-0.8 * dt, Math.min(0.8 * dt, vt - f.v));
      } else if (f.s >= f.cl[2]) f.v = Math.min(f.v, TAXI);
      else {
        // roll-out; something on the runway ahead (you): full braking, stopping short of it if it can
        const gap = rw.blockA - (f.s - sTh);
        let dec = DECEL;
        if (rw.blockA < 1e8 && gap > -25 && gap < 1100) dec = Math.min(7, Math.max(DECEL, (f.v * f.v) / (2 * Math.max(12, gap - 70))));
        f.v = Math.max(dec > DECEL ? 0 : TAXI, f.v - dec * dt);
      }
      f.s = Math.min(f.len, f.s + f.v * dt);
      const h0 = f.hdg;
      this.evalAt(f, f.s);
      if (dt > 0) {
        // settling onto a joined final / turning off the runway: no snap to the new leg's heading
        const e = Math.atan2(Math.sin(f.hdg - h0), Math.cos(f.hdg - h0));
        const r = f.s < sTh ? 0.09 : 0.5;
        f.hdg = h0 + Math.max(-r * dt, Math.min(r * dt, e));
      }
      let want: number;
      if (f.s < sTh) {
        want = g + 15 + (sTh - f.s) * GLIDE;
        f.pitch = 0.035;
      } else if (f.s < sTd) {
        want = g + 15 * (1 - (f.s - sTh) / TD);
        f.pitch = 0.07;
      } else {
        want = g;
        f.pitch = 0;
      }
      // the glide path is captured smoothly (≤ 14 m/s vertical); on the runway it is exact
      f.y = dt <= 0 || f.s >= sTh ? want : f.y + Math.max(-14 * dt, Math.min(14 * dt, want - f.y));
      f.gear = f.y - rw.elev < 700 ? 1 : 0;
      return;
    }
    // departure
    const vr = VAPP[f.type] * 0.95;
    const gap = rw.blockA - f.s;
    if (f.rotS < 0 && rw.blockA < 1e8 && gap > -30 && gap < (f.v * f.v) / 8 + 320) {
      // rejected take-off: something on the runway ahead (you). It stops short and waits for the runway
      f.v = Math.max(0, f.v - 4.5 * dt);
    } else f.v = Math.min(f.speed, f.v + ACCEL * dt);
    f.s += f.v * dt;
    if (f.rotS < 0 && f.v >= vr) f.rotS = f.s;
    const h1 = f.hdg;
    this.evalAt(f, Math.min(f.s, f.len - 1));
    if (dt > 0 && f.s > f.cl[1]) {
      // the climb-out turn: banked round at ≤ 0.3 rad/s, no snap
      const e = Math.atan2(Math.sin(f.hdg - h1), Math.cos(f.hdg - h1));
      const w = Math.max(-0.3 * dt, Math.min(0.3 * dt, e));
      f.hdg = h1 + w;
      const bankT = -Math.atan(Math.max(-0.55, Math.min(0.55, ((w / dt) * f.v) / 9.81)));
      f.bank += (bankT - f.bank) * Math.min(1, dt * 2.5);
    }
    const up = f.rotS < 0 ? 0 : f.s - f.rotS;
    f.y = up <= 0 ? g : Math.min(Math.max(f.cruise, g + 600), g + up * CLIMB);
    f.pitch = up <= 0 ? 0 : Math.min(0.14, (up / 300) * 0.14);
    f.gear = f.y - rw.elev < 120 ? 1 : 0;
    if (f.s >= f.cl[2]) {
      // climbed out: a cruise flight from here on (same route, the sky clock)
      f.mode = 0;
      f.rw = null;
      f.s0 = f.s;
      f.t0 = this.t;
      f.speed = Math.max(40, f.v);
      f.gear = 0;
      f.pitch = 0;
      f.floor = this.terrainFloor(f.x, f.z, f.hdg);
      f.floorAt = this.t + 3;
    }
  }

  /** The real plane of an airport phase: driven every fixed step (exact runway height near you). */
  private readonly kinFn: SkyCtrl = (p, b, dt) => {
    const f = p.flight;
    if (!f || f.real !== p || f.mode === 0) {
      p.kin = null;
      return;
    }
    this.stepAirport(f, dt);
    const off = this.ctx.origin.offset;
    const lx = f.x - off.x, lz = f.z - off.z;
    let y = f.y;
    const rest = this.restOf(f.type);
    if (f.rw && f.y - f.rw.elev < rest + 1) {
      // Z02: the exact runway height near the camera; far away the pad's elevation (per step at 6 km = analytic hitches)
      let gy = f.rw.elev;
      if (nearCamera(this.ctx, lx, lz)) {
        try {
          const g = this.ctx.world.groundHeightAt(lx, lz);
          if (Number.isFinite(g)) gy = g;
        } catch {
          /* the pad height */
        }
      }
      y = gy + rest;
    }
    const t = b.translation(_bt);
    const idt = dt > 0 ? 1 / dt : 0;
    _e.set(-f.pitch, f.hdg, f.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    b.setAngvel(ZERO_V, true);
    p.vel.set((lx - t.x) * idt, (y - t.y) * idt, (lz - t.z) * idt);
    b.setLinvel(p.vel, true);
    p.yaw = f.hdg;
    p.bank = f.bank;
    p.turn = 0;
    p.speed = Math.max(1, f.v);
    p.alt = y;
    this.traffic.setGear(p, f.gear);
    if ((f.mode as number) === 0) {
      // the departure climbed out this step (stepAirport switched it): its route from here (AirTraffic steers to the next waypoint)
      p.kin = null;
      p.wp = Math.min(f.n - 1, f.seg + 1);
      p.cruise = p.speed = f.speed;
      p.turnT = 5;
    }
  };

  /** The end of a landing: parked off the runway for 60 s when a camera is within 800 m, else (then) gone. */
  private airportEnd(f: Flight): void {
    if (f.mode !== 2 || f.s < f.len - 0.5) return;
    if (f.parkT < 0) {
      const off = this.ctx.origin.offset, cam = this.ctx.engine.camera.position;
      if (len3(f.x - off.x - cam.x, f.y - cam.y, f.z - off.z - cam.z) < 800) {
        f.parkT = this.t + 60;
        return;
      }
    } else if (this.t < f.parkT) return;
    const p = f.real;
    if (p) {
      p.flight = null;
      f.real = null;
      this.kill(f);
      this.traffic.despawn(p);
    } else this.kill(f);
  }

  // ───────────────────────────── P04-b: joining the queue, circuits, go-arounds ─────────────────────────────
  /** Projection of (x, z) on leg k: along-leg distance (clamped) → this.pu, squared distance → this.pd. */
  private proj(f: Flight, k: number, x: number, z: number): void {
    const segL = f.cl[k + 1] - f.cl[k];
    const u = Math.max(0, Math.min(segL, (x - f.px[k]) * f.dx[k] + (z - f.pz[k]) * f.dz[k]));
    const qx = f.px[k] + f.dx[k] * u, qz = f.pz[k] + f.dz[k] * u;
    this.pu = u;
    this.pd = (x - qx) * (x - qx) + (z - qz) * (z - qz);
  }

  /** The route point at distance s → this.qx / this.qz. */
  private pointAt(f: Flight, s: number): void {
    const ss = Math.max(0, Math.min(f.len, s));
    let i = 0;
    while (i < f.n - 2 && ss > f.cl[i + 1]) i++;
    const u = ss - f.cl[i];
    this.qx = f.px[i] + f.dx[i] * u;
    this.qz = f.pz[i] + f.dz[i] * u;
  }

  /**
   * Mode 3, vectored (both tiers): pure pursuit along its route (aims 0.9–2.6 km ahead, turn rate limited, banked),
   * speed and height toward the leg's targets. A join ends on final (→ mode 2 from where it is: no snap), a divert
   * becomes a cruise flight once past its climb-out point.
   */
  private stepVector(f: Flight, rw: Runway, dt: number): void {
    const n = f.n;
    let k = Math.min(f.jk, n - 2);
    this.proj(f, k, f.x, f.z);
    let u = this.pu, d2 = this.pd;
    while (k < n - 2) {
      const segL = f.cl[k + 1] - f.cl[k];
      this.proj(f, k + 1, f.x, f.z);
      if (u < segL - 1 && this.pd > d2) break; // still nearer this leg, not at its end
      k++;
      u = this.pu;
      d2 = this.pd;
    }
    f.jk = k;
    const sp = f.cl[k] + u;
    f.s = sp;
    const rem = Math.max(0, f.len - sp);
    if (f.jEnd === 1) {
      if (k >= 1) {
        this.cruiseTo(f);
        return;
      }
    } else if (rem < 60 || (k === n - 2 && u >= f.cl[n - 1] - f.cl[n - 2] - 2)) {
      this.toFinal(f, rw);
      return;
    }
    if (dt <= 0) return;
    // pursuit
    const L = Math.max(900, Math.min(2600, f.v * 22));
    this.pointAt(f, sp + L);
    const e = wrapA(Math.atan2(this.qx - f.x, this.qz - f.z) - f.hdg);
    const wMax = TURN[f.type];
    const w = Math.max(-wMax, Math.min(wMax, e * 0.5));
    f.hdg = wrapA(f.hdg + w * dt);
    // speed: its circuit / arrival speed, the approach speed over the last 3 km (a divert: back to cruise speed)
    const vapp = VAPP[f.type];
    const vT = f.jEnd === 1 ? f.speed : vapp + Math.min(Math.max(0, f.vT - vapp), Math.max(0, rem - 3000) * 0.006);
    const acc = vT > f.v ? (f.ga > 0 && this.t - f.t3 < 25 ? 2.4 : 1.4) : 1.1;
    f.v += Math.max(-acc * dt, Math.min(acc * dt, vT - f.v));
    f.x += Math.sin(f.hdg) * f.v * dt;
    f.z += Math.cos(f.hdg) * f.v * dt;
    // height: its level, then down the 3° glide path toward the join point (a divert climbs to its level)
    const g = rw.elev + this.restOf(f.type);
    const wantY = f.jEnd === 1 ? f.lvl : Math.min(f.lvl, g + 15 + (rem + f.dj) * GLIDE);
    const vyT = Math.max(-10, Math.min(13, (wantY - f.y) * 0.25));
    const ay = f.ga > 0 && this.t - f.t3 < 8 ? 3.2 : 1.8; // the go-around pitch-up: from −3.7 to +12 m/s in ~5 s
    f.vy += Math.max(-ay * dt, Math.min(ay * dt, vyT - f.vy));
    f.y = Math.max(g, f.y + f.vy * dt);
    f.pitch = Math.atan2(f.vy, Math.max(30, f.v)) + (f.gear ? 0.03 : 0.01);
    // banked turns (Euler z: negative = left wing down, turning left)
    const bankT = -Math.atan(Math.max(-0.62, Math.min(0.62, (w * f.v) / 9.81)));
    f.bank += (bankT - f.bank) * Math.min(1, dt * 1.6);
    // gear: up once the go-around climbs; down again on base / final below 900 m
    f.gear = (f.ga > 0 && this.t - f.t3 < 4) || (f.jEnd === 0 && k >= n - 3 && f.y - rw.elev < 900) ? 1 : 0;
  }

  /** Joined: the approach from where it is (mode 2; the first leg runs from here to the threshold). */
  private toFinal(f: Flight, rw: Runway): void {
    const vapp = VAPP[f.type];
    const roll = Math.max(150, Math.min(rw.len - TD - 150, (vapp * vapp - TAXI * TAXI) / (2 * DECEL)));
    const side = f.id & 1 ? 1 : -1;
    const px = -rw.dz * side, pz = rw.dx * side;
    this.wx[0] = f.x;
    this.wz[0] = f.z;
    this.wx[1] = rw.tx;
    this.wz[1] = rw.tz;
    this.wx[2] = rw.tx + rw.dx * (TD + roll);
    this.wz[2] = rw.tz + rw.dz * (TD + roll);
    this.wx[3] = this.wx[2] + rw.dx * 60 + px * 75;
    this.wz[3] = this.wz[2] + rw.dz * 60 + pz * 75;
    this.setRoute(f, 4);
    f.mode = 2;
    f.s = 0;
    f.s0 = 0;
    f.parkT = -1;
    f.vCmd = 0;
    f.arrApt = true;
    f.arrAlt = rw.elev;
    f.jEnd = 0;
    this.stamp++;
  }

  /** A divert past its climb-out point: a cruise flight from here to the end of its route. */
  private cruiseTo(f: Flight): void {
    this.wx[0] = f.x;
    this.wz[0] = f.z;
    this.wx[1] = f.px[f.n - 1];
    this.wz[1] = f.pz[f.n - 1];
    this.setRoute(f, 2);
    f.speed = Math.max(40, f.v);
    this.toCruise(f);
  }

  /** Back to the analytic cruise model on the route just set (s = 0 here, now). */
  private toCruise(f: Flight): void {
    f.mode = 0;
    f.rw = null;
    f.s0 = 0;
    f.s = 0;
    f.seg = 0;
    f.t0 = this.t;
    f.depApt = false;
    f.depAlt = f.y;
    f.gear = 0;
    f.vCmd = 0;
    f.joinTried = false;
    f.floor = this.terrainFloor(f.x, f.z, f.hdg);
    f.floorAt = this.t + 3;
    const p = f.real;
    if (p) {
      // (inside kinFn the switch to mode 0 also clears p.kin)
      p.wp = Math.min(f.n - 1, 1);
      p.turnT = 5;
      p.cruise = p.speed = f.speed;
      p.bank = f.bank;
    }
    this.stamp++;
  }

  private setDest(f: Flight, B: Node): void {
    f.dest = B.name;
    f.arrApt = B.apt;
    f.arrId = B.apt ? B.id : '';
    f.arrAlt = B.apt ? B.elev : f.cruise;
    f.name = `${SKY_LABEL[f.type]} · ${f.flightNo} · to ${f.dest}`;
    if (f.real) f.real.name = f.name;
  }

  /** The end of its route (or no slot at its airport): it flies on to somewhere new beyond — nobody pops out of the sky. */
  private reroute(f: Flight): void {
    const r = Rng.from(CONFIG.game.seed, f.id, ++f.rr, 0x5c1c);
    const ang = f.hdg + r.range(-0.7, 0.7);
    const far = r.range(20000, 45000);
    let B = this.snap(f.x + Math.sin(ang) * far, f.z + Math.cos(ang) * far, r, false, this.B);
    if (len2(B.x - f.x, B.z - f.z) < 8000) B = this.synth(f.x + Math.sin(ang) * (far + CELL), f.z + Math.cos(ang) * (far + CELL), this.B);
    this.wx[0] = f.x;
    this.wz[0] = f.z;
    this.wx[1] = B.x;
    this.wz[1] = B.z;
    this.setRoute(f, 2);
    this.setDest(f, B);
    this.toCruise(f);
  }

  /**
   * GO AROUND: full power, nose up, gear up after a positive climb, straight ahead over the runway, then a circuit on
   * the runway's side back to a free slot on final (a few minutes). The second one in a row diverts elsewhere.
   */
  private goAround(f: Flight, why: 'blocked' | 'spacing' | 'atc'): void {
    const rw = f.rw;
    if (!rw || f.mode !== 2 || f.parkT >= 0 || f.s >= f.cl[1] + TD) return;
    f.ga++;
    f.why = why;
    rw.gaN++;
    const dx = rw.dx, dz = rw.dz, nx = -dz, nz = dx;
    const up = rw.id === 'home' ? 250 : CIRC_UP;
    const ux = rw.tx + dx * (rw.len + up), uz = rw.tz + dz * (rw.len + up);
    f.mode = 3;
    f.jk = 0;
    f.s = 0;
    f.t3 = this.t;
    f.vCmd = 0;
    f.fxDone = false;
    f.vT = Math.min(SKY_SPEED[f.type], VAPP[f.type] * 1.45);
    f.vy = -f.v * GLIDE; // it was coming down the glide path
    f.floorAt = 1e12;
    this.wx[0] = f.x;
    this.wz[0] = f.z;
    let divert = f.ga >= 2;
    if (!divert) {
      const s = rw.side;
      const W = f.type === 'prop' ? CIRC_W * 0.65 : CIRC_W;
      const build = (dj: number): void => {
        const fa = dj + FAF;
        this.wx[1] = ux;
        this.wz[1] = uz;
        this.wx[2] = ux + nx * s * W;
        this.wz[2] = uz + nz * s * W;
        this.wx[3] = rw.tx - dx * fa + nx * s * W;
        this.wz[3] = rw.tz - dz * fa + nz * s * W;
        this.wx[4] = rw.tx - dx * fa;
        this.wz[4] = rw.tz - dz * fa;
        this.wx[5] = rw.tx - dx * dj;
        this.wz[5] = rw.tz - dz * dj;
        this.setRoute(f, 6);
      };
      build(DJ_MIN);
      const dj = this.slotFor(rw, f, f.len / Math.max(40, VAPP[f.type] * 1.25));
      if (dj > CONFIG.missiles.traffic.finalMax) divert = true;
      else {
        build(dj);
        f.dj = dj;
        f.jEnd = 0;
        f.lvl = rw.elev + CIRC_H[f.type] + (rw.id === 'home' ? 120 : 0);
      }
    }
    if (divert) {
      // straight out and away on the circuit side, to another airport / corridor
      const r = Rng.from(CONFIG.game.seed, f.id, 100 + ++f.rr, 0x5c1b);
      const ang = Math.atan2(dx, dz) - rw.side * (rw.id === 'home' ? 1.2 : r.range(0.3, 1.1));
      const far = r.range(25000, 50000);
      let B = this.snap(ux + Math.sin(ang) * far, uz + Math.cos(ang) * far, r, false, this.B);
      if (B.apt && B.id === rw.id) B = this.synth(ux + Math.sin(ang) * (far + CELL), uz + Math.cos(ang) * (far + CELL), this.B);
      this.wx[1] = ux;
      this.wz[1] = uz;
      this.wx[2] = B.x;
      this.wz[2] = B.z;
      this.setRoute(f, 3);
      const [a0, a1] = SKY_ALT[f.type];
      f.cruise = (a0 + a1) / 2;
      f.lvl = Math.max(rw.elev + CIRC_H[f.type] + 300, Math.min(f.cruise, rw.elev + 1500));
      this.setDest(f, B);
      f.jEnd = 1;
      f.dj = 0;
    }
    this.stamp++;
    const off = this.ctx.origin.offset, cam = this.ctx.engine.camera.position;
    const camD = len2(f.x - off.x - cam.x, f.z - off.z - cam.z);
    this.ctx.events.emit('skytraffic.goAround', { id: f.id, type: f.type, flightNo: f.flightNo, why, byPlayer: why === 'blocked' && rw.byPlayer, divert: f.jEnd === 1, ax: f.x, az: f.z });
    if (why === 'blocked' && rw.byPlayer && camD < 12000 && this.t - this.gaToastT > 6) {
      this.gaToastT = this.t;
      this.ctx.events.emit('toast', {
        text: `✈ GO AROUND! ${f.flightNo}${f.pax > 1 ? ` · ${f.pax} on board` : ''} · you are on the runway${f.jEnd === 1 ? ` · diverting to ${f.dest}` : ''}`,
        ms: 2600,
      });
    }
  }

  /** A join distance on final (m) behind every plane that will still be out there when this one gets there (eta s). */
  private slotFor(rw: Runway, self: Flight, eta: number): number {
    const sp = this.spacing();
    let dj = DJ_MIN;
    for (const g of this.live) {
      if (g === self || g.rw !== rw) continue;
      if (g.mode === 2 && g.parkT < 0) {
        const out = g.cl[1] - g.s - VAPP[g.type] * eta;
        if (out > -1000) dj = Math.max(dj, out + sp);
      } else if (g.mode === 3 && g.jEnd === 0) {
        const tg = Math.max(0, g.len - g.s) / Math.max(40, g.v);
        const out = g.dj - VAPP[g.type] * Math.max(0, eta - tg);
        if (out > -1000) dj = Math.max(dj, out + sp);
      }
    }
    return dj;
  }

  /**
   * A cruise flight nearing its airport joins the approach queue: straight in when it comes from the approach side
   * aimed down the final, else a downwind leg on its side of the runway, a base turn and the final; its slot is behind
   * every plane still on final when it gets there. No runway: false (it flies on); no slot: it flies on elsewhere.
   */
  private tryJoin(f: Flight): boolean {
    f.joinTried = true;
    if (this.density <= 0 || !f.arrId) return false;
    const rw = this.runwayOf(f.arrId);
    if (!rw) return false;
    const dx = rw.dx, dz = rw.dz, nx = -dz, nz = dx;
    const rx = f.x - rw.tx, rz = f.z - rw.tz;
    const a = rx * dx + rz * dz, c = rx * nx + rz * nz;
    const al = Math.cos(f.hdg - Math.atan2(dx, dz));
    const side = Math.abs(c) > 1500 ? Math.sign(c) : rw.side;
    const W = f.type === 'prop' ? CIRC_W * 0.65 : CIRC_W;
    const build = (dj: number): void => {
      const fa = dj + FAF;
      let n = 0;
      this.wx[n] = f.x;
      this.wz[n] = f.z;
      n++;
      const straight = a < -(fa + 1500) && Math.abs(c) < 0.9 * (-a - fa) && al > 0.2;
      if (!straight) {
        const aE = Math.max(-fa, Math.min(rw.len + 3500, a));
        const ex = rw.tx + dx * aE + nx * side * W, ez = rw.tz + dz * aE + nz * side * W;
        const bx = rw.tx - dx * fa + nx * side * W, bz = rw.tz - dz * fa + nz * side * W;
        if (len2(ex - bx, ez - bz) > 1500) {
          this.wx[n] = ex;
          this.wz[n] = ez;
          n++;
        }
        this.wx[n] = bx;
        this.wz[n] = bz;
        n++;
      }
      this.wx[n] = rw.tx - dx * fa;
      this.wz[n] = rw.tz - dz * fa;
      n++;
      this.wx[n] = rw.tx - dx * dj;
      this.wz[n] = rw.tz - dz * dj;
      n++;
      this.setRoute(f, n);
    };
    const vapp = VAPP[f.type];
    const v0 = Math.max(vapp, f.v || f.speed);
    build(DJ_MIN);
    const dj = this.slotFor(rw, f, f.len / Math.max(vapp, (v0 + vapp) / 2));
    if (dj > CONFIG.missiles.traffic.finalMax) {
      this.reroute(f); // the queue is full: on to somewhere else
      return true;
    }
    build(dj);
    f.mode = 3;
    f.rw = rw;
    f.jEnd = 0;
    f.jk = 0;
    f.s = 0;
    f.t3 = this.t;
    f.dj = dj;
    f.ga = 0;
    f.why = '';
    f.vCmd = 0;
    f.fxDone = false;
    f.lvl = Math.max(f.y, rw.elev + CIRC_H[f.type]);
    f.vT = Math.max(vapp, Math.min(f.speed, vapp * 1.8));
    f.vy = f.real ? f.real.vel.y : Math.tan(f.pitch) * f.speed;
    f.v = v0;
    f.floorAt = 1e12;
    rw.joinN++;
    const p = f.real;
    if (p) {
      p.kin = this.kinFn; // kinematic from here: the same integrator as the data tier
      p.speed = f.v;
    }
    this.stamp++;
    return true;
  }

  /** 4 Hz: something on a runway in use (you, your plane, a wreck) sends its arrivals around; spacing on final. */
  private sequence(): void {
    const used = this.rwUsed;
    used.length = 0;
    this.seqN++;
    for (const f of this.live) {
      const rw = f.rw;
      if (!rw || f.mode === 0 || rw.seq === this.seqN) continue;
      rw.seq = this.seqN;
      used.push(rw);
    }
    if (!used.length) return;
    this.playerAt();
    const sp = this.spacing();
    for (const rw of used) {
      this.checkBlock(rw);
      const q = this.q;
      q.length = 0;
      for (const f of this.live) if (f.rw === rw && f.mode === 2 && f.parkT < 0 && f.s < f.cl[1] + TD) q.push(f);
      if (q.length > 1) q.sort(byOut);
      let prevOut = -1e9;
      for (let i = 0; i < q.length; i++) {
        const f = q[i];
        const out = f.cl[1] - f.s;
        f.vCmd = 0;
        if (rw.blockA < 1e8 && out < GA_DECIDE) {
          this.goAround(f, 'blocked');
          continue;
        }
        const gap = out - prevOut;
        if (gap < GA_SPACING) {
          this.goAround(f, 'spacing');
          continue;
        }
        if (gap < sp * 0.7) f.vCmd = VAPP[f.type] * 0.86; // stretch the gap
        prevOut = out;
      }
    }
    this.q.length = 0;
  }

  /** Where you are (LOCAL): the walker, the car, the flown plane (or its wreck), any other playable. */
  private playerAt(): void {
    const { ctx } = this;
    this.meOk = false;
    try {
      if (ctx.walker.active && ctx.walker.focus) this.me.copy(ctx.walker.focus);
      else if (ctx.game.mode === 'car') {
        if (!ctx.vehicle.active) return;
        this.me.copy(ctx.vehicle.state.position);
      } else if (ctx.game.mode === 'plane') {
        const o = ctx.planes.cameraTarget?.object;
        if (!o) return;
        o.getWorldPosition(this.me);
      } else {
        const p = ctx.control.active?.focus;
        if (!p) return;
        this.me.copy(p);
      }
      this.meOk = Number.isFinite(this.me.x) && Number.isFinite(this.me.y) && Number.isFinite(this.me.z);
    } catch {
      this.meOk = false;
    }
  }

  /** Blockers on a runway near you: you (any mode), your parked planes, wreck pieces, crashed sky planes. */
  private checkBlock(rw: Runway): void {
    rw.blockA = 1e9;
    rw.byPlayer = false;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const mx = rw.tx + rw.dx * rw.len * 0.5 - off.x, mz = rw.tz + rw.dz * rw.len * 0.5 - off.z;
    if (len2(mx - cam.x, mz - cam.z) > rw.len * 0.5 + 5000) return;
    if (this.meOk) this.blockAt(rw, this.me.x, this.me.y, this.me.z, true);
    const P = this.ctx.planes as { forEachParked?: (fn: (x: number, y: number, z: number) => void) => void };
    P.forEachParked?.((x, y, z) => this.blockAt(rw, x, y, z, false));
    const pieces = this.ctx.breakup?.pieces;
    if (pieces) {
      for (const w of pieces) {
        if (w.mass < 1500) continue;
        try {
          const t = w.body.translation(_bt);
          this.blockAt(rw, t.x, t.y, t.z, false);
        } catch {
          /* removed meanwhile */
        }
      }
    }
    for (const p of this.traffic.planes) if (p.hit && p.down) this.blockAt(rw, p.pos.x, p.pos.y, p.pos.z, false);
    if (rw.blockA < 1e8) rw.blockT = this.t;
  }

  private blockAt(rw: Runway, x: number, y: number, z: number, you: boolean): void {
    const off = this.ctx.origin.offset;
    const rx = x + off.x - rw.tx, rz = z + off.z - rw.tz;
    const a = rx * rw.dx + rz * rw.dz;
    const c = -rx * rw.dz + rz * rw.dx;
    if (a < -150 || a > rw.len + 80 || Math.abs(c) > 42 || y - rw.elev > 60) return;
    if (a < rw.blockA) rw.blockA = a;
    if (you) rw.byPlayer = true;
  }

  /** Agent: send a plane on final around now (any tier). */
  forceGoAround(id: number): string {
    const f = this.ids.get(id);
    if (!f || f.mode !== 2 || f.parkT >= 0 || f.s >= f.cl[1] + TD) return `error: #${id} is not on final ("traffic airports" lists the queues)`;
    this.goAround(f, 'atc');
    return `#${id} ${f.flightNo} goes around${f.jEnd === 1 ? ` and diverts to ${f.dest}` : ': a circuit and back onto final in a few minutes'}`;
  }

  /**
   * Agent ("traffic block"): the nearest runway the sky uses (else home), a point on its numbers facing the approach
   * (ABSOLUTE) — and the next arrival on final ≤ 5 km out (spawned 2.6 km out if there is none), pinned so it is real
   * when it reaches you.
   */
  blockSpot(): { ax: number; az: number; heading: number; name: string; id: number } | null {
    const off = this.ctx.origin.offset, cam = this.ctx.engine.camera.position;
    const fx = cam.x + off.x, fz = cam.z + off.z;
    let best: Runway | null = null, bd = Infinity;
    for (const rw of this.runways.values()) {
      if (!rw) continue;
      const d = len2(rw.tx - fx, rw.tz - fz);
      if (d < bd) {
        bd = d;
        best = rw;
      }
    }
    if (!best || bd > 30000) best = this.runwayOf('home');
    if (!best) return null;
    const rw = best;
    const a = 180; // on the numbers, short of the touchdown zone
    const ax = rw.tx + rw.dx * a, az = rw.tz + rw.dz * a;
    let next: Flight | null = null;
    for (const f of this.live) {
      if (f.rw !== rw || f.mode !== 2 || f.parkT >= 0 || f.s >= f.cl[1]) continue;
      if (!next || f.cl[1] - f.s < next.cl[1] - next.s) next = f;
    }
    if (!next || next.cl[1] - next.s > 5000) next = this.spawnArrival(rw, 2600);
    if (next) this.pin(next.id, 120);
    return { ax, az, heading: compass(Math.atan2(-rw.dx, -rw.dz)), name: rw.name, id: next?.id ?? -1 };
  }

  /** A plane on final went down: its debris rains into the one behind it (up to 3 deep), a few seconds later. */
  private chainFrom(f: Flight): void {
    if (f.mode !== 2 || !f.rw || f.chainD >= 3) return;
    let best: Flight | null = null;
    for (const g of this.live) {
      if (g === f || g.rw !== f.rw || g.mode !== 2 || g.s >= f.s || g.parkT >= 0) continue;
      if (!best || g.s > best.s) best = g;
    }
    if (!best || f.s - best.s > 6500) return;
    const delay = Math.max(3, Math.min(7, ((f.s - best.s) / Math.max(40, best.v)) * 0.15));
    this.chains.push({ id: best.id, at: this.t + delay, depth: f.chainD + 1 });
    this.pin(best.id, 60); // real by the time the debris gets there
  }

  private runChains(): void {
    for (let i = this.chains.length - 1; i >= 0; i--) {
      const c = this.chains[i];
      if (c.at > this.t) continue;
      this.chains.splice(i, 1);
      const f = this.ids.get(c.id);
      if (!f) continue;
      const p = this.pin(c.id, 60);
      if (!p || p.hit || p.gone) continue;
      f.chainD = c.depth;
      this.hooks.chain(p, c.depth);
    }
  }

  // ───────────────────────────── ISkyTraffic ─────────────────────────────
  byId(id: number): SkyPlane | null {
    const f = this.ids.get(id);
    if (f) return f.real;
    const p = this.traffic.byId(id);
    return p && !p.gone ? p : null;
  }

  all(): readonly SkyPlane[] {
    return this.traffic.planes;
  }

  /** Any tier: the flight record (null for a routeless real plane / unknown id). */
  flight(id: number): Flight | null {
    return this.ids.get(id) ?? null;
  }

  pin(id: number, seconds?: number): SkyPlane | null {
    if (!Number.isFinite(id)) return null;
    const until = this.t + (seconds ?? CONFIG.missiles.traffic.pinS);
    const f = this.ids.get(id);
    if (f) {
      f.pinnedUntil = Math.max(f.pinnedUntil, until);
      if (!f.real) {
        this.limitPins(f);
        this.promote(f);
      }
      if (f.real) f.real.pinnedUntil = Math.max(f.real.pinnedUntil, f.pinnedUntil);
      return f.real;
    }
    const p = this.traffic.byId(id);
    if (!p || p.gone) return null;
    p.pinnedUntil = Math.max(p.pinnedUntil, until);
    return p;
  }

  /** At most maxPinned promoted pins beyond the tier: the oldest pin lets go. */
  private limitPins(keep: Flight): void {
    const max = CONFIG.missiles.traffic.maxPinned;
    let n = 0;
    let oldest: Flight | null = null;
    for (const f of this.live) {
      if (f === keep || !f.real || f.pinnedUntil <= this.t) continue;
      n++;
      if (!oldest || f.pinnedUntil < oldest.pinnedUntil) oldest = f;
    }
    if (n >= max && oldest) {
      oldest.pinnedUntil = 0;
      if (oldest.real) oldest.real.pinnedUntil = 0;
    }
  }

  control(id: number, ctrl: SkyCtrl | null): boolean {
    const p = ctrl ? this.pin(id) : this.byId(id);
    if (!p || p.gone || (ctrl && p.hit)) return false;
    p.ctrl = ctrl;
    if (!ctrl) p.turnT = 0; // its own steering picks up again
    return true;
  }

  markHit(p: SkyPlane): void {
    this.traffic.markHit(p);
  }

  /** ASK-T2 (T2-N10): resize (AirTraffic.rescale: visual, hit colliders, mass, breakup, trails), pinned 3 min. */
  setScale(id: number, s: number): number | string {
    const p = this.pin(id, 180);
    if (!p || p.gone) return 'no such plane';
    const r = this.traffic.rescale(p, s);
    if (typeof r === 'number') {
      const f = this.ids.get(id);
      if (f) f.scale = r;
      this.ctx.events.emit('skyTraffic.scaled', { id, scale: r });
    }
    return r;
  }

  scaleOf(id: number): number {
    const p = this.byId(id);
    if (p) return skyScale(p);
    return this.ids.get(id)?.scale ?? 1;
  }

  damage(id: number, part: string, energy: number, kind?: PartDamageKind): void {
    const p = this.pin(id, 60);
    if (!p || p.gone || p.down) return;
    this.hooks.damage(p, part, energy, kind);
  }

  remove(id: number): { type: PlaneTypeId; pos: THREE.Vector3; quat: THREE.Quaternion; vel: THREE.Vector3 } | null {
    const f = this.ids.get(id);
    const off = this.ctx.origin.offset;
    if (f && !f.real) {
      _e.set(-f.pitch, f.hdg, 0);
      const out = {
        type: f.type,
        pos: new THREE.Vector3(f.x - off.x, f.y, f.z - off.z),
        quat: new THREE.Quaternion().setFromEuler(_e),
        vel: new THREE.Vector3(Math.sin(f.hdg) * spdOf(f), Math.sin(f.pitch) * spdOf(f), Math.cos(f.hdg) * spdOf(f)),
      };
      this.kill(f);
      return out;
    }
    const p = f?.real ?? this.traffic.byId(id);
    if (!p || p.gone) return null;
    const out = { type: p.type, pos: p.pos.clone(), quat: p.visual.root.quaternion.clone(), vel: p.vel.clone() };
    if (f) {
      p.flight = null;
      f.real = null;
      this.kill(f);
    }
    this.traffic.despawn(p);
    this.stamp++;
    return out;
  }

  adopt(o: SkyAdopt): number {
    const id = this.nextId++;
    _p.set(0, 0, 1).applyQuaternion(o.quat);
    const yaw = Math.atan2(_p.x, _p.z);
    const speed = Math.max(30, len2(o.vel.x, o.vel.z) || SKY_SPEED[o.type]);
    const p = this.traffic.spawnAt(o.type, o.pos, yaw, speed, o.pos.y, id, {
      name: `${SKY_LABEL[o.type]} · ${o.pilotless ? 'nobody at the controls' : 'adrift'}`,
      visual: o.visual, quat: o.quat, vel: o.vel, brokenJoints: o.tracked?.brokenJoints, pilotless: o.pilotless,
    });
    if (o.tracked && o.tracked.brokenJoints.size) p.limp = 0.6;
    if (o.burning?.length) {
      // G03: engines that burned on your plane burn on (their fires came with the visual): P03 counts them as on fire
      const HP = CONFIG.missiles.skyPartHp;
      const dmg = (p.dmg ??= new Map<string, number>());
      const B = this.ctx.breakup as unknown as { markBurning?: (t: SkyPlane['tracked'], part: string) => void };
      for (const k of o.burning) {
        const info = p.visual.partByName[`engine${k}`];
        if (!info || info.object.parent !== p.visual.root) continue;
        dmg.set(info.name, Math.max(dmg.get(info.name) ?? 0, HP * 1.05));
        B.markBurning?.(p.tracked, info.name);
        p.limp = Math.max(p.limp, 0.5);
      }
    }
    p.pinnedUntil = this.t + 30;
    this.stamp++;
    return id;
  }

  /** The pose a sky plane would hand you (LOCAL), any tier. */
  private poseOf(id: number): { type: PlaneTypeId; x: number; y: number; z: number; yaw: number; speed: number; hit: boolean; name: string } | null {
    const f = this.ids.get(id);
    const off = this.ctx.origin.offset;
    if (f && !f.real) return { type: f.type, x: f.x - off.x, y: f.y, z: f.z - off.z, yaw: f.hdg, speed: Math.max(30, spdOf(f)), hit: false, name: f.name };
    const p = f?.real ?? this.traffic.byId(id);
    if (!p || p.gone) return null;
    const hs = len2(p.vel.x, p.vel.z);
    return { type: p.type, x: p.pos.x, y: p.pos.y, z: p.pos.z, yaw: hs > 5 ? Math.atan2(p.vel.x, p.vel.z) : p.yaw, speed: hs > 5 ? hs : p.speed, hit: p.hit, name: p.name };
  }

  board(id: number): string {
    const { ctx } = this;
    const pose = this.poseOf(id);
    if (!pose) return `error: no sky plane #${id} ("traffic" lists them)`;
    if (pose.hit) return 'error: that plane is already going down';
    if (ctx.game.state === 'paused') ctx.game.resume();
    else if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: not playing';
    const P = ctx.planes;
    if (!P.spawnAir) return 'error: the plane system cannot start in the air';
    this.hooks.beforeBoard();
    this.remove(id);
    let g = 0;
    try {
      const gg = ctx.world.groundHeightAt(pose.x, pose.z);
      g = Number.isFinite(gg) ? gg : 0;
    } catch {
      g = 0;
    }
    const agl = Math.max(40, pose.y - g);
    const dirX = Math.sin(pose.yaw), dirZ = Math.cos(pose.yaw);
    if (ctx.walker.active) ctx.walker.stop();
    const flying = ctx.game.mode === 'plane' && P.active;
    if (!flying) {
      const C = ctx.control as unknown as { becomeNow?: (id: string, o?: { agl?: number; speed?: number }) => string };
      const r = C.becomeNow ? C.becomeNow(`plane.${pose.type}`, { agl, speed: pose.speed }) : (void ctx.control.become(`plane.${pose.type}`, { agl, speed: pose.speed }), '');
      if (r.startsWith('error')) return r;
    }
    // G03: the plane you flew until now flies on, empty (only your own flight: not the one becomeNow just started)
    P.spawnAir(pose.type, pose.x, pose.z, agl, dirX, dirZ, pose.speed, { leaveBehind: flying });
    if (!P.active || P.currentType !== pose.type) return 'error: could not start that plane';
    const short = pose.name.split(' · ').slice(0, 2).join(' · ');
    ctx.events.emit('toast', { text: `🛫 You have control: ${short} · ${Math.round(pose.y)} m · ${Math.round(pose.speed * 3.6)} km/h`, ms: 2600 });
    ctx.events.emit('skytraffic.boarded', { id, type: pose.type });
    return `boarded #${id} ${pose.name} — you fly it now (${Math.round(pose.y)} m, ${Math.round(pose.speed * 3.6)} km/h, mode plane)`;
  }

  info(id: number): SkyFlightInfo | null {
    const f = this.ids.get(id);
    const off = this.ctx.origin.offset;
    const p = f?.real ?? (f ? null : this.traffic.byId(id));
    if (!f && !p) return null;
    if (f && !f.real) {
      return {
        id, type: f.type, name: f.name, flightNo: f.flightNo, dest: f.dest, from: f.from, pax: f.pax, ax: f.x, az: f.z, alt: f.y,
        heading: compass(f.hdg), speed: spdOf(f), real: false, hit: false, pinned: this.pinnedF(f),
      };
    }
    const q = p!;
    return {
      id, type: q.type, name: q.name, flightNo: f?.flightNo ?? '', dest: f?.dest ?? '', from: f?.from ?? '', pax: f?.pax ?? 0,
      ax: q.pos.x + off.x, az: q.pos.z + off.z, alt: q.pos.y, heading: compass(Math.atan2(q.vel.x, q.vel.z)), speed: q.vel.length(),
      real: true, hit: q.hit, pinned: this.traffic.isPinned(q),
    };
  }

  route(id: number): [number, number][] {
    const f = this.ids.get(id);
    if (!f) return [];
    const out: [number, number][] = [[f.x, f.z]];
    const from = f.real ? Math.max(1, f.real.wp) : f.seg + 1;
    for (let i = from; i < f.n; i++) out.push([f.px[i], f.pz[i]]);
    return out;
  }

  // ───────────────────────────── the contract list (missiles.sky) ─────────────────────────────
  /** Every flight (data + impostor) and every real plane (incl. wrecks), pooled, rebuilt at most once per frame. */
  list(): SkyPlaneInfo[] {
    if (this.infoStamp === this.stamp) return this.infos;
    this.infoStamp = this.stamp;
    const out = this.infos;
    out.length = 0;
    let k = 0;
    const off = this.ctx.origin.offset;
    for (const f of this.live) {
      if (f.real) continue;
      const o = this.pooled(k++);
      o.id = f.id;
      o.type = f.type;
      o.name = f.name;
      o.ax = f.x;
      o.az = f.z;
      o.alt = f.y;
      o.heading = compass(f.hdg);
      o.speed = spdOf(f);
      o.hit = false;
      o.real = false;
      o.dest = f.dest;
      o.flightNo = f.flightNo;
      o.pax = f.pax;
      o.phase = phaseOf(f);
      out.push(o);
    }
    for (const p of this.traffic.planes) {
      const f = p.flight;
      const o = this.pooled(k++);
      o.id = p.id;
      o.type = p.type;
      o.name = p.name;
      o.ax = p.pos.x + off.x;
      o.az = p.pos.z + off.z;
      o.alt = p.pos.y;
      o.heading = (((Math.atan2(p.vel.x, -p.vel.z) * 180) / Math.PI) + 360) % 360;
      o.speed = p.vel.length();
      o.hit = p.hit;
      o.real = true;
      o.dest = f?.dest ?? '';
      o.flightNo = f?.flightNo ?? '';
      o.pax = f?.pax ?? 0;
      o.phase = f ? phaseOf(f) : 'cruise';
      out.push(o);
    }
    return out;
  }

  private pooled(k: number): SkyPlaneInfo {
    let o = this.infoPool[k];
    if (!o) {
      o = { id: 0, type: 'airliner', name: '', ax: 0, az: 0, alt: 0, heading: 0, speed: 0, hit: false, real: false, dest: '', flightNo: '', pax: 0, phase: 'cruise' };
      this.infoPool[k] = o;
    }
    return o;
  }

  /** Agent "traffic": the nearest n (any tier) to an ABSOLUTE point, `*` = real. */
  nearest(ax: number, az: number, n: number): { id: number; d: number }[] {
    const out: { id: number; d: number }[] = [];
    for (const o of this.list()) out.push({ id: o.id, d: len2(o.ax - ax, o.az - az) });
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, n);
  }

  /** The airports the sky uses now: runway direction, the approach queue (nearest the threshold first), joiners /
   * circuits, departures, parked planes, whether something blocks the runway (you?) and the go-arounds so far. */
  streams(): SkyStream[] {
    const out: SkyStream[] = [];
    const byRw = new Map<Runway, SkyStream>();
    for (const f of this.live) {
      const rw = f.rw;
      if (!rw || f.mode === 0) continue;
      let e = byRw.get(rw);
      if (!e) {
        e = {
          id: rw.id, name: rw.name, heading: Math.round(compass(Math.atan2(rw.dx, rw.dz))), final: [], takeoff: [], parked: [], joining: [], circuit: [],
          diverting: [], blocked: this.t - rw.blockT < 1, you: this.t - rw.blockT < 1 && rw.byPlayer, goArounds: rw.gaN, joins: rw.joinN,
        };
        byRw.set(rw, e);
        out.push(e);
      }
      if (f.mode === 1) e.takeoff.push(f.id);
      else if (f.mode === 3) (f.jEnd === 1 ? e.diverting : f.ga > 0 ? e.circuit : e.joining).push(f.id);
      else if (f.parkT >= 0) e.parked.push(f.id);
      else e.final.push({ id: f.id, out: Math.round(f.cl[1] - f.s) });
    }
    for (const e of out) e.final.sort((a, b) => a.out - b.out);
    return out;
  }

  /** Real planes now (cheap: the agent state). */
  get realCount(): number {
    return this.realN;
  }

  dispose(): void {
    this.flyover.dispose();
    this.opJob?.cancel();
    this.opJob = null;
    this.tileJob?.cancel();
    this.tileJob = null;
    this.tileQ.length = 0;
    this.tileHead = 0;
    this.tileQueued.clear();
    this.opF.length = 0;
    this.opId.length = 0;
    this.opK.length = 0;
    this.opHead = 0;
    for (let i = this.live.length - 1; i >= 0; i--) this.kill(this.live[i]);
    this.free.length = 0;
    this.ids.clear();
    this.infos.length = 0;
    this.infoPool.length = 0;
  }
}

/** Its speed now (m/s): the analytic cruise speed, or the integrated one of an airport phase. */
function spdOf(f: Flight): number {
  return f.mode !== 0 ? f.v : f.speed;
}

/** What a flight is doing (map / agent). */
function phaseOf(f: Flight): string {
  if (f.mode === 1) return 'takeoff';
  if (f.mode === 2) return f.parkT >= 0 ? 'parked' : f.s >= f.cl[1] ? 'landing' : 'approach';
  if (f.mode === 3) return f.jEnd === 1 ? 'diverting' : f.ga > 0 ? 'go-around' : 'joining';
  return 'cruise';
}

/** yaw (0 = +Z) → compass heading deg (0 = north = −Z, 90 = east). */
function compass(yaw: number): number {
  return (((Math.atan2(Math.sin(yaw), -Math.cos(yaw)) * 180) / Math.PI) + 360) % 360;
}

declare module '../core/events' {
  interface GameEvents {
    /** P04: you took the controls of sky plane `id` (board). */
    'skytraffic.boarded': { id: number; type: PlaneTypeId };
    /** P04: a flight was hit (missile, nuke, bolt, collision) and is going down; ABSOLUTE ax / az where. */
    'skytraffic.down': { id: number; type: PlaneTypeId; flightNo: string; dest: string; pax: number; ax: number; az: number };
    /** P04-b: an arrival went around ('blocked' = something on the runway, `byPlayer` = you; 'spacing'; 'atc' = a
     * command), `divert` = it leaves for another airport instead of flying the circuit. ABSOLUTE ax / az. */
    'skytraffic.goAround': { id: number; type: PlaneTypeId; flightNo: string; why: string; byPlayer: boolean; divert: boolean; ax: number; az: number };
  }
}
