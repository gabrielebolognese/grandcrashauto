import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { FireHandle, TrailHandle } from '../../game/contracts';
import { skyGround, skySurface } from '../../missiles/ground';
import { len2 } from '../../core/math';
import { HCFG } from './config';
import { PODS, SECTIONS, SECTION_NAMES, sectionCentre } from './model';
import type { Halcyon } from './Halcyon';
import type { HalcyonSystem } from './System';

/**
 * T7-N02 · what falls off a Halcyon:
 *  - torn pods (PodPiece): ballistic with a tumble, fans winding down, a fire trail; ground = a big blast,
 *  - the five hull sections after the impact (Section): the ship's momentum split by point velocity (v + ω × r: the
 *    split conserves it), each a kinematic body (cars and wrecks get shoved) integrated here: gravity, a bounce, then a
 *    long slide (ploughMu × g) through whatever stands there: D01 `impact` damage at its leading edge every 0.1 s
 *    (radius ploughR: D03 collapses the towers it ploughs through), dust walls, a gouge, sparks. Water: a spray wall,
 *    then it floods and sinks stern-up with bubbles. At rest it burns for a while, then becomes graveyard rubble.
 */

export interface PodPiece {
  ship: Halcyon;
  pod: number;
  readonly pos: THREE.Vector3;
  readonly vel: THREE.Vector3;
  readonly quat: THREE.Quaternion;
  readonly angVel: THREE.Vector3;
  spool: number;
  spinA: number;
  readonly proxy: THREE.Object3D;
  trail: TrailHandle | null;
  t: number;
  done: boolean;
}

interface Section {
  ship: Halcyon;
  s: number;
  readonly group: THREE.Group;
  readonly lights: THREE.Mesh;
  /** Centre of the section (world, LOCAL coords) and its offset in the ship frame. */
  readonly pos: THREE.Vector3;
  readonly c: THREE.Vector3;
  readonly vel: THREE.Vector3;
  readonly quat: THREE.Quaternion;
  readonly angVel: THREE.Vector3;
  body: RAPIER_T.RigidBody | null;
  fires: FireHandle[];
  halfLen: number;
  onGround: boolean;
  landed: boolean;
  sinking: boolean;
  rest: boolean;
  restT: number;
  dmgT: number;
  dustT: number;
  readonly gouge: THREE.Vector3;
  water: number;
  life: number;
  ploughed: number;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _ql = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _bt = { x: 0, y: 0, z: 0 };
const UPV = new THREE.Vector3(0, 1, 0);
const HALF_H = 12;
const _ax = new THREE.Vector3();
const _d0 = new THREE.Vector3();
const _d1 = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _hub = new THREE.Vector3();
const _bv = new THREE.Vector3();

export class Pieces {
  readonly pods: PodPiece[] = [];
  readonly sections: Section[] = [];
  private blasts: { t: number; sec: Section }[] = [];
  readonly stats = { splits: 0, ploughM: 0, sunk: 0, damageCalls: 0, blades: 0 };

  constructor(private sys: HalcyonSystem) {}

  // ─────────────────────────────── torn pods ───────────────────────────────
  podPiece(S: Halcyon, i: number): void {
    const { ctx } = this.sys;
    const proxy = new THREE.Object3D();
    proxy.userData.owner = 'halcyon';
    ctx.engine.scene.add(proxy);
    const p: PodPiece = {
      ship: S, pod: i, pos: S.podWorld(i, new THREE.Vector3()), vel: new THREE.Vector3(), quat: S.root.quaternion.clone(), angVel: new THREE.Vector3(),
      spool: S.pods[i].spool || 0.6, spinA: S.pods[i].spinA, proxy, trail: null, t: 0, done: false,
    };
    // point velocity of the ship there + a kick outward
    _w.copy(p.pos).sub(S.root.position);
    p.vel.copy(S.vel).add(_v.copy(S.angVel).cross(_w));
    _v.set(Math.sign(PODS[i].x) * 5, -1, 0).applyQuaternion(S.root.quaternion);
    p.vel.add(_v);
    p.angVel.set((Math.random() - 0.5) * 0.5, (Math.random() - 0.5) * 0.3, Math.sign(PODS[i].x) * (0.25 + Math.random() * 0.3)).applyQuaternion(S.root.quaternion);
    proxy.position.copy(p.pos);
    if (ctx.fx.attachTrail) p.trail = ctx.fx.attachTrail(proxy, new THREE.Vector3(0, 0, 0), { fire: 1, smoke: 1, size: 16, cap: 8 });
    this.pods.push(p);
  }

