import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext, TrailHandle } from '../../game/contracts';
import type { StructureSite } from '../structures/types';
import type { DestructibleHandle, DamageHit } from '../damage/types';
import type { StructureHandle } from '../collapse/types';
import type { ChainSite } from '../chain/Chain';
import { ROCKET } from './config';
import { LAYOUT, ROCKET_DIMS, SITE } from './gen';
import { fallPoint, trajectory, type TrajPose } from './trajectory';
import type { RocketKit, RocketHost } from './types';

/**
 * S12 · One launch complex near the player (built by the S01 streamer through RocketSystem): the static complex
 * (one mesh), the movables in ONE BatchedMesh (2 rockets × 3 stages, the crawler, 3 swing arms, 8 tower sections,
 * 4 hall sections), the exhaust plume, two kinematic rocket bodies (3 capsules each), D01 handles on both rockets,
 * the tower as a D03 column, the stacking hall as a D03 structure, the S07 tank farm, a C04 crowd on the stands.
 *
 * The launch cycle is a pure function of the system clock (game time, fixed steps) + the site phase:
 * τ ∈ [−pre, period − pre): on the pad until lift-off at τ = 0, flight until `gone`, the next rocket rolls out on the
 * crawler from `rollout` for `rolloutS` s (arrives as τ wraps to −pre). Rocket F flies, rocket P stands on the
 * pad / rides the crawler (same pose at lift-off: the swap is invisible).
 */

export type RocketState =
  | 'rollout' | 'on pad' | 'venting' | 'countdown' | 'ignition' | 'climbing' | 'staging' | 'downrange'
  | 'destroyed on pad' | 'destroyed in flight';

/** A free-flying piece (stage after separation / breakup / the stage-2 torch): root-relative coordinates. */
interface Piece {
  on: boolean;
  stage: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  q: THREE.Quaternion;
  w: THREE.Vector3;
  t: number;
  anchor: THREE.Object3D;
  trail: TrailHandle | null;
  big: boolean;
}

const R = ROCKET_DIMS.r;
const UP = new THREE.Vector3(0, 1, 0);
const ZAX = new THREE.Vector3(0, 0, 1);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _v = new THREE.Vector3();
const _ax = new THREE.Vector3();
const VENTS = [52, 86];
const _one = new THREE.Vector3(1, 1, 1);
const _pose: TrajPose = { x: 0, y: 0, vx: 0, vy: 0, pitch: 0, speed: 0 };
const _fall = { x: 0, y: 0 };
const HIDE = new THREE.Matrix4().makeScale(0, 0, 0);

let pieceSeq = 0;
function newPiece(): Piece {
  const a = new THREE.Object3D();
  a.name = `rocket-piece-${pieceSeq++}`;
  a.userData.owner = 'rocket';
  return { on: false, stage: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, q: new THREE.Quaternion(), w: new THREE.Vector3(), t: 0, anchor: a, trail: null, big: false };
}

export class LaunchSite {
  readonly key: string;
  readonly name: string;
  readonly root = new THREE.Group();
  readonly cs: number;
  readonly sn: number;
  private batch: THREE.BatchedMesh | null = null;
  private complex: THREE.Mesh | null = null;
  private plume: THREE.Mesh | null = null;
  /** Instance ids: rockets [F stages 0..2, P stages 0..2], crawler, arms, tower, hall. */
  private idF: number[] = [];
  private idP: number[] = [];
  private idCrawler = -1;
  private idArms: number[] = [];
  private idTower: number[] = [];
  private idHall: number[] = [];
  private cols: RAPIER_T.Collider[] = [];
  private bodyF: RAPIER_T.RigidBody | null = null;
  private bodyP: RAPIER_T.RigidBody | null = null;
  private colsF: RAPIER_T.Collider[] = [];
  private colsP: RAPIER_T.Collider[] = [];
  private hF: DestructibleHandle | null = null;
  private hP: DestructibleHandle | null = null;
  private tower: StructureHandle | null = null;
  private hall: StructureHandle | null = null;
  private farm: ChainSite | null = null;
  private crowdIds: number[] = [];
  private trailAnchor = new THREE.Object3D();
  private trail: TrailHandle | null = null;
  // cycle
  tau = -999;
  cycle = 0;
  private prevTau = NaN;
  private prevCycle = -1;
  /** Pad destroyed (until reset / reload). */
  deadPad = false;
  /** The flight of this cycle broke up. */
  deadAirCycle = -999;
  private deadT = 0;
  /** Stage 1 fell off (this cycle) / crashed. */
  private sepCycle = -999;
  private s1: Piece = newPiece();
  private bits: Piece[] = [newPiece(), newPiece(), newPiece()];
  private torch: Piece = newPiece();
  private torchFire = 0;
  private emitAcc = 0;
  private puffAcc = 0;
  private shakeAcc = 0;
  private hidden = false;
  private disposed = false;
  /** Visual pose cache (root-relative) of the rocket the player cares about (aim / target). */
  readonly aim = new THREE.Vector3();
  readonly aimVel = new THREE.Vector3();
  private aimOk = false;
  private fallLx = 20000;
  private readonly dmgTick = { position: new THREE.Vector3(), radius: 16, impulse: 10, kind: 'fire' as const, source: 'rocket.torch' };
  readonly stats = { launches: 0, padBooms: 0, airBooms: 0 };

  constructor(readonly host: RocketHost, readonly site: StructureSite, public phase: number) {
    this.key = site.key;
    this.name = site.name;
    this.cs = Math.cos(site.yaw);
    this.sn = Math.sin(site.yaw);
    this.root.name = `rocket:${site.key}`;
    this.root.userData.owner = 'rocket';
    const o = host.ctx.origin.offset;
    this.root.position.set(site.ax - o.x, site.ay, site.az - o.z);
  }

  get ctx(): GameContext {
    return this.host.ctx;
  }

