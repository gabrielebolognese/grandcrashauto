import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { weaponDef } from '../weapons/registry';
import type { StickInfo, WeaponDef, WeaponFireContext, WeaponHost } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { Barrels } from './Barrels';
import { ChainCam } from './ChainCam';
import { Charges, K_C4, K_MINE, K_STICKY, K_TIMED, type ChargeHost } from './Charges';
import { XCFG } from './config';
import { explosiveDefs, patchGrenade, patchSticky, type DefHooks } from './defs';
import { ARC_N, Ghost } from './Ghost';
import { ExplosivesSound } from './sound';
import { EXPLOSIVE_KINDS, type ExplosiveKind, type IExplosives } from './types';
import './explosives.css';

const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const _o = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _f = new THREE.Vector3();
const _l = new THREE.Vector3();
const _c = new THREE.Vector3();
const _hv = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _pp = new THREE.Vector3();
const _pv = new THREE.Vector3();
const _pd = new THREE.Vector3();

/** A placement: where, the surface normal, what it sits on. */
interface Plan {
  p: THREE.Vector3;
  n: THREE.Vector3;
  body: RAPIER_T.RigidBody | null;
  col: number;
}

export function kindIndex(k: string | undefined | null): number {
  if (!k) return -1;
  const w = k.toLowerCase();
  if (w === 'c4' || w === 'charge' || w === 'charges') return K_C4;
  if (w.startsWith('stick')) return K_STICKY;
  if (w.startsWith('timed') || w === 'timer' || w === 'time' || w === 'bomb' || w === 'bombs') return K_TIMED;
  if (w.startsWith('mine')) return K_MINE;
  return -1;
}

/**
 * X04 · Bombs & explosives (`ctx.features.explosives`): sticky bombs, C4, timed bombs, proximity mines (X01 weapons
 * whose custom fire places / throws / drops them into the Charges registry), the grenade launcher's ALT detonator,
 * explosive barrels (Barrels: pooled bodies + D01 + rocket barrels), the CHAIN CAM, a placement ghost and the throw
 * arc. Slot postCamera after X01 / P03 / X02 (order 7): X01 exists when we are created, the aim of this frame is
 * computed before our update. See docs/part4/X04.md.
 */
