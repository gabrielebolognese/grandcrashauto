import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER as R } from '../../../core/Physics';
import { warmMaterials } from '../../../core/warm';
import type { GameContext } from '../../../game/contracts';
import type { SpawnAt, SpawnHandle } from '../../../game/registry';
import type { DestructibleHandle } from '../../damage/types';
import { track, untrack } from '../budget';
import { SPAWN } from '../config';
import { crateTexture } from './crateTexture';
import { setUpdateRange } from '../../../core/nogc';

/**
 * G04 · Built-in crates: `god.crate`, `god.crate-tnt`, `god.crate-stack` (a 10 m pyramid wall of 15) and
 * `god.tnt-stack`. Every crate is a real Rapier box (CCD when it drops from the sky or flies) drawn through ONE
 * InstancedMesh per look (wood / TNT: 2 draw calls for all of them), registered with D01 (prop / wood: bullets,
 * blasts and beams break it; TNT crates explode and chain through D01's secondaries). Hard hits splinter crates into
 * planks: contact force events (threshold crateBreakMin) roll a break chance that grows to 1 at crateBreakMax, so a
 * car at 100 km/h shatters a few and sends the rest flying, and a sky drop lands as a shower of splinters.
 * No collider under the spot yet (far map / crosshair spawns): the crates wait, disabled, until the terrain streams in.
 */

type Look = 0 | 1; // 0 wood, 1 TNT

interface Crate {
  slot: number;
  look: Look;
  size: number;
  body: RAPIER.RigidBody;
  col: number;
  group: CrateGroup;
  dmg: DestructibleHandle | null;
  pp: THREE.Vector3;
  pq: THREE.Quaternion;
  cp: THREE.Vector3;
  cq: THREE.Quaternion;
  tint: number;
  awake: boolean;
  dirty: boolean;
  waiting: boolean;
  dead: boolean;
  breaking: boolean;
  /** Game time of the last break roll (one roll per hit, not per step of contact). */
  rolled: number;
}

interface CrateGroup {
  live: number;
  crates: Crate[];
  handle: SpawnHandle;
}

interface Pool {
  mesh: THREE.InstancedMesh;
  list: Crate[];
  cap: number;
  lo: number;
  hi: number;
  colors: boolean;
}

const _m = new THREE.Matrix4();
/** Reused Rapier getter targets. */
const _rt = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _rr = { x: 0, y: 0, z: 0, w: 1 } as RAPIER.Rotation;
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _c = new THREE.Color();
const _e = new THREE.Euler();
const _half = new THREE.Vector3();
const _down = new THREE.Vector3(0, -1, 0);
const _ray = new THREE.Vector3();

export type CrateKind = 'crate' | 'tnt' | 'stack' | 'tnt-stack';

