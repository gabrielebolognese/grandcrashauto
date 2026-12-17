import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { TrafficSystem } from '../traffic/TrafficSystem';
import { KW, SHELL, tubeKit } from './kit';
import { TUBE } from './config';
import type { Tube } from './Tube';

/**
 * T5-N07 · a tube segment cut free (both joints dead, still dry inside): lighter than the sea it displaces, it tears out
 * of the trench, rises ~0.4 g, BREACHES the surface like a concrete whale (spray mountain, F02 ring, slow-mo when you
 * watch), rolls over and floats as a drivable island (buoyancy at 4 corners, drifting with the wind). ONE dynamic body
 * with a hollow compound (floor, roof, two walls: the cars inside ride / tumble out of its open ends); while it is
 * still in the trench it ignores the static world (it would wedge against the road's walls). Tracked by the physics
 * budget (priority 8): cleanup removes it.
 */

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _rv = new THREE.Vector3();
const _rq = new THREE.Quaternion();
const _lv = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0 };
const CORNERS: [number, number][] = [[1, 1], [-1, 1], [1, -1], [-1, -1]];

export interface FloatSeg {
  tube: Tube;
  k: number;
  body: RAPIER.RigidBody;
  group: THREE.Group;
  hx: number;
  hy: number;
  hz: number;
  t: number;
  breached: boolean;
  world: boolean;
  splashT: number;
  dead: boolean;
}

export class Floats {
  readonly list: FloatSeg[] = [];

  constructor(private ctx: GameContext) {}