  /** Site frame (x, y, z) → root-relative into out. */
  rel(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x * this.cs + z * this.sn, y, -x * this.sn + z * this.cs);
  }

  /** Site frame → LOCAL (scene). */
  local(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return this.rel(x, y, z, out).add(this.root.position);
  }

  // ─────────────────────────────── build ───────────────────────────────
  *build(kit: RocketKit): Generator<void, void, void> {
    const ctx = this.ctx;
    const L = LAYOUT;
    // static complex (site frame via the child's yaw)
    const cx = new THREE.Mesh(kit.complex, kit.material);
    cx.rotation.y = this.site.yaw;
    cx.castShadow = true;
    cx.receiveShadow = true;
    cx.name = 'rocket-complex';
    cx.userData.owner = 'rocket';
    this.root.add(cx);
    this.complex = cx;
    yield;
    // movables
    let verts = 0;
    for (const g of kit.batchGeos) verts += g.getAttribute('position').count;
    const b = new THREE.BatchedMesh(32, verts + 16, 0, kit.material);
    b.name = 'rocket-batch';
    b.userData.owner = 'rocket';
    b.castShadow = true;
    b.receiveShadow = true;
    b.frustumCulled = false;
    b.perObjectFrustumCulled = true;
    const gid = kit.batchGeos.map((g) => b.addGeometry(g));
    for (let k = 0; k < 3; k++) this.idF.push(b.addInstance(gid[k]));
    for (let k = 0; k < 3; k++) this.idP.push(b.addInstance(gid[k]));
    this.idCrawler = b.addInstance(gid[3]);
    for (let k = 0; k < L.arms.length; k++) this.idArms.push(b.addInstance(gid[4]));
    for (let k = 0; k < L.tower.n; k++) this.idTower.push(b.addInstance(gid[5]));
    for (let k = 0; k < L.hall.n; k++) this.idHall.push(b.addInstance(gid[6]));
    for (const id of [...this.idF, ...this.idP]) b.setMatrixAt(id, HIDE);
    this.root.add(b);
    this.batch = b;
    this.restPoses();
    yield;
    // exhaust plume
    const pm = new THREE.Mesh(kit.plume.geo, kit.plume.mat);
    pm.name = 'rocket-plume';
    pm.userData.owner = 'rocket';
    pm.frustumCulled = false;
    pm.visible = false;
    pm.renderOrder = 3;
    this.root.add(pm);
    this.plume = pm;
    // static colliders (parentless: core shifts them)
    this.buildColliders();
    yield;
    // D03 tower + hall
    this.registerStructures();
    yield;
    // rocket bodies + D01 handles
    this.bodyF = this.makeBody(this.colsF);
    this.bodyP = this.makeBody(this.colsP);
    this.bodyF?.setEnabled(false);
    yield;
    // S07 tank farm
    try {
      const T = L.tanks;
      const a = this.siteAbs(T.x, T.z);
      this.farm = ctx.features.chain?.addFuelFarm?.(`rocket-${this.key}-farm`, `${this.name} tank farm`, a.x, this.site.ay, a.z, this.site.yaw + Math.PI / 2, this.site.seed) ?? null;
    } catch (err) {
      reportError('[rocket] tank farm failed', err);
    }
    yield;
    this.addCrowd();
  }

  private siteAbs(x: number, z: number): { x: number; z: number } {
    return { x: this.site.ax + x * this.cs + z * this.sn, z: this.site.az - x * this.sn + z * this.cs };
  }

  private buildColliders(): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const L = LAYOUT;
    const box = (x: number, y: number, z: number, hx: number, hy: number, hz: number, kind: 'building' | 'ground' = 'building'): void => {
      const p = this.local(x, y, z, _p);
      _q.setFromAxisAngle(UP, this.site.yaw);
      try {
        const c = w.createCollider(
          RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(p.x, p.y, p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)),
        );
        ctx.physics.tag(c, { kind, material: 'concrete' });
        this.cols.push(c);
      } catch (err) {
        reportError('[rocket] collider failed', err);
      }
    };
    box(0, 0.15, 0, 75, 0.25, 75, 'ground');
    for (const x of [-21, 21]) for (const z of [-11, 11]) box(x, L.tableY / 2, z, 2.2, L.tableY / 2, 2.2);
    box(-17, L.tableY - 0.9, 0, 5.5, 0.9, 13);
    box(17, L.tableY - 0.9, 0, 5.5, 0.9, 13);
    box(0, L.tableY - 0.9, -10, 11.5, 0.9, 3);
    box(0, L.tableY - 0.9, 10, 11.5, 0.9, 3);
    const T = L.trench;
    for (const s of [-1, 1]) box((T.x0 + T.x1) / 2, T.wall / 2, s * (T.hw + 1), (T.x1 - T.x0) / 2, T.wall / 2, 1);
    box(L.tower.x, 0.6, L.tower.z, L.tower.hw + 3, 0.6, L.tower.hw + 3);
    // stands: one sloped-ish box per 4 rows
    const S = L.stands;
    for (const sx of S.xs)
      for (let r = 0; r < S.rows; r += 4) {
        const y = Math.min(S.rows, r + 4) * S.rise;
        box(sx, y / 2, S.z + (r + 2) * S.depth, S.w / 2, y / 2, 2 * S.depth);
      }
    box(70, 17, -120, 2.4, 17, 2.4);
    box(L.hall.x + 80, 6, L.hall.z + 10, 22, 6, 18);
    box(L.hall.x - 84, 9, L.hall.z - 6, 26, 9, 22);
    box(150, 2.5, 220, 16, 2.5, 10);
  }

  private registerStructures(): void {
    const ctx = this.ctx;
    const col = ctx.collapse;
    const L = LAYOUT;
    if (!col) return;
    const root = this.root;
    try {
      const T = L.tower;
      const base = this.local(T.x, 0, T.z, new THREE.Vector3());
      this.tower = col.column({
        base, height: T.h, radius: T.hw, segments: T.n, material: 'metal', massPerM: 9000, name: `${this.name} service tower`, kind: 'tower', color: 0xc4553a,
        write: (i, m) => this.writeSeg(this.idTower, i, m, root),
      });
    } catch (err) {
      reportError('[rocket] tower column failed', err);
    }
    try {
      const H = L.hall;
      const segH = H.h / H.n;
      const segs = [];
      const links = [];
      const quat = new THREE.Quaternion().setFromAxisAngle(UP, this.site.yaw);
      for (let i = 0; i < H.n; i++) {
        segs.push({
          center: this.local(H.x, segH * (i + 0.5), H.z, new THREE.Vector3()), half: new THREE.Vector3(H.hx, segH / 2, H.hz), quat: quat.clone(),
          mass: 6e6, hp: 5200, material: 'concrete' as const, write: (k: number, m: THREE.Matrix4 | null) => this.writeSeg(this.idHall, k, m, root),
        });
        links.push({ a: i - 1, b: i, strength: 1 });
      }
      this.hall = col.register({ name: `${this.name} stacking hall`, kind: 'building', segments: segs, links, stageDelay: [0.4, 1.6], debrisLook: 'concrete', color: 0xf4efe6 });
    } catch (err) {
      reportError('[rocket] hall structure failed', err);
    }
  }

  /** D03 write: LOCAL segment frame → root-relative instance matrix (null = gone). */
  private writeSeg(ids: number[], i: number, m: THREE.Matrix4 | null, root: THREE.Object3D): void {
    const b = this.batch;
    if (!b || i < 0 || i >= ids.length) return;
    if (!m) {
      b.setVisibleAt(ids[i], false);
      return;
    }
    _m.copy(m);
    _m.elements[12] -= root.position.x;
    _m.elements[13] -= root.position.y;
    _m.elements[14] -= root.position.z;
    b.setMatrixAt(ids[i], _m);
    b.setVisibleAt(ids[i], true);
  }

  /** Tower / hall / arms / crawler at rest. */
  private restPoses(): void {
    const b = this.batch;
    if (!b) return;
    const L = LAYOUT;
    _q.setFromAxisAngle(UP, this.site.yaw);
    const T = L.tower, H = L.hall;
    const sh = T.h / T.n;
    for (let i = 0; i < T.n; i++) {
      _m.compose(this.rel(T.x, sh * (i + 0.5), T.z, _p), _q2.identity(), _one);
      b.setMatrixAt(this.idTower[i], _m);
      b.setVisibleAt(this.idTower[i], true);
    }
    const hh = H.h / H.n;
    for (let i = 0; i < H.n; i++) {
      _m.compose(this.rel(H.x, hh * (i + 0.5), H.z, _p), _q, _one);
      b.setMatrixAt(this.idHall[i], _m);
      b.setVisibleAt(this.idHall[i], true);
    }
    this.poseArms(0);
    this.poseCrawler(L.crawler.z0);
  }

  /** Arms: open 0 (attached) → 1 (swung back 80°). */
  private poseArms(open: number): void {
    const b = this.batch;
    if (!b) return;
    const L = LAYOUT;
    const towerUp = !this.tower || this.tower.alive(Math.min(L.tower.n - 1, 3));
    for (let k = 0; k < this.idArms.length; k++) {
      if (!towerUp || this.deadPad) {
        b.setVisibleAt(this.idArms[k], false);
        continue;
      }
      // pivot on the tower face toward the rocket (site +X), swinging toward −Z
      _q.setFromAxisAngle(UP, this.site.yaw + open * 1.4);
      _m.compose(this.rel(L.tower.x + L.tower.hw, L.arms[k], L.tower.z, _p), _q, _one);
      b.setMatrixAt(this.idArms[k], _m);
      b.setVisibleAt(this.idArms[k], true);
    }
  }

  private poseCrawler(z: number): void {
    const b = this.batch;
    if (!b) return;
    _q.setFromAxisAngle(UP, this.site.yaw);
    _m.compose(this.rel(0, 0, z, _p), _q, _one);
    b.setMatrixAt(this.idCrawler, _m);
  }

  private makeBody(out: RAPIER_T.Collider[]): RAPIER_T.RigidBody | null {
    const ctx = this.ctx;
    try {
      const w = ctx.physics.world;
      const p = this.local(0, LAYOUT.tableY, 0, _p);
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(p.x, p.y, p.z));
      for (let k = 0; k < 3; k++) {
        const len = ROCKET_DIMS.len[k];
        const c = w.createCollider(
          RAPIER.ColliderDesc.capsule(Math.max(0.5, len / 2 - R), R).setTranslation(0, ROCKET_DIMS.base[k] + len / 2, 0).setCollisionGroups(groups(G.WORLD, G.ALL)),
          body,
        );
        ctx.physics.tag(c, { kind: 'building', material: 'metal' });
        out.push(c);
      }
      return body;
    } catch (err) {
      reportError('[rocket] body failed', err);
      return null;
    }
  }

  private register(flight: boolean): DestructibleHandle | null {
    const dmg = this.ctx.damage;
    if (!dmg) return null;
    const cols = flight ? this.colsF : this.colsP;
    try {
      const h = dmg.register({
        kind: 'structure', material: 'metal', center: this.aim, half: new THREE.Vector3(R + 0.6, ROCKET_DIMS.total / 2, R + 0.6), hp: ROCKET.hp, owner: this, height: ROCKET_DIMS.total,
        resist: { fire: 0.15, shake: 0.2, flood: 0 },
        onHit: () => undefined,
        // deferred one frame: never unregister / blast from inside D01's own callback
        onDestroyed: (_h: DestructibleHandle, hit: DamageHit | null) => this.host.later(0, () => this.boom(flight ? 'air' : 'pad', hit)),
      });
      for (const c of cols) h.bindCollider(c.handle);
      return h;
    } catch (err) {
      reportError('[rocket] D01 register failed', err);
      return null;
    }
  }

  private addCrowd(): void {
    const npcs = this.ctx.npcs;
    if (!npcs.addCrowdArea || !(ROCKET.crowd > 0)) return;
    const S = LAYOUT.stands;
    const pad = this.local(0, 0, 0, new THREE.Vector3());
    for (const sx of S.xs) {
      const c = this.local(sx, 0, S.z + (S.rows * S.depth) / 2, _p);
      try {
        const id = npcs.addCrowdArea({
          shape: { kind: 'rect', x: c.x, z: c.z, hw: S.w / 2 - 2, hd: (S.rows * S.depth) / 2, yaw: this.site.yaw },
          y: this.site.ay, density: ROCKET.crowd, kind: 'stadium', facing: { x: pad.x, z: pad.z }, tiers: { rows: S.rows, depth: S.depth, rise: S.rise },
        });
        if (id >= 0) this.crowdIds.push(id);
      } catch (err) {
        reportError('[rocket] crowd area failed', err);
      }
    }
  }

  // ─────────────────────────────── cycle ───────────────────────────────
  /** Pad time before lift-off (s). */
  static pre(): number {
    return Math.max(20, ROCKET.period - ROCKET.rollout - ROCKET.rolloutS);
  }

  /** τ and the cycle index for a clock value (pure). */
  tauAt(clock: number): number {
    const P = ROCKET.period;
    const c = clock + this.phase;
    return c - Math.floor(c / P) * P - LaunchSite.pre();
  }

  state(): RocketState {
    if (this.deadPad) return 'destroyed on pad';
    const t = this.tau;
    if (t >= 0 && t < ROCKET.gone && this.deadAirCycle === this.cycle) return 'destroyed in flight';
    if (t >= ROCKET.rollout) return 'rollout';
    if (t >= 0) return t < ROCKET.sep ? 'climbing' : t < ROCKET.sep + 6 ? 'staging' : t < ROCKET.gone ? 'downrange' : 'on pad';
    if (t >= -ROCKET.ignition) return 'ignition';
    if (t >= -ROCKET.chipFrom) return 'countdown';
    if (t >= -LaunchSite.pre() + 8) return 'venting';
    return 'on pad';
  }

  /** Set the phase so that τ = target now (clock = the system clock). */
  setTau(clock: number, target: number): void {
    const P = ROCKET.period;
    let ph = target + LaunchSite.pre() - clock;
    ph = ph - Math.floor(ph / P) * P;
    this.phase = ph;
    this.prevTau = NaN;
    if (this.deadAirCycle >= 0) this.deadAirCycle = -999;
  }

  /** Is a rocket standing on the pad (or on the crawler)? */
  get padRocket(): boolean {
    return !this.deadPad && (this.tau < 0 || this.tau >= ROCKET.rollout);
  }

  /** Is a rocket climbing (alive) right now? */
  get flying(): boolean {
    return !this.deadPad && this.tau >= 0 && this.tau < ROCKET.gone && this.deadAirCycle !== this.cycle;
  }

  // ─────────────────────────────── fixed step ───────────────────────────────
  /** Kinematic bodies + contact tests (clock = the system clock after this step). */
  fixed(clock: number): void {
    if (this.hidden || this.disposed) return;
    const t = this.tauAt(clock);
    const P = ROCKET.period;
    const cyc = Math.floor((clock + this.phase) / P);
    // flight body
    const fly = !this.deadPad && t >= 0 && t < ROCKET.gone && this.deadAirCycle !== cyc;
    if (this.bodyF) {
      if (fly) {
        if (!this.bodyF.isEnabled()) this.bodyF.setEnabled(true);
        trajectory(ROCKET, t, _pose);
        _a.set(_pose.x, LAYOUT.tableY + _pose.y, 0).add(this.root.position);
        _q.setFromAxisAngle(ZAX, -_pose.pitch);
        this.bodyF.setNextKinematicTranslation(_a);
        this.bodyF.setNextKinematicRotation(_q);
        // stage 1 gone after separation: its capsule off
        const sep = t >= ROCKET.sep;
        const c0 = this.colsF[0];
        if (c0 && c0.isEnabled() === sep) c0.setEnabled(!sep);
        this.contact(_a, _q, sep ? 1 : 0, _pose.vx, _pose.vy, true);
      } else if (this.bodyF.isEnabled()) this.bodyF.setEnabled(false);
    }
    // pad / crawler body
    if (this.bodyP) {
      const on = !this.deadPad && (t < 0 || t >= ROCKET.rollout);
      if (on) {
        if (!this.bodyP.isEnabled()) this.bodyP.setEnabled(true);
        const z = t >= ROCKET.rollout ? -ROCKET.rolloutS + (t - ROCKET.rollout) : 0;
        this.local(0, LAYOUT.tableY, Math.min(0, z), _a);
        this.bodyP.setNextKinematicTranslation(_a);
        _q.identity();
        this.contact(_a, _q, 0, 0, 0, false);
      } else if (this.bodyP.isEnabled()) this.bodyP.setEnabled(false);
    }
  }

  /** The player's body touching the rocket axis (base b LOCAL, rotation q, from stage s0) → boom. */
  private contact(b: THREE.Vector3, q: THREE.Quaternion, s0: number, vx: number, vy: number, flight: boolean): void {
    const ctx = this.ctx;
    const plane = ctx.game.mode === 'plane' && ctx.planes.active;
    const f = plane ? ctx.planes.state.position : ctx.control?.active?.focus;
    if (!f) return;
    _v.set(0, 1, 0).applyQuaternion(q);
    _b.copy(b).addScaledVector(_v, ROCKET_DIMS.base[s0]);
    const len = ROCKET_DIMS.total - ROCKET_DIMS.base[s0];
    // quick reject
    const dx = f.x - _b.x, dy = f.y - _b.y, dz = f.z - _b.z;
    if (dx * dx + dy * dy + dz * dz > (len + 80) * (len + 80)) return;
    let u = dx * _v.x + dy * _v.y + dz * _v.z;
    u = u < 0 ? 0 : u > len ? len : u;
    const ex = dx - _v.x * u, ey = dy - _v.y * u, ez = dz - _v.z * u;
    const d2 = ex * ex + ey * ey + ez * ez;
    const step = Math.sqrt(vx * vx + vy * vy) / 60;
    // a plane the autopilot homes on the rocket (fly … target rocket) counts within 40 m: the ram always lands
    const homing = plane && flight && !!ctx.commands.homingTarget?.name.includes('rocket');
    const reach = R + (plane ? (homing ? 40 : 9) : 1.6) + step;
    if (d2 < reach * reach) this.boom(flight ? 'air' : 'pad', null);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(clock: number, dt: number): void {
    if (this.disposed) return;
    const b = this.batch;
    if (!b) return;
    const P = ROCKET.period;
    const t = this.tauAt(clock);
    const cyc = Math.floor((clock + this.phase) / P);
    this.tau = t;
    this.cycle = cyc;
    const prev = this.prevTau;
    this.spanOk = cyc === this.prevCycle && prev === prev && t >= prev;
    this.spanA = prev;
    this.spanB = t;
    this.prevTau = t;
    this.prevCycle = cyc;
    this.updatePieces(dt);
    if (this.hidden) return;
    if (this.deadPad) {
      this.deadT += dt;
      this.hideRocketExcept(this.idF);
      this.plume!.visible = false;
      this.aimOk = false;
      return;
    }
    // ── transitions ──
    if (this.crossed(-ROCKET.ignition)) this.onIgnition();
    if (this.crossed(0)) this.onLiftoff();
    if (this.crossed(ROCKET.sep) && this.deadAirCycle !== cyc) this.onSeparation(cyc);
    if (this.crossed(ROCKET.gone)) this.stopTrail();
    // ── pad rocket (P) ──
    const pre = LaunchSite.pre();
    if (t < 0) this.poseRocket(this.idP, this.rel(0, LAYOUT.tableY, 0, _a), _q.setFromAxisAngle(UP, this.site.yaw), 0);
    else if (t >= ROCKET.rollout) {
      const z = -ROCKET.rolloutS + (t - ROCKET.rollout);
      this.poseRocket(this.idP, this.rel(0, LAYOUT.tableY, z, _a), _q.setFromAxisAngle(UP, this.site.yaw), 0);
    } else this.hideRocket(this.idP);
    // crawler: under the rocket while it rolls, then back to the hall at 3 m/s
    const C = LAYOUT.crawler;
    if (t >= ROCKET.rollout) this.poseCrawler(-ROCKET.rolloutS + (t - ROCKET.rollout));
    else this.poseCrawler(Math.max(C.z0, -(t + pre) * 3));
    // arms: swing back at T-armsAt (5 s), stay back until the next rocket is on the pad
    let open = 1;
    if (t < 0 && t >= -pre) open = t < -ROCKET.armsAt ? Math.max(0, 1 - (t + pre) / 5) : Math.min(1, (t + ROCKET.armsAt) / 5);
    this.poseArms(open);
    // ── flight rocket (F) ──
    const fly = t >= 0 && t < ROCKET.gone && this.deadAirCycle !== cyc;
    if (fly) {
      trajectory(ROCKET, t, _pose);
      _a.set(_pose.x, LAYOUT.tableY + _pose.y, 0);
      _q.setFromAxisAngle(ZAX, -_pose.pitch);
      const s0 = this.sepCycle === cyc ? 1 : 0;
      this.poseRocket(this.idF, _a, _q, s0);
      this.flightFx(t, dt, s0);
      this.aim.copy(_a).add(this.root.position);
      _v.set(0, 1, 0).applyQuaternion(_q);
      this.aim.addScaledVector(_v, ROCKET_DIMS.total * 0.6);
      this.aimVel.set(_pose.vx, _pose.vy, 0);
      this.aimOk = true;
    } else {
      if (this.s1.on) {
        /* stage 1 keeps falling: its instance is the piece's */
      }
      this.hideRocketExcept(this.idF);
      this.plume!.visible = t >= -ROCKET.ignition && t < 0;
      if (this.padRocket) {
        const z = t >= ROCKET.rollout ? -ROCKET.rolloutS + (t - ROCKET.rollout) : 0;
        this.local(0, LAYOUT.tableY + ROCKET_DIMS.total * 0.45, Math.min(0, z), this.aim);
        this.aimVel.set(0, 0, 0);
        this.aimOk = true;
      } else this.aimOk = false;
    }
    if (t >= -ROCKET.ignition && t < 0) this.ignitionFx(t, dt);
    else if (t >= -pre + 8 && t < -ROCKET.ignition) this.ventFx(dt);
    // D01 handles follow
    this.syncHandles(fly, t);
  }

  private spanOk = false;
  private spanA = 0;
  private spanB = 0;
  /** τ crossed x this frame (same cycle, moving forward). */
  private crossed(x: number): boolean {
    return this.spanOk && this.spanA < x && this.spanB >= x;
  }

  /** Aim point (LOCAL) of the live rocket, or null. */
  aimPoint(): THREE.Vector3 | null {
    return this.aimOk && !this.hidden ? this.aim : null;
  }

  private syncHandles(fly: boolean, t: number): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    if (fly) {
      if (!this.hF) this.hF = this.register(true);
      this.hF?.setPose(this.aim);
    } else if (this.hF) {
      this.hF.unregister();
      this.hF = null;
    }
    const pad = this.padRocket;
    if (pad) {
      if (!this.hP) this.hP = this.register(false);
      if (t >= ROCKET.rollout && this.hP) {
        const z = -ROCKET.rolloutS + (t - ROCKET.rollout);
        this.hP.setPose(this.local(0, LAYOUT.tableY + ROCKET_DIMS.total / 2, z, _b));
      }
    } else if (this.hP) {
      this.hP.unregister();
      this.hP = null;
    }
  }

  /** The three stages of a rocket from its base point b (root-relative) and rotation q, stages s0..2. */
  private poseRocket(ids: number[], b: THREE.Vector3, q: THREE.Quaternion, s0: number): void {
    const bm = this.batch!;
    _v.set(0, 1, 0).applyQuaternion(q);
    for (let k = 0; k < 3; k++) {
      if (k < s0) continue;
      _p.copy(b).addScaledVector(_v, ROCKET_DIMS.base[k]);
      _m.compose(_p, q, _one);
      bm.setMatrixAt(ids[k], _m);
      bm.setVisibleAt(ids[k], true);
    }
  }

  private hideRocket(ids: number[]): void {
    const b = this.batch!;
    for (const id of ids) b.setVisibleAt(id, false);
  }

  /** Hide the F stages that no free piece is driving. */
  private hideRocketExcept(ids: number[]): void {
    const b = this.batch!;
    for (let k = 0; k < 3; k++) {
      const driven = (k === 0 && this.s1.on) || (this.bits[k].on && this.bits[k].stage === k);
      if (!driven) b.setVisibleAt(ids[k], false);
    }
  }

  // ─────────────────────────────── effects ───────────────────────────────
  private ventFx(dt: number): void {
    this.puffAcc += dt;
    if (this.puffAcc < 0.35) return;
    this.puffAcc = 0;
    const cl = this.host.clouds;
    if (cl.free < 60) return;
    const o = this.root.position;
    for (const h of VENTS) {
      const a = Math.random() * Math.PI * 2;
      const x = Math.cos(a), z = Math.sin(a);
      cl.add(o.x + x * (R + 0.8), o.y + LAYOUT.tableY + h, o.z + z * (R + 0.8), x * 3, -1.5, z * 3, 3, 16 + Math.random() * 10, 5 + Math.random() * 2, 0, 1, 0.6);
    }
  }

  private ignitionFx(t: number, dt: number): void {
    const ctx = this.ctx;
    const k = 1 + t / ROCKET.ignition; // 0 → 1
    this.plumeAt(this.rel(0, LAYOUT.tableY, 0, _a), _q.identity(), 0.4 + 0.6 * k, 18 + 30 * k, 3.2);
    this.steam(dt, 0.6 + 0.6 * k);
    const e = this.local(0, LAYOUT.tableY - 2, 0, _b);
    ctx.fx.borrowLight?.(e.x, e.y, e.z, 9 * k, 1, 0.62, 0.3, 700);
    this.shake(0.25 * k, dt);
  }

  /** The steam cloud: puffs out of the trench exit and round the pad base. */
  private steam(dt: number, rate: number): void {
    const cl = this.host.clouds;
    const q = this.host.lowQ ? 0.4 : 1;
    this.emitAcc += dt * 32 * rate * q;
    const T = LAYOUT.trench;
    const o = this.root.position;
    while (this.emitAcc >= 1) {
      this.emitAcc -= 1;
      if (cl.free < 40) {
        this.emitAcc = 0;
        break;
      }
      if (Math.random() < 0.55) {
        const p = this.rel(T.x1 - 10 + Math.random() * 30, 4, (Math.random() - 0.5) * 2 * T.hw, _p);
        const d = this.rel(1, 0, (Math.random() - 0.5) * 0.8, _v);
        const sp = 30 + Math.random() * 30;
        cl.add(o.x + p.x, o.y + p.y, o.z + p.z, d.x * sp, 6 + Math.random() * 10, d.z * sp, 25, 90 + Math.random() * 70, 22 + Math.random() * 18, 0.6, 1, 0.35);
      } else {
        const a = Math.random() * Math.PI * 2;
        const r = 20 + Math.random() * 25;
        const sp = 18 + Math.random() * 22;
        cl.add(o.x + Math.cos(a) * r, o.y + 3, o.z + Math.sin(a) * r, Math.cos(a) * sp, 3 + Math.random() * 6, Math.sin(a) * sp, 20, 70 + Math.random() * 50, 18 + Math.random() * 14, 0.4, 0.96, 0.3);
      }
    }
  }

  private flightFx(t: number, dt: number, s0: number): void {
    const ctx = this.ctx;
    // engine point (root-relative): base of stage s0
    const ax = _ax.set(0, 1, 0).applyQuaternion(_q);
    const e = _b.copy(_a).addScaledVector(ax, ROCKET_DIMS.base[s0]);
    const len = s0 ? 40 + Math.min(t, 120) * 0.8 : 35 + Math.min(t, 40) * 3;
    const wid = s0 ? 2.4 : 3.4 + Math.min(t, 30) * 0.12;
    this.plumeAt(e, _q, 1, len, wid);
    const o = this.root.position;
    const ex = e.x + o.x, ey = e.y + o.y, ez = e.z + o.z;
    if (t < 9) this.steam(dt, 1.2 - t / 9);
    // the smoke column: puffs left behind (dense low, sparse high), glowing near the flame
    const alt = _pose.y;
    if (alt < 26000) {
      this.puffAcc += dt;
      const every = (t < 20 ? 0.09 : 0.16) * (this.host.lowQ ? 2.2 : 1);
      const cl = this.host.clouds;
      while (this.puffAcc >= every) {
        this.puffAcc -= every;
        if (cl.free < 20) break;
        const s1 = Math.min(220, 40 + t * 2.4);
        cl.add(ex - ax.x * len * 0.5, ey - ax.y * len * 0.5, ez, -_pose.vx * 0.02, -_pose.vy * 0.02, 0, 8 + t * 0.4, s1, 70 + Math.random() * 30, t < 25 ? 0.9 : 0.3, 0.97, 0.06);
      }
    }
    if (!this.trail && t < ROCKET.sep + 30) {
      this.trailAnchor.position.set(ex, ey, ez);
      this.ctx.engine.scene.add(this.trailAnchor);
      try {
        this.trail = ctx.fx.attachTrail?.(this.trailAnchor, _p.set(0, 0, 0), { fire: 2.5, smoke: 2.5, size: 9, cap: 160 }) ?? null;
      } catch (err) {
        reportError('[rocket] trail failed', err);
      }
    }
    this.trailAnchor.position.set(ex, ey, ez);
    if (t < 40) ctx.fx.borrowLight?.(ex, ey - 20, ez, 10 * (1 - t / 40), 1, 0.6, 0.28, 900);
    if (t < 12) this.shake(0.45 * (1 - t / 12), dt);
    // the ground under the rising rocket: dust ring for the first seconds
    if (t < 5 && Math.random() < 0.5) {
      const a = Math.random() * Math.PI * 2;
      ctx.fx.dust(_p.set(o.x + Math.cos(a) * 60, o.y + 1, o.z + Math.sin(a) * 60), 3, 0xd8c8ae);
    }
  }

  private plumeAt(e: THREE.Vector3, q: THREE.Quaternion, k: number, len: number, wid: number): void {
    const pm = this.plume!;
    pm.visible = k > 0.01;
    pm.position.copy(e);
    pm.quaternion.copy(q);
    pm.scale.set(wid * k, len * k, wid * k);
  }

  private shake(k: number, dt: number): void {
    this.shakeAcc += dt;
    if (this.shakeAcc < 0.2) return;
    this.shakeAcc = 0;
    const cam = this.ctx.engine.camera.position;
    const d = cam.distanceTo(this.root.position);
    const f = 1 - d / 4000;
    if (f > 0) this.ctx.cameraRig.shake(k * f, 0.3);
  }

  private stopTrail(): void {
    this.trail?.stop();
    this.trail = null;
    this.trailAnchor.removeFromParent();
  }

  // ─────────────────────────────── transitions ───────────────────────────────
  private onIgnition(): void {
    const ctx = this.ctx;
    const p = this.local(0, LAYOUT.tableY, 0, new THREE.Vector3());
    ctx.fx.flash?.(p.x, p.y, p.z, 14, 3, 900);
    ctx.events.emit('rocketIgnition', { position: p, site: this.key });
    if (ctx.engine.camera.position.distanceTo(p) < 6000) ctx.events.emit('vibrate', { pattern: [120, 60, 200, 60, 400] });
    try {
      ctx.fx.plume?.({ position: this.local(LAYOUT.trench.x1 + 60, 0, 0, new THREE.Vector3()), kind: 'steam', height: 700, width: 520, life: 150, glow: 0.2, source: 'rocket' });
    } catch {
      /* F10 off */
    }
  }

  private onLiftoff(): void {
    const ctx = this.ctx;
    this.stats.launches++;
    this.sepCycle = -999;
    const p = this.local(0, LAYOUT.tableY, 0, new THREE.Vector3());
    const cam = ctx.engine.camera.position;
    if (cam.distanceTo(p) < 15000) ctx.events.emit('toast', { text: `🚀 LIFT-OFF · ${this.name}`, ms: 2600 });
    try {
      ctx.npcs.film?.(p, true, 150, 1400, 0.7);
      ctx.npcs.cheerAway?.(p, 200, 8, 1600);
    } catch {
      /* C04 off */
    }
    this.host.onLiftoff(this);
  }

  private onSeparation(cyc: number): void {
    const ctx = this.ctx;
    this.sepCycle = cyc;
    trajectory(ROCKET, ROCKET.sep, _pose);
    const s = this.s1;
    if (s.on) this.endPiece(s, false);
    s.on = true;
    s.stage = 0;
    s.t = 0;
    s.x = _pose.x;
    s.y = LAYOUT.tableY + _pose.y;
    s.z = 0;
    s.vx = _pose.vx;
    s.vy = _pose.vy;
    s.q.setFromAxisAngle(ZAX, -_pose.pitch);
    s.w.set(0.3, 0.2, -0.9);
    const [a, b] = ROCKET.fallKm;
    this.fallLx = (a + (b - a) * ((Math.sin(cyc * 12.9898 + this.site.seed) * 43758.5453) % 1 + 1) % 1) * 1000;
    // separation puff + a flash high in the sky
    const o = this.root.position;
    this.host.clouds.add(s.x + o.x, s.y + o.y + 58, o.z, 0, 0, 0, 30, 160, 12, 1, 1, 0.4);
    ctx.fx.flash?.(s.x + o.x, s.y + o.y + 58, o.z, 6, 2, 3000);
    this.attachTrail(s, 0.4, 2.2, 7);
  }

  private attachTrail(s: Piece, fire: number, smoke: number, size: number): void {
    const o = this.root.position;
    s.anchor.position.set(s.x + o.x, s.y + o.y, s.z + o.z);
    this.ctx.engine.scene.add(s.anchor);
    try {
      s.trail = this.ctx.fx.attachTrail?.(s.anchor, _p.set(0, 0, 0), { fire, smoke, size, cap: 120 }) ?? null;
    } catch (err) {
      reportError('[rocket] piece trail failed', err);
    }
  }

  private endPiece(s: Piece, hide = true): void {
    s.on = false;
    s.trail?.stop();
    s.trail = null;
    s.anchor.removeFromParent();
    if (hide && this.batch) {
      const ids = s === this.torch ? this.idP : this.idF;
      this.batch.setVisibleAt(ids[s.stage], false);
    }
  }

  // ─────────────────────────────── free pieces ───────────────────────────────
  private updatePieces(dt: number): void {
    if (this.s1.on) this.updateStage1(dt);
    for (const p of this.bits) if (p.on) this.updateBit(p, dt);
    if (this.torch.on) this.updateTorch(dt);
  }

  /** Stage 1 after separation: the Bézier fall to its impact point, tumbling, smoke trail. */
  private updateStage1(dt: number): void {
    const s = this.s1;
    s.t += dt;
    const u = Math.min(1, s.t / ROCKET.fallS);
    trajectory(ROCKET, ROCKET.sep, _pose);
    const sx = _pose.x, sy = LAYOUT.tableY + _pose.y;
    let gy = 0;
    try {
      gy = this.ctx.world.groundHeightAt(this.root.position.x + this.fallLx, this.root.position.z) - this.root.position.y;
    } catch {
      gy = 0;
    }
    if (!(gy === gy)) gy = 0;
    fallPoint(sx, sy, _pose.vx, _pose.vy, this.fallLx, gy, u, _fall);
    s.x = _fall.x;
    s.y = _fall.y;
    _q2.setFromAxisAngle(_v.copy(s.w).normalize(), s.w.length() * dt);
    s.q.premultiply(_q2);
    this.drivePiece(s, this.idF);
    if (u >= 1) {
      this.crash(s, 140, 'huge');
      this.endPiece(s);
    }
  }

  /** Breakup pieces: ballistic, tumbling, burning. */
  private updateBit(s: Piece, dt: number): void {
    s.t += dt;
    s.vy -= 9.81 * dt;
    const k = Math.exp(-0.05 * dt);
    s.vx *= k;
    s.vz *= k;
    s.vy *= k;
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    s.z += s.vz * dt;
    _q2.setFromAxisAngle(_v.copy(s.w).normalize(), s.w.length() * dt);
    s.q.premultiply(_q2);
    this.drivePiece(s, this.idF);
    const o = this.root.position;
    let gy = -1e9;
    try {
      gy = this.ctx.world.groundHeightAt(s.x + o.x, s.z + o.z) - o.y;
    } catch {
      /* none */
    }
    if (s.y < gy + 2) {
      this.crash(s, s.big ? 90 : 60, 'huge');
      this.endPiece(s);
    } else if (s.t > 70) this.endPiece(s);
  }

  /** Piece centre → stage instance matrix + its trail anchor. */
  private drivePiece(s: Piece, ids: number[]): void {
    const b = this.batch;
    const len = ROCKET_DIMS.len[s.stage];
    _v.set(0, 1, 0).applyQuaternion(s.q);
    _p.set(s.x, s.y, s.z).addScaledVector(_v, -len / 2);
    if (b) {
      _m.compose(_p, s.q, _one);
      b.setMatrixAt(ids[s.stage], _m);
      b.setVisibleAt(ids[s.stage], true);
    }
    const o = this.root.position;
    s.anchor.position.set(s.x + o.x, s.y + o.y, s.z + o.z);
  }

  /** A piece hits the ground: a blast (when near enough to matter), a smoke plume. */
  private crash(s: Piece, radius: number, tier: 'medium' | 'huge'): void {
    const ctx = this.ctx;
    const o = this.root.position;
    const p = _a.set(s.x + o.x, s.y + o.y, s.z + o.z);
    const d = ctx.engine.camera.position.distanceTo(p);
    if (d > 14000) return;
    try {
      ctx.fx.blast?.({ position: p, tier, radius, fireball: radius * 0.55, impulse: 22, source: 'rocket.stage', sourceRef: this });
      ctx.fx.plume?.({ position: p, kind: 'smoke', height: 600, width: 260, life: 120, glow: 0.8, source: 'rocket' });
    } catch (err) {
      reportError('[rocket] stage crash failed', err);
    }
    ctx.events.emit('rocketExplode', { position: p.clone(), radius, site: this.key, where: 'stage' });
  }

  // ─────────────────────────────── explosions ───────────────────────────────
  /** Anything hit the rocket: pad apocalypse or mid-air breakup. */
  boom(where: 'pad' | 'air', hit: DamageHit | null): void {
    if (this.disposed || this.hidden || this.deadPad) return;
    void hit;
    if (where === 'air') {
      if (!this.flying) return;
      this.airBreakup();
    } else {
      if (!this.padRocket) return;
      this.padApocalypse();
    }
  }

  private airBreakup(): void {
    const ctx = this.ctx;
    const cyc = this.cycle;
    this.deadAirCycle = cyc;
    this.stats.airBooms++;
    this.stopTrail();
    this.plume!.visible = false;
    trajectory(ROCKET, Math.max(0, this.tau), _pose);
    const base = _a.set(_pose.x, LAYOUT.tableY + _pose.y, 0);
    _q.setFromAxisAngle(ZAX, -_pose.pitch);
    _v.set(0, 1, 0).applyQuaternion(_q);
    const o = this.root.position;
    const s0 = this.sepCycle === cyc ? 1 : 0;
    for (let k = s0; k < 3; k++) {
      const s = this.bits[k];
      if (s.on) this.endPiece(s, false);
      const mid = ROCKET_DIMS.base[k] + ROCKET_DIMS.len[k] / 2;
      s.on = true;
      s.stage = k;
      s.t = 0;
      s.big = k === 0;
      s.x = base.x + _v.x * mid;
      s.y = base.y + _v.y * mid;
      s.z = base.z;
      s.vx = _pose.vx * 0.55 + (Math.random() - 0.5) * 60;
      s.vy = _pose.vy * 0.55 + (Math.random() - 0.3) * 50;
      s.vz = (Math.random() - 0.5) * 70;
      s.q.copy(_q);
      s.w.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize().multiplyScalar(0.8 + Math.random() * 1.6);
      this.attachTrail(s, 2.4, 2.4, 9);
    }
    const p = new THREE.Vector3(base.x + _v.x * 60 + o.x, base.y + _v.y * 60 + o.y, o.z);
    const vel = new THREE.Vector3(_pose.vx * 0.5, _pose.vy * 0.5, 0);
    const A = ROCKET.airBlast;
    try {
      ctx.fx.blast?.({ position: p, velocity: vel, tier: 'huge', radius: A.radius, fireball: A.fireball, impulse: A.impulse, source: 'rocket', sourceRef: this });
      ctx.fx.flash?.(p.x, p.y, p.z, 22, 2.5, 6000);
    } catch (err) {
      reportError('[rocket] air blast failed', err);
    }
    this.host.debris.burst(p, this.host.lowQ ? 14 : 26, 90, vel, 1.2);
    for (let k = 0; k < 14; k++)
      this.host.clouds.add(p.x + (Math.random() - 0.5) * 80, p.y + (Math.random() - 0.5) * 80, p.z + (Math.random() - 0.5) * 80, vel.x * 0.3 + (Math.random() - 0.5) * 60, vel.y * 0.3 + (Math.random() - 0.5) * 60, (Math.random() - 0.5) * 60, 30, 150 + Math.random() * 80, 40, 1, 0.55, 0.5);
    this.host.onExplode(this, 'air', p);
  }

  private padApocalypse(): void {
    const ctx = this.ctx;
    this.deadPad = true;
    this.deadT = 0;
    this.stats.padBooms++;
    this.stopTrail();
    this.hF?.unregister();
    this.hF = null;
    this.hP?.unregister();
    this.hP = null;
    this.bodyF?.setEnabled(false);
    this.bodyP?.setEnabled(false);
    this.plume!.visible = false;
    const t = this.tau;
    const onCrawler = t >= ROCKET.rollout;
    const z = onCrawler ? -ROCKET.rolloutS + (t - ROCKET.rollout) : 0;
    const B = this.cfg();
    const p = this.local(0, LAYOUT.tableY + 45, z, new THREE.Vector3());
    // the fireball: a nuke-sized blast + staggered secondaries up the stack
    try {
      ctx.fx.blast?.({ position: p, tier: 'huge', radius: B.radius, fireball: B.fireball, impulse: B.impulse, source: 'rocket', sourceRef: this });
      ctx.fx.flash?.(p.x, p.y, p.z, 40, 3.5, 9000);
      ctx.features.shockwave?.spawn({ position: p.clone(), tier: 'huge', reach: B.ring, inner: B.radius, source: 'rocket', strength: 0.9 });
    } catch (err) {
      reportError('[rocket] pad blast failed', err);
    }
    this.host.secondary(this, [
      { at: 0.25, x: 0, y: LAYOUT.tableY + 8, z, r: 140 },
      { at: 0.6, x: 0, y: LAYOUT.tableY + 95, z, r: 160 },
      { at: 1.1, x: 35, y: 6, z: z + 10, r: 120 },
      { at: 1.6, x: LAYOUT.trench.x1, y: 4, z: 0, r: 110 },
    ]);
    // the service tower peels apart: falls away from the blast, then its top breaks off
    try {
      const tw = this.tower;
      if (tw) {
        const dir = this.rel(-1, 0, 0, new THREE.Vector3()).normalize();
        if (tw.topple) tw.topple(dir, { segment: 1, tilt0: 0.05, omega0: 0.25 });
        else tw.breakSegment(1);
        this.host.later(1.4, () => {
          if (this.tower?.alive(5)) this.tower.breakSegment(5);
        });
      }
    } catch (err) {
      reportError('[rocket] tower collapse failed', err);
    }
    // the tank farm chains for half a minute
    this.host.later(0.7, () => {
      try {
        const f = this.farm;
        if (f) ctx.features.chain?.ignite(f);
      } catch (err) {
        reportError('[rocket] tank farm ignite failed', err);
      }
    });
    // the stacking hall takes the blast wave
    this.host.later(1.9, () => {
      const h = this.hall;
      if (h && h.alive(1) && Math.random() < 0.75) h.breakSegment(1);
    });
    // stage 2: a burning, spinning torch skidding across the desert
    this.launchTorch(z);
    // stage 1 + 3 vanish into the fireball; burning debris rains for ~20 s over ~3 km
    this.hideRocket(this.idP.filter((_, k) => k !== 1));
    this.host.debris.burst(p, this.host.lowQ ? ROCKET.debrisLow : ROCKET.debris, 130, null, 1.4);
    // the cloud: a wall of dust / smoke rolling out
    const cl = this.host.clouds;
    for (let k = 0; k < 60 && cl.free > 30; k++) {
      const a = (k / 60) * Math.PI * 2;
      const sp = 60 + Math.random() * 50;
      cl.add(p.x + Math.cos(a) * 60, this.root.position.y + 6, p.z + Math.sin(a) * 60, Math.cos(a) * sp, 4 + Math.random() * 8, Math.sin(a) * sp, 40, 160 + Math.random() * 90, 30 + Math.random() * 20, 0.6, 0.62, 0.22);
    }
    try {
      ctx.fx.plume?.({ position: this.local(0, 0, 0, new THREE.Vector3()), kind: 'mushroom', height: 2600, width: 1100, life: 300, glow: 1.2, source: 'rocket' });
    } catch {
      /* F10 off */
    }
    try {
      ctx.npcs.scare?.(this.local(0, 0, LAYOUT.stands.z, _b), 900);
    } catch {
      /* C04 off */
    }
    this.host.onExplode(this, 'pad', p);
  }

  private cfg(): typeof ROCKET.padBlast {
    return ROCKET.padBlast;
  }

  /** Stage 2 of the pad rocket flies off sideways, lands, skids with its engine still burning. */
  private launchTorch(z: number): void {
    const s = this.torch;
    if (s.on) this.endPiece(s, false);
    const T = ROCKET.torch;
    const mid = ROCKET_DIMS.base[1] + ROCKET_DIMS.len[1] / 2;
    const p = this.rel(0, LAYOUT.tableY + mid, z, _a);
    // away from the tower and the stands: site +X-ish with a seeded wobble
    const a = (Math.random() - 0.5) * 1.4;
    const d = this.rel(Math.cos(a), 0, Math.sin(a) * 0.7 - 0.3, _v).normalize();
    s.on = true;
    s.stage = 1;
    s.t = 0;
    s.x = p.x;
    s.y = p.y;
    s.z = p.z;
    s.vx = d.x * T.speed;
    s.vy = 32;
    s.vz = d.z * T.speed;
    s.q.identity();
    // spin: tumbling end over end about the horizontal axis across the flight
    s.w.set(-d.z, 0, d.x).multiplyScalar(2.6);
    this.torchFire = 0;
    this.attachTrail(s, 3, 2.6, 8);
  }

  private updateTorch(dt: number): void {
    const ctx = this.ctx;
    const s = this.torch;
    const T = ROCKET.torch;
    s.t += dt;
    const o = this.root.position;
    let gy = -1e9;
    try {
      gy = ctx.world.groundHeightAt(s.x + o.x, s.z + o.z) - o.y;
    } catch {
      /* none */
    }
    const h = Math.sqrt(s.vx * s.vx + s.vz * s.vz) || 1;
    const hx = s.vx / h, hz = s.vz / h;
    const thrust = s.t < T.thrustS ? T.thrust : 0;
    const grounded = s.y <= gy + R + 0.5;
    if (grounded) {
      s.y = gy + R;
      if (s.vy < 0) s.vy = -s.vy * 0.25;
      const sp = Math.max(0, h + (thrust - T.friction) * dt);
      s.vx = hx * sp;
      s.vz = hz * sp;
      // lying down, spinning about the vertical axis as it skids
      _q.setFromUnitVectors(UP, _p.set(hx, 0, hz));
      _q2.setFromAxisAngle(UP, Math.sin(s.t * 1.7) * 0.6);
      s.q.slerp(_q.premultiply(_q2), Math.min(1, dt * 4));
      this.torchFire += dt;
      if (this.torchFire > 0.18) {
        this.torchFire = 0;
        const p = this.dmgTick.position.set(s.x + o.x, gy + o.y + 0.5, s.z + o.z);
        try {
          ctx.damage?.apply(this.dmgTick);
          ctx.fx.fuelFire?.({ position: p, size: 5, duration: 18, onWater: false });
          ctx.fx.dust(p, 2.2, 0xd8c8ae);
          ctx.fx.gouge?.(_b.set(p.x - hx * 6, p.y, p.z - hz * 6), p, 4);
        } catch (err) {
          reportError('[rocket] torch tick failed', err);
        }
      }
    } else {
      s.vx += hx * thrust * dt;
      s.vz += hz * thrust * dt;
      s.vy -= 9.81 * dt;
      _q2.setFromAxisAngle(_v.copy(s.w).normalize(), s.w.length() * dt);
      s.q.premultiply(_q2);
    }
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    s.z += s.vz * dt;
    this.drivePiece(s, this.idP);
    if (s.trail && s.t > T.thrustS + 2) s.trail.setIntensity(1.2, 2, 6);
    if ((grounded && h < 3) || s.t > 30) {
      this.crash(s, 70, 'huge');
      this.endPiece(s);
    }
  }

  // ─────────────────────────────── reset / hide / dispose ───────────────────────────────
  /** Rebuild after a pad apocalypse; the cycle restarts on the pad (venting). */
  restore(clock: number): void {
    const ctx = this.ctx;
    this.deadPad = false;
    this.deadAirCycle = -999;
    this.sepCycle = -999;
    for (const p of [this.s1, this.torch, ...this.bits]) if (p.on) this.endPiece(p, false);
    this.stopTrail();
    try {
      this.tower?.restore();
      this.hall?.restore();
    } catch (err) {
      reportError('[rocket] structure restore failed', err);
    }
    this.restPoses();
    this.hideRocket(this.idF);
    this.setTau(clock, -LaunchSite.pre());
    try {
      if (this.farm) ctx.features.chain?.restore(this.farm);
    } catch {
      /* chain off */
    }
  }

  setHidden(on: boolean): void {
    if (this.hidden === on) return;
    this.hidden = on;
    this.root.visible = !on;
    if (on) {
      this.bodyF?.setEnabled(false);
      this.bodyP?.setEnabled(false);
      this.stopTrail();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const ctx = this.ctx;
    this.stopTrail();
    for (const p of [this.s1, this.torch, ...this.bits]) if (p.on) this.endPiece(p, false);
    this.hF?.unregister();
    this.hP?.unregister();
    this.hF = this.hP = null;
    try {
      this.tower?.unregister();
      this.hall?.unregister();
    } catch (err) {
      reportError('[rocket] structure unregister failed', err);
    }
    this.tower = this.hall = null;
    const w = ctx.physics.world;
    for (const c of this.cols) if (w.colliders.contains(c.handle)) w.removeCollider(c, false);
    this.cols.length = 0;
    for (const b of [this.bodyF, this.bodyP]) if (b && w.bodies.contains(b.handle)) w.removeRigidBody(b);
    this.bodyF = this.bodyP = null;
    for (const id of this.crowdIds) ctx.npcs.removeCrowdArea?.(id);
    this.crowdIds.length = 0;
    try {
      if (this.farm) {
        // a destroyed complex comes back whole on the next visit (S12): no burn memory for its tank farm
        if (this.deadPad) ctx.features.chain?.restore(this.farm);
        ctx.features.chain?.removeSite?.(this.farm);
      }
    } catch (err) {
      reportError('[rocket] tank farm remove failed', err);
    }
    this.farm = null;
    this.batch?.dispose();
    this.batch = null;
    this.root.removeFromParent();
  }
}

export { SITE };
