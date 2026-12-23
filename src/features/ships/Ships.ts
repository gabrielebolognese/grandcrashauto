import { ShipHits } from './vs/ShipHits';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { CameraOverride, CameraOverridePose, GameContext, TrailHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { playerPose } from '../../game/coreCommands';
import { warmMaterials } from '../../core/warm';
import { newWaterInfo, waterInfoAbs, type WaterInfo } from '../../terrain/gen/water';
import { KN, SHIP_SPECS, SHIPS_CFG } from './config';
import { FarShips } from './Far';
import { Gulls, Party, ShipHorns } from './Life';
import { MegaHomes } from './mega/Homes';
import { MegaShips } from './mega/Mega';
import { capMaterial } from './models/caps';
import { ShipFactory } from './models/ShipFactory';
import type { ShipVisualImpl } from './models/visual';
import type { ShipTemplate } from './models/template';
import { ShipFloat, type PieceSpec } from './ShipFloat';
import { ShipDynamics } from './ShipDynamics';
import { Helm, nearestTel, TEL_STOP, type ShipInputs } from './ShipController';
import { ShipPlayer } from './ShipPlayer';
import { WakeRibbons } from './Wakes';
import { SinkSystem, type SinkState } from './sink/Sinking';
import { cutShips } from './sink/SeverCut';
import type { CutPlane } from '../sever/clip';
import type { CutRegion } from '../sever/types';
import type { GameEvents } from '../../core/events';
import { ShipRail, yawOfQ, type RailSource } from './ShipRail';
import { LaneGatherer, anchorYaw, loopPos, planLane, setLaneSpeeds, superyachtAnchorage, type LoopPath, type PathPoint } from './ShipTraffic';
import { MEGA_TYPES, SHIP_TYPES, isMega, isMoored, type IShips, type ShipDamageInfo, type ShipHold, type ShipInfo, type ShipSpawnPose, type ShipTypeId, type ShipVec, type ShipVisual } from './types';
import '../../terrain/api';
import '../../world/env/api';
import { leakWatch } from '../../core/leakWatch';

/** One ship: traffic data, spawned or anchored. ABSOLUTE pose; `rail` while it is a real near ship. */
export interface ShipRec extends RailSource {
  n: number;
  /** 'wreck' = a free body that never sails again (split pieces, sunk / beached hulks) */
  kind: 'lane' | 'straight' | 'anchored' | 'wreck';
  /** helm override: 'ram' at OVERDRIVE toward (ramX, ramZ) ABSOLUTE · 'rejoin' back onto its lane loop */
  helm: '' | 'ram' | 'rejoin';
  ramX: number;
  ramZ: number;
  ramT: number;
  /** the lane it belongs to while detached (ram / free), '' = none */
  laneHome: string;
  hold: Hold | null;
  /** free-ship lifecycle timers (s) + one-shot event flags */
  farT: number;
  fxT: number;
  gougeT: number;
  gx: number;
  gz: number;
  wasWet: number;
  beachedEv: boolean;
  sunkEv: boolean;
  sunkT: number;
  bubT: number;
  /** pieces of the same original hull (split budget: 4) */
  lineage: number;
  fires: { h: TrailHandle; part: number }[];
  loop: LoopPath | null;
  s: number;
  vCruise: number;
  slow: number;
  slowT: number;
  spawned: boolean;
  laneId: string;
  ancId: string;
  rail: ShipRail | null;
  dist: number;
  hornCd: number;
  bowCd: number;
  aground: boolean;
  checkT: number;
  info: ShipInfo;
  dead: boolean;
  /** SH02: a driven hull (player helm or autopilot): its hydrodynamics, its helm, who drives, this frame's inputs */
  dyn: ShipDynamics | null;
  wheel: Helm | null;
  /** 'fleet' = T7-N01 squadrons (the dreadnought feature steers them; SH02's AI leaves them alone) */
  driver: '' | 'player' | 'auto' | 'fleet';
  input: ShipInputs | null;
  /** shipImpact: strongest contact this frame (N), its direction + the other collider, cooldown (s) */
  impF: number;
  impDx: number;
  impDy: number;
  impDz: number;
  impOther: number;
  impCd: number;
  /** AI: give-way timer (s): > 30 = turning away to starboard at half speed */
  aiGiveT: number;
  /** AI: rammed recently (s): kept on dynamics over the cap */
  aiHitT: number;
  /** SH03: flooding / fire / hull-beam state (null until the first hole, fire or flooding) */
  sink: SinkState | null;
  /** SH03: the id of the hull this piece broke from ('' = it is the original) */
  root: string;
}

const PP: PathPoint = { x: 0, z: 0, yaw: 0 };
const WI = newWaterInfo();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);

const wrapAngle = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

/** compass heading (deg, 0 = north) ↔ yaw (rad, 0 = +Z) */
export const yawToHeading = (yaw: number) => (((180 - (yaw * 180) / Math.PI) % 360) + 360) % 360;
export const headingToYaw = (deg: number) => Math.PI - (deg * Math.PI) / 180;

/** `ship look`: a slow orbit around a ship (F03 camera override; C / a drag ends it). */
class LookCam implements CameraOverride {
  readonly owner = 'ships.look';
  blendIn = 1.4;
  blendOut = 1.2;
  cancellable = true;
  private a = 0;
  private piv = new THREE.Vector3();
  constructor(private sys: ShipsSystem, readonly rec: ShipRec) {
    this.a = rec.yaw + 2.1;
  }
  pose(dt: number, out: CameraOverridePose): boolean {
    const r = this.rec;
    if (r.dead) return false;
    const spec = SHIP_SPECS[r.type];
    this.sys.localPos(r, this.piv);
    this.a += dt * (0.09 + 6 / (spec.L + 60));
    const d = spec.L * 0.95 + 25;
    const h = spec.L * 0.22 + spec.airDraft * 0.6 + 6;
    out.pos.set(this.piv.x + Math.sin(this.a) * d, this.piv.y + h, this.piv.z + Math.cos(this.a) * d);
    _c.copy(this.piv).setY(this.piv.y + spec.airDraft * 0.25);
    _m.lookAt(out.pos, _c, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = 50;
    return true;
  }
  pivot(): THREE.Vector3 | null {
    return this.piv;
  }
}

/** `ctx.ships.grab` handle (T8 hero): the body stays kinematic until `release`. */
class Hold implements ShipHold {
  active = true;
  readonly visual: ShipVisual;
  readonly body: import('@dimforge/rapier3d-compat').RigidBody;
  readonly massT: number;
  constructor(private sys: ShipsSystem, readonly rec: ShipRec, rail: ShipRail) {
    this.visual = rail.visual;
    this.body = rail.body!;
    this.massT = rail.float ? rail.float.massKg / 1000 : SHIP_SPECS[rec.type].displacement;
  }
  get id(): string {
    return this.rec.id;
  }
  release(linvel: ShipVec, angvel: ShipVec): void {
    if (!this.active) return;
    this.end();
    this.sys.released(this.rec, this.body, linvel, angvel);
  }
  /** The hold is over (released, split, removed, taken by another grab). */
  end(): void {
    this.active = false;
    if (this.rec.hold === this) this.rec.hold = null;
  }
}

const ZV: ShipVec = { x: 0, y: 0, z: 0 };
const IDLE: ShipInputs = { throttle: 0, rudder: 0, crash: false, overdrive: false };
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _x = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const SAND = new THREE.Color(0xd9c49a);
const UP = new THREE.Vector3(0, 1, 0);

/**
 * SH01 · the ship fleet: sea traffic on O01's lanes (data far away, impostors in view, kinematic rail ships near),
 * spawned ships, anchored carriers and the superyacht, wakes, horns, gulls, the yacht party. `ctx.ships` (IShips).
 */
export class ShipsSystem implements FeatureSystem, IShips {
  readonly name = 'ships';
  readonly specs = SHIP_SPECS;
  lastError = '';
  factory: ShipFactory | null = null;
  private far: FarShips | null = null;
  /** SH02: curved Kelvin wakes of the near moving ships (1 draw) */
  wakes: WakeRibbons | null = null;
  private gulls: Gulls | null = null;
  private party: Party | null = null;
  readonly horns: ShipHorns;
  readonly recs: ShipRec[] = [];
  private byId = new Map<string, ShipRec>();
  private lanes = new LaneGatherer();
  private laneRecs = new Map<string, ShipRec[]>();
  private ancRecs = new Map<string, ShipRec>();
  private yachtRec: ShipRec | null = null;
  /** SH04: the mega ships' home routes (sliced search) and their records */
  readonly homes = new MegaHomes();
  private homeJob = false;
  readonly homeRecs = new Map<ShipTypeId, ShipRec>();
  private homeGoneAt = new Map<ShipTypeId, number>();
  private laneVersion = -1;
  private laneDensity = -1;
  private gatherJob = false;
  private nextN = 1;
  /** traffic clock (s of game time since start): lane ships at t = 0 are a pure function of the seed */
  clock = 0;
  private manageT = 0;
  private crossT = 0;
  private bowT = 0;
  private sprayT = 0;
  private pool = new Map<ShipTypeId, ShipVisualImpl[]>();
  private infos: ShipInfo[] = [];
  private look: LookCam | null = null;
  private ready = false;
  private perfManage = -1;
  private perfFrame = -1;
  /** split pieces alive (cap flicker) */
  private caps = 0;
  /** SH03: lanes owed a ship (a traffic ship sank there): refill at `at` (traffic clock) */
  private laneRefill: { lane: string; at: number }[] = [];
  /** hulls that broke on a hard landing this frame (split after the ship loop) */
  private breakQ: string[] = [];
  private capT = 0;
  /** stats for the agent state / `ship stats` */
  readonly counts = { grabs: 0, releases: 0, splits: 0, holes: 0, rams: 0, beached: 0, sunk: 0, impacts: 0 };
  /** SH02: you at the helm */
  readonly player: ShipPlayer;
  /** SH03: damage, flooding, hull beam, breakup, fires, oil, whirlpools */
  readonly sink: SinkSystem;
  /** SH04: MEGAHORN, deck crowds, carrier deck (mega/) */
  readonly mega: MegaShips;
  /** SH05: plane hits on ships (holes, fires, heel, punch-through, torn blocks) */
  readonly hits: ShipHits;
  /** SH02: the last shipImpact (agent state) */
  lastImpact: { id: string; energyMJ: number; normalSpeed: number; other: string } | null = null;

