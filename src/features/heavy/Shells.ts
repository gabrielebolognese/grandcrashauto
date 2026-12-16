import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { HEAVY } from './config';
import { emitPuff } from './fxkit';

const MAX = 12;
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _e = new THREE.Vector3();
const _x = new THREE.Vector3();
const _en = new THREE.Vector3();
const _nin = new THREE.Vector3();
const _t = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const Z = new THREE.Vector3(0, 0, 1);
const _out: DestructibleHandle[] = [];
const HIT_GROUPS = groups(G.ALL, G.WORLD | G.PARKED | G.PROP | G.NPC | G.PLANE | G.DEBRIS | G.PLAYER);

interface Shell {
  alive: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  /** Flight time (s), distance flown (m) since the last surface (streak length). */
  t: number;
  run: number;
  pens: number;
  owner: unknown;
  ownerBody: RAPIER.RigidBody | null;
}

/**
 * V04 · Tank cannon shells: a small pool of ballistic rounds (900 m/s) that PUNCH THROUGH buildings. Each fixed step a
 * ray covers the step; a building collider (tag 'building', any D02 set) is entered, its D01 box gives the far wall
 * (ray / yawed-box exit), D01 takes the entry hole, the tunnel (a capsule along the path) and the exit hole, dust and
 * glass blow out of both faces and the round flies on at 60 % speed. The third building, the ground, a vehicle or a
 * prop detonates it (F01 blast r 10). One additive InstancedMesh draws the hot streaks; positions are LOCAL and
 * shifted here on originShift (the mesh is noOriginShift).
 */
export class Shells {
  private shells: Shell[] = [];
  private mesh: THREE.InstancedMesh;
  private ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
  private offs: (() => void)[] = [];
  stats = { fired: 0, penetrations: 0, detonations: 0 };

