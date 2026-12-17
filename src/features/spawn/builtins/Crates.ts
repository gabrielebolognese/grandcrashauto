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
import type { SizedSpawn } from './DumbCars';
import { setUpdateRange } from '../../../core/nogc';

/**
 * G04 · Built-in crates: `god.crate`, `god.crate-tnt`, `god.crate-stack` (a 10 m pyramid wall of 15) and
 * `god.tnt-stack`. Every crate is a real Rapier box (CCD when it drops from the sky or flies) drawn through ONE
 * InstancedMesh per look (wood / TNT: 2 draw calls for all of them), registered with D01 (prop / wood: bullets,
 * blasts and beams break it; TNT crates explode and chain through D01's secondaries). Hard hits splinter crates into
 * planks: contact force events (threshold crateBreakMin) roll a break chance that grows to 1 at crateBreakMax, so a
 * car at 100 km/h shatters a few and sends the rest flying, and a sky drop lands as a shower of splinters.
 * No collider under the spot yet (far map / crosshair spawns): the crates wait, disabled, until the terrain streams in.
 * G06 (editor): every spawn is a rigid GROUP (placement point + rotation + per-axis scale; each crate keeps its offset
 * in that frame), so the handle can freeze it, move it and re-size it live (setFrozen / setPose / setScale) and
 * report exact bounds without a single object to measure.
 */

type Look = 0 | 1; // 0 wood, 1 TNT

