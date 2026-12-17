import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { G, groups, RAPIER } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { anvilCell, STORM_LAT, type AnvilSite } from '../../terrain/storm/kit';
import type { ArcMesh } from './arcs';
import { BS } from './config';
import type { RealmTarget } from './core';
import { ANVIL_BOTTOM, ANVIL_TOP, anvilGeo, stormInstanced } from './models';
import { LazyCells } from './lazy';
import { anvilOk, newAnvil, PAIR_OFFS } from './sites';

/**
 * B25 · floating anvils: dark iron-rock slabs 80–300 m long hanging 300–1,500 m over the plain (kit.ts lattice, 1.6 km
 * cells), one instanced draw. Pairs < 600 m apart are ANVIL GATES: a permanent arc crawls between them (ArcMesh, the
 * nearest ≤ 8 gates) and flying through one is a guaranteed bolt (E03 `strike({ plane })`, once per crossing, 1.5 s
 * cooldown). Within 2.5 km an anvil gets fixed colliders and a D01 destructible: shoot it down (hp `anvilHp`) and it
 * DROPS: a ~1 km tumbling fall (director anticipation shot), a W06 crater cut just before it lands, F01 'storm' huge
 * blast, F02 shock ring, debris; it stays in its crater (colliders) until a world restore. Strikes on an anvil flare it.
 */

const rr = (a: number, b: number) => a + Math.random() * (b - a);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _x = new THREE.Vector3();
const COL_GATE = new THREE.Color(5.2, 4.2, 10);
const COL_CRAWL = new THREE.Color(4, 6, 9);

export interface Anvil {
  key: string;
  s: AnvilSite;
  /** ABSOLUTE centre (waist) and the ground under it. */
  ax: number;
  ay: number;
  az: number;
  ground: number;
  sx: number;
  sy: number;
  sz: number;
  yaw: number;
  tilt: number;
  /** 0 floating · 1 falling · 2 landed. */
  state: number;
  body: RAPIER.RigidBody | null;
  dmg: DestructibleHandle | null;
  flash: number;
  // fall
  vx: number;
  vy: number;
  vz: number;
  axis: THREE.Vector3;
  ang: number;
  angV: number;
  cut: boolean;
  proxy: THREE.Object3D | null;
  target: RealmTarget;
}

interface Gate {
  key: string;
  a: Anvil;
  b: Anvil;
  slot: number;
  inside: boolean;
  hitT: number;
}

export class Anvils {
  readonly group = new THREE.Group();
  readonly targets: RealmTarget[] = [];
  private mesh: THREE.InstancedMesh;
  private cells = new Map<string, Anvil | null>();
  /** ASK-T1-mxr54ybz: cold cells are made in ctx.tasks slices (lazy.ts), the scan reads what exists. */
  private lazy: LazyCells<Anvil>;
  private lazyT = 0;
  private live: Anvil[] = [];
  private gates: Gate[] = [];
  private landed = new Map<string, { ax: number; ay: number; az: number; axis: THREE.Vector3; ang: number }>();
  private dirty = true;
  private scanT = 0;
  private gateT = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private time = 0;
  private prevPlane = new THREE.Vector3();
  private hasPrev = false;
  stats = { anvils: 0, gates: 0, arcs: 0, physics: 0, dropped: 0, gateHits: 0 };

  constructor(private ctx: GameContext, private arcs: ArcMesh) {
    this.mesh = stormInstanced(anvilGeo(), 320, 'biomeStorm');
    this.group.add(this.mesh);
    this.group.name = 'storm.anvils';
    this.group.userData.owner = 'biomeStorm';
    this.lazy = new LazyCells<Anvil>(ctx, this.cells, (key, i, j) => this.make(key, anvilCell(i, j, CONFIG.game.seed, newAnvil())));
  }

  get geometry(): THREE.BufferGeometry {
    return this.mesh.geometry;
  }

  private drawR(): number {
    const l = this.ctx.quality.level;
    return l === 'low' ? 6000 : l === 'medium' ? 9000 : 12000;
  }

  // ─────────────────────────────── scan ───────────────────────────────