export class Crates {
  private pools: Pool[] = [];
  private byCol = new Map<number, Crate>();
  private breakQ: Crate[] = [];
  private waiting: Crate[] = [];
  private waitT = 0;
  private clock = 0;
  private geo: THREE.BoxGeometry | null = null;
  private mats: THREE.MeshStandardMaterial[] = [];
  private offs: (() => void)[] = [];
  /** Live crates (both looks). */
  count = 0;
  broken = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const { ctx } = this;
    const cap = ctx.quality.isMobile ? SPAWN.crateMaxPhone : SPAWN.crateMaxDesktop;
    this.geo = new THREE.BoxGeometry(1, 1, 1);
    for (const look of [0, 1] as Look[]) {
      const map = crateTexture(look === 1 ? 'tnt' : 'wood');
      const mat = new THREE.MeshStandardMaterial({ map, roughness: look === 1 ? 0.6 : 0.82, metalness: 0 });
      this.mats.push(mat);
      const n = look === 1 ? Math.max(32, Math.round(cap / 3)) : cap;
      const mesh = new THREE.InstancedMesh(this.geo, mat, n);
      mesh.name = look === 1 ? 'god.crates.tnt' : 'god.crates';
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false; // instances move every frame: the bounding sphere would be stale
      mesh.castShadow = !!ctx.quality.current.shadows;
      mesh.receiveShadow = true;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.setColorAt(0, _c.setRGB(1, 1, 1));
      mesh.instanceColor?.setUsage(THREE.DynamicDrawUsage);
      mesh.userData.noOriginShift = true; // instance matrices are LOCAL: the data is shifted in onShift()
      mesh.userData.owner = 'spawn';
      ctx.engine.scene.add(mesh);
      this.pools.push({ mesh, list: [], cap: n, lo: Infinity, hi: -1, colors: true });
    }
    warmMaterials(ctx, this.mats.map((material) => ({ material, instanced: 'color' as const, shadow: true })));
    this.offs.push(
      ctx.events.on('contact', (e) => {
        const a = this.byCol.get(e.h1);
        const b = this.byCol.get(e.h2);
        if (a) this.onForce(a, e.force);
        if (b) this.onForce(b, e.force);
      }),
      ctx.events.on('originShift', ({ delta }) => this.onShift(delta)),
      ctx.events.on('qualityChanged', () => {
        for (const p of this.pools) p.mesh.castShadow = !!ctx.quality.current.shadows;
      }),
    );
  }

  // ─────────────────────────────── spawning ───────────────────────────────
  /** One spawnable instance (a crate, or a whole stack). */
  spawn(kind: CrateKind, at: SpawnAt): SpawnHandle | null {
    if (!this.geo) return null;
    const sky = at.how === 'sky';
    const tntAll = kind === 'tnt' || kind === 'tnt-stack';
    const group: CrateGroup = { live: 0, crates: [], handle: null as unknown as SpawnHandle };
    group.handle = this.handleOf(group);
    const v = at.velocity;
    const fast = !!v && v.lengthSq() > 64;
    const yaw = at.yaw;
    if (kind === 'crate' || kind === 'tnt') {
      const size = SPAWN.crateSize;
      _q.setFromEuler(_e.set(sky ? Math.random() * 6.3 : 0, yaw, sky ? Math.random() * 6.3 : 0));
      const y = at.position.y + (sky ? 0 : size / 2 + 0.02);
      if (!this.make(group, tntAll ? 1 : 0, size, at.position.x, y, at.position.z, _q, v ?? null, sky, sky || fast)) return null;
    } else {
      // a pyramid wall across the heading: 5 · 4 · 3 · 2 · 1 (10 m wide, 10 m tall with 2 m crates)
      const size = SPAWN.crateSize * 1.6;
      const rx = -Math.cos(yaw);
      const rz = Math.sin(yaw);
      let k = 0;
      for (let row = 0; row < 5; row++) {
        const inRow = 5 - row;
        for (let c = 0; c < inRow; c++) {
          const off = (c - (inRow - 1) / 2) * (size + 0.04);
          const jx = sky ? (Math.random() - 0.5) * 0.6 : 0;
          const x = at.position.x + rx * off + jx;
          const z = at.position.z + rz * off + jx * 0.5;
          const y = at.position.y + (sky ? 0 : 0.02) + size / 2 + row * (size + 0.01);
          _q.setFromEuler(_e.set(0, yaw + (sky ? (Math.random() - 0.5) * 0.3 : 0), 0));
          // the TNT stack is all TNT; the plain stack hides none (spawn god.crate-tnt beside it for a surprise)
          if (!this.make(group, tntAll ? 1 : 0, size, x, y, z, _q, v ?? null, false, sky || fast)) break;
          k++;
        }
      }
      if (!k) return null;
    }
    // no ground collider under the spot yet: wait (disabled) until the terrain streams in
    const first = group.crates[0];
    if (first && !this.groundBelow(first.cp, sky ? first.cp.y + 400 : 30)) for (const c of group.crates) this.hold(c);
    return group.handle;
  }

  private make(group: CrateGroup, look: Look, size: number, x: number, y: number, z: number, q: THREE.Quaternion, vel: THREE.Vector3 | null, spin: boolean, ccd: boolean): Crate | null {
    const { ctx } = this;
    const pool = this.pools[look];
    if (pool.list.length >= pool.cap) return null;
    const world = ctx.physics.world;
    const bd = R.RigidBodyDesc.dynamic()
      .setTranslation(x, y, z)
      .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
      .setLinearDamping(0.03)
      .setAngularDamping(0.3)
      .setCcdEnabled(ccd);
    if (vel) bd.setLinvel(vel.x, vel.y, vel.z);
    if (spin) bd.setAngvel({ x: (Math.random() - 0.5) * 3, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 3 });
    const body = world.createRigidBody(bd);
    const h = size / 2;
    const mass = SPAWN.crateMass * (size / SPAWN.crateSize) ** 3;
    const cd = R.ColliderDesc.cuboid(h, h, h)
      .setMass(mass)
      .setFriction(0.75)
      .setRestitution(0.12)
      .setCollisionGroups(groups(G.PROP, G.ALL))
      .setActiveEvents(R.ActiveEvents.CONTACT_FORCE_EVENTS)
      .setContactForceEventThreshold(SPAWN.crateBreakMin * (look === 1 ? 0.45 : 1) * (size / SPAWN.crateSize) ** 2);
    const col = world.createCollider(cd, body);
    ctx.physics.tag(col, { kind: 'prop', material: 'wood', data: 'god.crate' });
    track(ctx, body);
    const c: Crate = {
      slot: pool.list.length, look, size, body, col: col.handle, group, dmg: null,
      pp: new THREE.Vector3(x, y, z), pq: q.clone(), cp: new THREE.Vector3(x, y, z), cq: q.clone(),
      tint: look === 1 ? 0.92 + Math.random() * 0.08 : 0.78 + Math.random() * 0.22,
      awake: true, dirty: true, waiting: false, dead: false, breaking: false, rolled: -1,
    };
    pool.list.push(c);
    pool.mesh.count = pool.list.length;
    pool.mesh.visible = true;
    // the matrix now (a spawn after our update this frame must not render the slot's stale matrix)
    pool.mesh.setMatrixAt(c.slot, _m.compose(c.cp, c.cq, _s.setScalar(size)));
    if (c.slot < pool.lo) pool.lo = c.slot;
    if (c.slot > pool.hi) pool.hi = c.slot;
    const im = pool.mesh.instanceMatrix;
    setUpdateRange(im, (pool.hi - pool.lo + 1) * 16, pool.lo * 16);
    im.needsUpdate = true;
    this.writeColor(pool, c);
    this.byCol.set(col.handle, c);
    group.crates.push(c);
    group.live++;
    this.count++;
    const dmg = ctx.damage;
    if (dmg) {
      try {
        c.dmg = dmg.register({
          kind: 'prop', material: 'wood', center: _p.set(x, y, z), half: _half.set(h, h, h), yaw: 0,
          hp: look === 1 ? 14 : size > 1.6 ? 55 : 32, pushBody: body, owner: c, colliders: [col.handle],
          explodes: look === 1 ? { radius: SPAWN.tntRadius, impulse: SPAWN.tntImpulse, delay: [0.04, 0.24] } : undefined,
          onHit: () => undefined,
          onDestroyed: () => this.queueBreak(c),
        });
      } catch (err) {
        console.warn('[spawn] crate damage registration failed', err);
      }
    }
    return c;
  }

  private handleOf(g: CrateGroup): SpawnHandle {
    const self = this;
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return g.live > 0;
      },
      get position() {
        for (const c of g.crates) if (!c.dead) return pos.copy(c.cp);
        return null;
      },
      despawn() {
        for (const c of g.crates) if (!c.dead) self.remove(c);
      },
    };
  }

  // ─────────────────────────────── breaking ───────────────────────────────
  private onForce(c: Crate, force: number): void {
    if (c.dead || c.breaking || c.waiting) return;
    if (this.clock - c.rolled < 0.12) return;
    c.rolled = this.clock;
    const scale = (c.size / SPAWN.crateSize) ** 2;
    const lo = SPAWN.crateBreakMin * scale * (c.look === 1 ? 0.45 : 1);
    const hi = SPAWN.crateBreakMax * scale * (c.look === 1 ? 0.45 : 1);
    const p = Math.max(0, Math.min(1, (force - lo) / Math.max(1, hi - lo)));
    if (c.look !== 1 && Math.random() >= p) return;
    // TNT goes off on any hard knock; through D01 so the blast chains (its onDestroyed queues our break)
    if (c.dmg && !c.dmg.dead) c.dmg.kill();
    else this.queueBreak(c);
  }

  private queueBreak(c: Crate): void {
    if (c.dead || c.breaking) return;
    c.breaking = true;
    this.breakQ.push(c);
  }

  private flushBreaks(): void {
    const q = this.breakQ;
    if (!q.length) return;
    const { ctx } = this;
    for (let i = 0; i < q.length; i++) {
      const c = q[i];
      if (c.dead) continue;
      const lv = c.body.isValid() ? c.body.linvel(_rt) : null;
      _v.set(lv?.x ?? 0, lv?.y ?? 0, lv?.z ?? 0);
      _p.copy(c.cp);
      this.remove(c);
      this.broken++;
      const deb = ctx.damage?.debris;
      if (deb) {
        deb.burst(_p, { count: c.look === 1 ? 3 : c.size > 1.6 ? 6 : 4, size: c.size * 0.3, look: c.look === 1 ? 'ash' : 'wood', velocity: _v, speed: c.look === 1 ? 9 : 4.5, hot: c.look === 1 ? 0.6 : 0 });
      } else ctx.fx.debrisBurst?.({ position: _p, velocity: _v, count: 6, size: c.size * 0.3, kind: 'panel' });
      if (SPAWN.puffs) ctx.fx.dust(_p, c.size > 1.6 ? 0.7 : 0.45, c.look === 1 ? '#6b5a4c' : '#c9a77a');
      if (c.look === 1 && !ctx.damage) {
        // no D01: our own small blast so TNT still bangs
        ctx.fx.explosion(_p, 1.1);
        ctx.physics.applyRadialImpulse(_p, SPAWN.tntRadius, 9, G.ALL & ~G.WORLD, 0.6);
      }
    }
    q.length = 0;
  }

  /** Remove a crate (broken or despawned): body, D01 registration, instance (swap-remove). */
  private remove(c: Crate): void {
    if (c.dead) return;
    const { ctx } = this;
    c.dead = true;
    c.group.live--;
    this.count--;
    this.byCol.delete(c.col);
    untrack(ctx, c.body);
    ctx.physics.removeBody(c.body);
    try {
      c.dmg?.unregister();
    } catch {
      /* already gone */
    }
    c.dmg = null;
    if (c.waiting) {
      const i = this.waiting.indexOf(c);
      if (i >= 0) this.waiting.splice(i, 1);
      c.waiting = false;
    }
    const pool = this.pools[c.look];
    const list = pool.list;
    const last = list.pop()!;
    if (last !== c) {
      list[c.slot] = last;
      last.slot = c.slot;
      last.dirty = true;
      this.writeColor(pool, last);
    }
    pool.mesh.count = list.length;
    if (!list.length) pool.mesh.visible = false;
  }

  // ─────────────────────────────── ground wait ───────────────────────────────
  private groundBelow(p: THREE.Vector3, depth: number): boolean {
    _ray.set(p.x, p.y + 1, p.z);
    try {
      return !!this.ctx.physics.raycast(_ray, _down, depth + 1, groups(G.ALL, G.WORLD));
    } catch {
      return true;
    }
  }

  private hold(c: Crate): void {
    if (c.waiting || c.dead) return;
    c.waiting = true;
    c.body.setEnabled(false);
    this.waiting.push(c);
  }

  private stepWaiting(dt: number): void {
    if (!this.waiting.length) return;
    this.waitT -= dt;
    if (this.waitT > 0) return;
    this.waitT = 0.5;
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      const c = this.waiting[i];
      if (!this.groundBelow(c.cp, c.cp.y + 400)) continue;
      c.waiting = false;
      c.body.setEnabled(true);
      c.body.wakeUp();
      this.waiting.splice(i, 1);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  postStep(dt: number): void {
    this.clock += dt;
    for (const pool of this.pools) {
      const list = pool.list;
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (c.waiting) continue;
        const b = c.body;
        if (b.isSleeping()) {
          if (c.awake) {
            c.awake = false;
            c.pp.copy(c.cp);
            c.pq.copy(c.cq);
            c.dirty = true;
          }
          continue;
        }
        c.awake = true;
        c.pp.copy(c.cp);
        c.pq.copy(c.cq);
        const t = b.translation(_rt);
        const r = b.rotation(_rr);
        c.cp.set(t.x, t.y, t.z);
        c.cq.set(r.x, r.y, r.z, r.w);
        if (c.cp.y < -600) this.queueBreak(c); // fell out of the world
        else if (c.dmg) c.dmg.setPose(c.cp);
      }
    }
  }

  update(dt: number, alpha: number): void {
    this.flushBreaks();
    this.stepWaiting(dt);
    for (const pool of this.pools) {
      const list = pool.list;
      if (!list.length) continue;
      const mesh = pool.mesh;
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c.awake && !c.dirty) continue;
        if (c.awake && !c.waiting) {
          _p.lerpVectors(c.pp, c.cp, alpha);
          _q.slerpQuaternions(c.pq, c.cq, alpha);
        } else {
          _p.copy(c.cp);
          _q.copy(c.cq);
        }
        _m.compose(_p, _q, _s.setScalar(c.size));
        mesh.setMatrixAt(i, _m);
        c.dirty = false;
        if (i < pool.lo) pool.lo = i;
        if (i > pool.hi) pool.hi = i;
      }
      if (pool.hi >= pool.lo) {
        const a = mesh.instanceMatrix;
        setUpdateRange(a, (pool.hi - pool.lo + 1) * 16, pool.lo * 16);
        a.needsUpdate = true;
        pool.lo = Infinity;
        pool.hi = -1;
      }
    }
  }

  private writeColor(pool: Pool, c: Crate): void {
    const k = c.tint;
    pool.mesh.setColorAt(c.slot, c.look === 1 ? _c.setRGB(k, k * 0.97, k * 0.95) : _c.setRGB(k, k * 0.96, k * 0.9));
    const ic = pool.mesh.instanceColor;
    if (ic) {
      ic.clearUpdateRanges();
      ic.needsUpdate = true;
    }
  }

  private onShift(d: THREE.Vector3): void {
    for (const pool of this.pools) for (const c of pool.list) {
      c.pp.x -= d.x;
      c.pp.z -= d.z;
      c.cp.x -= d.x;
      c.cp.z -= d.z;
      c.dirty = true;
    }
  }

  /** Remove every crate (despawn all / dispose). */
  clear(): void {
    for (const pool of this.pools) while (pool.list.length) this.remove(pool.list[pool.list.length - 1]);
    this.breakQ.length = 0;
  }

  stats(): { crates: number; tnt: number; broken: number; waiting: number } {
    return { crates: this.pools[0]?.list.length ?? 0, tnt: this.pools[1]?.list.length ?? 0, broken: this.broken, waiting: this.waiting.length };
  }

  dispose(): void {
    this.clear();
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const p of this.pools) {
      p.mesh.removeFromParent();
      p.mesh.dispose();
    }
    this.pools.length = 0;
    // materials stay alive: warmMaterials compiled their programs (CLAUDE.md: never dispose a warm-up material)
    this.geo?.dispose();
    this.geo = null;
  }
}