  // ─────────────────────────────── the split ───────────────────────────────
  /** The ship hit the ground / water: five sections take its momentum. */
  split(S: Halcyon, water: boolean): void {
    const { ctx } = this.sys;
    const K = this.sys.kit();
    this.stats.splits++;
    const q = S.root.quaternion;
    // attached pods tear off as pieces too
    for (let i = 0; i < 6; i++) if (!S.pods[i].lost) {
      S.pods[i].lost = true;
      this.podPiece(S, i);
    }
    for (let s = 0; s < SECTIONS.length; s++) {
      const group = new THREE.Group();
      group.name = `halcyon-${S.id}-${SECTION_NAMES[s]}`;
      group.userData.owner = 'halcyon';
      const mesh = new THREE.Mesh(K.sections[s], this.sys.hullMat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
      const lights = new THREE.Mesh(K.lights[s], this.sys.lightMat);
      group.add(lights);
      const c = sectionCentre(s, new THREE.Vector3());
      const pos = c.clone().applyQuaternion(q).add(S.root.position);
      _w.copy(pos).sub(S.root.position);
      const vel = S.vel.clone().add(_v.copy(S.angVel).cross(_w));
      // the hull snaps: each piece gets a twist of its own; the island cartwheels
      const angVel = S.angVel.clone().add(_v.set((Math.random() - 0.5) * 0.25, (Math.random() - 0.5) * 0.35, (Math.random() - 0.5) * 0.25));
      if (s === 2) {
        _v.set(0, 0, -0.9).applyQuaternion(q);
        angVel.add(_v);
        vel.y += 10;
      }
      const [a, b] = SECTIONS[s];
      const sec: Section = {
        ship: S, s, group, lights, pos, c, vel, quat: q.clone(), angVel, body: null, fires: [], halfLen: (b - a) / 2, onGround: false, landed: false,
        sinking: false, rest: false, restT: 0, dmgT: 0, dustT: 0, gouge: pos.clone(), water: -Infinity, life: 0, ploughed: 0,
      };
      this.place(sec);
      ctx.engine.scene.add(group);
      // a kinematic box that shoves what it ploughs into
      const body = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(pos.x, pos.y, pos.z).setRotation(q));
      const col = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(s === 4 ? 22 : 34, HALF_H, sec.halfLen * 0.95).setCollisionGroups(groups(G.WORLD, G.PLAYER | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE)),
        body,
      );
      ctx.physics.tag(col, { kind: 'misc', material: 'metal', id: S.id, data: { ship: `halcyon:${S.id}`, part: SECTION_NAMES[s], halcyon: S.id } });
      sec.body = body;
      // fuel fires along it
      _p.set(c.x, 10, c.z);
      sec.fires.push(ctx.fx.attachFire(group, _p.clone(), 3.2));
      if (s !== 2) sec.fires.push(ctx.fx.attachFire(group, _p.set(c.x + 18, 6, c.z - sec.halfLen * 0.5), 2.4));
      this.sections.push(sec);
      this.blasts.push({ t: 0.15 + s * 0.28 + Math.random() * 0.15, sec });
    }
    if (water) {
      _p.copy(S.root.position);
      ctx.fx.splash?.({ position: _p, velocity: S.vel, size: 80 });
    }
  }

  private place(sec: Section): void {
    sec.group.quaternion.copy(sec.quat);
    _v.copy(sec.c).applyQuaternion(sec.quat);
    sec.group.position.copy(sec.pos).sub(_v);
  }

  fixedUpdate(dt: number): void {
    const { ctx } = this.sys;
    // pods
    for (const p of this.pods) {
      if (p.done) continue;
      p.vel.y -= 9.81 * dt;
      p.vel.multiplyScalar(1 - 0.02 * dt);
      p.pos.addScaledVector(p.vel, dt);
      const a = p.angVel.length();
      if (a > 1e-4) {
        _q.setFromAxisAngle(_v.copy(p.angVel).divideScalar(a), a * dt);
        p.quat.premultiply(_q);
      }
      p.spool = Math.max(0, p.spool - dt / 6);
      p.spinA += p.spool * 7 * dt;
      p.t -= dt;
      if (p.t > 0) continue;
      p.t = 0.1;
      const gy = skySurface(ctx, p.pos.x, p.pos.z);
      if (p.pos.y < gy + 6) this.podDown(p, gy);
    }
    // sections
    for (const sec of this.sections) this.stepSection(sec, dt);
  }