  constructor(private ctx: GameContext) {
    this.horns = new ShipHorns(ctx);
    this.player = new ShipPlayer(ctx, this);
    this.sink = new SinkSystem(ctx, this);
    this.mega = new MegaShips(ctx, this);
    this.hits = new ShipHits(ctx, this);
    this.player.register();
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────

  init(): void {
    const ctx = this.ctx;
    this.factory = new ShipFactory(ctx);
    this.factory.warm();
    this.factory.prebuild(() => (this.ready = true));
    this.far = new FarShips(ctx, this.factory);
    try {
      this.wakes = new WakeRibbons(ctx);
    } catch (err) {
      console.warn('[ships] wake ribbons failed', err);
    }
    this.gulls = new Gulls(ctx, this.factory.cargoMat);
    this.party = new Party(ctx);
    this.perfManage = ctx.perf.id('ships.manage');
    this.perfFrame = ctx.perf.id('ships.frame');
    ctx.events.on('originShift', ({ delta }) => {
      for (const r of this.recs) {
        r.rail?.shift(delta.x, delta.z);
        r.dyn?.shift(delta.x, delta.z);
      }
      this.mega.shift(delta.x, delta.z);
      this.fillFar(0);
    });
    ctx.events.on('contact', (e) => this.onContact(e));
    this.player.init();
    this.sink.init();
    this.mega.init();
    this.hits.init();
    ctx.events.on('explosion', ({ position, radius }) => this.gulls?.scare(position, Math.max(200, radius * 6)));
    ctx.events.on('ships.sunk', () => this.counts.sunk++);
    ctx.events.on('ships.beached', () => this.counts.beached++);
    // Z05: cleanup command / god menu "Clean up world": the free wrecks go (their graves are core's)
    ctx.events.on('physicsBudget.cleanup', ({ owner }) => {
      if (owner && owner !== 'ships') return;
      for (const r of [...this.recs]) if (r.kind === 'wreck' && !r.driver && !r.hold && r !== this.player.rec) this.remove(r);
    });
    // split caps compile behind the loading bar (first snap: no shader hitch)
    try {
      warmMaterials(ctx, [{ material: capMaterial(), shadow: true }]);
    } catch (err) {
      console.warn('[ships] cap warm-up failed', err);
    }
    ctx.events.on('ships.horn', ({ position }) => this.gulls?.scare(position, 260));
    // T6-N07 ask: Sever's planar cuts snap the hulls they cross (sink/SeverCut.ts)
    this.unSever = ctx.sever?.register({ kind: 'ships', cut: (p, region) => this.cutAt(p, region) }) ?? null;
  }

  private unSever: (() => void) | null = null;

  /** T6-N07: a planar cut (LOCAL point + unit normal toward the falling side) snaps every hull it crosses across its length at the nearest hull joint. region = only near that segment. → ships split. */
  cutAt(plane: Readonly<CutPlane>, region: Readonly<CutRegion> | null = null): number {
    return cutShips(this.ctx, this, plane, region);
  }

  /** Behind the loading bar (like PlaneFactory.warmup): every ship template (26–80 ms each), no title-screen hitches. */
  warmup(): void {
    const f = this.factory;
    if (!f) return;
    for (const t of SHIP_TYPES) {
      try {
        f.template(t);
      } catch (err) {
        console.error(`[ships] template ${t} failed`, err);
      }
    }
    this.ready = true;
  }

  dispose(): void {
    this.unSever?.();
    this.unSever = null;
    this.player.dispose();
    this.sink.dispose();
    this.ctx.tasks.cancel('ships');
    for (const r of [...this.recs]) this.remove(r);
    for (const list of this.pool.values()) for (const v of list) v.dispose();
    this.pool.clear();
    this.far?.dispose();
    this.wakes?.dispose();
    this.gulls?.dispose();
    this.party?.dispose();
    this.mega.dispose();
    this.hits.dispose();
    this.factory?.dispose();
    if (this.ctx.ships === this) this.ctx.ships = undefined;
  }

  // ─────────────────────────────── IShips ───────────────────────────────

  get traffic(): number {
    return SHIPS_CFG.traffic;
  }
  set traffic(v: number) {
    SHIPS_CFG.traffic = Math.max(0, Math.min(2, Math.round(v)));
  }

  list(): readonly ShipInfo[] {
    const out = this.infos;
    out.length = 0;
    for (const r of this.recs) {
      if (r.dead) continue;
      out.push(this.fillInfo(r));
    }
    return out;
  }

  get(id: string): ShipInfo | null {
    const r = this.byId.get(id);
    return r && !r.dead ? this.fillInfo(r) : null;
  }

  /** SH02: take the helm of the nearest boardable hull (F from the car / on foot / the hero). */
  boardFrom(from: 'car' | 'foot' | 'hero', pos?: THREE.Vector3): boolean {
    return this.player.boardFrom(from, pos);
  }

  /** SH02: the hull you could board from a LOCAL point. */
  boardable(pos: THREE.Vector3): { id: string; name: string; dist: number } | null {
    const c = this.player.candidate(pos);
    return c ? { id: c.rec.id, name: SHIP_SPECS[c.rec.type].name, dist: c.dist } : null;
  }

  /** SH02: the SHIP line of the agent text view (set by drive.ts). */
  helmLine(): string {
    return this.helmText?.() ?? '';
  }
  helmText: (() => string) | null = null;

  /** SH02: `cam <view>` at a helm (the director's cam command asks first). */
  camView(name: string): string | null {
    return this.player.camView(name);
  }

  /** SH02: the ship you drive (null = not at a helm). */
  get driving(): ShipInfo | null {
    const r = this.player.rec;
    return r && !r.dead ? this.fillInfo(r) : null;
  }

  rec(id: string): ShipRec | null {
    const r = this.byId.get(id);
    return r && !r.dead ? r : null;
  }

  nearest(ax: number, az: number, maxDist = Infinity): ShipInfo | null {
    let best: ShipRec | null = null;
    let bd = maxDist * maxDist;
    for (const r of this.recs) {
      if (r.dead || (!r.spawned && SHIPS_CFG.traffic === 0)) continue;
      const dx = r.ax - ax;
      const dz = r.az - az;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = r;
      }
    }
    return best ? this.fillInfo(best) : null;
  }

  private fillInfo(r: ShipRec): ShipInfo {
    const i = r.info;
    i.ax = r.ax;
    i.az = r.az;
    i.heading = yawToHeading(r.yaw);
    i.speedKn = r.v / KN;
    i.state = this.stateOf(r);
    i.spawned = r.spawned;
    i.visual = r.rail?.visual ?? null;
    i.body = r.rail?.body ?? null;
    return i;
  }

  stateOf(r: ShipRec): ShipInfo['state'] {
    const rail = r.rail;
    if (r.driver && rail?.mode === 'free') {
      const f = rail.float;
      if (f && (f.under > 0 || f.floodFrac > 0.15)) return 'sinking';
      if (f && f.grounded > 0.15) return 'beached';
      return r.driver === 'player' ? 'driven' : 'near';
    }
    if (r.hold || rail?.mode === 'held') return 'held';
    if (rail?.mode === 'free') {
      const f = rail.float;
      if (f && (f.under > 0 || f.floodFrac > 0.15)) return 'sinking';
      if (f && f.grounded > 0.15) return 'beached';
      return 'adrift';
    }
    if (r.helm === 'ram') return 'ramming';
    return rail ? 'near' : r.spawned ? 'spawned' : r.kind === 'anchored' ? 'anchored' : 'far';
  }

  /** Off the rails: held, free (dynamic) or a wreck: never demoted, recycled or moved by its record. */
  pinned(r: ShipRec): boolean {
    return !!r.hold || r.kind === 'wreck' || (!!r.rail && r.rail.mode !== 'rail');
  }

  spawn(type: ShipTypeId, pose: ShipSpawnPose): ShipInfo | null {
    const spec = SHIP_SPECS[type];
    if (!spec) {
      this.lastError = `unknown ship type ${type}`;
      return null;
    }
    const spot = pose.exact ? this.waterOk(type, pose.position.x, pose.position.z, pose.yaw) : NaN;
    let x = pose.position.x;
    let z = pose.position.z;
    let level = spot;
    if (level !== level) {
      const f = pose.exact ? null : this.findWater(type, x, z, pose.yaw, SHIPS_CFG.searchStep, SHIPS_CFG.searchReach);
      if (!f) {
        this.lastError = 'No water here: teleport to a sea';
        return null;
      }
      x = f.x;
      z = f.z;
      level = f.level;
    }
    const off = this.ctx.origin.offset;
    const kn = pose.speedKn ?? (SHIPS_CFG.spawnSpeed * spec.topSpeed) / 3.6 / KN;
    const v = Math.max(0, Math.min(spec.topSpeed / 3.6, kn * KN));
    const r = this.newRec(type, x + off.x, z + off.z, pose.yaw, level, v > 0.05 ? 'straight' : 'anchored', v);
    r.spawned = true;
    r.v = v;
    // spawned ships beyond the cap: the oldest one makes room
    const spawned = this.recs.filter((s) => s.spawned && !s.dead && !this.pinned(s));
    if (spawned.length > 24) this.remove(spawned[0]);
    if (!this.factory!.has(type)) this.factory!.template(type);
    this.promote(r);
    this.lastError = '';
    this.ctx.events.emit('ships.spawned', { id: r.id, type, spawned: true });
    return this.fillInfo(r);
  }

  despawn(id: string): boolean {
    const r = this.byId.get(id);
    if (!r || r.dead) return false;
    this.remove(r);
    return true;
  }

  /** SH03 (R): every piece of a broken hull (same root) goes, except `keep`. */
  removeLineage(root: string, keep: ShipRec | null): number {
    let n = 0;
    for (const r of [...this.recs]) {
      if (r === keep || r.dead || (r.root || r.id) !== root) continue;
      this.remove(r);
      n++;
    }
    return n;
  }

  clearSpawned(): number {
    let n = 0;
    for (const r of [...this.recs]) {
      if (!r.spawned) continue;
      this.remove(r);
      n++;
    }
    return n;
  }

  // ─────────────────────────────── records ───────────────────────────────

  private newRec(type: ShipTypeId, ax: number, az: number, yaw: number, level: number, kind: ShipRec['kind'], v: number): ShipRec {
    const spec = SHIP_SPECS[type];
    const n = this.nextN++;
    const id = String(n);
    const r: ShipRec = {
      id, n, type, ax, az, yaw, v, vTop: spec.topSpeed / 3.6, level, turn: 0,
      kind, loop: null, s: 0, vCruise: v, slow: 1, slowT: 0, spawned: false, laneId: '', ancId: '',
      rail: null, dist: Infinity, hornCd: 0, bowCd: 0, aground: false, checkT: 0, dead: false,
      helm: '', ramX: NaN, ramZ: NaN, ramT: 0, laneHome: '', hold: null, farT: 0, fxT: 0, gougeT: 0, gx: NaN, gz: NaN, wasWet: 1,
      beachedEv: false, sunkEv: false, sunkT: 0, bubT: 0, lineage: 1, fires: [],
      dyn: null, wheel: null, driver: '', input: null, impF: 0, impDx: 0, impDy: 0, impDz: 0, impOther: -1, impCd: 0, aiGiveT: 0, aiHitT: 0,
      sink: null, root: '',
      info: { id, type, name: spec.name, ax, az, heading: 0, speedKn: 0, state: 'far', spawned: false, visual: null, body: null },
    };
    r.info.spawned = false;
    leakWatch.track(r, 'ships.rec'); // Z08: released in remove()
    this.recs.push(r);
    this.byId.set(id, r);
    return r;
  }

  private remove(r: ShipRec): void {
    if (r.dead) return;
    // SH03: a traffic ship that sank / broke is replaced on its lane after laneRefillS (out of view)
    if (!r.spawned && !r.root && r.laneHome && (r.kind === 'wreck' || r.sunkEv)) this.laneRefill.push({ lane: r.laneHome, at: this.clock + SHIPS_CFG.laneRefillS });
    if (r.ancId.startsWith('mega.') && this.homeRecs.get(r.type) === r) {
      this.homeRecs.delete(r.type);
      this.homeGoneAt.set(r.type, this.clock);
    }
    r.hold?.end();
    this.stopFires(r);
    this.demote(r);
    r.dead = true;
    leakWatch.released(r);
    const i = this.recs.indexOf(r);
    if (i >= 0) this.recs.splice(i, 1);
    this.byId.delete(r.id);
    if (this.look && this.look.rec === r && this.ctx.cameraRig.override === this.look) this.ctx.cameraRig.setOverride?.(null);
  }

  /** Make a record a real rail ship (visual + body). */
  private promote(r: ShipRec): boolean {
    if (r.rail || r.dead || !this.factory) return !!r.rail;
    if (!this.factory.has(r.type)) return false;
    const vis = this.takeVisual(r.type, r.n);
    r.info.spawned = r.spawned;
    const rail = new ShipRail(this.ctx, vis, this.factory.template(r.type), r);
    this.ctx.engine.scene.add(vis.root);
    r.rail = rail;
    return true;
  }

  private demote(r: ShipRec): void {
    const rail = r.rail;
    if (!rail) return;
    r.rail = null;
    rail.dispose();
    this.giveVisual(rail.visual);
  }

  private visualOpts(type: ShipTypeId, seed: number): { lod0: number; lod1: number; tiers: number; seed: number } {
    const L = SHIP_SPECS[type].L;
    const C = SHIPS_CFG;
    const phone = this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
    const near = this.nearDist(type);
    let lod0 = C.lod0Base + C.lod0PerL * L;
    let lod1 = Math.min(C.lod1Base + C.lod1PerL * L, near * 0.82);
    if (phone) {
      lod0 *= 0.55;
      lod1 *= 0.7;
    }
    return { lod0, lod1: Math.max(lod0 + 50, lod1), tiers: phone ? C.containerTiersLow : 6, seed };
  }

  private takeVisual(type: ShipTypeId, seed: number): ShipVisualImpl {
    const list = this.pool.get(type);
    const v = list?.pop();
    if (v) {
      v.repair();
      v.setLights('auto');
      v.setSurface('visor', 0);
      v.setSurface('ramp', 0);
      return v;
    }
    return this.factory!.create(type, this.visualOpts(type, seed));
  }

  private giveVisual(v: ShipVisualImpl): void {
    v.root.removeFromParent();
    const list = this.pool.get(v.type) ?? [];
    if (list.length >= 2) {
      v.dispose();
      return;
    }
    list.push(v);
    this.pool.set(v.type, list);
  }

  nearDist(type: ShipTypeId): number {
    const L = SHIP_SPECS[type].L;
    const C = SHIPS_CFG;
    return this.ctx.quality.isMobile ? C.nearBasePhone + C.nearPerLPhone * L : C.nearBase + C.nearPerL * L;
  }

  /** LOCAL root position of a record (rail pose when near). */
  localPos(r: ShipRec, out: THREE.Vector3): THREE.Vector3 {
    if (r.rail) return out.copy(r.rail.visual.root.position);
    const off = this.ctx.origin.offset;
    const tpl = this.factory?.has(r.type) ? this.factory.template(r.type) : null;
    return out.set(r.ax - off.x, r.level - (tpl?.waterlineY ?? 0), r.az - off.z);
  }

  // ─────────────────────────────── water rule ───────────────────────────────

  private waterAt(x: number, z: number): WaterInfo {
    const t = this.ctx.terrain;
    if (t?.waterInfo) return t.waterInfo(x, z, WI);
    const off = this.ctx.origin.offset;
    return waterInfoAbs(x + off.x, z + off.z, WI);
  }