  /** Cut segment k of `tube` free (its joints must already be dead / are killed by the caller). */
  launch(tube: Tube, k: number): FloatSeg | null {
    const ctx = this.ctx;
    const kit = tubeKit(ctx);
    const w = ctx.physics.world;
    const L = tube.len[k];
    const hx = SHELL.x * tube.sx, hy = (SHELL.y1 - SHELL.y0) / 2, hz = L / 2;
    const cy = (SHELL.y0 + SHELL.y1) / 2;
    tube.segPoint(k, 0, cy, 0.5, _v);
    tube.toScene(_v);
    tube.segMatrix(k, _m);
    _m.decompose(_v2, _q, _s);
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(_v.x, _v.y, _v.z)
        .setRotation(_q)
        .setLinearDamping(0.25)
        .setAngularDamping(0.9)
        .setCcdEnabled(true)
        .setCanSleep(true),
    );
    const mass = 2.6e6;
    const vol = 8 * hx * hy * hz;
    const grp = groups(G.WORLD, G.PLAYER | G.NPC | G.DEBRIS | G.PARKED | G.PROP);
    const slab = (x: number, y: number, ex: number, ey: number) => {
      const c = w.createCollider(RAPIER.ColliderDesc.cuboid(ex, ey, hz).setTranslation(x, y, 0).setDensity(mass / vol).setCollisionGroups(grp).setFriction(0.9), body);
      ctx.physics.tag(c, { kind: 'building', material: 'concrete', data: { seatube: tube.t.id, float: k } });
    };
    const fl = -cy; // road level in the body frame
    slab(0, fl - 0.8, hx, 0.8); // floor (under the road)
    slab(0, hy - 0.7, hx, 0.7); // roof
    slab(hx - 0.7, 0, 0.7, hy); // walls
    slab(-hx + 0.7, 0, 0.7, hy);
    slab(0, 0, 0.45, hy - 1.4); // centre wall
    // the visual: the bore + its (dead) lights, in the body frame
    const group = new THREE.Group();
    group.name = 'seatube.float';
    group.userData.owner = 'seatube';
    const mesh = new THREE.Mesh(kit.bore, kit.mat);
    mesh.scale.set(tube.sx, 1, L);
    mesh.position.set(0, -cy, -hz);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    group.position.copy(_v);
    group.quaternion.copy(_q);
    ctx.engine.scene.add(group);
    tube.setSegmentIn(k, false);
    const f: FloatSeg = { tube, k, body, group, hx, hy, hz, t: 0, breached: false, world: false, splashT: 0, dead: false };
    this.list.push(f);
    // roll it over as it comes up (a twist about its long axis)
    _v2.set(0, 0, 1).applyQuaternion(_q);
    body.applyTorqueImpulse({ x: _v2.x * mass * 9, y: 0, z: _v2.z * mass * 9 }, true);
    ctx.physicsBudget?.track(body, {
      owner: 'seatube', priority: 8,
      onRemove: () => this.drop(f, false),
    });
    // cars inside turn physical (they ride it up, then tumble out of the open ends)
    const tr = ctx.features.traffic as unknown as TrafficSystem | undefined;
    tr?.dropCars?.(_v, hz + 10, 1);
    // its rumble
    ctx.cameraRig.shake(0.8, 2.2);
    ctx.events.emit('vibrate', { pattern: [80, 40, 160, 60, 260] });
    void KW;
    return f;
  }

  fixedUpdate(dt: number): void {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const f = this.list[i];
      if (f.dead) {
        this.list.splice(i, 1);
        continue;
      }
      const b = f.body;
      if (!this.ctx.physics.world.bodies.contains(b.handle)) {
        this.drop(f, false);
        continue;
      }
      f.t += dt;
      if (b.isSleeping()) continue;
      const surf = f.tube.t.surf;
      const p = b.translation(_rv as unknown as RAPIER.Vector);
      _t.x = p.x;
      _t.y = p.y;
      _t.z = p.z;
      const r = b.rotation(_rq as unknown as RAPIER.Rotation);
      _q.set(r.x, r.y, r.z, r.w);
      const m = b.mass();
      // buoyancy: 4 corners at the bottom plane; each carries ¼ of (1 + lift)·m·g when fully under
      const lift = TUBE.floatLift;
      let sub = 0;
      for (const [cx, cz] of CORNERS) {
        _v.set(cx * f.hx * 0.85, -f.hy, cz * f.hz * 0.85).applyQuaternion(_q);
        const px = _t.x + _v.x, py = _t.y + _v.y, pz = _t.z + _v.z;
        const d = Math.max(0, Math.min(1, (surf - py) / (2 * f.hy)));
        sub += d / 4;
        if (d <= 0) continue;
        _imp.x = 0;
        _imp.y = (m * 9.81 * (1 + lift) * d * dt) / 4;
        _imp.z = 0;
        _pt.x = px;
        _pt.y = py;
        _pt.z = pz;
        b.applyImpulseAtPoint(_imp, _pt, true);
      }
      // water drag (heavy under water) + the wind's drift once it floats
      const lv = b.linvel(_lv as unknown as RAPIER.Vector);
      const k = Math.min(1, dt * (0.25 + 1.6 * sub));
      const wnd = GLOBAL_UNIFORMS.uWind.value;
      _imp.x = (-lv.x * k + (sub < 0.95 ? wnd.x * 0.02 * dt : 0)) * m;
      _imp.y = -lv.y * k * 0.35 * m;
      _imp.z = (-lv.z * k + (sub < 0.95 ? wnd.z * 0.02 * dt : 0)) * m;
      b.applyImpulse(_imp, true);
      // out of the trench: it meets the world again (sea floor, vent islands, ships)
      if (!f.world && _t.y > f.tube.jy[f.k] + 16) {
        f.world = true;
        const grp = groups(G.WORLD, G.WORLD | G.PLAYER | G.NPC | G.DEBRIS | G.PARKED | G.PROP);
        for (let c = 0; c < b.numColliders(); c++) b.collider(c).setCollisionGroups(grp);
      }
      // the breach: its top crosses the surface going up fast
      if (!f.breached && _t.y + f.hy > surf - 1 && lv.y > 2) {
        f.breached = true;
        this.breach(f, lv.y);
      }
      if (f.breached && f.splashT <= 0 && Math.abs(_t.y - surf) < f.hy && Math.abs(lv.y) > 3) {
        f.splashT = 0.12;
        this.splashAround(f, Math.min(1, Math.abs(lv.y) / 12));
      }
      if (f.splashT > 0) f.splashT -= dt;
    }
  }

  update(): void {
    for (const f of this.list) {
      if (f.dead) continue;
      const b = f.body;
      if (!this.ctx.physics.world.bodies.contains(b.handle)) continue;
      const p = b.translation(_rv as unknown as RAPIER.Vector), r = b.rotation(_rq as unknown as RAPIER.Rotation);
      f.group.position.set(p.x, p.y, p.z);
      f.group.quaternion.set(r.x, r.y, r.z, r.w);
    }
  }

  private breach(f: FloatSeg, vy: number): void {
    const ctx = this.ctx;
    const p = f.body.translation(_rv as unknown as RAPIER.Vector);
    _v.set(p.x, f.tube.t.surf, p.z);
    ctx.features.shockwave?.spawn({ position: _v, tier: 'medium', source: 'seatube.float', pure: true, damage: false, strength: 0.7 });
    this.splashAround(f, 1);
    _v2.set(0, 30 + vy * 2, 0);
    ctx.fx.splash?.({ position: _v, velocity: _v2, size: 16 });
    ctx.cameraRig.shake(0.9, 1.6);
    const d = ctx.engine.camera.position.distanceTo(_v);
    if (d < TUBE.slowR && ctx.game.state === 'driving') {
      ctx.game.holdTimeScale('seatube.float', 0.4);
      window.setTimeout(() => ctx.game.holdTimeScale('seatube.float', null), 1200);
    }
    ctx.events.emit('toast', { text: `🐋 A SEGMENT OF THE ${f.tube.t.name.toUpperCase()} BREACHES THE SURFACE`, ms: 3000 });
    ctx.events.emit('collapse.impact', { position: _v, size: 60, energy: 5e8, kind: 'tube' });
  }

  private splashAround(f: FloatSeg, k: number): void {
    const ctx = this.ctx;
    const p = f.body.translation(_rv as unknown as RAPIER.Vector), r = f.body.rotation(_rq as unknown as RAPIER.Rotation);
    _q.set(r.x, r.y, r.z, r.w);
    const px = p.x, pz = p.z;
    const surf = f.tube.t.surf;
    for (let i = 0; i < 6; i++) {
      const zz = ((i / 5) * 2 - 1) * f.hz * 0.9;
      for (const sd of [1, -1]) {
        _v.set(sd * f.hx, 0, zz).applyQuaternion(_q);
        _v.x += px;
        _v.z += pz;
        _v.y = surf;
        _v2.set(0, 10 + 22 * k * Math.random(), 0);
        ctx.fx.splash?.({ position: _v, velocity: _v2, size: 5 + 7 * k });
      }
    }
  }

  private drop(f: FloatSeg, removeBody: boolean): void {
    if (f.dead) return;
    f.dead = true;
    f.group.removeFromParent();
    if (removeBody && this.ctx.physics.world.bodies.contains(f.body.handle)) {
      this.ctx.physicsBudget?.untrack?.(f.body);
      this.ctx.physics.world.removeRigidBody(f.body);
    }
  }

  /** The floats of a tube (reset / unload): remove them (segment back in place is the caller's job). */
  clear(tube: Tube | null): void {
    for (const f of this.list) if (!tube || f.tube === tube) this.drop(f, true);
    for (let i = this.list.length - 1; i >= 0; i--) if (this.list[i].dead) this.list.splice(i, 1);
  }

  get count(): number {
    let n = 0;
    for (const f of this.list) if (!f.dead) n++;
    return n;
  }

  /** The newest live float (watch). */
  last(): FloatSeg | null {
    for (let i = this.list.length - 1; i >= 0; i--) if (!this.list[i].dead) return this.list[i];
    return null;
  }
}

