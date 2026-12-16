import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { playerPose } from '../../game/coreCommands';
import { newWaterInfo, waterInfoAbs, type WaterInfo } from '../../terrain/gen/water';
import { KN, SHIP_SPECS, SHIPS_CFG } from './config';
import { FarShips } from './Far';
import { Gulls, Party, ShipHorns } from './Life';
import { ShipFactory } from './models/ShipFactory';
import type { ShipVisualImpl } from './models/visual';
import { ShipRail, type RailSource } from './ShipRail';
import { LaneGatherer, anchorYaw, loopPos, planLane, setLaneSpeeds, superyachtAnchorage, type LoopPath, type PathPoint } from './ShipTraffic';
import { SHIP_TYPES, type IShips, type ShipInfo, type ShipSpawnPose, type ShipTypeId } from './types';
import '../../terrain/api';
import '../../world/env/api';

/** One ship: traffic data, spawned or anchored. ABSOLUTE pose; `rail` while it is a real near ship. */
export interface ShipRec extends RailSource {
  n: number;
  kind: 'lane' | 'straight' | 'anchored';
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
  private gulls: Gulls | null = null;
  private party: Party | null = null;
  readonly horns: ShipHorns;
  readonly recs: ShipRec[] = [];
  private byId = new Map<string, ShipRec>();
  private lanes = new LaneGatherer();
  private laneRecs = new Map<string, ShipRec[]>();
  private ancRecs = new Map<string, ShipRec>();
  private yachtRec: ShipRec | null = null;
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

  constructor(private ctx: GameContext) {
    this.horns = new ShipHorns(ctx);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────

  init(): void {
    const ctx = this.ctx;
    this.factory = new ShipFactory(ctx);
    this.factory.warm();
    this.factory.prebuild(() => (this.ready = true));
    this.far = new FarShips(ctx, this.factory);
    this.gulls = new Gulls(ctx, this.factory.cargoMat);
    this.party = new Party(ctx);
    this.perfManage = ctx.perf.id('ships.manage');
    this.perfFrame = ctx.perf.id('ships.frame');
    ctx.events.on('originShift', ({ delta }) => {
      for (const r of this.recs) r.rail?.shift(delta.x, delta.z);
      this.fillFar(0);
    });
    ctx.events.on('explosion', ({ position, radius }) => this.gulls?.scare(position, Math.max(200, radius * 6)));
    ctx.events.on('ships.horn', ({ position }) => this.gulls?.scare(position, 260));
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
    this.ctx.tasks.cancel('ships');
    for (const r of [...this.recs]) this.remove(r);
    for (const list of this.pool.values()) for (const v of list) v.dispose();
    this.pool.clear();
    this.far?.dispose();
    this.gulls?.dispose();
    this.party?.dispose();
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
    i.state = r.rail ? 'near' : r.spawned ? 'spawned' : r.kind === 'anchored' ? 'anchored' : 'far';
    i.spawned = r.spawned;
    i.visual = r.rail?.visual ?? null;
    i.body = r.rail?.body ?? null;
    return i;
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
    const spawned = this.recs.filter((s) => s.spawned && !s.dead);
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
      info: { id, type, name: spec.name, ax, az, heading: 0, speedKn: 0, state: 'far', spawned: false, visual: null, body: null },
    };
    r.info.spawned = false;
    this.recs.push(r);
    this.byId.set(id, r);
    return r;
  }

