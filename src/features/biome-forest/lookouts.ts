import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { FOREST_SITES, lookoutSite, lookoutSiteSteps, peekLookout, type LookoutSite } from '../../terrain/gen/forestSites';
import { LOOKOUT, lookoutGeometry } from '../../terrain/models/lookoutGeo';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { CFG } from './config';

/**
 * B03 · fire lookout towers (sites: src/terrain/gen/forestSites.ts, hilltops, 1 per 2.5 km). Two InstancedMeshes
 * (the stump below the hinge, the top above it: one instance each per tower) drawn within `lookout.drawR`; colliders
 * (legs + cabin) and a D01 target within `lookout.bodyR` of the focus. Destroyed (rocket, plane, ram, a wildfire
 * at its legs) it COLLAPSES: the stump buckles a few degrees, the top (upper legs + cabin + roof, 19 m) topples about
 * the hinge (rod pendulum θ'' = 3g/2L · sin θ), the cabin smashes into the slope (crush damage + felled trees along
 * the top, dust, debris, a slow-mo dip close by). A burning tower chars black before it goes. Persistent until a world
 * restore. Sites ABSOLUTE; instance matrices LOCAL (rebuilt on origin shifts).
 */

const MODE_STAND = 0;
const MODE_FALL = 1;
const MODE_DOWN = 2;

interface TowerState {
  mode: number;
  /** Fall direction (unit, horizontal). */
  dx: number;
  dz: number;
  theta: number;
  omega: number;
  lean: number;
  /** 0..1 charring (a wildfire at its legs). */
  char: number;
  /** Seconds of fire at its legs. */
  heat: number;
  landed: boolean;
}

interface Tower {
  site: LookoutSite;
  body: RAPIER_T.RigidBody | null;
  dmg: DestructibleHandle | null;
  lastSeen: number;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qL = new THREE.Quaternion();
const _qF = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _h = new THREE.Vector3();
const _c = new THREE.Color();
const _one = new THREE.Vector3(1, 1, 1);
const UP = new THREE.Vector3(0, 1, 0);
const CHAR = new THREE.Color(0.16, 0.14, 0.12);
const TOP_LEN = LOOKOUT.height - LOOKOUT.split;
/** The top lies against the slope when its far end reaches the ground below the hinge. */
const THETA_LAND = Math.acos(-LOOKOUT.split / (TOP_LEN * 0.92));

export class Lookouts {
  private stumps: THREE.InstancedMesh | null = null;
  private tops: THREE.InstancedMesh | null = null;
  private towers = new Map<string, Tower>();
  private state = new Map<string, TowerState>();
  private order: Tower[] = [];
  private dirty = true;
  private scanT = 0;
  private frame = 0;
  private falling = 0;
  private slowT = -1e9;
  private pendingUnreg: DestructibleHandle[] = [];
  private fells: { key: string; dx: number; dz: number }[] = [];
  readonly stats = { drawn: 0, down: 0, bodies: 0 };

  constructor(private ctx: GameContext, private mat: THREE.Material) {}

  build(): void {
    const mk = (geo: THREE.BufferGeometry, name: string) => {
      const m = new THREE.InstancedMesh(geo, this.mat, 32);
      m.name = name;
      m.count = 0;
      m.frustumCulled = false;
      m.castShadow = true;
      m.receiveShadow = true;
      m.userData.noOriginShift = true; // matrices from ABSOLUTE sites, rebuilt on shifts
      m.userData.perfOwner = 'forest';
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(32 * 3).fill(1), 3);
      m.instanceColor.setUsage(THREE.DynamicDrawUsage);
      this.ctx.engine.scene.add(m);
      return m;
    };
    this.stumps = mk(lookoutGeometry('stump'), 'forest.lookout.stumps');
    this.tops = mk(lookoutGeometry('top'), 'forest.lookout.tops');
  }

  private st(key: string): TowerState {
    let s = this.state.get(key);
    if (!s) {
      s = { mode: MODE_STAND, dx: 1, dz: 0, theta: 0, omega: 0, lean: 0, char: 0, heat: 0, landed: false };
      this.state.set(key, s);
    }
    return s;
  }