  /** Still-water level if the whole hull (centre, bow, stern, both sides) has T + keelClear under it (LOCAL), else NaN. */
  waterOk(type: ShipTypeId, x: number, z: number, yaw: number): number {
    const spec = SHIP_SPECS[type];
    const need = spec.T + SHIPS_CFG.keelClear;
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const a = spec.L * 0.45;
    const b = spec.B * 0.45;
    let level = NaN;
    for (let i = 0; i < 5; i++) {
      const px = i === 1 ? x + fx * a : i === 2 ? x - fx * a : i === 3 ? x + fz * b : i === 4 ? x - fz * b : x;
      const pz = i === 1 ? z + fz * a : i === 2 ? z - fz * a : i === 3 ? z - fx * b : i === 4 ? z + fx * b : z;
      const I = this.waterAt(px, pz);
      if (I.kind === 'none' || !(I.depth >= need)) return NaN;
      if (level !== level) level = I.level;
      else if (Math.abs(I.level - level) > 0.5) return NaN;
    }
    return level;
  }

  /** Spiral search on a grid (LOCAL) for a spot where the ship floats. */
  findWater(type: ShipTypeId, x: number, z: number, yaw: number, step: number, reach: number): { x: number; z: number; level: number } | null {
    let lvl = this.waterOk(type, x, z, yaw);
    if (lvl === lvl) return { x, z, level: lvl };
    for (let r = step; r <= reach; r += step) {
      const n = Math.max(6, Math.ceil((2 * Math.PI * r) / step));
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + r * 0.013;
        const px = x + Math.cos(a) * r;
        const pz = z + Math.sin(a) * r;
        lvl = this.waterOk(type, px, pz, yaw);
        if (lvl === lvl) return { x: px, z: pz, level: lvl };
      }
    }
    return null;
  }