  constructor(private ctx: GameContext) {
    for (let i = 0; i < MAX; i++) this.shells.push({ alive: false, pos: new THREE.Vector3(), vel: new THREE.Vector3(), t: 0, run: 0, pens: 0, owner: null, ownerBody: null });
    const geo = new THREE.CylinderGeometry(0.5, 0.5, 1, 6, 1, true).rotateX(Math.PI / 2).translate(0, 0, -0.5);
    const mat = new THREE.MeshBasicMaterial({ color: 0xffc27a, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    this.mesh = new THREE.InstancedMesh(geo, mat, MAX);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'heavy';
    this.mesh.renderOrder = 5;
    ctx.engine.scene.add(this.mesh);
    warmMaterials(ctx, [{ material: mat, instanced: true }]);
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        for (const s of this.shells) if (s.alive) (s.pos.x -= delta.x), (s.pos.z -= delta.z);
      }),
    );
  }

  get live(): number {
    let n = 0;
    for (const s of this.shells) if (s.alive) n++;
    return n;
  }

  /** Launch a round from the muzzle (LOCAL) along dir, inheriting the hull's velocity. */
  fire(muzzle: THREE.Vector3, dir: THREE.Vector3, inherit: THREE.Vector3, owner: unknown, ownerBody: RAPIER.RigidBody | null): void {
    const C = HEAVY.cannon;
    let s = this.shells.find((x) => !x.alive);
    if (!s) {
      // the oldest one goes off where it is
      s = this.shells.reduce((a, b) => (a.t > b.t ? a : b));
      this.detonate(s, s.pos, null, -1);
    }
    s.alive = true;
    s.pos.copy(muzzle);
    s.vel.copy(dir).normalize().multiplyScalar(C.speed).add(inherit);
    s.t = 0;
    s.run = 0;
    s.pens = C.pens;
    s.owner = owner;
    s.ownerBody = ownerBody;
    this.stats.fired++;
  }

  fixedUpdate(dt: number): void {
    const C = HEAVY.cannon;
    const g = Math.abs(this.ctx.physics.world.gravity.y) * C.gravity;
    for (const s of this.shells) {
      if (!s.alive) continue;
      s.t += dt;
      s.vel.y -= g * dt;
      const sp = s.vel.length();
      if (s.t > C.life || sp < 1) {
        this.detonate(s, s.pos, null, -1, true);
        continue;
      }
      _d.copy(s.vel).multiplyScalar(1 / sp);
      let step = sp * dt;
      // up to two surfaces per step (punch out of one wall, straight into the next)
      for (let k = 0; k < 3 && s.alive && step > 0.01; k++) {
        const hit = this.cast(s.pos, _d, step, s.ownerBody);
        if (!hit) {
          s.pos.addScaledVector(_d, step);
          s.run += step;
          break;
        }
        const toi = hit.timeOfImpact;
        _p.copy(s.pos).addScaledVector(_d, toi);
        _n.set(hit.normal.x, hit.normal.y, hit.normal.z);
        const tag = this.ctx.physics.tagOf(hit.collider.handle);
        if (tag?.kind === 'building' && s.pens > 0) {
          const out = this.penetrate(s, _p, _d, _n, hit.collider.handle);
          step -= toi + out;
        } else {
          this.detonate(s, _p, _n, hit.collider.handle);
        }
      }
      if (!s.alive) continue;
      // below the analytic ground (no collider streamed in yet) or in the sea
      const gy = this.ground(s.pos.x, s.pos.z);
      if (s.pos.y < gy) {
        s.pos.y = gy;
        this.detonate(s, s.pos, _n.set(0, 1, 0), -1);
      }
    }
  }

  private cast(o: THREE.Vector3, d: THREE.Vector3, len: number, exclude: RAPIER.RigidBody | null): RAPIER.RayColliderIntersection | null {
    const r = this.ray;
    r.origin.x = o.x;
    r.origin.y = o.y;
    r.origin.z = o.z;
    r.dir.x = d.x;
    r.dir.y = d.y;
    r.dir.z = d.z;
    return this.ctx.physics.world.castRayAndGetNormal(r, len, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, HIT_GROUPS, undefined, exclude ?? undefined);
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g - 0.3 : -1e9;
    } catch {
      return -1e9;
    }
  }

  /**
   * Through a building: entry hole, tunnel, exit hole (D01), dust + glass out of both faces, 60 % speed kept.
   * Returns the distance flown inside (m).
   */
  private penetrate(s: Shell, at: THREE.Vector3, dir: THREE.Vector3, normal: THREE.Vector3, collider: number): number {
    const C = HEAVY.cannon;
    const entry = _en.copy(at);
    const nIn = _nin.copy(normal);
    const ctx = this.ctx;
    const dmg = ctx.damage;
    // the far wall: the D01 box of the building we are in (any registered set), else ~12 m on
    let len = 12;
    if (dmg) {
      _e.copy(entry).addScaledVector(dir, 0.4);
      const n = dmg.query(_e, 4, _out, ['building', 'structure', 'wonder']);
      let best = Infinity;
      for (let i = 0; i < n; i++) {
        const t = boxExit(_out[i], _e, dir);
        if (t > 0 && t < best) best = t;
      }
      _out.length = 0;
      if (best < 400) len = best + 0.4;
    }
    _x.copy(entry).addScaledVector(dir, len);
    const src = 'heavy.cannon';
    if (dmg) {
      dmg.apply({ position: entry, radius: 2.6, impulse: 6, damage: C.entryDp, kind: 'impact', source: src, sourceRef: s.owner, dir, normal: nIn, collider, falloff: 'smooth' });
      if (len > 1.5) dmg.apply({ position: entry, dir, length: len, radius: 1.5, impulse: 4, damage: C.tunnelDp, kind: 'impact', source: src, sourceRef: s.owner, falloff: 'none' });
      _n.copy(dir).negate();
      dmg.apply({ position: _x, radius: 2.4, impulse: 8, damage: C.exitDp, kind: 'impact', source: src, sourceRef: s.owner, dir, normal: _n, falloff: 'smooth' });
    }
    this.punchFx(entry, nIn, dir, len);
    this.stats.penetrations++;
    s.pens--;
    s.vel.multiplyScalar(C.keep);
    s.pos.copy(_x).addScaledVector(dir, 0.3);
    s.run = 0;
    ctx.events.emit('heavy.penetrate', { entry, exit: _x, count: C.pens - s.pens });
    ctx.events.emit('weaponHit', { weapon: 'heavy.cannon', position: entry, kind: 'impact', targetKind: 'building' });
    return len + 0.3;
  }

  /** Dust and glass blasting out of the entry and the exit, a dust line through the building. */
  private punchFx(entry: THREE.Vector3, normal: THREE.Vector3, dir: THREE.Vector3, len: number): void {
    const fx = this.ctx.fx;
    try {
      fx.dust(entry, 1.4, '#cfc6b8');
      fx.glassShards(entry, 24);
      fx.sparks(entry, normal, 1);
      fx.dust(_x, 1.8, '#d6cdbf');
      fx.glassShards(_x, 30);
      fx.smoke(_x, 0.6);
      const deb = this.ctx.damage?.debris;
      if (deb) {
        _s.copy(dir).multiplyScalar(14);
        deb.burst(_x, { count: 10, size: 0.55, look: 'concrete', velocity: _s, speed: 9 });
        _s.copy(normal).multiplyScalar(6);
        deb.burst(entry, { count: 5, size: 0.4, look: 'concrete', velocity: _s, speed: 5 });
      }
      // the dust line: puffs every 2.5 m along the tunnel, blown along the shot
      const n = Math.min(24, Math.floor(len / 2.5));
      for (let i = 1; i <= n; i++) {
        _t.copy(entry).addScaledVector(dir, (i / (n + 1)) * len);
        emitPuff(this.ctx, _t, dir, 1.6 + Math.random(), 0.82, 2.4 + Math.random() * 1.5);
      }
    } catch {
      /* fx not ready */
    }
  }

  private detonate(s: Shell, at: THREE.Vector3, normal: THREE.Vector3 | null, collider: number, air = false): void {
    if (!s.alive) return;
    s.alive = false;
    this.stats.detonations++;
    const C = HEAVY.cannon;
    const ctx = this.ctx;
    _p.copy(at);
    if (normal) _p.addScaledVector(normal, 0.4);
    const fx = ctx.fx;
    try {
      if (fx.blast) {
        fx.blast({ position: _p, radius: C.radius, impulse: C.impulse, tier: 'medium', source: 'heavy.cannon', sourceRef: s.owner, normal: normal ?? undefined, collider: collider >= 0 ? collider : undefined, dir: _d });
      } else {
        ctx.damage?.apply({ position: _p, radius: C.radius, impulse: C.impulse, kind: 'explosion', source: 'heavy.cannon', sourceRef: s.owner, legacyEvent: true });
        fx.explosion(_p, 1.3);
      }
    } catch {
      /* fx / damage not ready */
    }
    ctx.events.emit('weaponHit', { weapon: 'heavy.cannon', position: _p, kind: 'explosion', targetKind: air ? null : 'ground' });
  }

  /** Streak instances (game dt). */
  update(): void {
    const C = HEAVY.cannon;
    let k = 0;
    for (const s of this.shells) {
      if (!s.alive) continue;
      const sp = s.vel.length();
      if (sp < 1) continue;
      _d.copy(s.vel).multiplyScalar(1 / sp);
      const L = Math.min(C.streak, s.run + 1);
      _q.setFromUnitVectors(Z, _d);
      _m.compose(s.pos, _q, _s.set(0.22, 0.22, L));
      this.mesh.setMatrixAt(k++, _m);
    }
    this.mesh.count = k;
    if (k) this.mesh.instanceMatrix.needsUpdate = true;
  }

  clear(): void {
    for (const s of this.shells) s.alive = false;
    this.mesh.count = 0;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}