  /** Every lookout site within `radius` m of an ABSOLUTE point (synchronous: commands, places), nearest first. */
  sitesNear(ax: number, az: number, radius: number): LookoutSite[] {
    const g = this.sitesSteps(ax, az, radius);
    for (;;) {
      const r = g.next();
      if (r.done) return r.value;
    }
  }

  /** `sitesNear` as steps (ASK-T1-mxr31ek4, lazy places): yields after every cold lattice cell it had to compute. */
  *sitesSteps(ax: number, az: number, radius: number): Generator<void, LookoutSite[], void> {
    const L = FOREST_SITES.lookout.cell;
    const out: LookoutSite[] = [];
    for (let j = Math.floor((az - radius) / L); j <= Math.floor((az + radius) / L); j++) {
      for (let i = Math.floor((ax - radius) / L); i <= Math.floor((ax + radius) / L); i++) {
        const s = yield* lookoutSiteSteps(i, j, CONFIG.game.seed); // memoized: no yields when warm
        if (!s) continue;
        const dx = s.x - ax;
        const dz = s.z - az;
        if (dx * dx + dz * dz <= radius * radius) out.push(s);
      }
    }
    out.sort((a, b) => (a.x - ax) ** 2 + (a.z - az) ** 2 - ((b.x - ax) ** 2 + (b.z - az) ** 2));
    return out;
  }

  isDown(key: string): boolean {
    return (this.state.get(key)?.mode ?? MODE_STAND) !== MODE_STAND;
  }

  /** Loaded (drawn) towers, for the fire: ABSOLUTE sites. */
  get loaded(): readonly Tower[] {
    return this.order;
  }