/** `tube watch`: a slow orbit on the newest floating segment, else the flood front. */
export class TubeCam implements CameraOverride {
  readonly owner = 'seatube.watch';
  blendIn = 1.2;
  blendOut = 1.0;
  shake = true;
  cancellable = true;
  private t = 0;
  private a = 0;
  private pos = new THREE.Vector3();
  private look = new THREE.Vector3();
  private init = false;
  target: () => { p: THREE.Vector3; r: number } | null = () => null;

  pose(dt: number, out: CameraOverridePose): boolean {
    const g = this.target();
    if (!g || (this.t += dt) > 30) return false;
    this.a += dt * 0.25;
    _v.set(g.p.x + Math.cos(this.a) * g.r, g.p.y + g.r * 0.35, g.p.z + Math.sin(this.a) * g.r);
    const k = this.init ? 1 - Math.exp(-dt * 2.5) : 1;
    this.init = true;
    this.pos.lerp(_v, k);
    this.look.lerp(g.p, k);
    out.pos.copy(this.pos);
    _m.lookAt(this.pos, this.look, _v2.set(0, 1, 0));
    out.quat.setFromRotationMatrix(_m);
    out.fov = 58;
    return true;
  }

  reset(): void {
    this.t = 0;
    this.init = false;
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.look.x -= dx;
    this.look.z -= dz;
  }
}