export class Explosives implements FeatureSystem, IExplosives, ChargeHost {
  readonly name = 'explosives';
  readonly sound: ExplosivesSound;
  readonly charges: Charges;
  readonly barrelSys: Barrels;
  readonly ghost = new Ghost();
  readonly cam: ChainCam;
  private w: Weapons | null = null;
  private kindDefs: (WeaponDef | null)[] = [null, null, null, null];
  private offs: (() => void)[] = [];
  private plan: Plan = { p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), body: null, col: -1 };
  private prev: Plan = { p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), body: null, col: -1 };
  private inited = false;
  /** Acceptance / agent logs. */
  last = { detonated: 0, kind: '' as string, thrown: 0, placed: 0 };

  constructor(readonly ctx: GameContext) {
    this.sound = new ExplosivesSound(ctx);
    this.charges = new Charges(this);
    this.barrelSys = new Barrels(ctx, this.sound, () => this.w);
    this.cam = new ChainCam(ctx, this.charges);
    this.attach();
  }

  // ChargeHost
  weapons(): Weapons | null {
    return this.w;
  }
  def(kind: number): WeaponDef | null {
    return this.kindDefs[kind] ?? null;
  }
  onRipple(list: readonly number[], seqs: readonly number[]): void {
    this.cam.start(list, seqs);
  }

  /** X01 is created before us: register / patch the defs at once so saved loadouts resolve them. */
  private attach(): void {
    if (this.w) return;
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w || typeof w.registerWeapon !== 'function') return;
    this.w = w;
    const hooks: DefHooks = {
      fire: (k, f) => this.fire(k, f),
      stick: (s) => this.onStick(s),
      detonate: (k) => this.detonateKey(k),
      label: (k) => this.charges.label(k),
    };
    const sticky = weaponDef('stickyBomb');
    if (sticky) patchSticky(sticky, hooks);
    const gl = weaponDef('grenadeLauncher');
    if (gl) patchGrenade(gl, hooks);
    for (const d of explosiveDefs(hooks)) w.registerWeapon(d);
    this.kindDefs[K_STICKY] = sticky;
    this.kindDefs[K_C4] = weaponDef('c4');
    this.kindDefs[K_TIMED] = weaponDef('timedBomb');
    this.kindDefs[K_MINE] = weaponDef('mine');
  }

  init(): void {
    if (this.inited) return;
    this.inited = true;
    this.attach();
    const { ctx } = this;
    const scene = ctx.engine.scene;
    this.charges.init(scene);
    this.barrelSys.init();
    const geos = this.charges.geos;
    this.ghost.init(scene, geos);
    // in flight, X01's pool draws the charges with our geometries (one instanced mesh each, only while flying)
    const ms = this.w?.models;
    if (ms && geos.length >= 4) {
      const s = XCFG.modelScale;
      ms.addModel('x04.sticky', geos[0].geo, this.charges.mat, s, false, 16);
      ms.addModel('x04.c4', geos[1].geo, this.charges.mat, s, false, 16);
      ms.addModel('x04.timed', geos[2].geo, this.charges.mat, s, false, 12);
      ms.addModel('x04.mine', geos[3].geo, this.charges.mat, s, false, 24);
    }
    warmMaterials(ctx, [
      { material: this.charges.mat, instanced: true, geometry: geos[0]?.geo },
      { material: this.charges.ledMat, instanced: 'color' },
      { material: this.barrelSys.mat, instanced: 'color', shadow: true },
      { material: this.ghost.mat, geometry: geos[0]?.geo },
      { material: this.ghost.arcMat, points: true },
    ]);
    const ev = ctx.events;
    this.offs.push(
      // Reset (R / a car teleport): every charge, mine and barrel X04 put in the world goes
      ev.on('carReset', (e) => void (e.keepScene || this.resetAll())),
      ev.on('originShift', ({ delta }) => {
        this.charges.shift(delta.x, delta.z);
        this.barrelSys.shift(delta.x, delta.z);
        this.cam.shift(delta.x, delta.z); // T1 hook (HEALTH-257): ChainCam.shift existed but was never called
      }),
      ev.on('stateChanged', ({ to }) => {
        if (to !== 'driving') {
          this.ghost.hide();
          this.ghost.hideArc();
        }
      }),
    );
  }

  private resetAll(): void {
    this.cam.stop();
    // an editor layout's charges and barrels stay (R in an editor take restarts the run, the scene stays)
    this.charges.clearLoose();
    this.barrelSys.clearLoose();
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.cam.dispose();
    this.charges.dispose();
    this.barrelSys.dispose();
    this.ghost.dispose();
  }

  private live(): boolean {
    const g = this.ctx.game;
    return g.state === 'driving' && !this.ctx.replay?.active;
  }

  fixedUpdate(dt: number): void {
    if (!this.live()) return;
    this.charges.fixedUpdate(dt);
    this.barrelSys.fixedUpdate(dt);
  }

  postStep(dt: number): void {
    if (!this.live()) return;
    this.charges.postStep(dt);
    this.barrelSys.postStep();
  }

  update(_dt: number, alpha: number): void {
    const now = this.charges.clock + alpha / 60;
    this.charges.render(alpha, now);
    this.barrelSys.update(alpha);
    this.preview(now);
  }

  // ─────────────────────────────── firing ───────────────────────────────
  /** custom fire of an X04 weapon: place (within reach / under the car), else throw / drop. */
  private fire(kind: number, f: WeaponFireContext): void {
    const w = this.w;
    if (!w) return;
    const host = f.host;
    if (kind !== K_STICKY && this.planPlace(kind, host, this.plan)) {
      const P = this.plan;
      const i = this.charges.add(kind, P.p, P.n, P.body, P.col, kind === K_TIMED ? XCFG.fuse : -1);
      if (i >= 0) {
        this.last.placed++;
        const tag = P.col >= 0 ? this.ctx.physics.tagOf(P.col) : null;
        this.sound.thunk(P.p, tag?.material === 'metal' || !!P.body);
        if (kind === K_MINE) this.sound.click(P.p, 0.4, 1.2);
      }
      return;
    }
    this.planThrow(kind, f.def, host, f.power, _o, _v);
    const sp = _v.length();
    if (sp < 0.01) _d.set(0, -1, 0);
    else _d.copy(_v).multiplyScalar(1 / sp);
    const i = w.spawnProjectile({ weapon: f.def, position: _o, dir: _d, speed: Math.max(0.5, sp), power: 1, host, exclude: host.excludeBody ?? null });
    if (i >= 0) {
      this.last.thrown++;
      this.sound.whoosh(_o);
      this.ctx.events.emit('weaponFired', { weapon: f.def.id, host: host.kind, position: _o, dir: _d, team: host.team });
    }
  }

  /** A thrown / dropped charge touched something: our registry takes it (it rides bodies, beeps, chains). */
  private onStick(s: StickInfo): boolean {
    const id = s.def.id;
    const kind = id === 'stickyBomb' ? K_STICKY : id === 'c4' ? K_C4 : id === 'timedBomb' ? K_TIMED : id === 'mine' ? K_MINE : -1;
    if (kind < 0) return false;
    const fuse = kind === K_TIMED ? Math.max(0.05, XCFG.fuse - s.t) : -1;
    const i = this.charges.add(kind, s.point, s.normal, s.body, s.collider, fuse);
    if (i < 0) return false;
    const tag = s.collider >= 0 ? this.ctx.physics.tagOf(s.collider) : null;
    this.sound.thunk(s.point, tag?.material === 'metal' || (!!s.body && !s.body.isFixed()));
    return true;
  }

  /** ALT on an X04 weapon: that kind's charges (none of them → every charge). -1 = every charge. */
  private detonateKey(kind: number): void {
    let n = kind >= 0 ? this.charges.detonate(kind) : 0;
    let k = kind;
    if (!n) {
      n = this.charges.detonate(-1);
      k = -1;
    }
    this.afterDetonate(n, k);
  }

  private afterDetonate(n: number, k: number): void {
    const p = this.hostPos(_c);
    if (!n) {
      if (p) this.sound.click(p, 0.4, 0.6);
      return;
    }
    this.last.detonated = n;
    this.last.kind = k < 0 ? 'all' : EXPLOSIVE_KINDS[k];
    if (p) {
      this.sound.click(p, 0.7, 1.1);
      this.sound.beep(p, 2200, 0.45, 0.09);
    }
    this.ctx.events.emit('explosives.detonate', { count: n, kind: k < 0 ? 'all' : EXPLOSIVE_KINDS[k] });
    this.ctx.events.emit('vibrate', { pattern: [15, 40, 15] });
  }

  private hostPos(out: THREE.Vector3): THREE.Vector3 | null {
    const h = this.w?.host;
    if (h) return h.object.getWorldPosition(out);
    if (this.ctx.vehicle.active && this.ctx.vehicle.object) return out.copy(this.ctx.vehicle.object.position);
    return null;
  }

  // ─────────────────────────────── planning (shared by fire + preview) ───────────────────────────────
  /** Where a placeable charge goes right now: under / behind a car, a surface under the crosshair within reach. */
  planPlace(kind: number, host: WeaponHost, out: Plan): boolean {
    const w = this.w;
    if (!w || kind === K_STICKY) return false;
    const hk = host.kind;
    if (hk === 'plane' || hk === 'jet' || hk === 'heli') return false;
    host.object.updateWorldMatrix(true, false);
    _o.setFromMatrixPosition(host.object.matrixWorld);
    if (hk === 'car' || hk === 'truck' || hk === 'ship') {
      if (kind !== K_C4 && kind !== K_MINE) return false;
      host.object.getWorldQuaternion(_q);
      _f.set(0, 0, 1).applyQuaternion(_q);
      _f.y = 0;
      if (_f.lengthSq() < 1e-4) _f.set(0, 0, 1);
      _f.normalize();
      const he = hk === 'car' ? this.ctx.vehicle.visual?.dims.halfExtents : null;
      const halfLen = he ? he.z : hk === 'truck' ? 4.5 : 8;
      // C4 drops under the car, mines out of the back
      if (kind === K_MINE) _o.addScaledVector(_f, -(halfLen + 1.1));
      _o.y += 1.2;
      return this.surfaceBelow(_o, 6, host.excludeBody ?? null, out);
    }
    // on foot (hero, anything else): a surface under the crosshair within reach
    const reach = XCFG.placeReach;
    const hit = w.hs.cast(w.aimOrigin, w.aimDir, Math.min(WEAPON_AIM_MAX, w.aimDist + 0.5), host.excludeBody ?? null, true);
    // the host object is the chest (third person) or the eye (first person): measure from about the belt
    _c.copy(_o);
    _c.y -= 0.6;
    if (hit && hit.point.distanceTo(_c) <= reach + 0.6) {
      out.p.copy(hit.point);
      out.n.copy(hit.normal);
      out.body = hit.body && !hit.body.isFixed() ? hit.body : null;
      out.col = hit.collider;
      return true;
    }
    // mines: nothing in reach → at your feet, a step ahead
    if (kind === K_MINE) {
      _f.copy(w.aimDir);
      _f.y = 0;
      if (_f.lengthSq() < 1e-4) _f.set(0, 0, 1);
      _f.normalize();
      _v.copy(_o).addScaledVector(_f, 1.3);
      return this.surfaceBelow(_v, 4, host.excludeBody ?? null, out);
    }
    return false;
  }

  /** First surface straight below `from` within `depth` (colliders, else the analytic ground). */
  private surfaceBelow(from: THREE.Vector3, depth: number, exclude: RAPIER_T.RigidBody | null, out: Plan): boolean {
    const w = this.w!;
    const hit = w.hs.cast(from, DOWN, depth, exclude, false);
    if (hit) {
      out.p.copy(hit.point);
      out.n.copy(hit.normal);
      out.body = hit.body && !hit.body.isFixed() ? hit.body : null;
      out.col = hit.collider;
      return true;
    }
    const gy = w.hs.groundAt(from.x, from.z);
    if (from.y - gy <= depth && from.y >= gy - 0.5) {
      out.p.set(from.x, gy, from.z);
      out.n.copy(UP);
      out.body = null;
      out.col = -1;
      return true;
    }
    return false;
  }

  /** Where a throw / drop leaves (pos) and its velocity, by the host and the hold power (0.6..1). */
  planThrow(kind: number, def: WeaponDef, host: WeaponHost, power: number, pos: THREE.Vector3, vel: THREE.Vector3): void {
    const w = this.w!;
    const hk = host.kind;
    host.velocity(_hv);
    host.object.updateWorldMatrix(true, false);
    if (hk === 'plane' || hk === 'jet' || hk === 'heli') {
      // dropped: out of the belly with the host's velocity
      let best = -1;
      let lo = Infinity;
      for (let k = 0; k < host.mounts.length; k++) {
        const m = host.mounts[k];
        if (m.name.startsWith('belly')) {
          best = k;
          break;
        }
        if (m.local.y < lo) {
          lo = m.local.y;
          best = k;
        }
      }
      if (best >= 0) pos.copy(host.mounts[best].local).applyMatrix4(host.object.matrixWorld);
      else pos.setFromMatrixPosition(host.object.matrixWorld);
      vel.copy(_hv);
      vel.y -= 2;
      return;
    }
    const speed = def.projectile.speed * power;
    if (hk === 'car' || hk === 'truck' || hk === 'ship') {
      const cam = this.ctx.engine.camera;
      cam.getWorldDirection(_d);
      host.object.getWorldQuaternion(_q);
      _f.set(0, 0, 1).applyQuaternion(_q);
      _l.set(1, 0, 0).applyQuaternion(_q); // the car's LEFT (+X)
      _f.y = 0;
      _l.y = 0;
      _f.normalize();
      _l.normalize();
      const dh = Math.sqrt(_d.x * _d.x + _d.z * _d.z) || 1;
      const cf = (_d.x * _f.x + _d.z * _f.z) / dh;
      const cone = Math.cos(THREE.MathUtils.degToRad(XCFG.windowConeDeg));
      pos.setFromMatrixPosition(host.object.matrixWorld);
      if (Math.abs(cf) < cone) {
        // out of the side window on the camera's side: car velocity + 12 m/s sideways + 4 m/s up
        const side = _d.x * _l.x + _d.z * _l.z >= 0 ? 1 : -1;
        const he = hk === 'car' ? this.ctx.vehicle.visual?.dims.halfExtents : null;
        const halfW = he ? he.x : 1.2;
        pos.addScaledVector(_l, side * (halfW + 0.35));
        pos.y += 1.1;
        vel.copy(_hv).addScaledVector(_l, side * XCFG.windowSide * power);
        vel.y += XCFG.windowUp;
        return;
      }
      // looking over the nose / the tail: over the roof toward the crosshair
      pos.y += 1.7;
      pos.addScaledVector(_f, cf > 0 ? 0.4 : -0.4);
      pitchUp(_d, XCFG.throwPitchDeg);
      vel.copy(_hv).addScaledVector(_d, speed);
      return;
    }
    // on foot / hero: from the hand, the camera aim pitched up 12°
    const m = host.mounts.find((x) => x.name.startsWith('pod')) ?? host.mounts[0];
    if (m) pos.copy(m.local).applyMatrix4(host.object.matrixWorld);
    else pos.setFromMatrixPosition(host.object.matrixWorld);
    _d.copy(w.aimDir);
    pitchUp(_d, XCFG.throwPitchDeg);
    vel.copy(_hv).addScaledVector(_d, speed);
  }

  // ─────────────────────────────── preview: ghost + throw arc ───────────────────────────────
  private preview(now: number): void {
    const w = this.w;
    const def = w?.current ?? null;
    const host = w?.host ?? null;
    const kind = def ? this.kindDefs.indexOf(def) : -1;
    if (!XCFG.ghost || !w || !host || !def || kind < 0 || !w.armed || !this.live()) {
      this.ghost.hide();
      this.ghost.hideArc();
      return;
    }
    if (kind !== K_STICKY && this.planPlace(kind, host, this.prev)) {
      this.ghost.show(kind, this.prev.p, this.prev.n, now);
      this.ghost.hideArc();
      return;
    }
    const tc = w.throwCharge;
    const hk = host.kind;
    if (!XCFG.arc || tc < 0 || hk === 'plane' || hk === 'jet' || hk === 'heli') {
      this.ghost.hide();
      this.ghost.hideArc();
      return;
    }
    // the arc this throw would fly right now (the hold power grows it)
    this.planThrow(kind, def, host, 0.6 + 0.4 * tc, _pp, _pv);
    const g = CONFIG.physics.gravity * (def.projectile.gravity ?? 1);
    const drag = def.projectile.drag ?? 0;
    const pts = this.ghost.arcPos;
    const step = 1 / 20;
    let n = 0;
    let landed = false;
    pts[0] = _pp.x;
    pts[1] = _pp.y;
    pts[2] = _pp.z;
    n = 1;
    for (let s = 0; s < ARC_N - 1 && !landed; s++) {
      _pv.y += g * step;
      _pv.multiplyScalar(Math.max(0, 1 - drag * step));
      _pd.copy(_pv).multiplyScalar(step);
      const len = _pd.length();
      if (len < 1e-4) break;
      _pd.multiplyScalar(1 / len);
      const hit = w.hs.cast(_pp, _pd, len, host.excludeBody ?? null, false);
      if (hit) {
        _pp.copy(hit.point);
        this.prev.n.copy(hit.normal);
        landed = true;
      } else {
        _pp.addScaledVector(_pd, len);
        const gy = w.hs.groundFor(_pp.x, _pp.z, _pp.y);
        if (_pp.y <= gy) {
          _pp.y = gy;
          this.prev.n.copy(UP);
          landed = true;
        }
      }
      pts[n * 3] = _pp.x;
      pts[n * 3 + 1] = _pp.y;
      pts[n * 3 + 2] = _pp.z;
      n++;
    }
    this.ghost.showArc(n);
    if (landed) this.ghost.show(kind, _pp, this.prev.n, now, true);
    else this.ghost.hide();
  }

  // ─────────────────────────────── IExplosives ───────────────────────────────
  place(kind: ExplosiveKind, at: THREE.Vector3, normal?: THREE.Vector3): boolean {
    const k = EXPLOSIVE_KINDS.indexOf(kind);
    if (k < 0 || !this.w) return false;
    const n = _v.copy(normal ?? UP);
    if (n.lengthSq() < 1e-6) n.copy(UP);
    n.normalize();
    // find what is there: a short ray into the surface
    _o.copy(at).addScaledVector(n, 0.6);
    _d.copy(n).negate();
    const hit = this.w.hs.cast(_o, _d, 1.5, null, false);
    const i = hit
      ? this.charges.add(k, hit.point, hit.normal, hit.body && !hit.body.isFixed() ? hit.body : null, hit.collider, k === K_TIMED ? XCFG.fuse : -1)
      : this.charges.add(k, at, n, null, -1, k === K_TIMED ? XCFG.fuse : -1);
    if (i >= 0) this.last.placed++;
    return i >= 0;
  }

  detonate(kind?: ExplosiveKind | 'all'): number {
    const k = !kind || kind === 'all' ? -1 : EXPLOSIVE_KINDS.indexOf(kind);
    const n = this.charges.detonate(k);
    this.afterDetonate(n, k);
    return n;
  }

  count(kind?: ExplosiveKind): number {
    return this.charges.count(kind ? EXPLOSIVE_KINDS.indexOf(kind) : -1);
  }

  clear(): void {
    this.cam.stop();
    this.charges.clear();
  }

  dropMine(at: THREE.Vector3, velocity?: THREE.Vector3): boolean {
    const w = this.w;
    const def = this.kindDefs[K_MINE];
    if (!w || !def) return false;
    if (velocity && velocity.lengthSq() > 0.25) {
      const sp = velocity.length();
      return w.spawnProjectile({ weapon: def, position: at, dir: _d.copy(velocity).multiplyScalar(1 / sp), speed: sp, power: 1 }) >= 0;
    }
    _o.copy(at);
    _o.y += 1;
    if (!this.surfaceBelow(_o, 8, null, this.plan)) return false;
    return this.charges.add(K_MINE, this.plan.p, this.plan.n, this.plan.body, this.plan.col) >= 0;
  }

  barrels(kind: 'one' | 'stack' | 'pyramid', at: THREE.Vector3, yaw = 0): number {
    const before = this.barrelSys.count;
    this.barrelSys.spawn(kind, at, yaw);
    return Math.max(0, this.barrelSys.count - before);
  }

  info(): Record<string, unknown> {
    return {
      charges: this.charges.info(),
      barrels: this.barrelSys.info(),
      chainCam: { on: XCFG.chainCam, active: this.cam.active },
      last: { ...this.last },
      current: this.w?.current?.id ?? null,
    };
  }
}

/** Aim rays never search farther than this for a placement surface (m). */
const WEAPON_AIM_MAX = 60;

/** Raise a direction's elevation by `deg` (azimuth kept), in place. */
function pitchUp(d: THREE.Vector3, deg: number): void {
  const h = Math.sqrt(d.x * d.x + d.z * d.z);
  if (h < 1e-4) return;
  const el = Math.min(THREE.MathUtils.degToRad(80), Math.atan2(d.y, h) + THREE.MathUtils.degToRad(deg));
  const c = Math.cos(el);
  d.set((d.x / h) * c, Math.sin(el), (d.z / h) * c);
}