  update(dt: number, cam: THREE.Vector3, focus: THREE.Vector3, active: boolean): void {
    this.frame++;
    while (this.pendingUnreg.length) this.pendingUnreg.pop()!.unregister();
    while (this.fells.length) {
      const f = this.fells.pop()!;
      this.fell(f.key, f.dx, f.dz);
    }
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.5;
      if (active || this.towers.size) this.scan(cam);
    }
    // bodies + D01 near the focus
    const off = this.ctx.origin.offset;
    const R = CFG.lookout.bodyR;
    let bodies = 0;
    for (const t of this.order) {
      const dx = t.site.x - off.x - focus.x;
      const dz = t.site.z - off.z - focus.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < R * R && !t.body) this.addBody(t);
      else if (d2 > (R + 100) * (R + 100) && t.body) this.removeBody(t);
      if (t.body) bodies++;
    }
    this.stats.bodies = bodies;
    // falls
    if (this.falling > 0) this.stepFalls(dt);
    if (this.dirty) this.rebuild();
  }

  private scan(cam: THREE.Vector3): void {
    const off = this.ctx.origin.offset;
    const ax = cam.x + off.x;
    const az = cam.z + off.z;
    const R = CFG.lookout.drawR;
    const L = FOREST_SITES.lookout.cell;
    let computed = 0;
    let changed = false;
    for (let j = Math.floor((az - R) / L); j <= Math.floor((az + R) / L); j++) {
      for (let i = Math.floor((ax - R) / L); i <= Math.floor((ax + R) / L); i++) {
        let s = peekLookout(i, j);
        if (s === undefined) {
          if (computed >= 1) continue;
          computed++;
          s = lookoutSite(i, j, CONFIG.game.seed);
        }
        if (!s) continue;
        const dx = s.x - ax;
        const dz = s.z - az;
        if (dx * dx + dz * dz > R * R) continue;
        const t = this.towers.get(s.key);
        if (t) t.lastSeen = this.frame;
        else {
          const nt: Tower = { site: s, body: null, dmg: null, lastSeen: this.frame };
          this.towers.set(s.key, nt);
          this.order.push(nt);
          changed = true;
        }
      }
    }
    if (computed) this.scanT = 0;
    for (let k = this.order.length - 1; k >= 0; k--) {
      const t = this.order[k];
      if (t.lastSeen === this.frame) continue;
      const dx = t.site.x - ax;
      const dz = t.site.z - az;
      if (dx * dx + dz * dz < (R + 300) * (R + 300)) continue;
      this.removeBody(t);
      this.towers.delete(t.site.key);
      this.order.splice(k, 1);
      changed = true;
    }
    if (changed) this.dirty = true;
  }

  // ─────────────────────────────── bodies + D01 ───────────────────────────────

  private addBody(t: Tower): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const S = this.st(t.site.key);
    _q.setFromAxisAngle(UP, t.site.yaw);
    const body = ctx.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(t.site.x - off.x, t.site.y, t.site.z - off.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }),
    );
    t.body = body;
    const standing = S.mode === MODE_STAND;
    const legTop = standing ? LOOKOUT.deck : LOOKOUT.split;
    const sp = (LOOKOUT.base + LOOKOUT.top) / 2;
    for (const [sx, sz] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) {
      const col = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.22, legTop / 2, 0.22).setTranslation(sx * sp, legTop / 2, sz * sp).setCollisionGroups(groups(G.WORLD, G.ALL)),
        body,
      );
      ctx.physics.tag(col, { kind: 'staticProp', material: 'metal' });
    }
    if (standing) {
      const col = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(2.9, 1.9, 2.9).setTranslation(0, LOOKOUT.deck + 1.6, 0).setCollisionGroups(groups(G.WORLD, G.ALL)),
        body,
      );
      ctx.physics.tag(col, { kind: 'building', material: 'wood' });
      const dmg = ctx.damage;
      if (dmg) {
        const key = t.site.key;
        t.dmg = dmg.register({
          kind: 'structure',
          material: 'metal',
          center: new THREE.Vector3(t.site.x - off.x, t.site.y + 15, t.site.z - off.z),
          half: new THREE.Vector3(3.4, 15, 3.4),
          yaw: t.site.yaw,
          hp: Math.max(1, CFG.lookout.hp),
          resist: { fire: 0.15, bullet: 0.2 },
          onHit: () => {},
          onDestroyed: (_h: DestructibleHandle, hit: DamageHit | null) => {
            // away from the blow (queued: never change bodies inside a D01 callback)
            let dx = hit ? hit.dir.x : 0;
            let dz = hit ? hit.dir.z : 0;
            if (hit && dx * dx + dz * dz < 1e-4) {
              dx = t.site.x - off.x - hit.point.x;
              dz = t.site.z - off.z - hit.point.z;
            }
            this.fells.push({ key, dx, dz });
          },
        });
      }
    }
  }

  private removeBody(t: Tower): void {
    if (t.body) this.ctx.physics.removeBody(t.body);
    t.body = null;
    if (t.dmg) this.pendingUnreg.push(t.dmg);
    t.dmg = null;
  }

  // ─────────────────────────────── collapse ───────────────────────────────

  /**
   * Bring a tower down toward (dx, dz) (any length; 0 = a random side). Works for unloaded sites too (the state waits
   * for them). false = already down or unknown.
   */
  fell(key: string, dx: number, dz: number): boolean {
    const S = this.st(key);
    if (S.mode !== MODE_STAND) return false;
    let l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1e-3) {
      const a = Math.random() * Math.PI * 2;
      dx = Math.cos(a);
      dz = Math.sin(a);
      l = 1;
    }
    S.mode = MODE_FALL;
    S.dx = dx / l;
    S.dz = dz / l;
    S.theta = 0.05;
    S.omega = 0.06;
    S.lean = 0;
    S.landed = false;
    this.falling++;
    this.stats.down++;
    const t = this.towers.get(key);
    if (t) {
      // the legs buckle: sparks at the hinge, dust at the foot, the cabin's collider and the D01 target go
      const off = this.ctx.origin.offset;
      _p.set(t.site.x - off.x, t.site.y + LOOKOUT.split, t.site.z - off.z);
      this.ctx.fx.sparks(_p, UP, 1.6);
      this.ctx.fx.dust(_h.copy(_p).setY(t.site.y + 1), 1.6, 0x8a8478);
      if (t.body) {
        this.removeBody(t);
        this.addBody(t);
      }
      const cam = this.ctx.engine.camera.position;
      const C = CFG.lookout;
      const now = this.ctx.engine.time;
      if ((cam.x - _p.x) ** 2 + (cam.z - _p.z) ** 2 < C.slowMoRange * C.slowMoRange && now - this.slowT > 6) {
        this.slowT = now;
        this.ctx.game.slowMo(C.slowMo, C.slowMoS);
      }
    }
    this.dirty = true;
    return true;
  }

  /** A fire at a tower's legs (LOCAL point, radius m, dt s; fire.ts feeds D05's `ctx.fire.at` samples): it chars, then
   *  buckles toward the point after `lookout.burnS`. */
  heat(p: THREE.Vector3, radius: number, dt: number): void {
    const off = this.ctx.origin.offset;
    for (const t of this.order) {
      const dx = t.site.x - off.x - p.x;
      const dz = t.site.z - off.z - p.z;
      if (dx * dx + dz * dz > radius * radius) continue;
      const S = this.st(t.site.key);
      S.heat += dt;
      const c = Math.min(1, S.heat / Math.max(1, CFG.lookout.burnS));
      if (c > S.char + 0.02) {
        S.char = c;
        this.dirty = true;
      }
      if (S.mode === MODE_STAND && S.heat > CFG.lookout.burnS) this.fell(t.site.key, -dx, -dz);
    }
  }

  private stepFalls(dt: number): void {
    const g = 9.81;
    let n = 0;
    for (const [key, S] of this.state) {
      if (S.mode !== MODE_FALL) continue;
      n++;
      S.lean = Math.min(0.09, S.lean + dt * 0.12);
      S.omega += ((1.5 * g) / TOP_LEN) * Math.sin(S.theta) * dt;
      S.theta += S.omega * dt;
      if (S.theta >= THETA_LAND) {
        S.theta = THETA_LAND;
        if (!S.landed) {
          S.landed = true;
          this.land(key, S);
        }
        if (S.omega > 0.5) S.omega *= -0.12;
        else {
          S.mode = MODE_DOWN;
          n--;
        }
      }
      this.dirty = true;
    }
    this.falling = n;
  }

  /** The cabin smashes into the slope: crush damage + felled trees along the top, dust, debris, a thump. */
  private land(key: string, S: TowerState): void {
    const t = this.towers.get(key);
    if (!t) return;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const bx = t.site.x - off.x;
    const bz = t.site.z - off.z;
    const hy = t.site.y + LOOKOUT.split;
    const s = Math.sin(THETA_LAND);
    const cth = Math.cos(THETA_LAND);
    // the cabin end of the top: hinge + rotated (0, L, 0)
    _p.set(bx + S.dx * TOP_LEN * 0.9 * s, hy + TOP_LEN * 0.9 * cth, bz + S.dz * TOP_LEN * 0.9 * s);
    let gy = _p.y;
    try {
      gy = ctx.world.groundHeightAt(_p.x, _p.z);
    } catch {
      /* no ground */
    }
    if (Number.isFinite(gy)) _p.y = gy + 1.5;
    ctx.fx.dust(_p, 3.4, 0x8a8478);
    ctx.fx.sparks(_p, UP, 1.2);
    const dmg = ctx.damage;
    if (dmg) {
      dmg.apply({ position: _p, radius: 6, impulse: 22, kind: 'crush', source: 'forest.lookout' });
      _v.set(S.dx * 3, 6, S.dz * 3);
      dmg.debris.burst(_p, { count: 14, size: 0.9, look: 'wood', color: 0xe9e2cf, velocity: _v, speed: 9, hot: S.char > 0.3 ? 0.6 : 0 });
      dmg.debris.burst(_h.copy(_p).setY(_p.y + 1), { count: 8, size: 1.1, look: 'metal', color: 0x4f6a52, velocity: _v, speed: 7 });
      dmg.debris.burst(_w.set(bx, hy, bz), { count: 8, size: 0.4, look: 'metal', color: 0x6b6e6a, velocity: _v.set(0, 3, 0), speed: 6 });
    }
    // trees under the falling top go down with it
    const T = ctx.terrain;
    if (T?.blastTrees) for (let k = 1; k <= 4; k++) T.blastTrees(_w.set(bx + S.dx * TOP_LEN * 0.24 * k, hy, bz + S.dz * TOP_LEN * 0.24 * k), 4.5);
    if (S.char > 0.3) ctx.fx.fuelFire?.({ position: _p.clone(), size: 4, duration: 30, onWater: false });
    ctx.events.emit('toast', { text: '🗼 a fire lookout tower comes down' });
  }

  /** Instance matrices (LOCAL) + char tints of every loaded tower. */
  private rebuild(): void {
    const A = this.stumps;
    const B = this.tops;
    if (!A || !B) return;
    this.dirty = false;
    const off = this.ctx.origin.offset;
    const ca = A.instanceColor!.array as Float32Array;
    const cb = B.instanceColor!.array as Float32Array;
    let n = 0;
    for (const t of this.order) {
      if (n >= 32) break;
      const S = this.state.get(t.site.key);
      _q.setFromAxisAngle(UP, t.site.yaw);
      _p.set(t.site.x - off.x, t.site.y - 0.2, t.site.z - off.z);
      if (S && S.mode !== MODE_STAND) {
        // axis of the fall: up × dir
        _ax.set(S.dz, 0, -S.dx);
        _qL.setFromAxisAngle(_ax, S.lean);
        _m.compose(_p, _qF.copy(_qL).multiply(_q), _one);
        A.setMatrixAt(n, _m);
        // top: T(base) · R_lean · T(0, h, 0) · R_fall · T(0, −h, 0) · R_yaw
        _qF.setFromAxisAngle(_ax, S.theta);
        _m.makeRotationFromQuaternion(_qL);
        _m.setPosition(_p);
        _m2.makeTranslation(0, LOOKOUT.split, 0);
        _m.multiply(_m2);
        _m2.makeRotationFromQuaternion(_qF);
        _m.multiply(_m2);
        _m2.makeTranslation(0, -LOOKOUT.split, 0);
        _m.multiply(_m2);
        _m2.makeRotationFromQuaternion(_q);
        _m.multiply(_m2);
        B.setMatrixAt(n, _m);
      } else {
        _m.compose(_p, _q, _one);
        A.setMatrixAt(n, _m);
        B.setMatrixAt(n, _m);
      }
      const k = S ? S.char * 0.92 : 0;
      _c.setRGB(1, 1, 1).lerp(CHAR, k);
      ca[n * 3] = cb[n * 3] = _c.r;
      ca[n * 3 + 1] = cb[n * 3 + 1] = _c.g;
      ca[n * 3 + 2] = cb[n * 3 + 2] = _c.b;
      n++;
    }
    A.count = B.count = n;
    A.instanceMatrix.needsUpdate = B.instanceMatrix.needsUpdate = true;
    A.instanceColor!.needsUpdate = B.instanceColor!.needsUpdate = true;
    this.stats.drawn = n;
  }

  originShift(): void {
    this.dirty = true;
  }

  /** World restore: every tower stands again. */
  restore(): void {
    this.state.clear();
    this.falling = 0;
    this.stats.down = 0;
    for (const t of this.order) {
      if (!t.body) continue;
      this.removeBody(t);
      this.addBody(t);
    }
    this.dirty = true;
  }

  dispose(): void {
    for (const t of this.order) this.removeBody(t);
    while (this.pendingUnreg.length) this.pendingUnreg.pop()!.unregister();
    this.order.length = 0;
    this.towers.clear();
    for (const m of [this.stumps, this.tops]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.stumps = this.tops = null;
  }
}