  private podDown(p: PodPiece, gy: number): void {
    const { ctx } = this.sys;
    p.done = true;
    p.pos.y = gy + 3;
    p.trail?.stop();
    p.trail = null;
    ctx.fx.blast?.({ position: p.pos, velocity: p.vel, tier: 'huge', radius: 28, fireball: 18, source: 'halcyon.pod', sourceRef: p.ship });
    ctx.fx.debrisBurst?.({ position: p.pos, velocity: _v.set(0, 12, 0), count: 18, size: 2.2, kind: 'metal' });
    ctx.fx.fuelFire?.({ position: p.pos, size: 14, duration: 40, onWater: false });
    p.proxy.removeFromParent();
    this.throwBlades(p);
  }

  /**
   * N02-b: the two fans shatter on impact: six 9 m blades (P05 Blades pool) scythe out across the ground, slicing
   * lampposts, trees, car roofs and people for 2 s. Only near the camera (the pool is 8 blades, shared with helis).
   */
  private throwBlades(p: PodPiece): void {
    const { ctx } = this.sys;
    const B = ctx.features.heli?.blades;
    if (!B || !this.sys.camNear(p.pos, 1500)) return;
    _ax.set(0, 1, 0).applyQuaternion(p.quat);
    if (_ax.y < 0) _ax.negate();
    // two orthonormal vectors in the fan disc
    _d0.set(1, 0, 0);
    if (Math.abs(_ax.x) > 0.9) _d0.set(0, 0, 1);
    _d0.addScaledVector(_ax, -_d0.dot(_ax)).normalize();
    _d1.crossVectors(_ax, _d0);
    for (let k = 0; k < 6; k++) {
      const a = p.spinA + (k % 3) * ((Math.PI * 2) / 3) + (k >= 3 ? 1 : 0) + Math.random() * 0.4;
      _dir.copy(_d0).multiplyScalar(Math.cos(a)).addScaledVector(_d1, Math.sin(a));
      _hub.copy(p.pos).addScaledVector(_ax, 2 + (k >= 3 ? 4 : 0));
      // tangential (the fan's last spin) + outward fling + a hop
      _bv.crossVectors(_ax, _dir).multiplyScalar(38 + 30 * p.spool + Math.random() * 10);
      _bv.addScaledVector(_dir, 14).addScaledVector(p.vel, 0.25);
      _bv.y = Math.abs(_bv.y) + 5 + Math.random() * 6;
      B.spawn(_hub, _dir, 9, 1.1, _bv, _ax, 12 + Math.random() * 6);
    }
    this.stats.blades += 6;
  }