  private scan(fx: number, fz: number): void {
    const C = STORM_LAT.anvilCell;
    const R = this.drawR();
    const n = Math.ceil(R / C);
    const i0 = Math.floor(fx / C);
    const j0 = Math.floor(fz / C);
    const keep: Anvil[] = [];
    this.lazy.begin();
    for (let di = -n; di <= n; di++) {
      for (let dj = -n; dj <= n; dj++) {
        const i = i0 + di;
        const j = j0 + dj;
        // the cell's anvil lies within 0.75 C of its centre: cells whose centre is beyond R + C can't hold one in range
        const dc = len2((i + 0.5) * C - fx, (j + 0.5) * C - fz);
        if (dc > R + C && !this.cells.get(`${i}_${j}`)) continue;
        const a = this.lazy.get(`${i}_${j}`, i, j, dc);
        if (!a) continue;
        if (len2(a.ax - fx, a.az - fz) > R) {
          this.unload(a);
          continue;
        }
        keep.push(a);
      }
    }
    for (const a of this.live) {
      if (keep.includes(a)) continue;
      if (a.state === 1) keep.push(a); // a falling anvil finishes its fall wherever you are
      else this.unload(a);
    }
    this.live = keep;
    if (this.cells.size > 4000) for (const [k, a] of this.cells) if (!a || len2(a.ax - fx, a.az - fz) > R * 3) this.cells.delete(k);
    // gates: pairs < 600 m apart among the live anvils (each pair once)
    const old = new Map(this.gates.map((g) => [g.key, g]));
    this.gates = [];
    for (const a of keep) {
      for (const [ei, ej] of PAIR_OFFS) {
        const b = this.cells.get(`${a.s.i + ei}_${a.s.j + ej}`);
        if (!b || !keep.includes(b)) continue;
        if (len2(a.ax - b.ax, a.az - b.az) > 600) continue;
        const key = `${a.key}|${b.key}`;
        const g = old.get(key) ?? { key, a, b, slot: -1, inside: false, hitT: -1e9 };
        old.delete(key);
        this.gates.push(g);
      }
    }
    for (const g of old.values()) if (g.slot >= 0) this.arcs.kill(g.slot);
    this.stats.anvils = keep.length;
    this.stats.gates = this.gates.length;
    this.rebuildTargets();
    this.dirty = true;
  }

  private make(key: string, s: AnvilSite | null): Anvil | null {
    if (!s || !anvilOk(s)) return null;
    const o = this.ctx.origin.offset;
    let ground = 0;
    try {
      ground = this.ctx.world.groundHeightAt(s.ax - o.x, s.az - o.z);
    } catch {
      ground = 0;
    }
    const sx = s.size;
    const sy = s.size * (0.9 + 0.4 * s.v0);
    const sz = s.size * (0.85 + 0.4 * s.v1);
    const a: Anvil = {
      key, s, ax: s.ax, ay: ground + Math.max(s.agl, -ANVIL_BOTTOM * sy + 120), az: s.az, ground, sx, sy, sz,
      yaw: s.yaw, tilt: (s.v1 - 0.5) * 0.16, state: 0, body: null, dmg: null, flash: 0,
      vx: 0, vy: 0, vz: 0, axis: new THREE.Vector3(1, 0, 0), ang: 0, angV: 0, cut: false, proxy: null,
      target: { x: 0, y: 0, z: 0, height: 0, mul: 0.6, floating: true, kind: 'anvil', rec: null },
    };
    a.target.rec = a;
    const L = this.landed.get(key);
    if (L) {
      a.state = 2;
      a.ax = L.ax;
      a.ay = L.ay;
      a.az = L.az;
      a.axis.copy(L.axis);
      a.ang = L.ang;
    }
    return a;
  }

  private rebuildTargets(): void {
    this.targets.length = 0;
    for (const a of this.live) if (a.state === 0) this.targets.push(a.target);
    this.refreshTargets();
  }

  private refreshTargets(): void {
    const o = this.ctx.origin.offset;
    for (const T of this.targets) {
      const a = T.rec as Anvil;
      T.x = a.ax - o.x;
      T.y = a.ay + ANVIL_TOP * a.sy;
      T.z = a.az - o.z;
      T.height = T.y - a.ground;
    }
  }

  // ─────────────────────────────── physics + D01 ───────────────────────────────

