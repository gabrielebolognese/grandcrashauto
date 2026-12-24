import * as THREE from 'three';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { missileModel } from '../../missiles/Launchers';
import { LAUNCHER_TYPES, type LauncherKind, type LauncherType } from '../../missiles/types';
import type { FlightStep, WeaponDef, WeaponFireContext, WeaponHost, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { BusterCam } from './BusterCam';
import { CM } from './config';
import { CAR_MISSILE_IDS, carMissileDefs, type MissileHooks } from './defs';
import { Mark } from './Mark';
import { Rack, RIPPLE } from './Rack';
import { MissileSound } from './sound';
import { fleetSource, trafficSource } from './targets';
import './carmissiles.css';
import { len2 } from '../../core/math';

const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _a = new THREE.Vector3();
const _t = new THREE.Vector3();
const _hv = new THREE.Vector3();
const _s = new THREE.Vector3();
const _n = new THREE.Vector3();
const _q = new THREE.Quaternion();
const IDS = new Set<string>(CAR_MISSILE_IDS);

/** A rear launch in flight (scripted 180° loop over the car, then the guidance). */
interface RearRec {
  on: boolean;
  i: number;
  seq: number;
  fwd: THREE.Vector3;
  label: string;
  target: WeaponTarget | null;
}

/** A bunker buster in flight. phase 0 climb + cruise · 1 tip-over · 2 dive. */
interface BustRec {
  on: boolean;
  i: number;
  seq: number;
  aim: THREE.Vector3;
  roof: boolean;
  apex: number;
  trig: number;
  vertical: boolean;
  phase: number;
  tTip: number;
  v: number;
  cam: boolean;
  player: boolean;
}

/** A static aim point on a structure (building locks fly at the wall on the aim ray, not the centre of the block). */
interface PointTarget extends WeaponTarget {
  src: WeaponTarget | null;
}

/** Rotate unit `dir` toward unit `want` by at most `max` rad (in place). */
function turnToward(dir: THREE.Vector3, want: THREE.Vector3, max: number): void {
  const c = THREE.MathUtils.clamp(dir.dot(want), -1, 1);
  const ang = Math.acos(c);
  if (ang <= max || ang < 1e-5) {
    dir.copy(want);
    return;
  }
  _a.crossVectors(dir, want);
  if (_a.lengthSq() < 1e-10) _a.set(want.z, 0, -want.x);
  if (_a.lengthSq() < 1e-10) _a.set(1, 0, 0);
  dir.applyAxisAngle(_a.normalize(), max).normalize();
}

/**
 * X02 · CAR MISSILES (docs/part4/X02.md). Any car is a missile truck: three X01 launchers (defs.ts) fired from a
 * roof rack that unfolds when one of them (or any launcher) is picked. Homing: lock (red box, faster beeps, 1.5 km
 * ground / 4 km air), four tubes reloading one by one, rear launch (B held: a 0.8 s loop over the car, then the
 * guidance onto what is behind). Salvo: 8 rockets rippled over 1.2 s onto a 30 × 40 m ellipse around the crosshair
 * (or the road ahead), cars flip (X01 upBias), coloured flares after dark. Bunker buster: ALT marks a roof (the red
 * disc), FIRE: climb, hang, tip over, dive at 260 m/s through the roof (6 m) before a 45 m blast, MISSILE CAM ride.
 * Spectacular extra: a deployed rack COOKS OFF when the car explodes (its four missiles leave in every direction).
 */
export class CarMissiles implements FeatureSystem, MissileHooks {
  readonly name = 'carmissiles';
  w: Weapons | null = null;
  readonly rack = new Rack();
  readonly sound: MissileSound;
  readonly cam: BusterCam;
  mark: Mark | null = null;
  private defs: WeaponDef[] = [];
  private foldT = 0;
  private wasDeploy = 0;
  private offs: (() => void)[] = [];
  private rear: RearRec[] = [];
  private bust: BustRec[] = [];
  private points: PointTarget[] = [];
  private pointHead = 0;
  /** `rearlaunch`: the next homing launch is a rear launch even without B held. */
  private forceRearT = 0;
  private markHeld = false;
  private markRoof = false;
  /** The live designator point / normal (own vectors: designate() uses the module temps inside). */
  private mk = new THREE.Vector3();
  private mkN = new THREE.Vector3();
  private exploded = false;
  private cook = { n: 0, t: 0, pos: [0, 1, 2, 3].map(() => new THREE.Vector3()), dir: [0, 1, 2, 3].map(() => new THREE.Vector3()), vel: new THREE.Vector3() };
  private cookHost: WeaponHost;
  private salvo = {
    k: 0, t: -9, aim: new THREE.Vector3(), fwd: new THREE.Vector3(0, 0, 1), side: new THREE.Vector3(1, 0, 0), flip: 1, ground: true,
  };
  /** Acceptance logs (agent state + `carmissiles info`). */
  readonly log = {
    salvo: { fired: 0, hits: 0, inside40: 0, maxOff: 0, speedKmh: 0 },
    buster: { launched: 0, roof: false, roofY: 0, impactY: 0, depth: 0, d01Radius: 0, hit: false },
    rear: { launched: 0, target: '', hit: false, hitDist: -1 },
    cookOffs: 0,
  };

  constructor(private ctx: GameContext) {
    this.sound = new MissileSound(ctx);
    this.cam = new BusterCam(ctx, () => this.w);
    for (let k = 0; k < 8; k++) this.rear.push({ on: false, i: -1, seq: -1, fwd: new THREE.Vector3(), label: '', target: null });
    for (let k = 0; k < 3; k++) {
      this.bust.push({ on: false, i: -1, seq: -1, aim: new THREE.Vector3(), roof: false, apex: 0, trig: 0, vertical: false, phase: 0, tTip: 0, v: 0, cam: false, player: true });
    }
    for (let k = 0; k < 16; k++) {
      const pt = {
        key: 'wall', kind: 'building', label: '', pos: new THREE.Vector3(), vel: new THREE.Vector3(), radius: 3, heat: 0.15, stealth: 0, src: null,
        alive: () => false,
      } as PointTarget;
      pt.alive = () => !!pt.src && pt.src.alive();
      this.points.push(pt);
    }
    const cookVel = this.cook.vel;
    this.cookHost = {
      id: 'player.car.cookoff', kind: 'car', team: 'player', object: this.rack.base, mounts: [], aim: 'hybrid',
      velocity: (out) => out.copy(cookVel), excludeBody: null,
    };
    this.rack.onClack = () => {
      this.sound.clack(this.rack.topWorld(_s));
      ctx.cameraRig.shake(0.06, 0.12);
      ctx.events.emit('vibrate', { pattern: 18 });
    };
    this.attach();
  }

  /** X01 is created before us (same slot, lower order): register the defs at once so saved loadouts resolve them. */
  private attach(): void {
    if (this.w) return;
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w || typeof w.registerWeapon !== 'function') return;
    this.w = w;
    this.defs = carMissileDefs(this);
    for (const d of this.defs) w.registerWeapon(d);
  }

  init(): void {
    this.attach();
    const { ctx } = this;
    const w = this.w;
    if (w) {
      w.registerTargetSource(trafficSource(ctx));
      w.registerTargetSource(fleetSource(ctx));
      // the missile models (src/missiles/Launchers.ts missileModel, own sizes): one instanced mesh each in X01's pool
      const homing: LauncherType = { ...LAUNCHER_TYPES.quad, kind: 'x02homing' as LauncherKind, missileLen: 1.6, missileR: 0.09, missile: 0xf4f1e8, tip: 0xff7a6b };
      const buster: LauncherType = { ...LAUNCHER_TYPES.duo, kind: 'x02buster' as LauncherKind, missileLen: 4.2, missileR: 0.35, missile: 0x5d6470, tip: 0xffd23f };
      const hm = missileModel(homing).children[0] as THREE.Mesh;
      const bm = missileModel(buster).children[0] as THREE.Mesh;
      w.models?.addModel('carMissile', hm.geometry, hm.material as THREE.Material, 1, false, 32);
      w.models?.addModel('buster', bm.geometry, bm.material as THREE.Material, 1, false, 8);
    }
    this.rack.build();
    this.mark = new Mark(ctx.engine.scene);
    // the rack (shadow-casting, vertex colours, no uv) and the additive mark compile behind the loading bar
    warmMaterials(ctx, [
      { material: this.rack.mat, shadow: true, geometry: this.rack.base.geometry },
      { material: this.mark.mat, geometry: this.mark.mesh.geometry },
    ]);
    const clear = () => this.clear();
    this.offs.push(
      ctx.events.on('carReset', (e) => void (e.keepScene || clear())),
      ctx.events.on('controlChanged', clear),
      ctx.events.on('weaponHit', (e) => this.onHit(e.weapon, e.position)),
      ctx.events.on('damage.hit', (e) => {
        if (e.input.source === 'weapons.bunkerBuster') this.log.buster.d01Radius = e.input.radius;
      }),
      ctx.events.on('originShift', ({ delta }) => {
        const dx = delta.x, dz = delta.z;
        this.mark?.shift(dx, dz);
        this.cam.shift(dx, dz); // T1 hook (HEALTH-277): BusterCam.shift was never called (the blast hold drifted from a stale spot)
        this.salvo.aim.x -= dx;
        this.salvo.aim.z -= dz;
        for (const b of this.bust) {
          b.aim.x -= dx;
          b.aim.z -= dz;
        }
        for (const pt of this.points) {
          pt.pos.x -= dx;
          pt.pos.z -= dz;
        }
        for (const p of this.cook.pos) {
          p.x -= dx;
          p.z -= dz;
        }
      }),
    );
  }

  /** Reset / Become: nothing scripted in flight (X01 clears the projectiles), the mark goes, the rack folds. */
  private clear(): void {
    for (const r of this.rear) r.on = false;
    for (const b of this.bust) b.on = false;
    this.mark?.clear();
    this.markHeld = false;
    this.cam.stop();
    this.cook.n = 0;
    this.forceRearT = 0;
    this.rack.hide();
    this.wasDeploy = 0;
  }

  // ───────────────────────────── helpers ─────────────────────────────
  private isPlayerCar(host: WeaponHost | null | undefined): boolean {
    return !!host && host.id === 'player.car';
  }

  /** The launch point / direction for this shot: a rack tube (unfolding it at once if needed) or X01's muzzle. */
  private launchPoint(fc: WeaponFireContext, tube: number, outP: THREE.Vector3, outD: THREE.Vector3): boolean {
    if (this.isPlayerCar(fc.host) && this.rack.on) {
      if (!this.rack.ready) this.snapUp();
      if (tube < 0 ? this.rack.centre(outP, outD) : this.rack.tube(tube, outP, outD)) return true;
    }
    outP.copy(fc.muzzle);
    outD.copy(fc.dir);
    return false;
  }

  /** Fired before the rack finished unfolding: it snaps up (clack). */
  private snapUp(): void {
    this.foldT = CM.rack.foldDelayS;
    while (!this.rack.ready && this.rack.on) this.rack.update(1, true);
  }

  /** Launch feel: flash, smoke out of the tube + the backblast, recoil (nose up), shake, buzz, sound, the event. */
  private launchFx(def: WeaponDef, host: WeaponHost, p: THREE.Vector3, d: THREE.Vector3, k: number): void {
    const { ctx } = this;
    const w = this.w!;
    ctx.fx.flash?.(p.x, p.y, p.z, 14 * k, 10, 12 * k); // decay = a rate (1/s)
    ctx.fx.smoke(p, 0.25 * k);
    _s.copy(p).addScaledVector(d, -2.4 * Math.max(1, k));
    ctx.fx.smoke(_s, 0.45 * k);
    if (this.isPlayerCar(host)) {
      this.recoil(k);
      ctx.cameraRig.shake(0.07 * k, 0.15);
      ctx.events.emit('vibrate', { pattern: k > 1.5 ? [40, 20, 60] : 28 });
    }
    w.sound.shot(def.sound, p, 1);
    w.shots++;
    ctx.events.emit('weaponFired', { weapon: def.id, host: host.kind, position: p, dir: d, mount: 'pod', team: host.team });
  }

  /** Rack recoil: a pitch-up couple on the chassis (CONFIG rack.recoil m/s at the nose × k). */
  private recoil(k: number): void {
    const v = this.ctx.vehicle;
    const b = v.chassis;
    if (!b || !v.visual) return;
    try {
      const m = b.mass();
      const half = v.state.rigLength ? v.state.rigLength * 0.5 : v.visual.dims.halfExtents.z;
      const j = CM.rack.recoil * k * m * 0.18;
      const c = b.translation();
      const f = v.state.forward;
      b.applyImpulseAtPoint({ x: 0, y: j, z: 0 }, { x: c.x + f.x * half, y: c.y + f.y * half, z: c.z + f.z * half }, true);
      b.applyImpulseAtPoint({ x: 0, y: -j, z: 0 }, { x: c.x - f.x * half, y: c.y - f.y * half, z: c.z - f.z * half }, true);
    } catch {
      /* body gone */
    }
  }

  /**
   * Velocity-compensated launch direction: the rocket's velocity (inherit + dir × speed) points at `to` from `from`.
   */
  private solveDir(from: THREE.Vector3, to: THREE.Vector3, inherit: THREE.Vector3, speed: number, out: THREE.Vector3): THREE.Vector3 {
    out.copy(to).sub(from);
    const len = out.length();
    if (len < 0.5) return out.set(0, 0, 1);
    out.multiplyScalar(1 / len);
    const ui = out.dot(inherit);
    const disc = ui * ui - inherit.lengthSq() + speed * speed;
    if (disc <= 0) return out;
    const k = ui + Math.sqrt(disc);
    return out.multiplyScalar(k).sub(inherit).normalize();
  }

  /** A building / structure lock: the wall point on the line to it (the missile hits the face you see). */
  private wallPoint(t: WeaponTarget, host: WeaponHost): WeaponTarget {
    const w = this.w!;
    _p.copy(w.aimOrigin);
    _d.copy(t.pos).sub(_p);
    const dist = _d.length();
    if (dist < 2) return t;
    _d.multiplyScalar(1 / dist);
    let reach = -1;
    const hit = w.hitscan(_p, _d, dist + t.radius, host.excludeBody ?? null);
    if (hit) reach = hit.distance;
    const dr = this.ctx.damage?.raycast(_p, _d, dist + t.radius);
    if (dr && (reach < 0 || dr.dist < reach)) reach = dr.dist;
    if (reach < 0) return t;
    const pt = this.points[this.pointHead++ % this.points.length];
    pt.pos.copy(_p).addScaledVector(_d, reach + 0.6);
    pt.vel.set(0, 0, 0);
    pt.kind = t.kind;
    pt.label = t.label;
    pt.key = t.key;
    pt.src = t;
    return pt;
  }

  /** Rear launch wanted: look back held (B) in the car, or the `rearlaunch` command. */
  private rearWanted(host: WeaponHost): boolean {
    if (!this.isPlayerCar(host)) return false;
    return this.forceRearT > 0 || !!this.ctx.input.state.lookBack;
  }

  // ───────────────────────────── fire (X01 custom) ─────────────────────────────
  fireHoming(fc: WeaponFireContext): void {
    const w = this.w;
    if (!w) return;
    const host = fc.host;
    let tgt = fc.target;
    if (tgt && (tgt.kind === 'building' || tgt.kind === 'structure') && CM.homing.wallAim) tgt = this.wallPoint(tgt, host);
    const tube = this.isPlayerCar(host) ? this.rack.nextTube() : 0;
    this.launchPoint(fc, tube, _p, _d);
    host.velocity(_hv);
    const i = w.spawnProjectile({ weapon: fc.def, position: _p, dir: _d, inherit: _hv, target: tgt, host, exclude: host.excludeBody ?? null, power: fc.power });
    if (i < 0) return;
    if (this.rearWanted(host)) {
      const r = this.rear.find((x) => !x.on) ?? this.rear[0];
      r.on = true;
      r.i = i;
      r.seq = w.lastSeq;
      const f = this.ctx.vehicle.state.forward;
      r.fwd.set(f.x, 0, f.z);
      if (r.fwd.lengthSq() < 1e-4) r.fwd.set(0, 0, 1);
      r.fwd.normalize();
      r.target = tgt;
      r.label = tgt?.label ?? 'whatever is behind';
      this.log.rear.launched++;
      this.log.rear.target = r.label;
      this.log.rear.hit = false;
      this.log.rear.hitDist = -1;
      this.forceRearT = 0;
    }
    this.launchFx(fc.def, host, _p, _d, 1);
  }

  fireSalvo(fc: WeaponFireContext): void {
    const w = this.w;
    if (!w) return;
    const host = fc.host;
    const S = this.salvo;
    if (w.clock - S.t > 0.5) this.startSalvo(fc);
    S.t = w.clock;
    const k = S.k++;
    // a MARCHING CARPET over the ellipse: four pairs walking away from the car, alternating sides of the road; the
    // two rockets of a pair land 7 m / 0.15 s apart (X01 merges them into one fireball: 4 per salvo, every rocket
    // still damages and throws cars), the pairs 12 m apart along the line of fire
    const kk = k % 8;
    const j = kk >> 1;
    const within = kk & 1 ? 1 : -1;
    const L = CM.salvo.length, W = CM.salvo.width;
    const ac = (-0.375 + 0.25 * j) * L; // pair centres −15, −5, 5, 15 m (40 m carpet)
    const sideW = 0.33 * W * Math.sqrt(Math.max(0, 1 - (ac / (L * 0.5)) ** 2)); // the zigzag follows the ellipse
    const along = ac + within + (Math.random() - 0.5) * 2;
    const across = (j % 2 === 0 ? -1 : 1) * S.flip * sideW + within * 3 + (Math.random() - 0.5) * 2;
    _t.copy(S.aim).addScaledVector(S.fwd, along).addScaledVector(S.side, across);
    if (S.ground) _t.y = w.hs.groundAt(_t.x, _t.z);
    this.launchPoint(fc, RIPPLE[k % 4], _p, _d);
    host.velocity(_hv);
    const speed = fc.def.projectile.speed;
    // a moving target (lock / agent aim): lead it by the time of flight
    if (fc.target) _t.addScaledVector(fc.target.vel, _p.distanceTo(_t) / speed);
    this.solveDir(_p, _t, _hv, speed, _d);
    const i = w.spawnProjectile({ weapon: fc.def, position: _p, dir: _d, inherit: _hv, host, exclude: host.excludeBody ?? null, power: fc.power });
    if (i < 0) return;
    this.log.salvo.fired++;
    this.launchFx(fc.def, host, _p, _d, 0.45);
  }

  /** A new salvo: the aim point (crosshair hit within 800 m, else the road ahead), its frame, the counters. */
  private startSalvo(fc: WeaponFireContext): void {
    const w = this.w!;
    const S = this.salvo;
    const host = fc.host;
    S.k = 0;
    S.flip = Math.random() < 0.5 ? -1 : 1;
    S.ground = true;
    const L = this.log.salvo;
    L.fired = L.hits = L.inside40 = 0;
    L.maxOff = 0;
    L.speedKmh = Math.round(this.ctx.vehicle.state.speedKmh ?? 0);
    if (w.override) {
      S.aim.copy(fc.aim);
      S.ground = Math.abs(S.aim.y - w.hs.groundAt(S.aim.x, S.aim.z)) < 4;
    } else {
      const hit = w.hitscan(w.aimOrigin, w.aimDir, CM.salvo.range, host.excludeBody ?? null);
      if (hit) {
        S.aim.copy(hit.point);
        S.ground = hit.normal.y > 0.7;
      } else {
        // nothing in the crosshair: carpet the road ahead (further at speed)
        _v.set(w.aimDir.x, 0, w.aimDir.z);
        if (_v.lengthSq() < 1e-4) _v.set(0, 0, 1);
        _v.normalize();
        const sp = Math.abs(this.ctx.vehicle.state.speed ?? 0);
        const D = THREE.MathUtils.clamp(CM.salvo.ahead[0] + sp * 2.5, CM.salvo.ahead[0], CM.salvo.ahead[1]);
        S.aim.copy(w.aimOrigin).addScaledVector(_v, D);
        S.aim.y = w.hs.groundAt(S.aim.x, S.aim.z);
      }
    }
    S.fwd.set(S.aim.x - fc.muzzle.x, 0, S.aim.z - fc.muzzle.z);
    if (S.fwd.lengthSq() < 1) S.fwd.set(w.aimDir.x, 0, w.aimDir.z);
    if (S.fwd.lengthSq() < 1e-6) S.fwd.set(0, 0, 1);
    S.fwd.normalize();
    S.side.crossVectors(UP, S.fwd).normalize();
  }

  fireBuster(fc: WeaponFireContext): void {
    const w = this.w;
    if (!w) return;
    const host = fc.host;
    const mark = this.mark;
    const b = this.bust.find((x) => !x.on) ?? this.bust[0];
    // the target: the mark, else whatever the crosshair designates right now (snapped onto a roof)
    if (mark?.active && mark.state >= 1 && this.isPlayerCar(host)) {
      b.aim.copy(mark.point);
      b.roof = this.markRoof;
    } else if (this.isPlayerCar(host) || w.host === host) {
      b.roof = this.designate(b.aim, this.mkN);
      mark?.set(b.aim, this.mkN, 2);
      this.markRoof = b.roof;
    } else {
      b.aim.copy(fc.aim);
      b.roof = false;
    }
    if (mark?.active && this.isPlayerCar(host)) mark.state = 2;
    this.launchPoint(fc, -1, _p, _d);
    // a steep launch toward the mark's bearing
    _v.set(b.aim.x - _p.x, 0, b.aim.z - _p.z);
    const hd = _v.length();
    if (hd > 1) _v.multiplyScalar(1 / hd);
    else _v.set(_d.x, 0, _d.z).normalize();
    const C = CM.buster;
    b.apex = Math.max(b.aim.y + C.above, w.hs.groundAt(b.aim.x, b.aim.z) + C.agl, _p.y + 40);
    b.trig = THREE.MathUtils.clamp((b.apex - b.aim.y) * 1.3, 90, 230);
    b.vertical = hd < b.trig + 60;
    const pitch = THREE.MathUtils.degToRad(b.vertical ? 82 : 68);
    _d.set(_v.x * Math.cos(pitch), Math.sin(pitch), _v.z * Math.cos(pitch));
    host.velocity(_hv);
    const i = w.spawnProjectile({ weapon: fc.def, position: _p, dir: _d, inherit: _hv, host, exclude: host.excludeBody ?? null, power: fc.power });
    if (i < 0) return;
    b.on = true;
    b.i = i;
    b.seq = w.lastSeq;
    b.phase = 0;
    b.tTip = 0;
    b.v = 40;
    b.cam = false;
    b.player = this.isPlayerCar(host);
    const L = this.log.buster;
    L.launched++;
    L.roof = b.roof;
    L.roofY = b.aim.y;
    L.hit = false;
    L.depth = 0;
    this.launchFx(fc.def, host, _p, _d, 2.2);
    this.sound.busterLaunch(_p);
  }

  /**
   * The bunker buster's mark from the crosshair: the first thing on the aim ray (physics or a D01 structure), a wall
   * hit moves up onto that building's roof (a ray straight down from 400 m above a point 2.5 m inside the wall);
   * nothing within 1.5 km = the ground 600 m ahead. Returns true when the point is on a roof.
   */
  designate(out: THREE.Vector3, normal: THREE.Vector3): boolean {
    const w = this.w!;
    const o = w.aimOrigin, d = w.aimDir;
    const ex = w.host?.excludeBody ?? null;
    let dist = Infinity;
    let structure = false;
    let wall = false;
    normal.set(0, 1, 0);
    const hit = w.hitscan(o, d, 1500, ex);
    if (hit) {
      dist = hit.distance;
      normal.copy(hit.normal);
      const k = hit.tag?.kind as string | undefined;
      const dk = hit.collider >= 0 ? this.ctx.damage?.byCollider(hit.collider)?.spec.kind : undefined;
      structure = k === 'building' || k === 'structure' || k === 'tower' || k === 'wonder' || dk === 'building' || dk === 'structure' || dk === 'wonder';
      wall = Math.abs(hit.normal.y) < 0.6;
    }
    const dr = this.ctx.damage?.raycast(o, d, Math.min(1500, dist));
    if (dr && dr.dist < dist && dr.handle.spec.kind !== 'vehicle' && dr.handle.spec.kind !== 'tree') {
      dist = dr.dist;
      structure = true;
      wall = true;
    }
    if (!Number.isFinite(dist)) {
      _v.set(d.x, 0, d.z);
      if (_v.lengthSq() < 1e-6) _v.set(0, 0, 1);
      _v.normalize();
      out.copy(o).addScaledVector(_v, 600);
      out.y = w.hs.groundAt(out.x, out.z);
      normal.set(0, 1, 0);
      return false;
    }
    out.copy(o).addScaledVector(d, dist);
    if (structure && wall) {
      // onto the roof above the hit
      _t.set(d.x, 0, d.z);
      if (_t.lengthSq() > 1e-6) _t.normalize();
      _s.copy(out).addScaledVector(_t, 2.5);
      _s.y = out.y + 400;
      let top = -Infinity;
      const down = w.hitscan(_s, DOWN, 520, ex);
      if (down && down.point.y > out.y - 2) {
        top = down.point.y;
        normal.copy(down.normal);
      }
      const dd = this.ctx.damage?.raycast(_s, DOWN, 520);
      if (dd && _s.y - dd.dist > top) {
        top = _s.y - dd.dist;
        normal.set(0, 1, 0);
      }
      if (Number.isFinite(top)) {
        out.set(_s.x, top, _s.z);
        return true;
      }
      return false;
    }
    return structure && normal.y > 0.6;
  }

  // ───────────────────────────── flight hooks (X01 fixed step) ─────────────────────────────
  flyHoming(f: FlightStep): void {
    let r: RearRec | null = null;
    for (const x of this.rear) if (x.on && x.i === f.i && x.seq === f.seq) {
      r = x;
      break;
    }
    if (!r) return;
    const R = CM.rear;
    if (f.t < R.loopS) {
      // forward → up → back over the car (the car's own velocity stays in the inherited part: the loop rides along)
      const th = Math.PI * (f.t / Math.max(0.1, R.loopS));
      f.dir.copy(r.fwd).multiplyScalar(Math.cos(th)).addScaledVector(UP, Math.sin(th));
      f.speed = R.loopSpeed;
      f.guide = false;
      return;
    }
    // out of the loop: the guidance takes over, the own speed climbs back to the def's
    const full = this.defs[0]?.projectile.speed ?? 320;
    const u = Math.min(1, (f.t - R.loopS) / 0.4);
    f.speed = R.loopSpeed + (full - R.loopSpeed) * u;
    if (u >= 1) r.on = false;
  }

  flyBuster(f: FlightStep): void {
    let b: BustRec | null = null;
    for (const x of this.bust) if (x.on && x.i === f.i && x.seq === f.seq) {
      b = x;
      break;
    }
    if (!b) return;
    const C = CM.buster;
    const dt = f.dt;
    f.guide = false;
    f.inherit.multiplyScalar(Math.max(0, 1 - dt * 2.5));
    const p = f.pos;
    _v.set(b.aim.x - p.x, 0, b.aim.z - p.z);
    const hd = _v.length();
    if (hd > 0.5) _v.multiplyScalar(1 / hd);
    else {
      _v.set(f.dir.x, 0, f.dir.z);
      if (_v.lengthSq() < 1e-6) _v.set(0, 0, 1);
      _v.normalize();
    }
    if (b.phase === 0) {
      // climb out steeply, level off at the apex, cruise at 180 m/s toward the mark
      b.v = Math.min(C.cruise, b.v + 150 * dt);
      const pitch = b.vertical ? THREE.MathUtils.degToRad(82) : THREE.MathUtils.clamp(Math.atan2(b.apex - p.y, 70), -0.3, 1.15);
      _w.set(_v.x * Math.cos(pitch), Math.sin(pitch), _v.z * Math.cos(pitch));
      turnToward(f.dir, _w, 1.7 * dt);
      if ((b.vertical && p.y >= b.apex - 12) || (!b.vertical && hd <= b.trig && f.t > 0.8) || f.t > 22) {
        b.phase = 1;
        b.tTip = f.t;
        this.ctx.events.emit('carmissiles.dive', { position: b.aim });
      }
    } else if (b.phase === 1) {
      // the hang: the nose rises a touch and the speed sags (a third of the tip-over), then it pitches over hard
      // onto the mark and speeds up again
      const u = (f.t - b.tTip) / Math.max(0.2, C.tipS);
      b.v = u < 0.55 ? C.cruise + (C.hang - C.cruise) * (u / 0.55) : C.hang + (C.dive * 0.7 - C.hang) * Math.min(1, (u - 0.55) / 0.45);
      if (u < 0.35) {
        const up = THREE.MathUtils.degToRad(12);
        _w.set(_v.x * Math.cos(up), Math.sin(up), _v.z * Math.cos(up));
        turnToward(f.dir, _w, 1.0 * dt);
      } else {
        _w.copy(b.aim).sub(p).normalize();
        turnToward(f.dir, _w, 2.6 * dt);
      }
      if (b.player && !b.cam && u >= 0.25) {
        b.cam = true;
        if (CM.buster.cam && this.ctx.game.state === 'driving') this.cam.start(f.i, f.seq, b.aim);
        this.sound.dive(b.aim, Math.max(0.6, C.tipS * 0.75 + p.distanceTo(b.aim) / C.dive));
      }
      if (u >= 1) b.phase = 2;
    } else {
      // the dive: straight down onto it, 260 m/s
      b.v = Math.min(C.dive, b.v + 240 * dt);
      _w.copy(b.aim).sub(p);
      const dist = _w.length();
      if (dist > 1e-3) _w.multiplyScalar(1 / dist);
      turnToward(f.dir, _w, 4 * dt);
      // past the mark without touching anything (a far roof without a collider): go off penetrate m past it
      const past = -(_w.dot(f.dir) * dist);
      if (past > (b.roof ? C.penetrate : 0.5) || (dist < 1 && !b.roof)) {
        f.detonate = true;
        b.on = false;
      }
    }
    f.speed = b.v;
  }

  // ───────────────────────────── hits (acceptance logs, traffic) ─────────────────────────────
  private onHit(weapon: string, p: THREE.Vector3): void {
    if (weapon === 'carSalvo') {
      const S = this.salvo;
      const L = this.log.salvo;
      _v.copy(p).sub(S.aim);
      const along = _v.dot(S.fwd), across = _v.dot(S.side);
      const off = len2(along, across);
      L.hits++;
      // inside the 40 × 30 m carpet ellipse (+ 4 m: a rocket that lands on a car roof / kerb at its edge)
      if ((along / (CM.salvo.length * 0.5 + 4)) ** 2 + (across / (CM.salvo.width * 0.5 + 4)) ** 2 <= 1) L.inside40++;
      if (off > L.maxOff) L.maxOff = Math.round(off * 10) / 10;
      // kinematic traffic in the carpet gets thrown too (merged blasts skip the legacy explosion event); every rocket
      // gets its own pop of light even when X01 merged its fireball into its pair's
      this.ctx.features.traffic?.blast(p, 6, CM.salvo.traffic);
      this.ctx.fx.flash?.(p.x, p.y + 1.2, p.z, 9, 11, 9); // decay = a rate (1/s)
      this.ctx.fx.sparks(p, UP, 0.8);
    } else if (weapon === 'bunkerBuster') {
      const L = this.log.buster;
      L.hit = true;
      L.impactY = Math.round(p.y * 10) / 10;
      L.depth = L.roof ? Math.round((L.roofY - p.y) * 10) / 10 : 0;
      // weaponHit comes from inside X01's impact(): the slot is still live, at the blast point (after penetration)
      const P = this.w?.pool;
      for (const b of this.bust) {
        if (!b.on || !P || !this.w!.isLive(b.i, b.seq)) continue;
        if (Math.abs(P.px[b.i] - p.x) + Math.abs(P.py[b.i] - p.y) + Math.abs(P.pz[b.i] - p.z) < 3) b.on = false;
      }
      if (this.mark?.state === 2 && !this.bust.some((b) => b.on)) this.mark.clear();
      this.ctx.cameraRig.shake(0.6, 1.2);
    } else if (weapon === 'carHoming') {
      // a rear-launched missile that went off (its slot is still live inside impact())
      const w = this.w;
      if (!w?.pool) return;
      for (const r of this.rear) {
        if (!r.on && r.i < 0) continue;
        if (!w.isLive(r.i, r.seq)) continue;
        const P = w.pool;
        if (Math.abs(P.px[r.i] - p.x) + Math.abs(P.py[r.i] - p.y) + Math.abs(P.pz[r.i] - p.z) > 3) continue;
        this.log.rear.hit = true;
        this.log.rear.hitDist = r.target ? Math.round(r.target.pos.distanceTo(p)) : -1;
        r.on = false;
        r.i = -1;
      }
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    const w = this.w;
    if (!w) return;
    const realDt = ctx.engine.realDt;
    if (this.forceRearT > 0) this.forceRearT = Math.max(0, this.forceRearT - dt);
    const v = ctx.vehicle;
    const host = w.host;
    const playerCar = this.isPlayerCar(host);
    // the rack lives on the driven vehicle (re-measured when it changes)
    if (v.active && v.object && v.visual) this.rack.attach(v.object, v.visual, v.state.rigHeight);
    else this.rack.attach(null, null, undefined);
    // the car blew up: a raised rack cooks off
    const exploded = !!v.state.exploded && v.active;
    if (exploded && !this.exploded) this.onExploded();
    this.exploded = exploded;
    this.stepCookOff(dt);
    const cur = w.current;
    const launcher = playerCar && !!cur && (IDS.has(cur.id) || cur.category === 'launcher');
    if (launcher) this.foldT = CM.rack.foldDelayS;
    else this.foldT = Math.max(0, this.foldT - realDt);
    const up = this.foldT > 0 && !exploded && (playerCar || launcher);
    if (up && this.rack.deploy === 0 && this.rack.on) this.sound.unfold(this.rack.topWorld(_s));
    this.rack.update(realDt, up);
    if (playerCar && host && this.rack.deploy !== this.wasDeploy) this.syncMounts(host);
    this.wasDeploy = this.rack.deploy;
    this.updateMark(realDt, cur?.id === 'bunkerBuster' && w.armed && playerCar);
  }

  /** X01's car host pod mounts follow the rack's tube mouths (X01 rockets leave the tubes too). */
  private syncMounts(host: WeaponHost): void {
    let k = 0;
    const s = this.rack.scale;
    for (const m of host.mounts) {
      if (!m.name.startsWith('pod')) continue;
      if (this.rack.deploy > 0.9) this.rack.mountLocal(k, m.local);
      else m.local.set(this.rack.roof.x, this.rack.roof.y + 0.45 * s, this.rack.roof.z + 0.6 * s);
      k++;
    }
  }

  /** ALT held with the bunker buster: the live designator; released: the mark stays (until fired / switched away). */
  private updateMark(realDt: number, buster: boolean): void {
    const mark = this.mark;
    const w = this.w;
    if (!mark || !w) return;
    if (buster && w.altHeld()) {
      this.markRoof = this.designate(this.mk, this.mkN);
      mark.set(this.mk, this.mkN, 0);
      this.markHeld = true;
    } else if (this.markHeld) {
      this.markHeld = false;
      if (mark.active) mark.state = 1;
    }
    if (!buster && mark.active && mark.state < 2) mark.clear();
    mark.update(realDt, this.ctx.engine.camera);
  }

  // ───────────────────────────── cook-off (the surprise) ─────────────────────────────
  private onExploded(): void {
    const rack = this.rack;
    if (!rack.on || rack.deploy < 0.5) return;
    const { ctx } = this;
    if (CM.cookOff && this.w) {
      const C = this.cook;
      C.n = 4;
      C.t = 0;
      C.vel.copy(ctx.vehicle.state.velocity);
      for (let k = 0; k < 4; k++) {
        rack.tube(k, C.pos[k], C.dir[k]);
        // every which way, mostly up and out
        C.dir[k].set(Math.random() - 0.5, 0.35 + Math.random() * 0.8, Math.random() - 0.5).normalize();
      }
      this.cookHost.excludeBody = ctx.vehicle.chassis;
      this.log.cookOffs++;
      ctx.events.emit('toast', { text: '🚀 COOK-OFF', ms: 1200 });
    }
    // the rack is blown off the roof
    rack.topWorld(_s);
    ctx.fx.debrisBurst?.({ position: _s, velocity: _hv.set(0, 9, 0), count: 6, size: 0.35, kind: 'metal' });
    ctx.fx.sparks(_s, UP, 1);
    rack.hide();
    this.wasDeploy = 0;
  }

  private stepCookOff(dt: number): void {
    const C = this.cook;
    const w = this.w;
    if (!C.n || !w) return;
    C.t -= dt;
    if (C.t > 0) return;
    C.n--;
    C.t = 0.11 + Math.random() * 0.08;
    const def = this.defs[0];
    const k = C.n;
    const i = w.spawnProjectile({ weapon: def, position: C.pos[k], dir: C.dir[k], inherit: C.vel, host: this.cookHost, exclude: this.cookHost.excludeBody ?? null });
    if (i >= 0) {
      this.ctx.fx.flash?.(C.pos[k].x, C.pos[k].y, C.pos[k].z, 12, 10, 10); // decay = a rate (1/s)
      this.ctx.fx.smoke(C.pos[k], 0.4);
      w.sound.shot('rocket', C.pos[k], 0.9);
    }
  }

  // ───────────────────────────── commands ─────────────────────────────
  /** `rearlaunch`: Homing, lock the nearest thing behind the car (≤ 1.5 km, a 40° rear cone), one rear launch. */
  rearLaunch(): string {
    const { ctx } = this;
    const w = this.w;
    if (!w) return 'error: weapons not ready';
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active || ctx.vehicle.state.exploded) return 'error: drive a car first (become car)';
    if (!w.loadout || w.host?.id !== 'player.car') return 'error: nothing armed right now';
    if (w.current?.id !== 'carHoming' && !w.select('carHoming')) return 'error: carHoming is not in this loadout';
    w.switchT = 0;
    const me = ctx.vehicle.state.position;
    const f = ctx.vehicle.state.forward;
    _d.set(-f.x, 0, -f.z).normalize();
    const def = this.defs[0];
    const kinds = def.lock?.kinds ?? [];
    const cc = Math.cos(THREE.MathUtils.degToRad(CM.rear.coneDeg));
    let best: WeaponTarget | null = null;
    let bd = Infinity;
    for (const t of w.targets(me, CM.rear.range, [])) {
      if (!kinds.includes(t.kind) || !t.alive() || t.key === 'player') continue;
      _v.copy(t.pos).sub(me);
      _v.y = 0;
      const dist = _v.length();
      if (dist < 6) continue;
      if (_v.dot(_d) / dist < cc) continue;
      if (dist < bd) {
        bd = dist;
        best = t;
      }
    }
    if (best) w.lockTarget(best);
    this.forceRearT = 1.2;
    this.snapUp();
    w.agentTaps += 1;
    return best ? `rear launch at ${best.label} ${Math.round(bd)} m behind you (locked)` : 'rear launch: nothing behind you within 1.5 km, it loops and seeks';
  }

  /** TRY IT: on a road at 90 km/h, Homing up, three tanker rigs ahead. */
  setup(): string {
    const { ctx } = this;
    const w = this.w;
    if (!w) return 'error: weapons not ready';
    if (ctx.game.state === 'paused') ctx.game.resume();
    else if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.mode !== 'car') {
      const C = ctx.control as unknown as { becomeNow?: (id: string) => string };
      if (C.becomeNow) C.becomeNow('car');
      else void ctx.control.become('car');
    }
    const v = ctx.vehicle;
    if (!v.active || !v.chassis) return 'error: no car (try "car" first)';
    const f = v.state.forward;
    _d.set(f.x, 0, f.z);
    if (_d.lengthSq() < 1e-4) _d.set(0, 0, 1);
    _d.normalize().multiplyScalar(25);
    v.chassis.setLinvel({ x: _d.x, y: 0, z: _d.z }, true);
    let rigs = ctx.commands.has('truck') ? ctx.commands.exec('truck convoy 3 tanker speed 20') : 'error';
    if (rigs.startsWith('error')) rigs = ctx.features.traffic ? ctx.features.traffic.spawnConvoy('here', 'tanker', 3) : 'no tankers (no traffic)';
    w.select('carHoming');
    w.switchT = 0;
    this.foldT = CM.rack.foldDelayS;
    return `missile truck: 90 km/h, Homing up · ${rigs} · "trigger alt 1; trigger tap" (or "aim nearest truck" first)`;
  }

  info(): Record<string, unknown> {
    const w = this.w;
    const slot = (id: string) => w?.loadout?.slots.find((s) => s.def.id === id);
    const m = this.mark;
    const o = this.ctx.origin.offset;
    return {
      rack: { attached: !!this.rack.on, deploy: Math.round(this.rack.deploy * 100) / 100, roofY: Math.round(this.rack.roof.y * 100) / 100, scale: Math.round(this.rack.scale * 100) / 100 },
      current: w?.current?.id ?? null,
      ammo: { carHoming: slot('carHoming')?.ammo ?? null, carSalvo: slot('carSalvo')?.ammo ?? null, bunkerBuster: slot('bunkerBuster')?.ammo ?? null },
      inFlight: { rear: this.rear.filter((r) => r.on).length, buster: this.bust.filter((b) => b.on).length },
      mark: m?.active ? { x: Math.round(m.point.x + o.x), y: Math.round(m.point.y), z: Math.round(m.point.z + o.z), roof: this.markRoof, state: ['live', 'placed', 'incoming'][m.state] } : null,
      lockInFlight: w?.lockInFlight ?? 0,
      busterCam: CM.buster.cam,
      salvo: this.log.salvo,
      buster: this.log.buster,
      rear: this.log.rear,
      cookOffs: this.log.cookOffs,
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.cam.dispose();
    this.mark?.dispose();
    this.mark = null;
    this.rack.dispose();
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** X02: a bunker buster tipped over and dives at `position` (LOCAL, the mark). */
    'carmissiles.dive': { position: THREE.Vector3 };
  }
}