  private stepSection(sec: Section, dt: number): void {
    const { ctx } = this.sys;
    if (sec.rest) return;
    sec.life += dt;
    const C = HCFG;
    if (sec.sinking) {
      sec.vel.x *= Math.exp(-dt * 0.7);
      sec.vel.z *= Math.exp(-dt * 0.7);
      sec.vel.y += (-(sec.life > 6 ? 2.2 : 0.6) - sec.vel.y) * Math.min(1, dt * 0.8);
      sec.pos.addScaledVector(sec.vel, dt);
      // flooding: the stern (or the bow) rises as it goes down
      _v.set(1, 0, 0).applyQuaternion(sec.quat);
      _q.setFromAxisAngle(_v, (sec.s < 2 ? -1 : 1) * 0.03 * dt);
      if (sec.life < 40) sec.quat.premultiply(_q);
      sec.dustT -= dt;
      if (sec.dustT <= 0) {
        sec.dustT = 0.5;
        _p.set(sec.pos.x + (Math.random() - 0.5) * 40, sec.water, sec.pos.z + (Math.random() - 0.5) * 40);
        ctx.fx.bubbles?.(_p, 6);
        if (sec.life < 8) ctx.fx.steam?.(_p, 8);
      }
      if (sec.pos.y < sec.water - 2) for (const f of sec.fires) f.stop();
      if (sec.pos.y < sec.water - 60) {
        this.stats.sunk++;
        this.removeSection(sec);
        return;
      }
    } else {
      sec.vel.y -= 9.81 * dt;
      sec.pos.addScaledVector(sec.vel, dt);
      const a = sec.angVel.length();
      if (a > 1e-4) {
        _q.setFromAxisAngle(_v.copy(sec.angVel).divideScalar(a), a * dt);
        sec.quat.premultiply(_q);
      }
      const gy = skyGround(ctx, sec.pos.x, sec.pos.z);
      const sy = skySurface(ctx, sec.pos.x, sec.pos.z);
      const h = len2(sec.vel.x, sec.vel.z);
      if (sy > gy + 0.5 && sec.pos.y - 6 < sy) {
        // into the water: a spray wall, then it floods
        sec.sinking = true;
        sec.water = sy;
        sec.life = 0;
        _p.copy(sec.pos).setY(sy);
        ctx.fx.splash?.({ position: _p, velocity: sec.vel, size: 45 });
        ctx.fx.spraySheet?.(_p, sec.vel, 3);
        for (const f of sec.fires) f.stop();
        sec.fires.length = 0;
      } else if (sec.pos.y - HALF_H < gy) {
        const first = !sec.landed;
        sec.onGround = true;
        sec.landed = true;
        sec.pos.y = gy + HALF_H;
        if (sec.vel.y < 0) {
          const vi = -sec.vel.y;
          sec.vel.y = vi * (sec.s === 2 && first ? 0.45 : 0.12);
          if (first) this.landHit(sec, vi);
        }
        // sliding friction
        const dv = Math.min(h, C.ploughMu * 9.81 * dt);
        if (h > 0.01) {
          sec.vel.x -= (sec.vel.x / h) * dv;
          sec.vel.z -= (sec.vel.z / h) * dv;
        }
        sec.ploughed += h * dt;
        this.stats.ploughM = Math.max(this.stats.ploughM, Math.round(sec.ploughed));
        // the hull settles flat on the ground (the island tumbles on for a while)
        const keep = sec.s === 2 && sec.life < 3 ? 0.4 : 2.2;
        sec.angVel.multiplyScalar(Math.exp(-dt * keep));
        _fwd(sec.quat, _v);
        _e.set(0, Math.atan2(_v.x, _v.z), 0);
        _ql.setFromEuler(_e);
        if (!(sec.s === 2 && sec.life < 3)) sec.quat.slerp(_ql, Math.min(1, dt * 0.9));
        // plough: damage at the leading edge, dust, sparks, a gouge
        sec.dmgT -= dt;
        if (sec.dmgT <= 0 && h > 3) {
          sec.dmgT = 0.1;
          this.plough(sec, h);
        }
        if (h < 0.4 && Math.abs(sec.vel.y) < 0.5) {
          sec.rest = true;
          sec.restT = 0;
          sec.vel.set(0, 0, 0);
          sec.angVel.set(0, 0, 0);
        }
      } else sec.onGround = false;
    }
    this.place(sec);
    const b = sec.body;
    if (b && ctx.physics.world.bodies.contains(b.handle)) {
      _bt.x = sec.pos.x;
      _bt.y = sec.pos.y;
      _bt.z = sec.pos.z;
      b.setNextKinematicTranslation(_bt);
      b.setNextKinematicRotation(sec.quat);
    }
  }

  /** First touch of a section: a crunch the size of a building. */
  private landHit(sec: Section, vi: number): void {
    const { ctx } = this.sys;
    _p.copy(sec.pos);
    _p.y -= HALF_H;
    try {
      ctx.damage?.apply({ position: _p.clone(), radius: HCFG.ploughR * 1.6, impulse: 14, damage: HCFG.ploughDp * Math.min(3, vi / 10), kind: 'impact', source: 'halcyon.plough', sourceRef: sec.ship, falloff: 'linear' });
      this.stats.damageCalls++;
    } catch {
      /* D01 off */
    }
    ctx.fx.dust(_p, 4);
    ctx.fx.gouge?.(this.gStart(sec, _w), _p, 30);
    this.sys.cam.shakeIt(0.6);
  }

  private gStart(sec: Section, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(sec.gouge);
  }

  private plough(sec: Section, h: number): void {
    const { ctx } = this.sys;
    const C = HCFG;
    // leading edge: the direction it slides, half a section ahead, on the ground
    _v.set(sec.vel.x / h, 0, sec.vel.z / h);
    _p.copy(sec.pos).addScaledVector(_v, sec.halfLen * 0.9);
    _p.y = sec.pos.y - HALF_H * 0.5;
    try {
      ctx.damage?.apply({ position: _p.clone(), radius: C.ploughR, impulse: 6 + h * 0.25, damage: C.ploughDp * Math.min(1.5, h / 30), kind: 'impact', source: 'halcyon.plough', sourceRef: sec.ship, dir: _v.clone(), falloff: 'linear' });
      this.stats.damageCalls++;
    } catch {
      /* D01 off */
    }
    sec.dustT -= 0.1;
    if (sec.dustT <= 0) {
      sec.dustT = 0.3;
      ctx.fx.dust(_p, Math.min(5, 1.5 + h / 12));
      _w.set(-_v.z, 0, _v.x);
      ctx.fx.sparks(_p.addScaledVector(_w, 30), UPV, 1.2);
    }
    if (sec.pos.distanceTo(sec.gouge) > 14) {
      _w.copy(sec.pos);
      _w.y -= HALF_H;
      ctx.fx.gouge?.(sec.gouge, _w, 34);
      sec.gouge.copy(_w);
    }
  }