/** Distance along dir from p (inside or at the face) to where it leaves the handle's yawed box; -1 = no box / miss. */
function boxExit(h: DestructibleHandle, p: THREE.Vector3, dir: THREE.Vector3): number {
  const sp = h.spec;
  const half = sp.half;
  if (!half) return -1;
  const c = sp.center;
  const yaw = sp.yaw ?? 0;
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  // into the box frame (rotate by −yaw about Y)
  const rx = p.x - c.x, ry = p.y - c.y, rz = p.z - c.z;
  const px = cs * rx - sn * rz, pz = sn * rx + cs * rz;
  const dx = cs * dir.x - sn * dir.z, dz = sn * dir.x + cs * dir.z;
  // must be (nearly) inside
  if (Math.abs(px) > half.x + 1.5 || Math.abs(ry) > half.y + 1.5 || Math.abs(pz) > half.z + 1.5) return -1;
  let tFar = Infinity;
  const slab = (o: number, d: number, h2: number) => {
    if (Math.abs(d) < 1e-6) return;
    const t1 = (-h2 - o) / d, t2 = (h2 - o) / d;
    const t = t1 > t2 ? t1 : t2;
    if (t < tFar) tFar = t;
  };
  slab(px, dx, half.x);
  slab(ry, dir.y, half.y);
  slab(pz, dz, half.z);
  return Number.isFinite(tFar) && tFar > 0 ? tFar : -1;
}