  /**
   * `ship lineup`: every type abeam, `gap` m apart, anchored, bows toward the camera, `dist` m in front of it
   * (the row slides along a spiral until all nine float). Returns the spawned infos.
   */
  lineup(dist = 750, gap = 150): ShipInfo[] {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_v);
    _v.y = 0;
    if (_v.lengthSq() < 1e-6) _v.set(0, 0, 1);
    _v.normalize();
    const right = _w.set(-_v.z, 0, _v.x);
    const yaw = Math.atan2(-_v.x, -_v.z);
    const types = SHIP_TYPES.filter((t) => !isMega(t) && !isMoored(t)); // SH04: mega ships are places, not a lineup (T7-N08: nor FPSOs)
    const cx0 = cam.position.x + _v.x * dist;
    const cz0 = cam.position.z + _v.z * dist;
    const rx = right.x;
    const rz = right.z;
    const fits = (cx: number, cz: number): number[] | null => {
      const lv: number[] = [];
      for (let i = 0; i < types.length; i++) {
        const o = (i - (types.length - 1) / 2) * gap;
        const l = this.waterOk(types[i], cx + rx * o, cz + rz * o, yaw);
        if (l !== l) return null;
        lv.push(l);
      }
      return lv;
    };
    let at: [number, number] | null = null;
    if (fits(cx0, cz0)) at = [cx0, cz0];
    for (let r = 200; !at && r <= 2400; r += 200) {
      const n = Math.max(6, Math.ceil((2 * Math.PI * r) / 200));
      for (let i = 0; i < n && !at; i++) {
        const a = (i / n) * Math.PI * 2;
        const px = cx0 + Math.cos(a) * r;
        const pz = cz0 + Math.sin(a) * r;
        if (fits(px, pz)) at = [px, pz];
      }
    }
    const out: ShipInfo[] = [];
    for (let i = 0; i < types.length; i++) {
      const o = (i - (types.length - 1) / 2) * gap;
      const [cx, cz] = at ?? [cx0, cz0];
      _c.set(cx + rx * o, 0, cz + rz * o);
      const s = this.spawn(types[i], { position: _c, yaw, speedKn: 0, exact: !!at });
      if (s) out.push({ ...s });
    }
    return out;
  }

  // ─────────────────────────────── traffic ───────────────────────────────

  private syncLanes(): void {
    const density = SHIPS_CFG.traffic;
    if (density !== this.laneDensity) {
      // rebuild every lane / anchorage record at the new density
      for (const list of this.laneRecs.values()) for (const r of list) if (!this.pinned(r) && !r.helm) this.remove(r);
      this.laneRecs.clear();
      for (const r of this.ancRecs.values()) if (!this.pinned(r) && !r.helm) this.remove(r);
      this.ancRecs.clear();
      if (this.yachtRec && !this.pinned(this.yachtRec) && !this.yachtRec.helm) this.remove(this.yachtRec);
      this.yachtRec = null;
      this.laneDensity = density;
    }
    if (density === 0) return;
    setLaneSpeeds(SHIPS_CFG.laneSpeedMin, SHIPS_CFG.laneSpeedMax);
    // gone lanes
    for (const [id, list] of this.laneRecs) {
      if (this.lanes.lanes.has(id)) continue;
      for (const r of list) if (!this.pinned(r) && !r.helm) this.remove(r);
      this.laneRecs.delete(id);
    }
    for (const [id, r] of this.ancRecs) {
      if (this.lanes.anchorages.has(id)) continue;
      if (!this.pinned(r) && !r.helm) this.remove(r);
      this.ancRecs.delete(id);
    }
    // new lanes: ships where they would be after `clock` seconds
    for (const [id, lane] of this.lanes.lanes) {
      if (this.laneRecs.has(id)) continue;
      const plan = planLane(lane, density);
      const list: ShipRec[] = [];
      if (plan) {
        for (const ph of plan.phases) {
          const s = ph + plan.speed * this.clock;
          loopPos(plan.loop, s, PP);
          const r = this.newRec(plan.type, PP.x, PP.z, PP.yaw, CONFIG.world.waterLevel, 'lane', plan.speed);
          r.loop = plan.loop;
          r.s = s;
          r.vCruise = plan.speed;
          r.laneId = id;
          list.push(r);
        }
      }
      this.laneRecs.set(id, list);
    }
    for (const [id, a] of this.lanes.anchorages) {
      if (this.ancRecs.has(id) || !a.carrier) continue;
      const r = this.newRec('carrier', a.ax, a.az, anchorYaw(a), CONFIG.world.waterLevel, 'anchored', 0);
      r.ancId = id;
      this.ancRecs.set(id, r);
    }
    if (!this.yachtRec) {
      const y = superyachtAnchorage();
      if (y) {
        const r = this.newRec('yacht', y.ax, y.az, y.yaw, CONFIG.world.waterLevel, 'anchored', 0);
        r.ancId = 'anchorage.superyacht';
        this.yachtRec = r;
      }
    }
  }

  /** The superyacht's record (anchored off the Lake City marina). */
  get superyacht(): ShipRec | null {
    return this.yachtRec;
  }

  private advance(r: ShipRec, dt: number): void {
    if (this.pinned(r)) return;
    const spec = SHIP_SPECS[r.type];
    if (r.helm) {
      this.steer(r, spec.L, spec.turnDia, dt);
      if (r.hornCd > 0) r.hornCd -= dt;
      if (r.bowCd > 0) r.bowCd -= dt;
      return;
    }
    const target = r.kind === 'anchored' || r.aground ? 0 : r.vCruise * r.slow;
    const acc = Math.min(3, Math.max(0.02, 25 / spec.L)) * dt;
    r.v += Math.max(-acc, Math.min(acc, target - r.v));
    if (r.kind === 'lane' && r.loop) {
      r.s += r.v * dt;
      loopPos(r.loop, r.s, PP);
      r.turn = dt > 0 ? wrapAngle(PP.yaw - r.yaw) / dt : 0;
      r.ax = PP.x;
      r.az = PP.z;
      r.yaw = PP.yaw;
    } else if (r.kind === 'straight') {
      r.ax += Math.sin(r.yaw) * r.v * dt;
      r.az += Math.cos(r.yaw) * r.v * dt;
      r.turn = 0;
    } else r.turn = 0;
    if (r.slowT > 0) {
      r.slowT -= dt;
      if (r.slowT <= 0) r.slow = 1;
    }
    if (r.hornCd > 0) r.hornCd -= dt;
    if (r.bowCd > 0) r.bowCd -= dt;
  }

  fixedUpdate(dt: number): void {
    this.clock += dt;
    for (let i = 0; i < this.recs.length; i++) this.advance(this.recs[i], dt);
    for (let i = 0; i < this.recs.length; i++) {
      const r = this.recs[i];
      // SH02: the helm (player keys / autopilot) → the hull's commands, before its forces are summed
      if (r.dyn && r.wheel && r.rail?.float?.drive === r.dyn) r.wheel.step(r.dyn, r.driver && r.input ? r.input : IDLE, r.yaw, dt);
      r.rail?.step(dt);
    }
    this.sink.fixedUpdate(dt);
  }

  /** After the physics step: held / free bodies → interpolation poses + records. */
  postStep(dt: number): void {
    for (let i = 0; i < this.recs.length; i++) this.recs[i].rail?.capture(dt);
    this.sink.postStep();
  }

  /** Helm override (record level, near or far): ram at OVERDRIVE, or rejoin the lane loop. */
  private steer(r: ShipRec, L: number, turnDia: number, dt: number): void {
    const C = SHIPS_CFG;
    let tx = r.ramX;
    let tz = r.ramZ;
    let vT = r.vTop * C.ramSpeed;
    if (r.helm === 'rejoin' && r.loop) {
      loopPos(r.loop, r.s + Math.max(L, r.v * 20), PP);
      tx = PP.x;
      tz = PP.z;
      vT = r.vCruise;
    }
    const acc = Math.min(3, Math.max(0.05, 25 / L)) * (r.helm === 'ram' ? C.ramThrust : 1) * dt;
    r.v += Math.max(-acc, Math.min(acc, vT - r.v));
    const dx = tx - r.ax;
    const dz = tz - r.az;
    const d2 = dx * dx + dz * dz;
    let dy = 0;
    if (d2 > L * L * 0.36) {
      const err = wrapAngle(Math.atan2(dx, dz) - r.yaw);
      const rate = Math.max(0.03, r.v / Math.max(5, turnDia / 2));
      dy = Math.max(-rate * dt, Math.min(rate * dt, err));
    }
    r.yaw = wrapAngle(r.yaw + dy);
    r.turn = dt > 0 ? dy / dt : 0;
    r.ax += Math.sin(r.yaw) * r.v * dt;
    r.az += Math.cos(r.yaw) * r.v * dt;
    r.ramT += dt;
  }

  /** The loop parameter of the loop point nearest the ship (25 m steps; one-off / 4 Hz while rejoining). */
  private nearestOnLoop(r: ShipRec): number {
    const L = r.loop;
    if (!L) return 0;
    let bs = 0;
    let bd = Infinity;
    for (let s = 0; s < L.P; s += 25) {
      loopPos(L, s, PP);
      const d = (PP.x - r.ax) * (PP.x - r.ax) + (PP.z - r.az) * (PP.z - r.az);
      if (d < bd) {
        bd = d;
        bs = s;
      }
    }
    return bs;
  }

  /** 4 Hz: lanes around the camera, distances, near / far tiers, the crossing rule, aground checks. */
  private manage(): void {
    const { ctx } = this;
    const cam = ctx.engine.camera.position;
    const off = ctx.origin.offset;
    const cax = cam.x + off.x;
    const caz = cam.z + off.z;
    const phone = ctx.quality.isMobile;
    if (SHIPS_CFG.traffic > 0) {
      this.lanes.want(cax, caz, phone ? SHIPS_CFG.radiusPhone : SHIPS_CFG.radius);
      if (this.lanes.busy && !this.gatherJob) {
        this.gatherJob = true;
        ctx.tasks.enqueue('ships', () => {
          let done = true;
          try {
            done = this.lanes.step();
          } catch (err) {
            console.warn('[ships] lane sweep failed', err);
            this.lanes.busy = false;
          }
          if (done) this.gatherJob = false;
          return done;
        });
      }
    }
    this.manageHomes(cax, caz);
    if (this.lanes.version !== this.laneVersion || SHIPS_CFG.traffic !== this.laneDensity) {
      this.laneVersion = this.lanes.version;
      this.syncLanes();
    }
    for (const r of this.recs) {
      const dx = r.ax - cax;
      const dz = r.az - caz;
      r.dist = Math.sqrt(dx * dx + dz * dz);
    }
    // near tier: traffic cap by quality, spawned cap
    const q = ctx.quality.level === 'low' || phone ? 0 : ctx.quality.level === 'high' ? 2 : 1;
    const capT = SHIPS_CFG.nearCap[q] ?? 4;
    const capS = phone ? SHIPS_CFG.spawnCapPhone : SHIPS_CFG.spawnCap;
    const order = this.sorted();
    let nT = 0;
    let nS = 0;
    let nM = 0;
    const capM = phone ? 1 : 2; // SH04: mega ships near at once (the others stay impostors)
    for (const r of order) {
      if (this.pinned(r)) continue;
      const lim = this.nearDist(r.type) * (r.rail ? 1.12 : 1);
      const mega = isMega(r.type);
      const hidden = !r.spawned && !mega && SHIPS_CFG.traffic === 0;
      let want = !hidden && r.dist < lim;
      if (want) {
        if (mega) want = nM++ < capM;
        else if (r.spawned) want = nS++ < capS;
        else want = nT++ < capT;
      }
      if (want && !r.rail) this.promote(r);
      else if (!want && r.rail) this.demote(r);
    }
    // spawned ships sailing straight stop before they run aground (one long blast)
    for (const r of this.recs) {
      if (r.kind !== 'straight' || r.aground || r.helm) continue;
      r.checkT -= 0.25;
      if (r.checkT > 0) continue;
      r.checkT = 1;
      const spec = SHIP_SPECS[r.type];
      const ahead = spec.L * 0.5 + Math.max(60, r.v * 25);
      const I = waterInfoAbs(r.ax + Math.sin(r.yaw) * ahead, r.az + Math.cos(r.yaw) * ahead, WI);
      if (I.kind === 'none' || I.depth < spec.T + 1) {
        r.aground = true;
        this.blow(r, true, 1);
      }
    }
    this.manageRams();
    this.manageAI();
    this.manageFree(cax, caz);
    this.refillLanes(cax, caz);
    const reach = (phone ? SHIPS_CFG.radiusPhone : SHIPS_CFG.radius) + 3000;
    for (let i = this.recs.length - 1; i >= 0; i--) {
      const r = this.recs[i];
      if (r.spawned || r.rail || r.helm || r.laneId || r.ancId || r.dead || r.dist < reach) continue;
      this.remove(r);
    }
  }

  /** SH04: mega ships sail their home loops (a sunk one returns after `megaReturnS`, out of view). */
  private manageHomes(cax: number, caz: number): void {
    if (this.homes.busy) {
      if (!this.homeJob) {
        this.homeJob = true;
        this.ctx.tasks.enqueue('ships', () => {
          let done = true;
          try {
            done = this.homes.step();
          } catch (err) {
            console.warn('[ships] mega home search failed', err);
          }
          if (done) this.homeJob = false;
          return done;
        });
      }
      return;
    }
    for (const type of MEGA_TYPES) {
      const cur = this.homeRecs.get(type);
      if (cur && !cur.dead) continue;
      const h = this.homes.get(type);
      if (!h) continue;
      const gone = this.homeGoneAt.get(type);
      if (gone !== undefined && this.clock - gone < SHIPS_CFG.megaReturnS) continue;
      // phase: where it would be after `clock` (a pure function of the seed); a returning ship appears out of view
      let s = h.speed * this.clock + (type === 'megaliner' ? 0 : h.loop.P * 0.37);
      for (let k = 0; k < 12; k++) {
        loopPos(h.loop, s, PP);
        if (gone === undefined || (PP.x - cax) ** 2 + (PP.z - caz) ** 2 > 3000 * 3000) break;
        s += h.loop.P / 12;
      }
      loopPos(h.loop, s, PP);
      const r = this.newRec(type, PP.x, PP.z, PP.yaw, CONFIG.world.waterLevel, 'lane', h.speed);
      r.loop = h.loop;
      r.s = s;
      r.vCruise = h.speed;
      r.ancId = `mega.${type}`;
      this.homeRecs.set(type, r);
    }
  }

  /** SH04: a mega ship's home record (sailing its loop), or null while it is gone / not found yet. */
  homeOf(type: ShipTypeId): ShipRec | null {
    const r = this.homeRecs.get(type);
    return r && !r.dead ? r : null;
  }

  /** SH03: traffic ships that sank come back on their lane after laneRefillS, at a free phase out of view (≥ 2.5 km). */
  private refillLanes(cax: number, caz: number): void {
    const q = this.laneRefill;
    for (let i = q.length - 1; i >= 0; i--) {
      const e = q[i];
      if (e.at > this.clock) continue;
      const lane = this.lanes.lanes.get(e.lane);
      const list = this.laneRecs.get(e.lane);
      if (!lane || !list || SHIPS_CFG.traffic === 0) {
        q.splice(i, 1);
        continue;
      }
      const plan = planLane(lane, SHIPS_CFG.traffic);
      if (!plan || list.length >= plan.phases.length) {
        q.splice(i, 1);
        continue;
      }
      let done = false;
      for (const ph of plan.phases) {
        const s = ph + plan.speed * this.clock;
        loopPos(plan.loop, s, PP);
        const busy = list.some((o) => (o.ax - PP.x) ** 2 + (o.az - PP.z) ** 2 < 400 * 400);
        if (busy || (PP.x - cax) ** 2 + (PP.z - caz) ** 2 < 2500 * 2500) continue;
        const r = this.newRec(plan.type, PP.x, PP.z, PP.yaw, CONFIG.world.waterLevel, 'lane', plan.speed);
        r.loop = plan.loop;
        r.s = s;
        r.vCruise = plan.speed;
        r.laneId = e.lane;
        list.push(r);
        done = true;
        break;
      }
      if (done) q.splice(i, 1);
      else e.at = this.clock + 10;
    }
  }

  /** 4 Hz: ramming ships reach the coast → a near one drives up the beach for real (free body + thrust). */
  private manageRams(): void {
    for (const r of this.recs) {
      if (r.helm === 'rejoin' && r.loop && !r.dead) {
        r.s = this.nearestOnLoop(r);
        loopPos(r.loop, r.s, PP);
        const L = SHIP_SPECS[r.type].L;
        const ex = PP.x - r.ax;
        const ez = PP.z - r.az;
        if (ex * ex + ez * ez < Math.max(900, L * L * 0.06) && Math.abs(wrapAngle(PP.yaw - r.yaw)) < 0.3) {
          // back on the lane: the loop drives it again
          r.helm = '';
          r.kind = 'lane';
          r.v = Math.min(r.v, r.vCruise);
          const list = r.laneHome ? this.laneRecs.get(r.laneHome) : null;
          if (list) {
            if (!list.includes(r)) list.push(r);
            r.laneId = r.laneHome;
          } else r.kind = 'straight';
        } else if (r.ramT > 300) {
          r.helm = '';
          r.kind = 'straight';
        }
        continue;
      }
      if (r.helm !== 'ram' || r.dead) continue;
      const spec = SHIP_SPECS[r.type];
      const fx = Math.sin(r.yaw);
      const fz = Math.cos(r.yaw);
      const ahead = spec.L * 0.5 + Math.max(4, r.v * 0.6);
      const I = waterInfoAbs(r.ax + fx * ahead, r.az + fz * ahead, WI);
      const shoal = I.kind === 'none' || I.depth < spec.T * 0.9 + 0.5;
      const dx = r.ramX - r.ax;
      const dz = r.ramZ - r.az;
      const past = dx * fx + dz * fz < -spec.L * 0.5;
      // only once it has turned for its target (a coast beside / behind it while it comes about doesn't count)
      const facing = dx * fx + dz * fz > 0.7 * Math.sqrt(dx * dx + dz * dz) || r.ramT > 40;
      if (shoal && facing && r.ramT > 1.5) {
        r.helm = '';
        r.kind = 'wreck';
        const rail = r.rail;
        if (rail && rail.mode === 'rail') {
          // the real thing: momentum + OVERDRIVE thrust into the sand (ShipFloat ground contact does the rest)
          rail.toFree({ x: fx * r.v, y: 0, z: fz * r.v }, ZV);
          if (rail.float) {
            rail.float.thrust = SHIPS_CFG.ramThrust;
            rail.float.pushT = SHIPS_CFG.ramPushS;
          }
        } else {
          // far away (data): it stops hard on the shoal
          r.kind = 'straight';
          r.v = 0;
          r.aground = true;
        }
        this.blow(r, true, 1);
      } else if (past && r.ramT > 5) {
        // a point at sea: it sails on straight (a coast ahead stops it with one long blast)
        r.helm = '';
        r.kind = 'straight';
        r.vCruise = Math.max(r.vCruise, r.vTop * 0.6);
      } else if (r.ramT > 600) {
        r.helm = '';
        r.kind = 'straight';
      }
    }
  }

  /** 4 Hz: free ships settle back onto the rails, sink, get cleaned up far away; free-body budget. */
  private manageFree(cax: number, caz: number): void {
    const C = SHIPS_CFG;
    let nFree = 0;
    let worst: ShipRec | null = null;
    let wd = -1;
    let nCaps = 0;
    for (let i = this.recs.length - 1; i >= 0; i--) {
      const r = this.recs[i];
      const rail = r.rail;
      if (r.dead || !rail) continue;
      if (rail.piece) nCaps++;
      if (rail.mode !== 'free') continue;
      const f = rail.float;
      if (!f) continue;
      // pushing up the beach: thrust off after ramPushS of grounding (or when it stops)
      if (f.thrust > 0 && (f.grounded > 0 || f.speed < 0.5)) {
        f.pushT -= 0.25;
        if (f.pushT <= 0 || f.speed < 0.6) f.thrust = 0;
      }
      // sunk: the whole hull under → gone once deep (the event fires at the surface)
      if (f.under > 1.5) {
        if (!r.sunkEv) {
          r.sunkEv = true;
          this.stopFires(r);
          _p.set(f.pos.x, f.surface === f.surface ? f.surface : f.pos.y, f.pos.z);
          this.ctx.events.emit('ships.sunk', { id: r.id, type: r.type, position: _p });
          this.ctx.fx.bubbles?.(_p, Math.max(4, SHIP_SPECS[r.type].B * 0.6));
          this.ctx.fx.steam?.(_p, Math.max(3, SHIP_SPECS[r.type].B * 0.3));
          // SH03: shipSink, the roar, a whirlpool for big hulls, the boilers a few seconds later
          this.sink.onSunk(r, f);
        }
        r.sunkT += 0.25;
        // SH03: wrecks don't pile up: gone once its top is sunkDepth under (or on the seabed for sunkMaxS)
        if (f.under > C.sunkDepth || r.sunkT > C.sunkMaxS) {
          this.remove(r);
          continue;
        }
      }
      // SH02: a driven hull never goes back on the rails and never counts against the free budget
      if (r.driver) continue;
      // afloat, upright, slow, dry: it sails on (traffic on, spawned at its speed, anchored stays)
      if (!r.hold && r.kind !== 'wreck' && f.settleT > C.settleS) {
        rail.toRail();
        this.dropDrive(r);
        if (r.kind === 'lane') r.kind = 'straight';
        r.v = 0;
        r.aground = false;
        r.checkT = 0;
        continue;
      }
      if (r.hold) continue;
      nFree++;
      const dx = r.ax - cax;
      const dz = r.az - caz;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > this.nearDist(r.type) + C.wreckFar) {
        r.farT += 0.25;
        if (r.farT > C.wreckFarS) {
          if (!this.buryBeached(r)) this.remove(r);
          nFree--;
          continue;
        }
      } else r.farT = 0;
      if (d > wd) {
        wd = d;
        worst = r;
      }
    }
    this.caps = nCaps;
    const cap = this.ctx.quality.isMobile ? C.maxFreePhone : C.maxFree;
    if (nFree > cap && worst && !this.buryBeached(worst)) this.remove(worst);
  }

  /**
   * Z05: a free hull resting on land (a beached hulk, a split piece on the shore) becomes graveyard rubble
   * (instanced static, 1 draw, stays for the session, a 30 m+ blast lifts it again) instead of vanishing.
   * At sea the sinking removal stays. The graveyard keeps this visual's geometries + material: never pooled again.
   */
  private buryBeached(r: ShipRec): boolean {
    const rail = r.rail;
    const f = rail?.float;
    const pb = this.ctx.physicsBudget;
    if (!rail || !f || !pb || r.driver || r.hold || r === this.player.rec) return false;
    if (f.grounded < 0.15 || f.speed > 1.5 || f.under > -0.5) return false;
    const vis = rail.visual;
    vis.setLights('off');
    vis.setLod(1);
    let n = 0;
    try {
      n = pb.bury(vis.root, { owner: 'ships' });
    } catch (err) {
      console.warn('[ships] bury failed', err);
    }
    if (!n) return false;
    r.rail = null;
    rail.dispose();
    vis.root.removeFromParent();
    leakWatch.released(vis); // Z08: the graveyard keeps its geometry, never this visual
    this.remove(r);
    return true;
  }

  private sortBuf: ShipRec[] = [];
  private sorted(): ShipRec[] {
    const b = this.sortBuf;
    b.length = 0;
    for (const r of this.recs) b.push(r);
    b.sort((a, c) => a.dist - c.dist);
    return b;
  }

  /** 1 Hz: crossing lanes. The later ship (reaching the crossing point last) slows to 30 % and blows one long blast. */
  private crossing(): void {
    const R = this.recs;
    for (let i = 0; i < R.length; i++) {
      const a = R[i];
      if (a.dist > 8000 || a.v < 0.5 || a.kind === 'anchored' || a.helm || this.pinned(a)) continue;
      for (let j = i + 1; j < R.length; j++) {
        const b = R[j];
        if (b.dist > 8000 || b.v < 0.5 || b.kind === 'anchored' || b.helm || this.pinned(b) || (a.laneId && a.laneId === b.laneId)) continue;
        const avx = Math.sin(a.yaw) * a.v;
        const avz = Math.cos(a.yaw) * a.v;
        const bvx = Math.sin(b.yaw) * b.v;
        const bvz = Math.cos(b.yaw) * b.v;
        const dx = b.ax - a.ax;
        const dz = b.az - a.az;
        const wx = bvx - avx;
        const wz = bvz - avz;
        const w2 = wx * wx + wz * wz;
        if (w2 < 1e-4) continue;
        const tca = -(dx * wx + dz * wz) / w2;
        if (tca < 0 || tca > 120) continue;
        const mx = dx + wx * tca;
        const mz = dz + wz * tca;
        const clear = (SHIP_SPECS[a.type].L + SHIP_SPECS[b.type].L) / 2 + 80;
        if (mx * mx + mz * mz > clear * clear) continue;
        // who reaches the crossing point of the two courses later gives way (overtaking: the one behind)
        const dax = Math.sin(a.yaw);
        const daz = Math.cos(a.yaw);
        const dbx = Math.sin(b.yaw);
        const dbz = Math.cos(b.yaw);
        const cr = dax * dbz - daz * dbx;
        let late: ShipRec;
        if (Math.abs(cr) < 0.05) late = dx * dax + dz * daz > 0 ? a : b;
        else {
          const ta = (dx * dbz - dz * dbx) / cr / Math.max(0.1, a.v);
          const tb = (dx * daz - dz * dax) / cr / Math.max(0.1, b.v);
          late = ta > tb ? a : b;
        }
        const fresh = late.slow > 0.99;
        const slowT = Math.min(60, tca + 15);
        // lane-mates slow with it (they share one loop at fixed spacing)
        const mates = late.laneId ? this.laneRecs.get(late.laneId) : null;
        for (const m of mates ?? [late]) {
          m.slow = SHIPS_CFG.crossSlow;
          m.slowT = slowT;
        }
        if (fresh && late.hornCd <= 0) {
          late.hornCd = 30;
          this.blow(late, true, 1);
        }
      }
    }
  }

  /** 4 Hz: a big ship gives two long blasts when you cross its bow under 300 m. */
  private bowCrossing(): void {
    const pose = playerPose(this.ctx);
    const p = pose.position;
    const v = pose.velocity;
    for (const r of this.recs) {
      if (!r.rail || r.rail.mode !== 'rail' || r.bowCd > 0 || r.v < 1) continue;
      const spec = SHIP_SPECS[r.type];
      if (spec.L < 150) continue;
      const fx = Math.sin(r.yaw);
      const fz = Math.cos(r.yaw);
      const rp = r.rail.visual.root.position;
      const dx = p.x - rp.x;
      const dz = p.z - rp.z;
      const ahead = dx * fx + dz * fz - spec.L / 2;
      const side = dx * fz - dz * fx;
      if (ahead < 0 || ahead > 300 || Math.abs(side) > spec.deckB / 2 + 60 || p.y > spec.airDraft + 120) continue;
      const lat = Math.abs(v.x * fz - v.z * fx);
      if (lat < 3) continue;
      r.bowCd = 25;
      this.blow(r, true, 2);
    }
  }

  /** Horn: the event + the synth at the funnel / mast. */
  blow(r: ShipRec, long: boolean, count = 1): void {
    this.localPos(r, _c);
    _c.y += SHIP_SPECS[r.type].airDraft * 0.7;
    this.ctx.events.emit('ships.horn', { id: r.id, position: _c, long, count }); // T8 hook (F11): count = blasts (echoes)
    this.horns.blow(r.type, _c, long, count);
    this.mega.onHorn(r, long);
  }

  update(dt: number, alpha: number): void {
    const { ctx } = this;
    ctx.perf.begin(this.perfFrame);
    this.hits.update(dt);
    this.manageT -= dt;
    if (this.manageT <= 0) {
      this.manageT = 0.25;
      ctx.perf.begin(this.perfManage);
      this.manage();
      this.bowT -= 0.25;
      if (this.bowT <= 0) {
        this.bowT = 0.25;
        this.bowCrossing();
      }
      this.crossT -= 0.25;
      if (this.crossT <= 0) {
        this.crossT = 1;
        this.crossing();
      }
      ctx.perf.end(this.perfManage);
    }
    const cam = ctx.engine.camera.position;
    // near ships: interpolated pose, LOD, rooster tails
    this.sprayT -= dt;
    const spray = this.sprayT <= 0;
    if (spray) this.sprayT = 1 / 30;
    let yacht: ShipRec | null = null;
    let yd = Infinity;
    this.gulls?.begin();
    for (const r of this.recs) {
      const rail = r.rail;
      if (!rail) continue;
      rail.render(alpha);
      const root = rail.visual.root;
      const d = root.position.distanceTo(cam);
      rail.visual.update(dt, d);
      const tpl = rail.tpl;
      if (r.type === 'trawler' && tpl.gull && d < 1500) this.gulls?.flock(rail.toWorld(tpl.gull, _w));
      if (r.type === 'yacht' && rail.visual.lod === 0 && d < yd) {
        yd = d;
        yacht = r;
      }
      if (rail.mode === 'free') this.freeFx(r, dt, d);
      if (spray && rail.mode === 'rail' && (r.type === 'speedboat' || r.type === 'jetski') && r.v > 9 && d < 900) {
        rail.toWorld(_v.set(0, tpl.waterlineY + 0.2, tpl.sternZ), _w);
        ctx.fx.spraySheet?.(_w, rail.vel, Math.min(1, (r.v - 8) / 20));
      }
    }
    this.gulls?.end(dt);
    this.sink.update(dt, alpha);
    this.wakes?.update(dt, this.recs, this.player.rec, SHIPS_CFG.wakes);
    while (this.breakQ.length) {
      const id = this.breakQ.pop()!;
      try {
        this.split(id, 0.45 + Math.random() * 0.1);
      } catch (err) {
        console.warn('[ships] landing break failed', err);
      }
    }
    if (this.caps > 0) {
      // torn decks: the interior lights flicker
      this.capT += dt;
      const t = this.capT;
      capMaterial().emissiveIntensity = 0.1 + 0.07 * (Math.sin(t * 11.3) * Math.sin(t * 3.7 + 1.3) + (Math.sin(t * 29) > 0.93 ? -1 : 0));
    }
    this.party?.update(dt, yacht?.rail?.visual.root ?? null, yacht?.rail?.tpl.party ?? []);
    this.mega.update(dt);
    this.fillFar(dt);
    this.impacts(dt);
    this.player.frame(dt);
    ctx.perf.end(this.perfFrame);
  }

  /** Far impostors + every wake (rebuilt each frame and after an origin shift). */
  private fillFar(_dt: number): void {
    const far = this.far;
    const fac = this.factory;
    if (!far || !fac) return;
    const off = this.ctx.origin.offset;
    const C = SHIPS_CFG;
    const maxT = this.ctx.quality.isMobile ? C.maxShipsPhone : C.maxShips;
    far.begin();
    let nT = 0;
    const order = this.sortBuf.length === this.recs.length ? this.sortBuf : this.sorted();
    for (const r of order) {
      if (r.dead) continue;
      if (!r.spawned && (C.traffic === 0 || nT++ >= maxT * (C.traffic >= 2 ? 2 : 1))) continue;
      if (!fac.has(r.type)) continue;
      const tpl = fac.template(r.type);
      const spec = tpl.spec;
      const fx = Math.sin(r.yaw);
      const fz = Math.cos(r.yaw);
      if (r.rail) {
        const rl = r.rail;
        const fl = rl.float;
        const wakeOk = rl.mode === 'rail' || (rl.mode === 'free' && !!fl && fl.submerged > 0.4 && fl.grounded < 0.1 && Math.abs(fl.roll) < 0.4 && fl.under < -1);
        if (C.wakes && wakeOk && !this.wakes?.has(r.id)) {
          const p = rl.visual.root.position;
          far.wakeAt(p.x + fx * tpl.sternZ, r.level + 0.3, p.z + fz * tpl.sternZ, r.yaw, spec.L, spec.B, r.v, r.n * 0.37);
        }
        continue;
      }
      if (r.dist > (r.type === 'driftcity' ? C.farDrawCity : C.farDraw)) continue; // SH04: the floating city shows from 22 km
      const x = r.ax - off.x;
      const z = r.az - off.z;
      if (!far.card(r.id, r.type, r.ax, r.level - tpl.waterlineY, r.az, r.yaw, r.dist)) far.put(r.type, x, r.level - tpl.waterlineY, z, r.yaw);
      if (C.wakes) far.wakeAt(x + fx * tpl.sternZ, r.level + 0.3, z + fz * tpl.sternZ, r.yaw, spec.L, spec.B, r.v, r.n * 0.37);
    }
    far.end();
  }

  // ─────────────────────────────── grab / damage / split / ram (T8 hero hooks · SH02 / SH03 thin) ───────────────────────────────

  /** Out of its lane list (lane sync never removes it); `laneHome` remembers the lane for `ram(id, NaN, NaN)`. */
  private detach(r: ShipRec): void {
    if (r.laneId) {
      const list = this.laneRecs.get(r.laneId);
      if (list) {
        const i = list.indexOf(r);
        if (i >= 0) list.splice(i, 1);
      }
      r.laneHome = r.laneId;
      r.laneId = '';
    }
    if (r.kind === 'lane') r.kind = 'straight';
  }

  /** Make a ship real now (template + rail; a far ship materialises). false = no such ship / no model. */
  materialise(id: string): boolean {
    const r = this.rec(id);
    return !!r && !!this.real(r);
  }

  /** SH03: the real rail of a record (a far ship materialises), null = no model yet. */
  realRail(r: ShipRec): ShipRail | null {
    return this.real(r);
  }

  /** SH05: a wave front (E04 tsunami / F04 sea impact) picks up the near ships (vs/ShipHits). */
  applyWave(dir: { x: number; z: number }, height: number, speed: number, origin: { x: number; z: number }): number {
    return this.hits.applyWave(dir, height, speed, origin);
  }

  /** SH03: crippled: off the rails as a free drifting body (engines stopped), flooding from now on. */
  cripple(r: ShipRec): void {
    const rail = this.real(r);
    if (!rail) return;
    if (!rail.float) rail.float = new ShipFloat(this.ctx, rail.tpl, rail.piece);
    if (rail.mode === 'rail') {
      this.detach(r);
      r.helm = '';
      rail.toFree(rail.vel, ZV);
      r.wasWet = -1;
    }
  }

  /** SH03: nearest part (template index) of a rail's body to a root-space point. */
  partAt(rail: ShipRail, p: THREE.Vector3): number {
    return this.partNear(rail, p);
  }

  /** Make sure a record is a real ship (template + rail): far ships materialise. */
  private real(r: ShipRec): ShipRail | null {
    if (r.rail) return r.rail;
    if (!this.factory) return null;
    if (!this.factory.has(r.type)) {
      try {
        this.factory.template(r.type);
      } catch {
        return null;
      }
    }
    this.promote(r);
    return r.rail;
  }

  grab(id: string): ShipHold | null {
    const r = this.rec(id);
    if (!r) return null;
    const rail = this.real(r);
    if (!rail || !rail.body) return null;
    r.hold?.end();
    this.detach(r);
    r.helm = '';
    rail.toHeld();
    const h = new Hold(this, r, rail);
    r.hold = h;
    r.farT = 0;
    this.counts.grabs++;
    return h;
  }

  /** Hold.release → a free ship again (same body): gravity, buoyancy, ground, flooding. */
  released(r: ShipRec, body: import('@dimforge/rapier3d-compat').RigidBody, lv: ShipVec, av: ShipVec): void {
    const rail = r.rail;
    if (r.dead || !rail || rail.body !== body) return;
    rail.toFree(lv, av);
    r.wasWet = -1;
    r.beachedEv = false;
    r.farT = 0;
    this.counts.releases++;
    this.ctx.events.emit('ships.released', { id: r.id, type: r.type });
  }

  /** Nearest part (template index) of a rail's body to a root-space point. */
  private partNear(rail: ShipRail, p: THREE.Vector3): number {
    let best = -1;
    let bd = Infinity;
    for (const k of rail.partIdx) {
      const P = rail.tpl.parts[k];
      if (!P) continue;
      const c = P.boxCenter;
      const h = P.halfExtents;
      const dx = Math.max(0, Math.abs(p.x - c.x) - h.x);
      const dy = Math.max(0, Math.abs(p.y - c.y) - h.y);
      const dz = Math.max(0, Math.abs(p.z - c.z) - h.z);
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bd) {
        bd = d;
        best = k;
      }
    }
    return best;
  }

  fireCount(): number {
    let n = 0;
    for (const r of this.recs) n += r.fires.length;
    return n;
  }

  stopFires(r: ShipRec, keep?: (part: number) => boolean): void {
    for (let i = r.fires.length - 1; i >= 0; i--) {
      const f = r.fires[i];
      if (keep && keep(f.part)) continue;
      try {
        f.h.stop();
      } catch {
        /* gone */
      }
      r.fires.splice(i, 1);
    }
  }

  /**
   * SH03: a hole at a LOCAL point (its compartment by section + side, its height sets the head), soot + fire on big
   * hits, sparks + plates; a ship on the rails is crippled (drifts, floods). Used by D01 hits, rams, the hero, commands.
   */
  damage(id: string, o: ShipDamageInfo): void {
    const r = this.rec(id);
    if (!r || !o?.point) return;
    const rail = this.real(r);
    if (!rail) return;
    const tpl = rail.tpl;
    if (!rail.float) rail.float = new ShipFloat(this.ctx, tpl, rail.piece);
    rail.frame(o.point, _x);
    const area = Math.max(0.01, Math.min(60, o.area || 1));
    const zr = Math.max(tpl.sternZ, Math.min(tpl.bowZ, _x.z));
    rail.float.addHoleAt(_x.x, _x.y, zr, area);
    this.counts.holes++;
    const E = o.energy ?? area * 4e6;
    const part = this.partNear(rail, _x);
    const spec = SHIP_SPECS[r.type];
    if (part >= 0) {
      const k = Math.min(1, 0.3 + E / 3e9);
      rail.visual.setCharred(part, k);
      if (E > 2e7) this.sink.ignite(r, part, o.point);
    }
    const fx = this.ctx.fx;
    try {
      fx.sparks(o.point, UP, Math.min(2, 0.6 + area / 20));
      if (area >= 0.5) fx.debrisBurst?.({ position: o.point, velocity: rail.vel, count: Math.min(30, 6 + Math.round(area)), size: Math.max(0.4, Math.min(2, spec.B * 0.03)), kind: 'metal' });
    } catch {
      /* fx gone */
    }
    // on the rails: crippled, engines stop, it drifts (buoyancy + flooding take over)
    this.cripple(r);
  }

  split(id: string, at: number): string[] | null {
    const r = this.rec(id);
    if (!r || r.lineage >= SHIPS_CFG.maxPieces) return null;
    const rail = this.real(r);
    if (!rail || !rail.body) return null;
    const ctx = this.ctx;
    const tpl = rail.tpl;
    const mine = rail.partIdx;
    const isHull = (k: number) => tpl.parts[k].kind === 'hull' || tpl.parts[k].kind === 'cargo';
    const hulls = mine.filter(isHull).sort((a, b) => tpl.parts[a].z0 - tpl.parts[b].z0);
    if (hulls.length < 2) return null;
    const u = Math.max(0, Math.min(1, Number.isFinite(at) ? at : 0.5));
    const zAt = tpl.sternZ + (tpl.bowZ - tpl.sternZ) * u;
    let k = 0;
    let bd = Infinity;
    for (let i = 0; i < hulls.length - 1; i++) {
      const zj = (tpl.parts[hulls[i]].z1 + tpl.parts[hulls[i + 1]].z0) / 2;
      const d = Math.abs(zj - zAt);
      if (d < bd) {
        bd = d;
        k = i;
      }
    }
    const zCut = (tpl.parts[hulls[k]].z1 + tpl.parts[hulls[k + 1]].z0) / 2;
    const stern = new Set(hulls.slice(0, k + 1));
    const partsA: number[] = [];
    const partsB: number[] = [];
    for (const p of mine) ((isHull(p) ? stern.has(p) : tpl.parts[p].boxCenter.z < zCut) ? partsA : partsB).push(p);
    if (!partsA.length || !partsB.length) return null;
    // the whole body's motion (LOCAL): reference point (c.o.m. when dynamic, else the root) + v + ω
    const body = rail.body;
    const dyn = body.isDynamic();
    const t = body.translation(_rv);
    const P0 = new THREE.Vector3(t.x, t.y, t.z);
    const rq = body.rotation({ x: 0, y: 0, z: 0, w: 1 });
    const Q0 = new THREE.Quaternion(rq.x, rq.y, rq.z, rq.w);
    const vRef = new THREE.Vector3();
    const w = new THREE.Vector3();
    const ref = new THREE.Vector3().copy(P0);
    if (dyn) {
      const lv = body.linvel(_rv);
      vRef.set(lv.x, lv.y, lv.z);
      const av = body.angvel(_rv);
      w.set(av.x, av.y, av.z);
      if (rail.float) ref.copy(rail.float.com).applyQuaternion(Q0).add(P0);
    } else {
      vRef.copy(rail.vel);
      // ω from the last two kinematic poses
      _q.copy(rail.prevQ).invert();
      _q2.copy(rail.curQ).multiply(_q);
      if (_q2.w < 0) _q2.set(-_q2.x, -_q2.y, -_q2.z, -_q2.w);
      const dt = ctx.physics.dt || 1 / 60;
      w.set(_q2.x, _q2.y, _q2.z).multiplyScalar(2 / dt);
      if (w.lengthSq() > 4) w.set(0, 0, 0);
    }
    const oldFloat = rail.float;
    const vis = rail.visual;
    const oldPiece = rail.piece;
    r.hold?.end();
    // fires on the parts that leave with the bow piece go out (the break throws its own)
    const bSet = new Set(partsB);
    this.stopFires(r, (p) => !bSet.has(p));
    rail.dispose();
    r.rail = null;
    const zLo = oldPiece ? oldPiece.z0 : -Infinity;
    const zHi = oldPiece ? oldPiece.z1 : Infinity;
    const openOld = oldPiece?.open ?? [];
    const pA: PieceSpec = { parts: partsA, z0: zLo, z1: zCut, open: [...openOld.filter((z) => z < zCut), zCut] };
    const pB: PieceSpec = { parts: partsB, z0: zCut, z1: zHi, open: [...openOld.filter((z) => z > zCut), zCut] };
    // visuals: the stern piece keeps the ship's visual, the bow gets a twin; torn caps close both ends
    const capKey = (z: number) => `cut${Math.round(z * 10)}`;
    for (const p of partsB) vis.setPartHidden(p, true);
    vis.addCap(capKey(zCut), zCut, 1);
    const rb = this.newRec(r.type, r.ax, r.az, r.yaw, r.level, 'wreck', 0);
    rb.spawned = r.spawned;
    rb.info.spawned = r.spawned;
    rb.lineage = ++r.lineage;
    rb.root = r.root || r.id;
    rb.laneHome = r.laneHome || r.laneId;
    const visB = this.takeVisual(r.type, rb.n);
    visB.copyBoxesFrom(vis); // SH03-b: boxes already over the side stay gone on the bow piece
    for (const p of tpl.parts) if (!bSet.has(p.index)) visB.setPartHidden(p.index, true);
    for (const z of pB.open) visB.addCap(capKey(z), z, z <= zCut + 0.01 ? -1 : 1);
    visB.setLod(vis.lod);
    ctx.engine.scene.add(visB.root);
    const start = { position: P0, quaternion: Q0, linvel: ZV, angvel: ZV };
    const railA = new ShipRail(ctx, vis, tpl, r, pA, start);
    const railB = new ShipRail(ctx, visB, tpl, rb, pB, start);
    r.rail = railA;
    rb.rail = railB;
    this.detach(r);
    r.kind = 'wreck';
    r.helm = '';
    r.wasWet = -1;
    rb.wasWet = -1;
    // momentum: each piece moves with the whole (v + ω × r), ± a momentum-neutral separation kick; torn ends sag
    const fA = railA.float!;
    const fB = railB.float!;
    if (oldFloat) {
      fA.inheritFlood(oldFloat);
      fB.inheritFlood(oldFloat);
    }
    const mA = fA.massKg;
    const mB = fB.massKg;
    const fwd = _x.set(0, 0, 1).applyQuaternion(Q0);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(Q0);
    const C = SHIPS_CFG;
    // SH03 acceptance log: linear momentum of the pieces vs the hull before (real masses)
    const pAfter = new THREE.Vector3();
    for (const [rl, f, sgn] of [[railA, fA, -1], [railB, fB, 1]] as const) {
      const b = rl.body;
      if (!b) continue;
      const cw = _p.copy(f.com).applyQuaternion(Q0).add(P0).sub(ref);
      const v = new THREE.Vector3().crossVectors(w, cw).add(vRef);
      v.addScaledVector(fwd, (sgn * C.splitKick * (sgn < 0 ? mB : mA)) / (mA + mB));
      b.setLinvel(v, true);
      pAfter.addScaledVector(v, f.massKg);
      const ang = new THREE.Vector3().copy(w).addScaledVector(right, sgn < 0 ? C.splitSag : -C.splitSag);
      b.setAngvel(ang, true);
    }
    const pBefore = (mA + mB) * vRef.length();
    const trim = oldFloat ? (-oldFloat.pitch * 180) / Math.PI : 0;
    // the break: steel, sparks, a fuel flash, steam, the tearing groan (planeBreak = audio tear + sparks today)
    const sec = this.sectionMid(tpl, zCut);
    const brk = railA.toWorld(_p.set(0, sec, zCut), new THREE.Vector3());
    const spec = SHIP_SPECS[r.type];
    const fx = ctx.fx;
    try {
      fx.debrisBurst?.({ position: brk, velocity: vRef, count: Math.min(60, 20 + Math.round(spec.B)), size: Math.max(0.6, spec.B * 0.05), kind: 'metal' });
      fx.debrisBurst?.({ position: brk, velocity: vRef, count: 24, size: Math.max(0.5, spec.B * 0.04), kind: 'panel' });
      fx.sparks(brk, UP, 2);
      fx.explosionEx?.({ position: brk, velocity: vRef, radius: Math.max(5, spec.B * 0.3 + 3), kind: 'secondary', nearSurface: brk.y - r.level < 12 ? 'water' : null, light: true });
      fx.steam?.(brk, Math.max(3, spec.B * 0.35));
    } catch (err) {
      console.warn('[ships] split fx failed', err);
    }
    // the torn ends burn (SH03 fires spread from there)
    this.sink.ignite(r, this.partNear(railA, _p.set(0, sec, zCut - 2)), railA.toWorld(_p, _w));
    this.sink.ignite(rb, this.partNear(railB, _p.set(0, sec, zCut + 2)), railB.toWorld(_p, _w));
    const pieces = [r.id, rb.id];
    ctx.events.emit('ships.split', { id: r.id, type: r.type, pieces, position: brk });
    // (the old planeBreak stand-in is gone: F11 voices 'shipBreak' now, emitted by the set piece below)
    this.counts.splits++;
    // SH03: the set piece (spray wall, steam, the tearing roar, shipBreak, slow-mo + the break camera near you)
    try {
      this.sink.onSplit(r, rb, zCut, sec, brk, vRef, trim, pBefore, pAfter.length());
    } catch (err) {
      console.warn('[ships] split set piece failed', err);
    }
    return pieces;
  }

  /** Root-space y in the middle of the hull section at z (keel → deck). */
  private sectionMid(tpl: ShipTemplate, z: number): number {
    const h = tpl.hull;
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < h.z.length; i++) {
      const d = Math.abs(h.z[i] - z);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return h.z.length ? (h.keelY[best] + h.deckY[best]) / 2 : 0;
  }

  ram(id: string, ax: number, az: number): boolean {
    const r = this.rec(id);
    if (!r || r.kind === 'wreck' || r.hold || r.driver) return false;
    const rail = r.rail;
    if (!Number.isFinite(ax) || !Number.isFinite(az)) {
      // back to its lane (or straight on)
      if (rail?.float) rail.float.thrust = 0;
      if (r.helm) {
        if (r.loop && r.laneHome) {
          r.s = this.nearestOnLoop(r);
          r.helm = 'rejoin';
          r.ramT = 0;
        } else {
          r.helm = '';
          if (r.kind !== 'anchored') r.kind = 'straight';
        }
      }
      return true;
    }
    if (rail && rail.mode === 'free') {
      const f = rail.float;
      if (!f || f.grounded > 0 || f.holes > 0 || f.submerged < 0.4 || Math.abs(f.roll) > 0.35 || Math.abs(f.pitch) > 0.2) return false;
      rail.toRail();
    }
    this.detach(r);
    if (r.kind === 'anchored') r.kind = 'straight';
    r.helm = 'ram';
    r.ramX = ax;
    r.ramZ = az;
    r.ramT = 0;
    r.aground = false;
    r.slow = 1;
    r.slowT = 0;
    r.beachedEv = false;
    r.vCruise = Math.max(r.vCruise, r.vTop * 0.6);
    this.counts.rams++;
    this.blow(r, true, 2);
    return true;
  }

  /** The nearest dry land from an ABSOLUTE point (rings every 100 m, ≤ 8 km): a point `inland` m past the shoreline. */
  coastFrom(ax: number, az: number, inland = 120): { ax: number; az: number } | null {
    for (let rr = 100; rr <= 8000; rr += 100) {
      const n = Math.max(12, Math.min(72, Math.ceil((2 * Math.PI * rr) / 160)));
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const x = ax + Math.sin(a) * rr;
        const z = az + Math.cos(a) * rr;
        const I = waterInfoAbs(x, z, WI);
        if (I.kind !== 'none') continue;
        return { ax: ax + Math.sin(a) * (rr + inland), az: az + Math.cos(a) * (rr + inland) };
      }
    }
    return null;
  }

  /** `ship drop`: lift a ship `h` m straight up and let go (real gravity → a splash / a crater). */
  dropShip(id: string, h: number, tumble = 0.15): boolean {
    const hold = this.grab(id);
    if (!hold) return false;
    const r = this.rec(id);
    const rail = r?.rail;
    if (!r || !rail?.body) return false;
    const b = rail.body;
    const t = b.translation(_rv);
    b.setTranslation({ x: t.x, y: t.y + h, z: t.z }, true);
    rail.curP.set(t.x, t.y + h, t.z);
    rail.prevP.copy(rail.curP);
    rail.visual.root.position.copy(rail.curP);
    _x.set(1, 0, 0).applyQuaternion(rail.curQ).multiplyScalar(tumble * (Math.random() < 0.5 ? -1 : 1));
    hold.release({ x: 0, y: -1, z: 0 }, { x: _x.x, y: _x.y, z: _x.z });
    return true;
  }

  /** Every frame for a free ship: water entry splash, beaching dust / gouge / trees / D01, sinking bubbles. */
  private freeFx(r: ShipRec, dt: number, camDist: number): void {
    const rail = r.rail;
    const f = rail?.float;
    if (!rail || !f) return;
    const ctx = this.ctx;
    const fx = ctx.fx;
    const spec = SHIP_SPECS[r.type];
    if (r.wasWet < 0) r.wasWet = f.submerged;
    if (r.wasWet < 0.08 && f.submerged >= 0.08 && f.vel.y < -3 && camDist < 8000) {
      // it hits the sea: plumes along the hull, a shake if you're close
      const n = Math.min(5, 1 + Math.round(f.L / 60));
      const z0 = f.z[0];
      const z1 = f.z[f.n - 1];
      for (let i = 0; i < n; i++) {
        const u = n > 1 ? i / (n - 1) : 0.5;
        rail.toWorld(_x.set(0, 0, z0 + (z1 - z0) * u), _p);
        _p.y = f.surface === f.surface ? f.surface : r.level;
        try {
          fx.splash?.({ position: _p, velocity: f.vel, size: Math.max(3, spec.B * 0.55) });
        } catch {
          /* fx gone */
        }
      }
      if (camDist < 800) ctx.cameraRig.shake(Math.min(1, 0.3 + -f.vel.y / 40), 0.8);
      // a hard slam on the water: plates burst (SH03 on contact); a long hull breaks its back
      const vy = -f.vel.y;
      if (vy > 15 && !r.hold) {
        const E = 0.5 * f.massKg * vy * vy;
        rail.toWorld(_x.set(0, f.keelMin, (f.z[0] + f.z[f.n - 1]) / 2), _p);
        f.addHole((f.z[0] + f.z[f.n - 1]) / 2, Math.max(0.5, Math.min(40, E / 4e8)));
        if (vy > 32 && f.L > 60 && r.lineage < 2 && !rail.piece && !this.breakQ.includes(r.id)) this.breakQ.push(r.id);
      }
    }
    r.wasWet = f.submerged;
    // a hard landing on the ground / a building: holed, fireball for the big ones, D01 around, long hulls break
    if (f.impactV > 0) {
      const v = f.impactV;
      f.impactV = 0;
      if (v > 9 && !r.hold) {
        const E = 0.5 * f.massKg * v * v;
        const zc = rail.frame(f.impactP, _x).z;
        f.addHole(zc, Math.max(0.3, Math.min(40, E / 4e6)));
        const rad = Math.min(60, 6 + f.L * 0.12 + v * 0.3);
        try {
          ctx.damage?.apply({ position: f.impactP, radius: rad, impulse: Math.min(80, v * 2), kind: 'impact', source: 'ships.land', velocity: f.vel, falloff: 'smooth' });
          if (v > 18) fx.explosionEx?.({ position: f.impactP, velocity: f.vel, radius: Math.min(40, 4 + f.L * 0.08), kind: 'impact', nearSurface: 'ground', light: v > 25 });
          fx.dust(f.impactP, Math.min(2, v / 12), SAND);
          fx.debrisBurst?.({ position: f.impactP, velocity: f.vel, count: Math.min(40, 8 + Math.round(v)), size: Math.max(0.5, spec.B * 0.04), kind: 'metal' });
        } catch {
          /* fx gone */
        }
        if (camDist < 1500) ctx.cameraRig.shake(Math.min(1, 0.3 + v / 50), 1.0);
        if (v > 25 && f.L > 60 && r.lineage < 2 && !rail.piece && !this.breakQ.includes(r.id)) this.breakQ.push(r.id);
      }
    }
    if (f.grounded > 0 && f.speed > 1.5) {
      r.fxT -= dt;
      if (r.fxT <= 0) {
        r.fxT = 0.1;
        try {
          fx.dust(f.contact, Math.min(1.6, f.speed / 7), SAND);
        } catch {
          /* fx gone */
        }
      }
      r.gougeT -= dt;
      if (r.gougeT <= 0) {
        r.gougeT = 0.25;
        const off = ctx.origin.offset;
        if (r.gx === r.gx) {
          _p.set(r.gx - off.x, f.contact.y, r.gz - off.z);
          fx.gouge?.(_p, f.contact, Math.max(1, spec.B * 0.35));
        }
        r.gx = f.contact.x + off.x;
        r.gz = f.contact.z + off.z;
        // trees in the hull's way, D01 on what's under the bow
        const tpl = rail.tpl;
        const t = ctx.terrain;
        if (t?.hitTrees) {
          rail.toWorld(_x.set(0, (tpl.topY + f.keelMin) / 2, (f.z[0] + f.z[f.n - 1]) / 2), _p);
          _x.set(spec.deckB / 2, (tpl.topY - f.keelMin) / 2, f.L / 2);
          try {
            t.hitTrees(_p, rail.curQ, _x, f.vel);
          } catch {
            /* terrain gone */
          }
        }
        if (f.speed > 3) {
          rail.toWorld(_x.set(0, tpl.waterlineY, f.z[f.n - 1]), _p);
          try {
            ctx.damage?.apply({ position: _p, radius: Math.max(6, spec.B * 0.7), impulse: Math.min(60, f.speed * 4), kind: 'impact', source: 'ships.beach', velocity: f.vel, falloff: 'smooth' });
          } catch {
            /* damage gone */
          }
        }
      }
      if (!r.beachedEv && f.speed > 2.5 && f.grounded > 0.1) {
        r.beachedEv = true;
        ctx.events.emit('ships.beached', { id: r.id, type: r.type, position: f.contact, speed: f.speed });
        if (camDist < 1500) ctx.cameraRig.shake(Math.min(1, 0.25 + f.speed / 30), 1.4);
        this.blow(r, true, 1);
      }
    } else if (f.grounded === 0) r.gx = NaN;
    // flooding: air boils out of the flooded stations
    if (f.floodFrac > 0.08 && f.under < 0 && f.submerged > 0.2 && camDist < 3000) {
      r.bubT -= dt;
      if (r.bubT <= 0) {
        r.bubT = 0.35;
        let best = 0;
        for (let i = 1; i < f.n; i++) if (f.flood[i] * f.imm[i] > f.flood[best] * f.imm[best]) best = i;
        rail.toWorld(_x.set((Math.random() - 0.5) * spec.B * 0.8, 0, f.z[best]), _p);
        _p.y = f.surface === f.surface ? f.surface : r.level;
        try {
          fx.bubbles?.(_p, Math.max(1.5, spec.B * 0.15));
        } catch {
          /* fx gone */
        }
      }
    }
  }

  // ─────────────────────────────── SH02: driving ───────────────────────────────

  /**
   * Put a hull under a helm (the player or the autopilot): off the rails as a free body (it keeps its way: the shaft
   * order matches its speed), ShipDynamics + Helm attached, contact force events on. false = a wreck / piece / no model.
   */
  takeHelm(r: ShipRec, driver: 'player' | 'auto' | 'fleet', v0?: THREE.Vector3): boolean {
    if (r.dead || r.kind === 'wreck') return false;
    const rail = this.real(r);
    if (!rail || !rail.body || rail.piece) return false;
    r.hold?.end();
    this.detach(r);
    r.helm = '';
    const speed = v0 ? Math.sqrt(v0.x * v0.x + v0.z * v0.z) : r.v;
    if (rail.mode !== 'free') rail.toFree(v0 ?? rail.vel, ZV);
    else if (v0) rail.body.setLinvel(v0, true);
    const f = rail.float;
    if (!f) return false;
    f.thrust = 0;
    if (!r.dyn || r.dyn.f !== f) {
      r.dyn = new ShipDynamics(this.ctx, rail.tpl, f);
      r.wheel = new Helm(r.dyn.d.small);
    }
    f.drive = r.dyn;
    const dyn = r.dyn;
    const n0 = Math.max(0, Math.min(1, speed / dyn.vTop));
    if (!r.driver) {
      dyn.n = dyn.nCmd = n0;
      if (r.wheel) r.wheel.tel = r.wheel.small ? TEL_STOP : nearestTel(n0);
    }
    r.driver = driver;
    if (r.kind === 'lane' || r.kind === 'anchored') r.kind = 'straight';
    r.aground = false;
    r.farT = 0;
    r.impCd = 1;
    rail.impactEvents(true, SHIPS_CFG.impactG * f.physMass * 9.81);
    return true;
  }

  /** Nobody at the helm: engines stop, rudder amidships; she drifts until she settles (then back on the rails, at rest). */
  releaseHelm(r: ShipRec): void {
    r.driver = '';
    r.input = null;
    r.dyn?.idle();
    r.wheel?.clearHolds();
    if (r.wheel) r.wheel.tel = TEL_STOP;
    r.vCruise = 0;
    r.kind = r.kind === 'wreck' ? 'wreck' : 'straight';
  }

  /**
   * 4 Hz, SH02 AI: while you drive a ship, the real traffic ships near you leave their rails and sail on the same
   * dynamics (ShipDynamics + Helm), steered by a pure-pursuit autopilot along their lane loop (or straight on): a ram
   * pushes, spins and holes them for real. Caps by quality (2 / 4 / 6, phones 2); out of reach they go back on the
   * rails (rejoining the lane) unless they are hurt (then they stay free wrecks).
   */
  private manageAI(): void {
    const me = this.player.rec;
    const meR = me?.rail;
    const phone = this.ctx.quality.isMobile;
    const q = this.ctx.quality.level === 'low' || phone ? 0 : this.ctx.quality.level === 'high' ? 2 : 1;
    const cap = SHIPS_CFG.aiCap[q] ?? 2;
    const mp = meR ? meR.visual.root.position : null;
    const mL = me ? SHIP_SPECS[me.type].L : 0;
    let n = 0;
    // keep / release the ones already driven
    for (const r of this.recs) {
      if (r.driver !== 'auto' || r.dead) continue;
      const rail = r.rail;
      const reach = this.aiReach(mL, SHIP_SPECS[r.type].L) * 1.3;
      const near = !!mp && !!rail && (rail.visual.root.position.x - mp.x) ** 2 + (rail.visual.root.position.z - mp.z) ** 2 < reach * reach;
      if (r.aiHitT > 0) r.aiHitT -= 0.25;
      if (near && (n < cap || r.aiHitT > 0)) {
        n++;
        this.aiSteer(r, me);
        continue;
      }
      this.aiRelease(r);
    }
    if (!me || !mp || n >= cap) return;
    // take the nearest healthy rail ships within reach
    const order = this.sortBuf.length ? this.sortBuf : this.sorted();
    for (const r of order) {
      if (n >= cap) break;
      if (r === me || r.dead || r.driver || r.hold || r.helm || r.kind === 'wreck') continue;
      const rail = r.rail;
      if (!rail || rail.mode !== 'rail' || rail.piece) continue;
      const reach = this.aiReach(mL, SHIP_SPECS[r.type].L);
      const rp = rail.visual.root.position;
      if ((rp.x - mp.x) ** 2 + (rp.z - mp.z) ** 2 > reach * reach) continue;
      const laneHome = r.laneId || r.laneHome;
      const anchored = r.kind === 'anchored';
      if (!this.takeHelm(r, 'auto', rail.vel)) continue;
      r.laneHome = laneHome;
      if (anchored && r.dyn) {
        // at anchor she stays at anchor (the chain holds her where she lay)
        rail.toWorld(_v.copy(r.dyn.hawse), _w);
        r.dyn.dropAnchor(_w, r.level);
        r.vCruise = 0;
      }
      if (r.wheel) {
        r.wheel.courseYaw = r.yaw;
        r.wheel.speedHold = anchored ? 0 : r.v;
      }
      r.aiGiveT = 0;
      n++;
    }
  }

  /** AI reach: big ships see each other from further away. */
  private aiReach(a: number, b: number): number {
    return Math.max(SHIPS_CFG.aiReach, 2.5 * (a + b));
  }

  /** 4 Hz: an AI hull follows its lane loop (pure pursuit), keeps its cruise speed, gives way to your ship. */
  private aiSteer(r: ShipRec, me: ShipRec | null): void {
    const w = r.wheel;
    const dyn = r.dyn;
    if (!w || !dyn) return;
    const spec = SHIP_SPECS[r.type];
    let course = r.yaw;
    let speed = r.vCruise * r.slow;
    if (dyn.anchor !== 'up') speed = 0;
    else if (r.loop && r.laneHome) {
      // track the loop parameter locally (±150 m around the last one), aim a carrot ahead
      r.s += Math.max(0, dyn.vl) * 0.25;
      let bs = r.s;
      let bd = Infinity;
      for (let k = -6; k <= 6; k++) {
        const sk = r.s + k * 25;
        loopPos(r.loop, sk, PP);
        const d = (PP.x - r.ax) ** 2 + (PP.z - r.az) ** 2;
        if (d < bd) {
          bd = d;
          bs = sk;
        }
      }
      r.s = bs;
      loopPos(r.loop, r.s + Math.max(spec.L * 1.2, Math.abs(dyn.vl) * 25), PP);
      course = Math.atan2(PP.x - r.ax, PP.z - r.az);
    } else if (w.courseYaw !== null) course = w.courseYaw;
    // give way: your ship within 3 L ahead and closing → hard to starboard, half speed, 5 short blasts
    if (r.aiGiveT > 0) r.aiGiveT -= 0.25;
    if (me && me !== r && speed > 0) {
      const dx = me.ax - r.ax;
      const dz = me.az - r.az;
      const fx = Math.sin(r.yaw);
      const fz = Math.cos(r.yaw);
      const ahead = dx * fx + dz * fz;
      const side = dx * fz - dz * fx;
      const look = 3 * spec.L + SHIP_SPECS[me.type].L * 0.5;
      if (ahead > 0 && ahead < look && Math.abs(side) < Math.max(spec.B * 2, ahead * 0.6)) {
        if (r.aiGiveT <= 0) {
          r.aiGiveT = 45;
          this.blow(r, false, 5);
        }
      }
      if (r.aiGiveT > 30) {
        course = r.yaw - 0.6;
        speed *= 0.5;
      }
    }
    w.courseYaw = course;
    w.speedHold = speed;
  }

  /** An AI hull out of reach: healthy → back on the rails (rejoins her lane); hurt → a free wreck (manageFree). */
  private aiRelease(r: ShipRec): void {
    const rail = r.rail;
    const f = rail?.float;
    const vc = r.vCruise;
    this.releaseHelm(r);
    r.vCruise = vc;
    if (!rail || !f) return;
    const healthy = f.holes === 0 && f.floodFrac < 0.02 && Math.abs(f.roll) < 0.25 && f.grounded === 0 && f.submerged > 0.4 && !rail.piece;
    if (!healthy) {
      r.kind = 'wreck';
      return;
    }
    const v = Math.max(0, r.dyn?.vl ?? r.v);
    const anchored = r.dyn ? r.dyn.anchor !== 'up' : false;
    rail.toRail();
    this.dropDrive(r);
    r.v = v;
    r.aground = false;
    if (anchored) {
      r.kind = 'anchored';
      r.v = 0;
    } else if (r.loop && r.laneHome) {
      if (!(r.vCruise > 0)) r.vCruise = r.vTop * 0.7;
      r.s = this.nearestOnLoop(r);
      r.helm = 'rejoin';
      r.ramT = 0;
    } else r.kind = 'straight';
  }

  /** The drive comes off a settled hull (back on the rails). */
  private dropDrive(r: ShipRec): void {
    if (r.rail?.float && r.rail.float.drive === r.dyn) r.rail.float.drive = null;
    r.rail?.impactEvents(false, 0);
    r.dyn = null;
    r.wheel = null;
    r.driver = '';
    r.input = null;
  }

  /**
   * Put a free / driven hull at a LOCAL spot, upright on the still level, heading yaw, moving ahead at v (m/s).
   * repair: holes, flooding, soot, fires and the anchor reset too (R).
   */
  poseShip(r: ShipRec, x: number, z: number, yaw: number, level: number, v: number, repair = false): void {
    const rail = r.rail;
    const b = rail?.body;
    if (!rail || !b) return;
    const y = level - rail.tpl.waterlineY;
    _q.setFromAxisAngle(UP, yaw);
    b.setTranslation({ x, y, z }, true);
    b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
    if (rail.mode === 'free') {
      b.setLinvel({ x: Math.sin(yaw) * v, y: 0, z: Math.cos(yaw) * v }, true);
      b.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
    rail.curP.set(x, y, z);
    rail.prevP.copy(rail.curP);
    rail.curQ.copy(_q);
    rail.prevQ.copy(_q);
    rail.vel.set(Math.sin(yaw) * v, 0, Math.cos(yaw) * v);
    rail.visual.root.position.copy(rail.curP);
    rail.visual.root.quaternion.copy(_q);
    const off = this.ctx.origin.offset;
    r.ax = x + off.x;
    r.az = z + off.z;
    r.yaw = yaw;
    r.level = level;
    r.v = v;
    const f = rail.float;
    if (f) {
      f.resetSamples();
      f.impactV = 0;
      f.settleT = 0;
      if (repair && !rail.piece) {
        f.repairFlood();
        f.thrust = 0;
      }
    }
    if (repair) {
      rail.visual.repair();
      this.stopFires(r);
      r.beachedEv = false;
      r.sunkEv = false;
      r.sunkT = 0;
      r.wasWet = -1;
      if (r.dyn) {
        r.dyn.raiseAnchor();
        r.dyn.n = r.dyn.nCmd = v / r.dyn.vTop;
        r.dyn.delta = 0;
      }
      if (r.wheel) {
        r.wheel.crashing = false;
        r.wheel.tel = r.wheel.small ? TEL_STOP : nearestTel(r.dyn ? r.dyn.n : 0);
      }
    }
  }

  /** core 'contact' (contact force events): a ship collider in it → the strongest push per ship this frame. */
  private onContact(e: GameEvents['contact']): void {
    const d1 = (e.tag1?.data as { ship?: string } | undefined)?.ship;
    const d2 = (e.tag2?.data as { ship?: string } | undefined)?.ship;
    if (d1 === undefined && d2 === undefined) return;
    for (let k = 0; k < 2; k++) {
      const id = k === 0 ? d1 : d2;
      if (id === undefined) continue;
      const r = this.byId.get(id);
      if (!r || r.dead || e.force <= r.impF) continue;
      const sgn = k === 0 ? 1 : -1;
      r.impF = e.force;
      r.impDx = e.dir.x * sgn;
      r.impDy = e.dir.y * sgn;
      r.impDz = e.dir.z * sgn;
      r.impOther = k === 0 ? e.h2 : e.h1;
    }
  }

  /** Per frame: strong contacts → shipImpact + D01 impact at the contact + sparks, groan, shake. */
  private impacts(dt: number): void {
    const ctx = this.ctx;
    for (const r of this.recs) {
      if (r.impCd > 0) r.impCd -= dt;
      const F = r.impF;
      r.impF = 0;
      if (F <= 0 || r.impCd > 0 || r.dead) continue;
      const rail = r.rail;
      if (rail && rail.mode === 'rail' && !r.hold && r.kind !== 'wreck' && !rail.piece && this.player.rec) {
        // a kinematic traffic ship shoved hard by a free hull leaves the rails now: the ram pushes her for real
        const thr = SHIPS_CFG.impactG * Math.min(SHIP_SPECS[r.type].displacement, SHIPS_CFG.physMassCapT) * 1000 * 9.81 * 0.5;
        if (F > thr) {
          const course = r.yaw;
          const v = r.v;
          if (this.takeHelm(r, 'auto', rail.vel) && r.wheel) {
            r.wheel.courseYaw = course;
            r.wheel.speedHold = v;
            r.aiHitT = 20;
          }
        }
        continue;
      }
      const f = rail?.float;
      if (!rail || !f || rail.mode !== 'free') continue;
      if (F < SHIPS_CFG.impactG * f.physMass * 9.81) continue;
      r.impCd = 0.35;
      const spec = SHIP_SPECS[r.type];
      // the contact point: on the hull box, toward the push (the force on this ship points away from the other)
      _x.set(-r.impDx, -r.impDy, -r.impDz);
      _q.copy(rail.curQ).invert();
      _x.applyQuaternion(_q);
      const hx = spec.deckB / 2;
      const hz = spec.L / 2;
      const s = Math.min(hx / Math.max(1e-3, Math.abs(_x.x)), hz / Math.max(1e-3, Math.abs(_x.z)));
      _x.set(_x.x * s, rail.tpl.waterlineY, _x.z * s);
      const pos = rail.toWorld(_x, _p);
      // relative speed along the push, the other side's mass (static = this ship's own)
      const other = ctx.physics.world.getCollider(r.impOther);
      const ob = other?.parent() ?? null;
      let ovx = 0;
      let ovz = 0;
      let ovy = 0;
      let mo = Infinity;
      let otherName = 'world';
      if (ob && ob.isDynamic()) {
        const lv = ob.linvel(_rv);
        ovx = lv.x;
        ovy = lv.y;
        ovz = lv.z;
        mo = ob.mass();
        const od = (ctx.physics.tagOf(r.impOther)?.data as { ship?: string } | undefined)?.ship;
        if (od !== undefined) {
          const or = this.byId.get(od);
          if (or) {
            otherName = `ship #${or.id} ${SHIP_SPECS[or.type].name}`;
            mo = (or.rail?.float?.massKg ?? SHIP_SPECS[or.type].displacement * 1000);
          }
        } else otherName = ctx.physics.tagOf(r.impOther)?.kind ?? 'body';
      } else if (ob) otherName = ctx.physics.tagOf(r.impOther)?.kind ?? 'structure';
      const v = rail.vel;
      const vn = Math.abs((v.x - ovx) * r.impDx + (v.y - ovy) * r.impDy + (v.z - ovz) * r.impDz);
      const m = f.massKg;
      const mu = Number.isFinite(mo) ? (m * mo) / (m + mo) : m;
      const E = 0.5 * mu * vn * vn;
      if (vn < 0.4) continue;
      this.counts.impacts++;
      this.lastImpact = { id: r.id, energyMJ: E / 1e6, normalSpeed: vn, other: otherName };
      _w.set(r.impDx, r.impDy, r.impDz);
      ctx.events.emit('shipImpact', { shipId: r.id, position: pos, velocity: v, normalSpeed: vn, energy: E, other: otherName });
      try {
        ctx.fx.sparks(pos, _w, Math.min(2, 0.5 + vn / 4));
        if (E > 2e6) ctx.fx.debrisBurst?.({ position: pos, velocity: v, count: Math.min(40, 6 + Math.round(E / 2e6)), size: Math.max(0.4, Math.min(2.5, spec.B * 0.04)), kind: 'metal' });
        if (vn > 1) ctx.damage?.apply({ position: pos, radius: Math.max(4, Math.min(40, spec.B * 0.4 + vn)), impulse: Math.min(80, vn * 3), kind: 'impact', source: 'ships.ram', velocity: v, falloff: 'smooth' });
      } catch {
        /* fx / damage gone */
      }
      if (r.driver === 'player') this.player.impact(E);
      // SH03: the plates burst: A = clamp(E / 4 MJ, 0.1, 40) m², just below the waterline at the contact
      if (E > 2e6) {
        _x.y = rail.tpl.waterlineY - spec.T * 0.3;
        this.damage(r.id, { point: rail.toWorld(_x, _w), area: Math.max(0.1, Math.min(40, E / 4e6)), energy: E });
      }
    }
  }

  // ─────────────────────────────── for commands / state ───────────────────────────────

  lookAt(id: string): boolean {
    const r = this.byId.get(id);
    if (!r || r.dead || !this.ctx.cameraRig.setOverride) return false;
    this.look = new LookCam(this, r);
    this.ctx.cameraRig.setOverride(this.look);
    return true;
  }

  stats(): { recs: number; near: number; far: number; cards: number; spawned: number; wakes: number; draws: number; farTris: number; lanes: number; ready: boolean; held: number; free: number; pieces: number; ramming: number } {
    const c = this.far?.counts() ?? { cards: 0, far: 0, wakes: 0, draws: 0, tris: 0 };
    let near = 0;
    let spawned = 0;
    let held = 0;
    let free = 0;
    let pieces = 0;
    let ramming = 0;
    for (const r of this.recs) {
      if (r.rail) near++;
      if (r.spawned) spawned++;
      if (r.hold) held++;
      else if (r.rail?.mode === 'free') free++;
      if (r.rail?.piece) pieces++;
      if (r.helm === 'ram') ramming++;
    }
    return { recs: this.recs.length, near, far: c.far + c.cards, cards: c.cards, spawned, wakes: c.wakes, draws: c.draws, farTris: c.tris, lanes: this.lanes.lanes.size, ready: this.ready, held, free, pieces, ramming };
  }
}
