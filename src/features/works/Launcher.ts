import * as THREE from 'three';
import { RAPIER, G, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { frontOf } from '../../highway/net/works';
import type { DestructibleHandle, DestructiblePart, DamageHit } from '../damage/types';
import { LAUNCHER, SPAN } from './geo';
import type { WorksKit } from './kit';
import { LAUNCHER_SLOTS, type Site } from './Site';
import { WORKSCFG } from './config';

/**
 * T5-N06 · the Launcher: a 120 m, 600 t bridge-erecting machine that walks on its own legs at the front of the deck.
 * Pure kinematics from (front pier, cycle time): ONE truss mesh + 24 block instances (4 legs, 2 trolleys, 4 slings, the
 * carrier) + the girder (an instance of the site's span mesh). Cycle (fractions of `cycleS`): pick the girder off the
 * carrier (20/120) → trolleys run forward (25) → lower it onto the next caps (25: the span is laid) → launch: the
 * front leg lifts, the truss slides one span on its rollers, the front leg sets on the next cap (40) → the carrier
 * brings the next girder (10).
 * Damage (D01 parts): front leg, rear leg, 4 slings, 2 trolleys. A lost leg pitches the truss about the other support
 * (gravity-integrated, ≤ 2.5 s), then it becomes ONE dynamic compound body that slides off the deck; lost slings /
 * trolleys (or the tilt) drop a hanging girder: a 900 t dynamic box flung toward the old road, landing in a blast.
 */

export const PHASES = [20, 25, 25, 40, 10];
const PH_SUM = 120;
export const PHASE_NAMES = ['pick', 'run', 'lower', 'launch', 'return'];

const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qr = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _gp = new THREE.Vector3();
const _gq = new THREE.Quaternion();
const _sp = new THREE.Vector3();
const _sq = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _sc = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _col = new THREE.Color();
const _pt = { x: 0, y: 0, z: 0, dx: 0, dz: 1 };
const _pt2 = { x: 0, y: 0, z: 0, dx: 0, dz: 1 };
const _lv = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const AX = new THREE.Vector3(1, 0, 0);

/** Phase index + fraction for cycle time t (s) of a cycle T. */
export function phaseOf(t: number, T: number, out: { ph: number; s: number }): { ph: number; s: number } {
  const u = ((t % T) + T) % T / T * PH_SUM;
  let acc = 0;
  for (let i = 0; i < PHASES.length; i++) {
    if (u < acc + PHASES[i]) {
      out.ph = i;
      out.s = (u - acc) / PHASES[i];
      return out;
    }
    acc += PHASES[i];
  }
  out.ph = 4;
  out.s = 1;
  return out;
}

/** Cycle time (fraction of T) at which the span is laid (end of 'lower'). */
export const LAY_AT = (PHASES[0] + PHASES[1] + PHASES[2]) / PH_SUM;

const smooth = (t: number) => {
  const u = Math.max(0, Math.min(1, t));
  return u * u * (3 - 2 * u);
};

export class Launcher {
  state: 'work' | 'tilt' | 'fallen' = 'work';
  /** girder: none (laid / on the way), hang (on the machine), drop (falling), landed */
  girder: 'none' | 'hang' | 'drop' | 'landed' = 'none';
  readonly truss: THREE.Mesh;
  private dmg: DestructibleHandle | null = null;
  private parts: DestructiblePart[] = [];
  private slingCut = [0, 0, 0, 0];
  private trolleyCut = [0, 0];
  /** truss pose (relative to the root) */
  readonly tc = new THREE.Vector3();
  readonly tq = new THREE.Quaternion();
  private yaw = 0;
  /** tilt */
  private th = 0;
  private om = 0;
  private sign = 1;
  private tiltT = 0;
  private pivot = new THREE.Vector3();
  private q0 = new THREE.Quaternion();
  private c0 = new THREE.Vector3();
  private body: RAPIER.RigidBody | null = null;
  /** folded on landing: rear + front halves on a hinge */
  private halves: { body: RAPIER.RigidBody | null; mesh: THREE.Mesh }[] = [];
  private kin: RAPIER.RigidBody | null = null;
  private gBody: RAPIER.RigidBody | null = null;
  private gMesh: THREE.Mesh | null = null;
  private gVy = 0;
  private tVy = 0;
  private trussLanded = false;
  /** last phase (for the "span laid" thud) */
  readonly ph = { ph: 0, s: 0 };
  /** girder pose this frame (relative), valid when girder === 'hang' or carrier-loaded */
  private girderVisible = false;

  constructor(
    private ctx: GameContext,
    private site: Site,
    private kit: WorksKit,
    private cb: { onGirderLand(l: Launcher, p: THREE.Vector3, v: number): void; onTrussLand(l: Launcher, p: THREE.Vector3): void; onTopple(l: Launcher): void; onSnap(l: Launcher, p: THREE.Vector3): void },
  ) {
    const m = new THREE.Mesh(kit.truss, kit.mat);
    m.castShadow = !!ctx.quality.current.shadows;
    m.receiveShadow = true;
    m.frustumCulled = false;
    m.name = 'works.launcher';
    m.userData.owner = 'works';
    site.root.add(m);
    this.truss = m;
    for (let i = 0; i < LAUNCHER_SLOTS; i++) site.blocks.setColorAt(i, _col.setRGB(0.96, 0.62, 0.1));
    if (site.blocks.instanceColor) site.blocks.instanceColor.needsUpdate = true;
  }

  get alive(): boolean {
    return this.state === 'work';
  }

  /** ABSOLUTE position of the truss centre. */
  absCenter(out: { x: number; y: number; z: number }): void {
    out.x = this.tc.x + this.site.ax;
    out.y = this.tc.y;
    out.z = this.tc.z + this.site.az;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  /** cycleT: the site's cycle clock (s); T: cycle length; idle: nothing left to lay (parks at the front). */
  update(dt: number, cycleT: number, T: number, idle: boolean): void {
    const site = this.site;
    if (this.state === 'work') {
      phaseOf(cycleT, T, this.ph);
      if (idle) {
        this.ph.ph = 4;
        this.ph.s = 1;
      }
      this.pose(idle);
      this.syncKinematic();
      this.syncDamage();
    } else if (this.state === 'tilt') this.tilt(dt);
    else if (this.halves.length) {
      // the folded truss: two jointed halves
      const rp = site.root.position;
      for (let i = 0; i < this.halves.length; i++) {
        const hv = this.halves[i];
        if (!hv.body) continue;
        const t = hv.body.translation(_rt as RAPIER.Vector);
        const r = hv.body.rotation(_rq as RAPIER.Rotation);
        hv.mesh.position.set(t.x - rp.x, t.y - rp.y, t.z - rp.z);
        hv.mesh.quaternion.set(r.x, r.y, r.z, r.w);
      }
    } else if (this.body) {
      // the dynamic truss
      const b = this.body;
      const t = b.translation(_rt as RAPIER.Vector);
      const r = b.rotation(_rq as RAPIER.Rotation);
      const rp = site.root.position;
      this.truss.position.set(t.x - rp.x, t.y - rp.y, t.z - rp.z);
      this.truss.quaternion.set(r.x, r.y, r.z, r.w);
      this.tc.copy(this.truss.position);
      const vy = b.linvel(_rv as RAPIER.Vector).y;
      if (!this.trussLanded && this.tVy < -6 && vy > -1.5) {
        this.trussLanded = true;
        this.cb.onTrussLand(this, _v.set(t.x, t.y, t.z));
        this.fold();
      }
      this.tVy = vy;
    }
    // the dropped girder
    if (this.gBody && this.gMesh) {
      const b = this.gBody;
      const t = b.translation(_rt as RAPIER.Vector);
      const r = b.rotation(_rq as RAPIER.Rotation);
      const rp = site.root.position;
      this.gMesh.position.set(t.x - rp.x, t.y - rp.y, t.z - rp.z);
      this.gMesh.quaternion.set(r.x, r.y, r.z, r.w);
      const vy = b.linvel(_rv as RAPIER.Vector).y;
      if (this.girder === 'drop' && this.gVy < -10 && vy > -3) {
        this.girder = 'landed';
        this.cb.onGirderLand(this, _v.set(t.x, t.y - SPAN.thick / 2, t.z), -this.gVy);
      }
      this.gVy = vy;
    }
  }

  /** The working pose from (front, phase). */
  private pose(idle: boolean): void {
    const site = this.site, w = site.w;
    const f = frontOf(w, site.built);
    const ph = this.ph.ph, s = this.ph.s;
    const spanL = f > 0 ? site.acc[f] - site.acc[f - 1] : 40;
    const slide = ph === 3 ? smooth((s - 0.12) / 0.76) : 1;
    const off = ph === 3 && !idle ? -spanL * (1 - slide) : 0;
    const a0 = site.alongOf(f) + off;
    // truss: from 2 spans behind the front to 1 span ahead
    site.pointAt(a0 - 80, _pt);
    _a.set(_pt.x, _pt.y, _pt.z);
    site.pointAt(a0 + 40, _pt);
    _b.set(_pt.x, _pt.y, _pt.z);
    // beyond the last pier the planned deck stops: keep it level
    const dx = _b.x - _a.x, dy = _b.y - _a.y, dz = _b.z - _a.z;
    const hl = len2(dx, dz) || 1;
    this.yaw = Math.atan2(dx, dz);
    _e.set(-Math.atan2(dy, hl), this.yaw, 0, 'YXZ');
    this.tq.setFromEuler(_e);
    this.tc.set((_a.x + _b.x) / 2, (_a.y + _b.y) / 2 + 10, (_a.z + _b.z) / 2);
    this.truss.position.copy(this.tc);
    this.truss.quaternion.copy(this.tq);
    // legs: local z +60 front (on the next cap), +20 support (deck end), −20 rear, −58 outrigger
    const B = site.blocks;
    let slot = 0;
    const lift = ph === 3 && !idle ? (s < 0.12 ? smooth(s / 0.12) : s > 0.88 ? 1 - smooth((s - 0.88) / 0.12) : 1) * 2.5 : 0;
    const legs = [60, 20, -20, -58];
    for (let li = 0; li < 4; li++) {
      const lz = legs[li];
      site.pointAt(a0 - 20 + lz, _pt);
      const ground = li === 0 ? _pt.y - SPAN.thick - 0.24 + lift : _pt.y;
      for (const sx of [-7, 7]) {
        this.local(sx, 0, lz, _v);
        const h = Math.max(0.5, _v.y - ground);
        this.put(slot++, _v.x, ground + h / 2, _v.z, this.yaw, 0, 0.9, h, 1.1);
      }
      this.local(0, -0.4, lz, _v);
      this.putQ(slot++, _v, this.tq, 17.6, 0.9, li === 3 ? 0.8 : 1.4);
    }
    // girder + trolleys + slings + carrier
    let carrierU = -60;
    let loaded = false;
    let gz = -40; // girder centre, truss-local z (hanging)
    let gMode = 0; // 0 hidden, 1 on the carrier, 2 hanging (truss frame), 3 lift blend, 4 lower blend
    let blend = 0;
    if (idle) {
      carrierU = -60;
      loaded = false;
      gMode = 0;
    } else if (ph === 4) {
      carrierU = -300 + 240 * smooth(s);
      loaded = true;
      gMode = 1;
    } else if (ph === 0) {
      carrierU = -60;
      loaded = s < 0.3;
      gMode = s < 0.3 ? 1 : 3;
      blend = smooth((s - 0.3) / 0.7);
    } else if (ph === 1) {
      carrierU = -60 - 240 * smooth(s * 0.4);
      gMode = 2;
      gz = -40 + 80 * smooth(s);
    } else if (ph === 2) {
      carrierU = -60 - 240 * smooth(0.4 + s * 0.3);
      gMode = 4;
      gz = 40;
      blend = smooth(s);
    } else {
      carrierU = -60 - 240 * smooth(0.7 + s * 0.3);
      gMode = 0;
    }
    if (this.girder === 'drop' || this.girder === 'landed') gMode = 0;
    // carrier: bed, cab, two wheel rows (hidden far back)
    if (carrierU > -250) {
      site.pointAt(a0 + carrierU, _pt);
      const cy = Math.atan2(_pt.dx, _pt.dz);
      const fx = _pt.dx, fz = _pt.dz;
      this.put(slot++, _pt.x, _pt.y + 1.35, _pt.z, cy, 0, 5, 0.7, 42, 0.3, 0.32, 0.36);
      this.put(slot++, _pt.x + fx * 23, _pt.y + 2.3, _pt.z + fz * 23, cy, 0, 4.6, 3, 3.6, 0.95, 0.75, 0.12);
      for (const sx of [-1.9, 1.9]) this.put(slot++, _pt.x - fz * sx, _pt.y + 0.55, _pt.z + fx * sx, cy, 0, 1, 1.1, 40, 0.07, 0.07, 0.08);
    } else for (let i = 0; i < 4; i++) B.setMatrixAt(slot++, ZERO);
    // girder pose
    this.girderVisible = gMode !== 0;
    if (gMode === 1 || gMode === 3) {
      site.pointAt(a0 + carrierU, _pt);
      _gp.set(_pt.x, _pt.y + 1.7 + SPAN.thick / 2, _pt.z);
      _e.set(0, Math.atan2(_pt.dx, _pt.dz), 0, 'YXZ');
      _gq.setFromEuler(_e);
      if (gMode === 3) {
        this.local(0, -4.2 - SPAN.thick / 2, -40, _v);
        _gp.lerp(_v, blend);
        _gq.slerp(this.tq, blend);
      }
    } else if (gMode === 2 || gMode === 4) {
      this.local(0, -4.2 - SPAN.thick / 2, gz, _gp);
      _gq.copy(this.tq);
      if (gMode === 4) {
        const L = site.spanFrame(Math.min(w.n - 2, f), _sp, _sq);
        void L;
        _gp.lerp(_sp, blend);
        _gq.slerp(_sq, blend);
      }
    }
    if (this.girderVisible && this.girder !== 'drop' && this.girder !== 'landed') {
      this.girder = gMode === 1 ? 'none' : 'hang';
      _m.compose(_gp, _gq, _sc.set(1, 1, 40));
      site.spans.setMatrixAt(site.girderSlot, _m);
    } else {
      if (this.girder === 'hang') this.girder = 'none';
      site.spans.setMatrixAt(site.girderSlot, ZERO);
    }
    site.spans.instanceMatrix.needsUpdate = true;
    // trolleys over the girder ends (on the top rails), slings down to it
    const tz = gMode === 2 || gMode === 4 ? gz : ph === 3 && !idle ? 40 - 80 * slide : -40;
    for (let ti = 0; ti < 2; ti++) {
      const z = tz + (ti ? 15 : -15);
      this.local(0, LAUNCHER.h + 1.4, z, _v);
      this.putQ(slot++, _v, this.tq, 18.6, 1.0, 1.8);
      this.local(ti ? 5 : -5, LAUNCHER.h + 2.6, z, _v);
      this.putQ(slot++, _v, this.tq, 3.2, 1.6, 2.4);
    }
    for (let si = 0; si < 4; si++) {
      const ti = si >> 1, sx = si & 1 ? 3 : -3;
      const z = tz + (ti ? 15 : -15);
      if (this.slingCut[si] || this.trolleyCut[ti]) {
        B.setMatrixAt(slot++, ZERO);
        continue;
      }
      this.local(sx, LAUNCHER.h + 0.8, z, _a);
      let bottomY: number;
      if (this.girderVisible && gMode !== 1) {
        _v.set(sx, SPAN.thick / 2, ti ? 15 : -15).applyQuaternion(_gq).add(_gp);
        bottomY = _v.y;
      } else bottomY = _a.y - 3;
      const h = Math.max(0.3, _a.y - bottomY);
      this.put(slot++, _a.x, _a.y - h / 2, _a.z, this.yaw, 0, 0.14, h, 0.14, 0.1, 0.1, 0.1);
    }
    for (; slot < LAUNCHER_SLOTS; slot++) B.setMatrixAt(slot, ZERO);
    B.instanceMatrix.needsUpdate = true;
  }

  /** Truss-local point → relative. */
  private local(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, y, z).applyQuaternion(this.tq).add(this.tc);
  }

  private put(slot: number, x: number, y: number, z: number, yaw: number, pitch: number, sx: number, sy: number, sz: number, r?: number, g?: number, b?: number): void {
    _e.set(pitch, yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    _m.compose(_c.set(x, y, z), _q, _sc.set(sx, sy, sz));
    this.site.blocks.setMatrixAt(slot, _m);
    if (r !== undefined) {
      _col.setRGB(r, g!, b!);
      this.site.blocks.setColorAt(slot, _col);
      if (this.site.blocks.instanceColor) this.site.blocks.instanceColor.needsUpdate = true;
    }
  }
  private putQ(slot: number, p: THREE.Vector3, q: THREE.Quaternion, sx: number, sy: number, sz: number): void {
    _m.compose(p, q, _sc.set(sx, sy, sz));
    this.site.blocks.setMatrixAt(slot, _m);
  }

  // ───────────────────────────── kinematic colliders (legs + walkway) ─────────────────────────────
  private syncKinematic(): void {
    const wd = this.ctx.physics.world;
    const rp = this.site.root.position;
    if (!this.kin) {
      try {
        const b = wd.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(this.tc.x + rp.x, this.tc.y + rp.y, this.tc.z + rp.z));
        const grp = groups(G.WORLD);
        for (const lz of [20, -20, -58])
          for (const sx of [-7, 7]) {
            const c = wd.createCollider(RAPIER.ColliderDesc.cuboid(0.45, 5, 0.55).setTranslation(sx, -5, lz).setCollisionGroups(grp), b);
            this.ctx.physics.tag(c, { kind: 'staticProp', material: 'metal', data: { works: this.site.w.id, launcher: 1 } });
          }
        const walk = wd.createCollider(RAPIER.ColliderDesc.cuboid(0.9, 0.08, 60).setTranslation(LAUNCHER.gx + 1.3, LAUNCHER.h + 0.1, 0).setCollisionGroups(grp), b);
        this.ctx.physics.tag(walk, { kind: 'staticProp', material: 'metal', data: { works: this.site.w.id, walkway: 1 } });
        for (const sx of [-LAUNCHER.gx, LAUNCHER.gx]) {
          const g = wd.createCollider(RAPIER.ColliderDesc.cuboid(0.5, LAUNCHER.h / 2, 60).setTranslation(sx, LAUNCHER.h / 2, 0).setCollisionGroups(grp), b);
          this.ctx.physics.tag(g, { kind: 'staticProp', material: 'metal', data: { works: this.site.w.id, launcher: 1 } });
        }
        this.kin = b;
      } catch (err) {
        reportError('[works] launcher colliders failed', err);
        return;
      }
    }
    this.kin.setNextKinematicTranslation({ x: this.tc.x + rp.x, y: this.tc.y + rp.y, z: this.tc.z + rp.z });
    this.kin.setNextKinematicRotation({ x: this.tq.x, y: this.tq.y, z: this.tq.z, w: this.tq.w });
  }

  private dropKinematic(): void {
    if (this.kin) {
      try {
        this.ctx.physics.world.removeRigidBody(this.kin);
      } catch {
        /* */
      }
      this.kin = null;
    }
  }

  // ───────────────────────────── D01 ─────────────────────────────
  private syncDamage(): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const rp = this.site.root.position;
    _c.set(this.tc.x + rp.x, this.tc.y + rp.y, this.tc.z + rp.z);
    if (!this.dmg) {
      const mk = (x: number, y: number, z: number, hx: number, hy: number, hz: number, hp: number): DestructiblePart => ({ offset: new THREE.Vector3(x, y, z), half: new THREE.Vector3(hx, hy, hz), hp, material: 'metal' });
      this.parts = [
        mk(0, -5, 60, 7, 5.5, 1.5, WORKSCFG.launcherLegHp),
        mk(0, -5, -20, 7, 5.5, 1.5, WORKSCFG.launcherLegHp),
        mk(-3, 1, -55, 0.8, 4, 0.8, WORKSCFG.slingHp),
        mk(3, 1, -55, 0.8, 4, 0.8, WORKSCFG.slingHp),
        mk(-3, 1, -25, 0.8, 4, 0.8, WORKSCFG.slingHp),
        mk(3, 1, -25, 0.8, 4, 0.8, WORKSCFG.slingHp),
        mk(0, LAUNCHER.h + 1.6, -55, 9, 1.4, 1.2, WORKSCFG.trolleyHp),
        mk(0, LAUNCHER.h + 1.6, -25, 9, 1.4, 1.2, WORKSCFG.trolleyHp),
        mk(0, LAUNCHER.h / 2, 0, 9, LAUNCHER.h / 2 + 1, 58, Infinity),
      ];
      try {
        this.dmg = dmg.register({
          kind: 'structure', material: 'metal', center: _c.clone(), half: new THREE.Vector3(10, 12, 66), yaw: this.yaw, hp: Infinity, parts: this.parts, owner: this,
          onHit: () => {},
          onPartDestroyed: (_h, part, hit) => this.partLost(part, hit),
        });
      } catch (err) {
        reportError('[works] launcher D01 failed', err);
      }
      return;
    }
    // slings / trolleys follow the girder (offsets are read at hit time)
    const tz = this.ph.ph === 1 ? -40 + 80 * smooth(this.ph.s) : this.ph.ph === 2 ? 40 : -40;
    for (let i = 0; i < 4; i++) this.parts[2 + i].offset.z = tz + (i >> 1 ? 15 : -15);
    for (let i = 0; i < 2; i++) this.parts[6 + i].offset.z = tz + (i ? 15 : -15);
    this.dmg.setPose(_c, this.yaw);
  }

  private partLost(part: number, hit: DamageHit | null): void {
    if (this.state !== 'work' && part > 1) return;
    const ctx = this.ctx;
    this.local(this.parts[part]?.offset.x ?? 0, this.parts[part]?.offset.y ?? 0, this.parts[part]?.offset.z ?? 0, _v);
    _v.add(this.site.root.position);
    try {
      ctx.damage?.debris.burst(_v, { count: 10, size: 0.6, look: 'metal', color: 0xf09a18, speed: 9, hot: 0.4 });
      ctx.fx.sparks(_v, _a.set(0, 1, 0), 1);
    } catch {
      /* pools */
    }
    this.cb.onSnap(this, _v);
    if (part === 0 || part === 1) {
      this.startTilt(part === 0 ? 1 : -1);
      return;
    }
    if (part >= 2 && part <= 5) this.slingCut[part - 2] = 1;
    if (part === 6 || part === 7) this.trolleyCut[part - 6] = 1;
    // a girder hanging on one side only (or on nothing) goes
    const t0 = this.trolleyCut[0] || (this.slingCut[0] && this.slingCut[1]);
    const t1 = this.trolleyCut[1] || (this.slingCut[2] && this.slingCut[3]);
    const any = this.slingCut.reduce((a, b) => a + b, 0) >= 2;
    if ((t0 || t1 || any) && this.girder === 'hang') this.dropGirder();
    void hit;
  }

  // ───────────────────────────── the fall ─────────────────────────────
  /** sign +1: the front leg went (nose down about the support leg), −1: the rear leg (tail down). */
  startTilt(sign: number): void {
    if (this.state !== 'work') return;
    this.state = 'tilt';
    this.sign = sign;
    this.th = 0;
    this.om = 0.05;
    this.tiltT = 0;
    this.local(0, 0, sign > 0 ? 20 : -20, this.pivot);
    this.q0.copy(this.tq);
    this.c0.copy(this.tc);
    this.dropKinematic();
    // the legs fold away: hide them, debris
    const B = this.site.blocks;
    for (let i = 0; i < 24; i++) if (i < 12) B.setMatrixAt(i, ZERO);
    B.instanceMatrix.needsUpdate = true;
    if (this.girder === 'hang') this.dropGirder();
    this.cb.onTopple(this);
  }

  private tilt(dt: number): void {
    this.tiltT += dt;
    this.om += 1.4 * dt * (1 + this.th);
    this.th += this.om * dt;
    _qr.setFromAxisAngle(AX, this.sign * this.th);
    _q2.copy(this.q0).multiply(_qr);
    // centre rotates about the pivot
    _v.copy(this.c0).sub(this.pivot).applyQuaternion(_q.copy(this.q0).invert()).applyQuaternion(_q2).add(this.pivot);
    this.tc.copy(_v);
    this.tq.copy(_q2);
    this.truss.position.copy(this.tc);
    this.truss.quaternion.copy(this.tq);
    // the tip reaches the ground / the cap, or time: it slides off as a body
    this.local(0, 0, this.sign > 0 ? 64 : -60, _a);
    const ground = this.ctx.world.groundHeightAt(_a.x + this.site.root.position.x, _a.z + this.site.root.position.z);
    if (this.tiltT > 2.5 || this.th > 0.55 || _a.y < ground + 2) this.promote();
  }

  private promote(): void {
    const ctx = this.ctx, wd = ctx.physics.world, rp = this.site.root.position;
    this.state = 'fallen';
    try {
      const b = wd.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(this.tc.x + rp.x, this.tc.y + rp.y, this.tc.z + rp.z)
          .setRotation({ x: this.tq.x, y: this.tq.y, z: this.tq.z, w: this.tq.w })
          .setCcdEnabled(true)
          .setLinearDamping(0.05)
          .setAngularDamping(0.2),
      );
      const grp = groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
      const vol = 2 * (1.6 * LAUNCHER.h * LAUNCHER.len) + 4 * 1.2 * 18;
      const dens = 600000 / vol;
      for (const sx of [-LAUNCHER.gx, LAUNCHER.gx]) {
        const c = wd.createCollider(RAPIER.ColliderDesc.cuboid(0.8, LAUNCHER.h / 2, LAUNCHER.len / 2).setTranslation(sx, LAUNCHER.h / 2, 0).setDensity(dens).setCollisionGroups(grp).setFriction(0.6), b);
        ctx.physics.tag(c, { kind: 'debris', material: 'metal', data: { works: this.site.w.id, launcher: 1 } });
      }
      const x = wd.createCollider(RAPIER.ColliderDesc.cuboid(LAUNCHER.gx, 0.6, 1.2).setTranslation(0, LAUNCHER.h, 0).setDensity(dens).setCollisionGroups(grp), b);
      ctx.physics.tag(x, { kind: 'debris', material: 'metal', data: { works: this.site.w.id, launcher: 1 } });
      // spin about the hinge + a shove off the side (outward = the axis' right)
      const w = this.om * this.sign;
      _v.set(1, 0, 0).applyQuaternion(this.tq);
      _a.set(this.tc.x - this.pivot.x, this.tc.y - this.pivot.y, this.tc.z - this.pivot.z);
      _b.copy(_v).multiplyScalar(w).cross(_a);
      _lv.set(-Math.cos(this.yaw), 0, Math.sin(this.yaw));
      b.setLinvel({ x: _b.x + _lv.x * 3.2, y: _b.y, z: _b.z + _lv.z * 3.2 }, true);
      _sc.set(0, 0, 1).applyQuaternion(this.tq);
      b.setAngvel({ x: _v.x * w + _sc.x * 0.4, y: _v.y * w + _sc.y * 0.4, z: _v.z * w + _sc.z * 0.4 }, true);
      this.body = b;
      ctx.physicsBudget?.track(b, { owner: 'works', priority: 7, onRemove: () => (this.body = null) });
    } catch (err) {
      reportError('[works] launcher promote failed', err);
    }
  }

  /** The landing breaks the truss in the middle: two 300 t halves on a hinge that folds (a dying insect). */
  private fold(): void {
    const b = this.body;
    if (!b) return;
    const ctx = this.ctx, wd = ctx.physics.world, rp = this.site.root.position;
    const t = b.translation(_rt as RAPIER.Vector);
    const r = b.rotation(_rq as RAPIER.Rotation);
    _q.set(r.x, r.y, r.z, r.w);
    const lv = b.linvel(_rv as RAPIER.Vector);
    const lvx = lv.x, lvy = lv.y, lvz = lv.z;
    const av = b.angvel();
    try {
      wd.removeRigidBody(b);
    } catch {
      /* */
    }
    this.body = null;
    this.truss.visible = false;
    const grp = groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
    const dens = 300000 / (2 * 1.6 * LAUNCHER.h * 60 + 2 * 1.2 * 18);
    const made: RAPIER.RigidBody[] = [];
    for (const half of [-1, 1]) {
      _v.set(0, 0, half * 30).applyQuaternion(_q);
      try {
        const hb = wd.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic().setTranslation(t.x + _v.x, t.y + _v.y, t.z + _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCcdEnabled(true).setAngularDamping(0.3),
        );
        for (const sx of [-LAUNCHER.gx, LAUNCHER.gx]) {
          const c = wd.createCollider(RAPIER.ColliderDesc.cuboid(0.8, LAUNCHER.h / 2, 29.5).setTranslation(sx, LAUNCHER.h / 2, 0).setDensity(dens).setCollisionGroups(grp).setFriction(0.6), hb);
          ctx.physics.tag(c, { kind: 'debris', material: 'metal', data: { works: this.site.w.id, launcher: 1 } });
        }
        const x = wd.createCollider(RAPIER.ColliderDesc.cuboid(LAUNCHER.gx, 0.6, 1.2).setTranslation(0, LAUNCHER.h, 0).setDensity(dens).setCollisionGroups(grp), hb);
        ctx.physics.tag(x, { kind: 'debris', material: 'metal', data: { works: this.site.w.id, launcher: 1 } });
        // the fold: each half kicks its free end down about the hinge
        _sc.set(1, 0, 0).applyQuaternion(_q);
        const k = 0.55 * half;
        hb.setLinvel({ x: lvx, y: lvy - 2, z: lvz }, true);
        hb.setAngvel({ x: av.x + _sc.x * k, y: av.y + _sc.y * k, z: av.z + _sc.z * k }, true);
        const mesh = new THREE.Mesh(half < 0 ? this.kit.halfRear : this.kit.halfFront, this.kit.mat);
        mesh.castShadow = !!ctx.quality.current.shadows;
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;
        mesh.userData.owner = 'works';
        mesh.name = 'works.launcherHalf';
        mesh.position.set(t.x + _v.x - rp.x, t.y + _v.y - rp.y, t.z + _v.z - rp.z);
        mesh.quaternion.copy(_q);
        this.site.root.add(mesh);
        const rec = { body: hb as RAPIER.RigidBody | null, mesh };
        this.halves.push(rec);
        made.push(hb);
        ctx.physicsBudget?.track(hb, { owner: 'works', priority: 7, onRemove: () => (rec.body = null) });
      } catch (err) {
        reportError('[works] fold failed', err);
      }
    }
    if (made.length === 2) {
      try {
        const jd = RAPIER.JointData.revolute({ x: 0, y: LAUNCHER.h, z: 30 }, { x: 0, y: LAUNCHER.h, z: -30 }, { x: 1, y: 0, z: 0 });
        wd.createImpulseJoint(jd, made[0], made[1], true);
      } catch (err) {
        reportError('[works] fold hinge failed', err);
      }
    }
    // the break: sparks + debris at the kink
    _v.set(t.x, t.y + LAUNCHER.h, t.z);
    try {
      ctx.damage?.debris.burst(_v, { count: 16, size: 0.8, look: 'metal', color: 0xf09a18, speed: 10, hot: 0.5 });
      ctx.fx.sparks(_v, _a.set(0, 1, 0), 2);
    } catch {
      /* */
    }
    this.cb.onSnap(this, _v);
  }

  /** Slings snap: the 900 t girder falls (flung toward the old road). */
  dropGirder(): void {
    if (this.girder !== 'hang' || this.gBody) return;
    const ctx = this.ctx, wd = ctx.physics.world, rp = this.site.root.position, site = this.site;
    site.spans.getMatrixAt(site.girderSlot, _m);
    _m.decompose(_gp, _gq, _sc);
    if (_sc.z < 1) return;
    this.girder = 'drop';
    site.spans.setMatrixAt(site.girderSlot, ZERO);
    site.spans.instanceMatrix.needsUpdate = true;
    try {
      const mesh = new THREE.Mesh(this.kit.span, this.kit.mat);
      mesh.scale.set(1, 1, 40);
      mesh.position.copy(_gp);
      mesh.quaternion.copy(_gq);
      mesh.castShadow = !!ctx.quality.current.shadows;
      mesh.receiveShadow = true;
      mesh.userData.owner = 'works';
      mesh.name = 'works.girder';
      site.root.add(mesh);
      this.gMesh = mesh;
      const b = wd.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(_gp.x + rp.x, _gp.y + rp.y, _gp.z + rp.z).setRotation({ x: _gq.x, y: _gq.y, z: _gq.z, w: _gq.w }).setCcdEnabled(true),
      );
      const grp = groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
      const c = wd.createCollider(RAPIER.ColliderDesc.cuboid(SPAN.width / 2 - 0.5, SPAN.thick / 2, 20).setDensity(WORKSCFG.spanMass / ((SPAN.width - 1) * SPAN.thick * 40)).setCollisionGroups(grp).setFriction(0.8), b);
      ctx.physics.tag(c, { kind: 'debris', material: 'concrete', data: { works: site.w.id, girder: 1 } });
      // flung toward the old road (the axis' left), a slow roll
      const toRoad = -1;
      _lv.set(-Math.cos(this.yaw) * toRoad, 0, Math.sin(this.yaw) * toRoad);
      b.setLinvel({ x: _lv.x * 9, y: -1, z: _lv.z * 9 }, true);
      _v.set(0, 0, 1).applyQuaternion(_gq);
      b.setAngvel({ x: _v.x * 0.25, y: 0.05, z: _v.z * 0.25 }, true);
      this.gBody = b;
      this.gVy = -1;
      ctx.physicsBudget?.track(b, {
        owner: 'works', priority: 7, mesh, bury: true,
        onRemove: () => {
          this.gBody = null;
          if (this.gMesh) {
            this.gMesh.removeFromParent();
            this.gMesh = null;
          }
        },
      });
      ctx.events.emit('toast', { text: '⛓️ THE SLINGS SNAP · 900 t girder falling', ms: 2200 });
    } catch (err) {
      reportError('[works] girder drop failed', err);
    }
  }

  /** `works drop`: cut both slings of the front trolley. */
  cutSlings(): boolean {
    if (this.girder !== 'hang') return false;
    this.slingCut[2] = this.slingCut[3] = 1;
    this.dropGirder();
    return true;
  }

  /** Girder currently hanging (or on the carrier being lifted). */
  get hanging(): boolean {
    return this.girder === 'hang';
  }

  dispose(): void {
    this.dropKinematic();
    try {
      this.dmg?.unregister();
    } catch {
      /* */
    }
    this.dmg = null;
    const wd = this.ctx.physics.world;
    if (this.body) {
      try {
        wd.removeRigidBody(this.body);
      } catch {
        /* */
      }
      this.body = null;
    }
    for (const hv of this.halves) {
      if (hv.body) {
        try {
          wd.removeRigidBody(hv.body);
        } catch {
          /* */
        }
      }
      hv.mesh.removeFromParent();
    }
    this.halves.length = 0;
    if (this.gBody) {
      try {
        wd.removeRigidBody(this.gBody);
      } catch {
        /* */
      }
      this.gBody = null;
    }
    this.gMesh?.removeFromParent();
    this.gMesh = null;
    this.truss.removeFromParent();
  }
}