  private remove(r: ShipRec): void {
    if (r.dead) return;
    this.demote(r);
    r.dead = true;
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
    const types = SHIP_TYPES;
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
      for (const list of this.laneRecs.values()) for (const r of list) this.remove(r);
      this.laneRecs.clear();
      for (const r of this.ancRecs.values()) this.remove(r);
      this.ancRecs.clear();
      if (this.yachtRec) this.remove(this.yachtRec);
      this.yachtRec = null;
      this.laneDensity = density;
    }
    if (density === 0) return;
    setLaneSpeeds(SHIPS_CFG.laneSpeedMin, SHIPS_CFG.laneSpeedMax);
    // gone lanes
    for (const [id, list] of this.laneRecs) {
      if (this.lanes.lanes.has(id)) continue;
      for (const r of list) this.remove(r);
      this.laneRecs.delete(id);
    }
    for (const [id, r] of this.ancRecs) {
      if (this.lanes.anchorages.has(id)) continue;
      this.remove(r);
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
    const spec = SHIP_SPECS[r.type];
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
    for (let i = 0; i < this.recs.length; i++) this.recs[i].rail?.step(dt);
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
    for (const r of order) {
      const lim = this.nearDist(r.type) * (r.rail ? 1.12 : 1);
      const hidden = !r.spawned && SHIPS_CFG.traffic === 0;
      let want = !hidden && r.dist < lim;
      if (want) {
        if (r.spawned) want = nS++ < capS;
        else want = nT++ < capT;
      }
      if (want && !r.rail) this.promote(r);
      else if (!want && r.rail) this.demote(r);
    }
    // spawned ships sailing straight stop before they run aground (one long blast)
    for (const r of this.recs) {
      if (r.kind !== 'straight' || r.aground) continue;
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
      if (a.dist > 8000 || a.v < 0.5 || a.kind === 'anchored') continue;
      for (let j = i + 1; j < R.length; j++) {
        const b = R[j];
        if (b.dist > 8000 || b.v < 0.5 || b.kind === 'anchored' || (a.laneId && a.laneId === b.laneId)) continue;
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
      if (!r.rail || r.bowCd > 0 || r.v < 1) continue;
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
    this.ctx.events.emit('ships.horn', { id: r.id, position: _c, long });
    this.horns.blow(r.type, _c, long, count);
  }

  update(dt: number, alpha: number): void {
    const { ctx } = this;
    ctx.perf.begin(this.perfFrame);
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
      if (spray && (r.type === 'speedboat' || r.type === 'jetski') && r.v > 9 && d < 900) {
        rail.toWorld(_v.set(0, tpl.waterlineY + 0.2, tpl.sternZ), _w);
        ctx.fx.spraySheet?.(_w, rail.vel, Math.min(1, (r.v - 8) / 20));
      }
    }
    this.gulls?.end(dt);
    this.party?.update(dt, yacht?.rail?.visual.root ?? null, yacht?.rail?.tpl.party ?? []);
    this.fillFar(dt);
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
        if (C.wakes) {
          const p = r.rail.visual.root.position;
          far.wakeAt(p.x + fx * tpl.sternZ, r.level + 0.3, p.z + fz * tpl.sternZ, r.yaw, spec.L, spec.B, r.v, r.n * 0.37);
        }
        continue;
      }
      if (r.dist > C.farDraw) continue;
      const x = r.ax - off.x;
      const z = r.az - off.z;
      far.put(r.type, x, r.level - tpl.waterlineY, z, r.yaw);
      if (C.wakes) far.wakeAt(x + fx * tpl.sternZ, r.level + 0.3, z + fz * tpl.sternZ, r.yaw, spec.L, spec.B, r.v, r.n * 0.37);
    }
    far.end();
  }

  // ─────────────────────────────── for commands / state ───────────────────────────────

  lookAt(id: string): boolean {
    const r = this.byId.get(id);
    if (!r || r.dead || !this.ctx.cameraRig.setOverride) return false;
    this.look = new LookCam(this, r);
    this.ctx.cameraRig.setOverride(this.look);
    return true;
  }

  stats(): { recs: number; near: number; far: number; spawned: number; wakes: number; draws: number; farTris: number; lanes: number; ready: boolean } {
    const c = this.far?.counts() ?? { far: 0, wakes: 0, draws: 0, tris: 0 };
    let near = 0;
    let spawned = 0;
    for (const r of this.recs) {
      if (r.rail) near++;
      if (r.spawned) spawned++;
    }
    return { recs: this.recs.length, near, far: c.far, spawned, wakes: c.wakes, draws: c.draws, farTris: c.tris, lanes: this.lanes.lanes.size, ready: this.ready };
  }
}