interface Crate {
  slot: number;
  look: Look;
  /** Edge of the equivalent cube (break / mass / debris maths); sx / sy / sz = the real edges per axis. */
  size: number;
  sx: number;
  sy: number;
  sz: number;
  /** Offset + orientation in the group frame (G06 setPose / setScale). */
  ox: number;
  oy: number;
  oz: number;
  lq: THREE.Quaternion;
  /** G06 BUILD: disabled, exact pose, no reads. */
  frozen: boolean;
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
  /** Group frame (LOCAL placement point, rotation) and its per-axis scale. */
  gp: THREE.Vector3;
  gq: THREE.Quaternion;
  gs: THREE.Vector3;
  frozen: boolean;
  /** Origin-shift stamp (gp is shifted once per shift). */
  shifted: number;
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
const _up = new THREE.Vector3(0, 1, 0);
const _gs = new THREE.Vector3();
const _o = new THREE.Vector3();
const _lq = new THREE.Quaternion();
const _cm = new THREE.Matrix4();
const _corner = new THREE.Vector3();
const _rz = { x: 0, y: 0, z: 0 } as RAPIER.Vector;

/** SpawnAt.scale / setScale → per-axis factors (0.1–10). */
function scaleOf(s: number | THREE.Vector3 | undefined, out: THREE.Vector3): THREE.Vector3 {
  const c = (v: number) => (Number.isFinite(v) ? Math.max(0.1, Math.min(10, v)) : 1);
  if (s === undefined) return out.set(1, 1, 1);
  if (typeof s === 'number') return out.setScalar(c(s));
  return out.set(c(s.x), c(s.y), c(s.z));
}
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
  private shiftN = 0;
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
    const sc = scaleOf(at.scale, _gs);
    const group: CrateGroup = {
      live: 0, crates: [], handle: null as unknown as SpawnHandle,
      gp: at.position.clone(), gq: new THREE.Quaternion(), gs: sc.clone(), frozen: false, shifted: this.shiftN,
    };
    // G06: banked / tilted placements carry a full rotation; everything else turns about Y only
    if (at.rotation && !sky) group.gq.copy(at.rotation);
    else group.gq.setFromAxisAngle(_up, at.yaw);
    group.handle = this.handleOf(group);
    const v = at.velocity;
    const fast = !!v && v.lengthSq() > 64;
    if (kind === 'crate' || kind === 'tnt') {
      const e = SPAWN.crateSize;
      const sy = e * sc.y;
      // sky drops tumble; on the ground the crate sits on the placement point (lift along the group's up)
      if (sky) _lq.setFromEuler(_e.set(Math.random() * 6.3, 0, Math.random() * 6.3));
      else _lq.identity();
      if (!this.make(group, tntAll ? 1 : 0, e * sc.x, sy, e * sc.z, 0, sky ? 0 : sy / 2 + 0.02, 0, _lq, v ?? null, sky, sky || fast)) return null;
    } else {
      // a pyramid wall across the heading: 5 · 4 · 3 · 2 · 1 (10 m wide, 10 m tall with 2 m crates)
      const e = SPAWN.crateSize * 1.6;
      const ex = e * sc.x;
      const ey = e * sc.y;
      const ez = e * sc.z;
      let k = 0;
      for (let row = 0; row < 5; row++) {
        const inRow = 5 - row;
        for (let c = 0; c < inRow; c++) {
          const off = (c - (inRow - 1) / 2) * (ex + 0.04 * sc.x);
          const jx = sky ? (Math.random() - 0.5) * 0.6 : 0;
          const oy = (sky ? 0 : 0.02) + ey / 2 + row * (ey + 0.01 * sc.y);
          _lq.setFromAxisAngle(_up, sky ? (Math.random() - 0.5) * 0.3 : 0);
          // the TNT stack is all TNT; the plain stack hides none (spawn god.crate-tnt beside it for a surprise)
          if (!this.make(group, tntAll ? 1 : 0, ex, ey, ez, -off + jx, oy, -jx * 0.5, _lq, v ?? null, false, sky || fast)) break;
          k++;
        }
      }
      if (!k) return null;
    }
    // no ground collider under the spot yet: wait (disabled) until the terrain streams in
    const first = group.crates[0];
    if (first && !this.groundBelow(first.cp, sky ? first.cp.y + 400 : 30)) for (const c of group.crates) this.hold(c);
    if (at.frozen) this.freezeGroup(group, true);
    return group.handle;
  }

  /** One crate at offset (ox, oy, oz) / orientation lq in the group frame, edges sx · sy · sz. */
  private make(group: CrateGroup, look: Look, sx: number, sy: number, sz: number, ox: number, oy: number, oz: number, lq: THREE.Quaternion, vel: THREE.Vector3 | null, spin: boolean, ccd: boolean): Crate | null {
    const { ctx } = this;
    const pool = this.pools[look];
    if (pool.list.length >= pool.cap) return null;
    const world = ctx.physics.world;
    const pos = _v.set(ox, oy, oz).applyQuaternion(group.gq).add(group.gp);
    const q = _q.copy(group.gq).multiply(lq);
    const x = pos.x;
    const y = pos.y;
    const z = pos.z;
    const size = Math.cbrt(sx * sy * sz);
    const bd = R.RigidBodyDesc.dynamic()
      .setTranslation(x, y, z)
      .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
      .setLinearDamping(0.03)
      .setAngularDamping(0.3)
      .setCcdEnabled(ccd);
    if (vel) bd.setLinvel(vel.x, vel.y, vel.z);
    if (spin) bd.setAngvel({ x: (Math.random() - 0.5) * 3, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 3 });
    const body = world.createRigidBody(bd);
    const mass = SPAWN.crateMass * (size / SPAWN.crateSize) ** 3;
    const cd = R.ColliderDesc.cuboid(sx / 2, sy / 2, sz / 2)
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
      slot: pool.list.length, look, size, sx, sy, sz, ox, oy, oz, lq: lq.clone(), frozen: false, body, col: col.handle, group, dmg: null,
      pp: new THREE.Vector3(x, y, z), pq: q.clone(), cp: new THREE.Vector3(x, y, z), cq: q.clone(),
      tint: look === 1 ? 0.92 + Math.random() * 0.08 : 0.78 + Math.random() * 0.22,
      awake: true, dirty: true, waiting: false, dead: false, breaking: false, rolled: -1,
    };
    pool.list.push(c);
    pool.mesh.count = pool.list.length;
    pool.mesh.visible = true;
    // the matrix now (a spawn after our update this frame must not render the slot's stale matrix)
    pool.mesh.setMatrixAt(c.slot, _m.compose(c.cp, c.cq, _s.set(sx, sy, sz)));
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
          kind: 'prop', material: 'wood', center: _p.set(x, y, z), half: _half.set(sx / 2, sy / 2, sz / 2), yaw: 0,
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
      scaled: true,
      rotated: true,
      setFrozen: (on: boolean) => self.freezeGroup(g, on),
      setPose: (p: THREE.Vector3, q: THREE.Quaternion) => self.poseGroup(g, p, q),
      setScale: (s: number | THREE.Vector3) => self.scaleGroup(g, s),
      bounds: (toFrame: THREE.Matrix4, out: THREE.Box3) => self.boundsGroup(g, toFrame, out),
    };
  }

  // ─────────────────────────────── G06 editor ops ───────────────────────────────
  /** BUILD: every crate of the group disabled at its exact pose; PLAY: live again (waits for ground if there is none). */
  private freezeGroup(g: CrateGroup, on: boolean): void {
    g.frozen = on;
    let first: Crate | null = null;
    for (const c of g.crates) {
      if (c.dead) continue;
      first ??= c;
      c.frozen = on;
      const b = c.body;
      if (on) {
        if (c.waiting) this.unhold(c);
        if (b.isValid()) {
          b.setLinvel(_rz, false);
          b.setAngvel(_rz, false);
          b.setEnabled(false);
        }
        c.awake = false;
      } else if (b.isValid()) {
        b.setEnabled(true);
        b.wakeUp();
        c.awake = true;
      }
      c.pp.copy(c.cp);
      c.pq.copy(c.cq);
      c.dirty = true;
    }
    if (!on && first && !this.groundBelow(first.cp, 30)) for (const c of g.crates) if (!c.dead) this.hold(c);
  }

  /** Move the whole group rigidly: its placement point to p, its rotation to q (LOCAL). Live crates restart at rest. */
  private poseGroup(g: CrateGroup, p: THREE.Vector3, q: THREE.Quaternion): void {
    g.gp.copy(p);
    g.gq.copy(q);
    for (const c of g.crates) {
      if (c.dead) continue;
      _p.set(c.ox, c.oy, c.oz).applyQuaternion(q).add(p);
      _q.copy(q).multiply(c.lq);
      c.cp.copy(_p);
      c.cq.copy(_q);
      c.pp.copy(_p);
      c.pq.copy(_q);
      c.dirty = true;
      const b = c.body;
      if (b.isValid()) {
        b.setTranslation(_p, false);
        b.setRotation(_q, false);
        if (!c.frozen && !c.waiting) {
          b.setLinvel(_rz, false);
          b.setAngvel(_rz, false);
          b.wakeUp();
        }
      }
      c.dmg?.setPose(c.cp);
    }
  }

  /** Re-size the group live: crate edges, offsets, colliders, masses, D01 bounds; then re-placed in its frame. */
  private scaleGroup(g: CrateGroup, s: number | THREE.Vector3): void {
    const k = scaleOf(s, _gs);
    const rx = k.x / g.gs.x;
    const ry = k.y / g.gs.y;
    const rz = k.z / g.gs.z;
    if (Math.abs(rx - 1) < 1e-4 && Math.abs(ry - 1) < 1e-4 && Math.abs(rz - 1) < 1e-4) return;
    g.gs.copy(k);
    const world = this.ctx.physics.world;
    for (const c of g.crates) {
      if (c.dead) continue;
      c.ox *= rx;
      c.oy *= ry;
      c.oz *= rz;
      c.sx *= rx;
      c.sy *= ry;
      c.sz *= rz;
      c.size = Math.cbrt(c.sx * c.sy * c.sz);
      const col = world.getCollider(c.col);
      if (col) {
        try {
          col.setHalfExtents({ x: c.sx / 2, y: c.sy / 2, z: c.sz / 2 });
          col.setMass(SPAWN.crateMass * (c.size / SPAWN.crateSize) ** 3);
          col.setContactForceEventThreshold(SPAWN.crateBreakMin * (c.look === 1 ? 0.45 : 1) * (c.size / SPAWN.crateSize) ** 2);
        } catch {
          /* removed under us */
        }
      }
      c.dmg?.setBounds(_half.set(c.sx / 2, c.sy / 2, c.sz / 2));
    }
    this.poseGroup(g, g.gp, g.gq);
  }

  // ─────────────────────────────── T2-N10 size ray ───────────────────────────────
  /** The live crate behind this collider (the size ray), else null. */
  byCollider(h: number): SizedSpawn | null {
    const c = this.byCol.get(h);
    if (!c || c.dead) return null;
    return {
      kind: 'crate',
      body: () => (!c.dead && c.body.isValid() ? c.body : null),
      alive: () => !c.dead,
      object: () => null,
      scale: () => c.size,
      scaleBy: (r: number) => this.scaleCrate(c, r),
      despawn: () => this.remove(c),
    };
  }

  /** One crate re-sized in place by a ratio (pose and velocity kept), mass ~ s^2.2, break threshold ~ s². */
  private scaleCrate(c: Crate, r: number): void {
    if (c.dead || !(r > 0) || Math.abs(r - 1) < 1e-5) return;
    c.sx *= r;
    c.sy *= r;
    c.sz *= r;
    c.ox *= r;
    c.oy *= r;
    c.oz *= r;
    c.size = Math.cbrt(c.sx * c.sy * c.sz);
    c.dirty = true;
    const col = this.ctx.physics.world.getCollider(c.col);
    if (col) {
      try {
        const k = c.size / SPAWN.crateSize;
        col.setHalfExtents({ x: c.sx / 2, y: c.sy / 2, z: c.sz / 2 });
        col.setMass(Math.max(2, SPAWN.crateMass * Math.pow(k, 2.2)));
        col.setContactForceEventThreshold(SPAWN.crateBreakMin * (c.look === 1 ? 0.45 : 1) * k * k);
      } catch {
        /* removed under us */
      }
    }
    c.dmg?.setBounds(_half.set(c.sx / 2, c.sy / 2, c.sz / 2));
  }

  /** Exact bounds: every live crate's 8 corners through `toFrame`. */
  private boundsGroup(g: CrateGroup, toFrame: THREE.Matrix4, out: THREE.Box3): void {
    for (const c of g.crates) {
      if (c.dead) continue;
      _cm.compose(c.cp, c.cq, _s.set(1, 1, 1)).premultiply(toFrame);
      const hx = c.sx / 2;
      const hy = c.sy / 2;
      const hz = c.sz / 2;
      for (let i = 0; i < 8; i++) out.expandByPoint(_corner.set(i & 1 ? hx : -hx, i & 2 ? hy : -hy, i & 4 ? hz : -hz).applyMatrix4(_cm));
    }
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
    if (c.waiting || c.dead || c.frozen) return;
    c.waiting = true;
    c.body.setEnabled(false);
    this.waiting.push(c);
  }

  private unhold(c: Crate): void {
    const i = this.waiting.indexOf(c);
    if (i >= 0) this.waiting.splice(i, 1);
    c.waiting = false;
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
        if (c.waiting || c.frozen) continue;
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
        if (c.awake && !c.waiting && !c.frozen) {
          _p.lerpVectors(c.pp, c.cp, alpha);
          _q.slerpQuaternions(c.pq, c.cq, alpha);
        } else {
          _p.copy(c.cp);
          _q.copy(c.cq);
        }
        _m.compose(_p, _q, _s.set(c.sx, c.sy, c.sz));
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
    const n = ++this.shiftN;
    for (const pool of this.pools) for (const c of pool.list) {
      const g = c.group;
      if (g.shifted !== n) {
        g.shifted = n;
        g.gp.x -= d.x;
        g.gp.z -= d.z;
      }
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