  update(dt: number): void {
    const { ctx } = this.sys;
    // the five fuel-bunker blasts (staggered just after the impact)
    for (let i = this.blasts.length - 1; i >= 0; i--) {
      const B = this.blasts[i];
      B.t -= dt;
      if (B.t > 0) continue;
      this.blasts.splice(i, 1);
      const sec = B.sec;
      if (!sec.group.parent) continue;
      _p.copy(sec.pos);
      ctx.fx.blast?.({ position: _p, velocity: sec.vel, tier: 'huge', radius: 60, fireball: 38, shock: true, source: 'halcyon.bunker', sourceRef: sec.ship });
      if (sec.s === 0 || sec.s === 4) ctx.fx.fuelFire?.({ position: _p, size: 30, duration: 90, onWater: sec.sinking });
    }
    for (const p of this.pods) if (!p.done) p.proxy.position.copy(p.pos);
    // resting sections: lights die, fires burn down, then graveyard rubble
    for (const sec of this.sections) {
      if (sec.life > 3 && sec.lights.visible) sec.lights.visible = Math.random() > 0.08 ? sec.life < 6 : false;
      if (!sec.rest) continue;
      sec.restT += dt;
      if (sec.restT > 75 && sec.fires.length) {
        for (const f of sec.fires) f.stop();
        sec.fires.length = 0;
      }
      if (sec.restT > 90) this.bury(sec);
    }
    // finished pieces out of the lists
    for (let i = this.pods.length - 1; i >= 0; i--) if (this.pods[i].done) this.pods.splice(i, 1);
    for (let i = this.sections.length - 1; i >= 0; i--) if (!this.sections[i].group.parent) this.sections.splice(i, 1);
  }

  private bury(sec: Section): void {
    const { ctx } = this.sys;
    for (const f of sec.fires) f.stop();
    sec.fires.length = 0;
    sec.lights.visible = false;
    sec.group.remove(sec.lights);
    let ok = 0;
    try {
      ok = ctx.physicsBudget.bury(sec.group, { owner: 'halcyon' });
    } catch {
      ok = 0;
    }
    this.removeSection(sec, ok > 0);
  }

  private removeSection(sec: Section, buried = false): void {
    const { ctx } = this.sys;
    for (const f of sec.fires) f.stop();
    sec.fires.length = 0;
    if (sec.body) ctx.physics.removeBody(sec.body);
    sec.body = null;
    if (!buried || sec.group.parent) sec.group.removeFromParent();
    sec.rest = true;
  }

  /** Floating origin: our world-space state moves with the world (groups / proxies are shifted by core). */
  shift(dx: number, dz: number): void {
    for (const p of this.pods) {
      p.pos.x -= dx;
      p.pos.z -= dz;
    }
    for (const s of this.sections) {
      s.pos.x -= dx;
      s.pos.z -= dz;
      s.gouge.x -= dx;
      s.gouge.z -= dz;
    }
  }

  /** Cleanup / dispose: every piece and section goes. */
  clear(): void {
    for (const p of this.pods) {
      p.trail?.stop();
      p.proxy.removeFromParent();
    }
    this.pods.length = 0;
    for (const s of this.sections) this.removeSection(s);
    this.sections.length = 0;
    this.blasts.length = 0;
  }

  /** Middle of the sections of ship S (null when it has none). */
  centroid(S: Halcyon, out: THREE.Vector3): THREE.Vector3 | null {
    let n = 0;
    out.set(0, 0, 0);
    for (const s of this.sections) {
      if (s.ship !== S || !s.group.parent) continue;
      out.add(s.pos);
      n++;
    }
    return n ? out.divideScalar(n) : null;
  }

  /** Sections still moving (agent state). */
  get moving(): number {
    let n = 0;
    for (const s of this.sections) if (!s.rest) n++;
    return n;
  }
}

function _fwd(q: THREE.Quaternion, out: THREE.Vector3): THREE.Vector3 {
  return out.set(0, 0, 1).applyQuaternion(q);
}