  private rot(a: Anvil, out: THREE.Quaternion): THREE.Quaternion {
    _e.set(a.tilt, a.yaw, 0, 'YXZ');
    out.setFromEuler(_e);
    if (a.state !== 0 && a.ang !== 0) out.premultiply(_q2.setFromAxisAngle(a.axis, a.ang));
    return out;
  }

  private build(a: Anvil): void {
    if (a.body || a.state === 1) return;
    const world = this.ctx.physics.world;
    if (!world) return;
    const o = this.ctx.origin.offset;
    this.rot(a, _q);
    let body: RAPIER.RigidBody;
    try {
      body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(a.ax - o.x, a.ay, a.az - o.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    } catch {
      return;
    }
    a.body = body;
    const handles: number[] = [];
    const add = (cd: RAPIER.ColliderDesc) => {
      cd.setCollisionGroups(groups(G.WORLD)).setFriction(0.7);
      try {
        const c = world.createCollider(cd, body);
        this.ctx.physics.tag(c, { kind: 'building', material: 'rock', data: { anvil: a.key } });
        handles.push(c.handle);
      } catch {
        /* degenerate */
      }
    };
    const { sx, sy, sz } = a;
    add(RAPIER.ColliderDesc.cuboid(0.5 * sx, 0.08 * sy, 0.2 * sz).setTranslation(0.05 * sx, 0.13 * sy, 0));
    add(RAPIER.ColliderDesc.cuboid(0.21 * sx, 0.09 * sy, 0.13 * sz).setTranslation(0, -0.04 * sy, 0));
    add(RAPIER.ColliderDesc.cuboid(0.32 * sx, 0.05 * sy, 0.21 * sz).setTranslation(0, -0.18 * sy, 0));
    add(RAPIER.ColliderDesc.ball(Math.min(0.16 * sx, 0.2 * sy)).setTranslation(0, -0.42 * sy, 0));
    this.stats.physics++;
    if (a.state !== 0) return; // a landed anvil is only solid
    const D = this.ctx.damage;
    if (!D) return;
    try {
      a.dmg = D.register({
        kind: 'structure',
        material: 'stone',
        center: new THREE.Vector3(a.ax - o.x, a.ay, a.az - o.z),
        half: new THREE.Vector3(0.5 * sx, 0.25 * sy, 0.22 * sz),
        yaw: a.yaw,
        hp: BS.anvilHp,
        resist: { electric: 0.05 },
        colliders: handles,
        height: a.ay + ANVIL_TOP * sy - a.ground,
        owner: a,
        onHit: () => {
          a.flash = Math.max(a.flash, 1.2);
        },
        onDestroyed: (_h, hit) => {
          const dir = hit ? _d.copy(hit.dir) : null;
          const dx = dir?.x ?? 0;
          const dz = dir?.z ?? 0;
          queueMicrotask(() => this.drop(a, dx, dz));
        },
      });
    } catch (err) {
      reportError('[biomeStorm] anvil D01 failed', err);
      a.dmg = null;
    }
  }

  private unbuild(a: Anvil): void {
    if (a.dmg) {
      const h = a.dmg;
      a.dmg = null;
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    if (a.body) {
      try {
        this.ctx.physics.removeBody(a.body);
      } catch {
        /* gone */
      }
      a.body = null;
      this.stats.physics = Math.max(0, this.stats.physics - 1);
    }
  }

  private unload(a: Anvil): void {
    if (a.state === 1) return; // falls to the end
    this.unbuild(a);
  }

  // ─────────────────────────────── the drop ───────────────────────────────

  /** Shot down: tumble 1 km onto the plain. */
  drop(a: Anvil, dx = 0, dz = 0): boolean {
    if (a.state !== 0) return false;
    this.unbuild(a);
    a.state = 1;
    a.vy = 0;
    const l = len2(dx, dz);
    a.vx = l > 1e-3 ? (dx / l) * 7 : rr(-4, 4);
    a.vz = l > 1e-3 ? (dz / l) * 7 : rr(-4, 4);
    a.axis.set(rr(-1, 1), 0, rr(-1, 1));
    if (a.axis.lengthSq() < 1e-4) a.axis.set(1, 0, 0);
    a.axis.normalize();
    a.ang = 0;
    a.angV = rr(0.12, 0.28) * (Math.random() < 0.5 ? -1 : 1);
    a.cut = false;
    a.flash = 3;
    this.stats.dropped++;
    for (const g of this.gates) {
      if ((g.a === a || g.b === a) && g.slot >= 0) {
        this.arcs.kill(g.slot);
        g.slot = -1;
      }
    }
    this.rebuildTargets();
    // the last arc snaps: a burst of crackle off the slab
    const o = this.ctx.origin.offset;
    _p.set(a.ax - o.x, a.ay, a.az - o.z);
    for (let i = 0; i < 4; i++) this.arcs.fire(_p, _b.set(_p.x + rr(-1, 1) * a.sx, _p.y + rr(-0.6, 0.8) * a.sy, _p.z + rr(-1, 1) * a.sz), rr(0.3, 0.7), 4, COL_CRAWL, 0.14, 'anvil');
    // the director's anticipation shot of the landing
    const g = BS.anvilG * 9.81;
    const h = Math.max(1, a.ay + ANVIL_BOTTOM * a.sy - a.ground);
    const T = Math.sqrt((2 * h) / g);
    const ctx = this.ctx;
    if (!a.proxy) a.proxy = new THREE.Object3D();
    a.proxy.position.copy(_p).sub(this.group.position);
    this.group.add(a.proxy);
    try {
      ctx.director?.request({ position: _c.set(a.ax + a.vx * T - o.x, a.ground, a.az + a.vz * T - o.z), kind: 'anvil', prefer: 'side', subject: a.proxy, predictedAt: T, duration: 5, radius: a.sx * 2 });
    } catch (err) {
      reportError('[biomeStorm] director.request failed', err);
    }
    ctx.events.emit('toast', { text: `⛰️ An anvil is falling · ${Math.round(h)} m`, ms: 1600 });
    this.dirty = true;
    return true;
  }

  private updateFalls(dt: number): void {
    const { ctx } = this;
    const o = ctx.origin.offset;
    const g = BS.anvilG * 9.81;
    for (const a of this.live) {
      if (a.state !== 1) continue;
      a.vy += g * dt;
      a.ay -= a.vy * dt;
      a.ax += a.vx * dt;
      a.az += a.vz * dt;
      a.ang += a.angV * dt;
      this.dirty = true;
      let ground = a.ground;
      try {
        ground = ctx.world.groundHeightAt(a.ax - o.x, a.az - o.z);
      } catch {
        /* keep */
      }
      // the lowest point of the tumbling slab (≈ the root tip rotated by the tumble)
      const drop = (-ANVIL_BOTTOM * a.sy) * Math.abs(Math.cos(a.ang)) + 0.5 * a.sx * Math.abs(Math.sin(a.ang));
      const bottom = a.ay - drop;
      // W06 crater cut ~0.6 s before the impact (workers regenerate the tiles meanwhile)
      if (!a.cut && bottom - ground < a.vy * 0.6 + 4) {
        a.cut = true;
        ctx.terrain?.addModifier?.({ kind: 'crater', ax: a.ax + a.vx * 0.6, az: a.az + a.vz * 0.6, r: a.sx * 0.55, depth: a.sx * 0.16, rim: a.sx * 0.05, source: 'B25' });
      }
      if (a.proxy) a.proxy.position.set(a.ax - o.x, a.ay, a.az - o.z).sub(this.group.position);
      // a trail of rock dust off the falling slab
      if (Math.random() < dt * 10) {
        ctx.damage?.debris?.burst(_p.set(a.ax - o.x, a.ay, a.az - o.z), { count: 2, size: a.sx * 0.02, look: 'stone', speed: 6 });
      }
      if (bottom <= ground) this.land(a, ground);
    }
  }

  private land(a: Anvil, ground: number): void {
    const { ctx } = this;
    const o = ctx.origin.offset;
    a.state = 2;
    a.vx = a.vy = a.vz = 0;
    a.angV = 0;
    let g2 = ground;
    try {
      g2 = ctx.world.groundHeightAt(a.ax - o.x, a.az - o.z);
    } catch {
      /* keep */
    }
    // it rests sunk in its own crater
    const drop = (-ANVIL_BOTTOM * a.sy) * Math.abs(Math.cos(a.ang)) + 0.5 * a.sx * Math.abs(Math.sin(a.ang));
    a.ay = g2 + drop * 0.55;
    a.ground = g2;
    if (a.proxy) {
      a.proxy.removeFromParent();
    }
    const p = _p.set(a.ax - o.x, g2, a.az - o.z);
    try {
      ctx.fx.blast?.({ position: p.clone(), tier: 'huge', radius: a.sx * 0.8, fireball: a.sx * 0.35, style: 'storm', impulse: 40, source: 'storm.anvil' });
    } catch (err) {
      reportError('[biomeStorm] anvil blast failed', err);
    }
    try {
      ctx.features.shockwave?.spawn({ position: p.clone(), tier: 'huge', reach: Math.max(800, a.sx * 8), source: 'storm.anvil' });
    } catch {
      /* F02 failed */
    }
    ctx.damage?.debris?.burst(p, { count: 28, size: a.sx * 0.025, look: 'stone', speed: 45 });
    const env = ctx.env as unknown as { addFlash?(peak: number, decayS?: number, color?: THREE.ColorRepresentation): void };
    env.addFlash?.(0.5, 0.6, 0xbfd8ff);
    const cam = ctx.engine.camera.position;
    const d = len2(cam.x - p.x, cam.z - p.z);
    if (d < 4000) ctx.cameraRig.shake(Math.min(1, 1.6 - d / 3000), 1.4);
    ctx.events.emit('biomeStorm.anvil', { position: p, size: a.sx });
    ctx.events.emit('toast', { text: `⛰️ Anvil down · ${Math.round(a.sx)} m of iron-rock`, ms: 1800 });
    this.landed.set(a.key, { ax: a.ax, ay: a.ay, az: a.az, axis: a.axis.clone(), ang: a.ang });
    this.dirty = true;
  }

  /** A full world restore: every anvil floats again. */
  restoreAll(): void {
    this.landed.clear();
    for (const a of this.cells.values()) {
      if (!a || a.state === 0) continue;
      this.unbuild(a);
      a.state = 0;
      a.ax = a.s.ax;
      a.az = a.s.az;
      a.ang = 0;
      a.proxy?.removeFromParent();
      const o = this.ctx.origin.offset;
      try {
        a.ground = this.ctx.world.groundHeightAt(a.ax - o.x, a.az - o.z);
      } catch {
        /* keep */
      }
      a.ay = a.ground + Math.max(a.s.agl, -ANVIL_BOTTOM * a.sy + 120);
    }
    this.lastX = NaN;
    this.dirty = true;
  }

  // ─────────────────────────────── strikes + gates ───────────────────────────────

  /** A bolt connected at a LOCAL point: the anvil it hit flares, current crawls over its top. */
  onStrike(p: THREE.Vector3): void {
    const o = this.ctx.origin.offset;
    for (const a of this.live) {
      if (a.state !== 0) continue;
      const cx = a.ax - o.x;
      const cz = a.az - o.z;
      if (Math.abs(p.x - cx) > a.sx * 0.7 || Math.abs(p.z - cz) > a.sx * 0.7 || Math.abs(p.y - a.ay) > a.sy * 0.9) continue;
      a.flash = 2.5;
      for (let i = 0; i < 2; i++) {
        _a.set(cx + rr(-0.4, 0.4) * a.sx, a.ay + ANVIL_TOP * a.sy, cz + rr(-0.2, 0.2) * a.sz);
        _b.set(cx + rr(-0.5, 0.5) * a.sx, a.ay + rr(-0.6, 0.2) * a.sy, cz + rr(-0.3, 0.3) * a.sz);
        this.arcs.fire(_a, _b, rr(0.3, 0.6), 3, COL_CRAWL, 0.12, 'anvil');
      }
      return;
    }
  }

  /** Arc end on anvil a facing b (LOCAL). */
  private arcEnd(a: Anvil, b: Anvil, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    let dx = b.ax - a.ax;
    let dz = b.az - a.az;
    const l = len2(dx, dz) || 1;
    dx /= l;
    dz /= l;
    const r = 0.3 * Math.min(a.sx, a.sz * 2);
    return out.set(a.ax - o.x + dx * r, a.ay + 0.04 * a.sy, a.az - o.z + dz * r);
  }

  private updateGates(dt: number): void {
    const { ctx } = this;
    this.gateT -= dt;
    const cam = ctx.engine.camera.position;
    const o = ctx.origin.offset;
    if (this.gateT <= 0) {
      this.gateT = 0.5;
      // the nearest ≤ 8 gates within 7 km get a live arc (low quality: 4)
      const max = ctx.quality.level === 'low' ? 4 : 8;
      const list = this.gates.filter((g) => g.a.state === 0 && g.b.state === 0);
      list.sort((g, h) => len2((g.a.ax + g.b.ax) / 2 - o.x - cam.x, (g.a.az + g.b.az) / 2 - o.z - cam.z) - len2((h.a.ax + h.b.ax) / 2 - o.x - cam.x, (h.a.az + h.b.az) / 2 - o.z - cam.z));
      for (let i = 0; i < this.gates.length; i++) {
        const g = this.gates[i];
        const k = list.indexOf(g);
        const want = k >= 0 && k < max && len2((g.a.ax + g.b.ax) / 2 - o.x - cam.x, (g.a.az + g.b.az) / 2 - o.z - cam.z) < 7000;
        if (want && (g.slot < 0 || !this.arcs.isAlive(g.slot))) g.slot = this.arcs.fire(this.arcEnd(g.a, g.b, _a), this.arcEnd(g.b, g.a, _b), Infinity, Math.max(4, g.a.sx * 0.03), COL_GATE, 0.06, 'gate');
        else if (!want && g.slot >= 0) {
          this.arcs.kill(g.slot);
          g.slot = -1;
        }
      }
    }
    let arcs = 0;
    for (const g of this.gates) {
      if (g.slot < 0) continue;
      arcs++;
      this.arcs.setEnds(g.slot, this.arcEnd(g.a, g.b, _a), this.arcEnd(g.b, g.a, _b));
    }
    this.stats.arcs = arcs;
    // your plane through a gate = one bolt per crossing (1.5 s cooldown)
    const tracked = ctx.game.mode === 'plane' && ctx.planes.active ? ctx.planes.currentTracked : null;
    if (!tracked?.body) {
      this.hasPrev = false;
      return;
    }
    const p1 = ctx.planes.state.position;
    if (!this.hasPrev) {
      this.prevPlane.copy(p1);
      this.hasPrev = true;
      return;
    }
    const S = ctx.features.stormstrike;
    for (const g of this.gates) {
      if (g.a.state !== 0 || g.b.state !== 0) continue;
      const A = this.arcEnd(g.a, g.b, _a);
      const B = this.arcEnd(g.b, g.a, _b);
      if (Math.abs(p1.y - (A.y + B.y) / 2) > 400) continue;
      const d = segSegDist(this.prevPlane, p1, A, B, _x);
      if (d < BS.gateR) {
        if (!g.inside && this.time - g.hitT > BS.gateCooldown && S) {
          g.hitT = this.time;
          this.stats.gateHits++;
          g.a.flash = g.b.flash = 2.5;
          S.strike({ to: _c.copy(p1), plane: tracked, warn: false, from: _x, superbolt: Math.random() < 0.25, source: 'realm.gate' });
          ctx.events.emit('toast', { text: '⚡ ANVIL GATE', ms: 1000 });
        }
        g.inside = true;
      } else if (d > BS.gateR * 1.6) g.inside = false;
    }
    this.prevPlane.copy(p1);
  }

  shift(dx: number, dz: number): void {
    if (this.hasPrev) {
      this.prevPlane.x -= dx;
      this.prevPlane.z -= dz;
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number, fx: number, fz: number): void {
    this.time += dt;
    this.scanT -= dt;
    const moved = len2(fx - this.lastX, fz - this.lastZ);
    if (!(moved < 1500) || (this.scanT <= 0 && moved > 400)) {
      this.scanT = 1;
      this.lastX = fx;
      this.lastZ = fz;
      this.scan(fx, fz);
    } else if (this.lazy.made && (this.lazyT -= dt) <= 0 && this.lastX === this.lastX) {
      // new cells made by the sliced job: show them (≤ 3×/s)
      this.lazyT = 0.3;
      this.lazy.made = false;
      this.scan(this.lastX, this.lastZ);
    }
    let builds = 1; // colliders + D01: one anvil per frame (an arrival among several used to build them all at once)
    for (const a of this.live) {
      const d = len2(a.ax - fx, a.az - fz);
      if (d < 2500 && !a.body && a.state !== 1 && builds > 0) {
        builds--;
        this.build(a);
      } else if (d > 3200 && a.body) this.unbuild(a);
      if (a.flash > 0) {
        a.flash = Math.max(0, a.flash - dt * 1.4);
        this.dirty = true;
      }
    }
    this.updateFalls(dt);
    this.updateGates(dt);
    this.refreshTargets();
    if (this.dirty) this.write();
  }

  private write(): void {
    this.dirty = false;
    const o = this.ctx.origin.offset;
    const gp = this.group.position;
    const fl = this.mesh.geometry.getAttribute('aFlash') as THREE.InstancedBufferAttribute;
    const cap = this.mesh.instanceMatrix.count;
    let n = 0;
    for (const a of this.live) {
      if (n >= cap) break;
      this.rot(a, _q);
      _m.compose(_p.set(a.ax - o.x - gp.x, a.ay - gp.y, a.az - o.z - gp.z), _q, _s.set(a.sx, a.sy, a.sz));
      this.mesh.setMatrixAt(n, _m);
      fl.setX(n, a.flash);
      n++;
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
    fl.needsUpdate = true;
  }

  // ─────────────────────────────── queries ───────────────────────────────

  nearest(ax: number, az: number): Anvil | null {
    let best: Anvil | null = null;
    let bd = Infinity;
    for (const a of this.live) {
      if (a.state !== 0) continue;
      const d = len2(a.ax - ax, a.az - az);
      if (d < bd) {
        bd = d;
        best = a;
      }
    }
    return best;
  }

  /** The live gate nearest an ABSOLUTE point (both anvils floating). */
  nearestGate(ax: number, az: number): { a: Anvil; b: Anvil } | null {
    let best: Gate | null = null;
    let bd = Infinity;
    for (const g of this.gates) {
      if (g.a.state !== 0 || g.b.state !== 0) continue;
      const d = len2((g.a.ax + g.b.ax) / 2 - ax, (g.a.az + g.b.az) / 2 - az);
      if (d < bd) {
        bd = d;
        best = g;
      }
    }
    return best ? { a: best.a, b: best.b } : null;
  }

  clear(): void {
    for (const a of this.live) {
      if (a.state === 1) this.land(a, a.ground);
      this.unbuild(a);
    }
    for (const g of this.gates) if (g.slot >= 0) this.arcs.kill(g.slot);
    this.gates.length = 0;
    this.live.length = 0;
    this.targets.length = 0;
    this.mesh.count = 0;
    this.lastX = NaN;
    this.hasPrev = false;
  }

  dispose(): void {
    this.clear();
    this.lazy.dispose();
    this.group.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}

/** Distance between segments p0–p1 and q0–q1; `out` = the closest point on q (the arc). */
function segSegDist(p0: THREE.Vector3, p1: THREE.Vector3, q0: THREE.Vector3, q1: THREE.Vector3, out: THREE.Vector3): number {
  const d1x = p1.x - p0.x, d1y = p1.y - p0.y, d1z = p1.z - p0.z;
  const d2x = q1.x - q0.x, d2y = q1.y - q0.y, d2z = q1.z - q0.z;
  const rx = p0.x - q0.x, ry = p0.y - q0.y, rz = p0.z - q0.z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  let s = 0;
  let t = 0;
  if (a <= 1e-9 && e <= 1e-9) {
    s = t = 0;
  } else if (a <= 1e-9) {
    t = Math.min(1, Math.max(0, f / e));
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-9) {
      s = Math.min(1, Math.max(0, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const den = a * e - b * b;
      s = den > 1e-9 ? Math.min(1, Math.max(0, (b * f - c * e) / den)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.min(1, Math.max(0, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.min(1, Math.max(0, (b - c) / a));
      }
    }
  }
  const cx = p0.x + d1x * s, cy = p0.y + d1y * s, cz = p0.z + d1z * s;
  out.set(q0.x + d2x * t, q0.y + d2y * t, q0.z + d2z * t);
  const dx = cx - out.x, dy = cy - out.y, dz = cz - out.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

