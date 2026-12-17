import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BodyInterpolator, G, groups } from '../../core/Physics';
import { InstancedPool } from '../../core/InstancedPool';
import { Rng } from '../../core/rng';
import { YARD } from './config';
import { slabGeo, slabLowGeo } from './geo';
import { slabMaterial, type Col, type Site } from './Site';
import { crunchSound } from './sound';

/** A live (dynamic) slab: its pool slot follows the body. */
interface Live {
  body: RAPIER.RigidBody | null;
  slot: number;
  site: Site | null;
  slow: number;
  age: number;
  readonly interp: BodyInterpolator;
}

interface Pending {
  site: Site | null;
  col: number;
  k: number;
  du: number;
  dv: number;
  speed: number;
  player: boolean;
  /** A blast: `speed` is the Δv itself (m/s), thrown up and out. */
  blast: boolean;
}

const PALETTE = [0xff7a6b, 0xffb38a, 0xf3dcb2, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0xfff4e0, 0x8fd0ec, 0xd94a3a, 0x3a64b8, 0xe8e6e0, 0x2a2b30, 0xb8bcc2, 0x4f9a5a, 0xf2b134];
const FADE = new THREE.Color(0x8a8278);
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const _o = new THREE.Object3D();
const _uv = { x: 0, y: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _lin = { x: 0, y: 0, z: 0 };
const _ang = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);

/**
 * T6-N01 · The car towers. EVERY slab of every loaded yard is one instance of ONE pool (2 LOD bands). A column is a
 * static box collider until something hits it: then the slabs from the hit height up become real 1.4 t bodies (top
 * first, ≤ the live cap), their pool slots follow the bodies, falling slabs promote the columns they hit (domino, ≤ 6
 * columns per frame), and a slab that comes to rest turns into static rubble (instance + one fixed box collider).
 */
export class Stacks {
  pool: InstancedPool | null = null;
  private readonly live: Live[] = [];
  private nLive = 0;
  private readonly queue: Pending[] = [];
  private qHead = 0;
  private qLen = 0;
  private readonly byBody = new Map<number, Live>();
  private desc: RAPIER.ColliderDesc | null = null;
  /** Player-caused cascade (slow-mo when it grows big). */
  private cascadeT = 0;
  private cascadeN = 0;
  private slowCd = 0;
  private soundT = 0;
  readonly stats = { promoted: 0, settled: 0, topples: 0 };

  constructor(private ctx: GameContext) {
    for (let i = 0; i < 96; i++) this.live.push({ body: null, slot: -1, site: null, slow: 0, age: 0, interp: new BodyInterpolator() });
    for (let i = 0; i < 256; i++) this.queue.push({ site: null, col: 0, k: 0, du: 0, dv: 0, speed: 0, player: false, blast: false });
  }

  get phone(): boolean {
    return this.ctx.quality?.level === 'low';
  }

  get liveCap(): number {
    return Math.min(this.live.length, this.phone ? YARD.livePhone : YARD.liveDesktop);
  }

  get physical(): number {
    return this.nLive;
  }

  init(): void {
    const Y = YARD;
    this.pool = new InstancedPool({
      owner: 'scrapyard', name: 'scrapyard.slabs', geometry: slabGeo(Y.slabL, Y.slabH, Y.slabW), material: slabMaterial(),
      capacity: this.phone ? Y.capPhone : Y.capDesktop, colors: true, castShadow: true, receiveShadow: true,
      lods: [{ geometry: slabLowGeo(Y.slabL, Y.slabH, Y.slabW), distance: 150 }], maxDistance: 1500, ctx: this.ctx,
    });
    this.ctx.engine.scene.add(this.pool.object);
  }

  /** Free pool slots now. */
  get freeSlots(): number {
    const p = this.pool;
    return p ? p.capacity - p.count : 0;
  }

  // ─────────────────────────────── fill / clear a site ───────────────────────────────
  /** Seed every column's slabs into the pool (jitter + faded paint), from the layout. */
  fill(site: Site): void {
    const L = site.layout;
    const pool = this.pool;
    if (!L || !pool) return;
    let total = 0;
    for (const c of L.cols) total += c.n;
    site.slots = new Int32Array(total).fill(-1);
    site.jit = new Float32Array(total * 3);
    site.paint = new Float32Array(total * 3);
    site.cols = [];
    const R = Rng.from(site.seed, 0x51ab);
    let base = 0;
    for (const c of L.cols) {
      const col: Col = { u: c.u, v: c.v, n0: c.n, n: c.n, base, coll: null, queued: false };
      for (let k = 0; k < c.n; k++) {
        const i = base + k;
        site.jit[i * 3] = R.range(-0.14, 0.14);
        site.jit[i * 3 + 1] = R.range(-0.08, 0.08);
        site.jit[i * 3 + 2] = R.range(-0.06, 0.06) + (R.chance(0.5) ? Math.PI : 0);
        _c.setHex(PALETTE[Math.floor(R.next() * PALETTE.length)]).lerp(FADE, 0.4 + R.range(0, 0.15));
        if (R.chance(0.2)) _c.lerp(_c.setRGB(0.55, 0.33, 0.22), 0.35); // rust-bloomed
        site.paint[i * 3] = _c.r;
        site.paint[i * 3 + 1] = _c.g;
        site.paint[i * 3 + 2] = _c.b;
      }
      site.cols.push(col);
      base += c.n;
    }
    this.restack(site);
  }

  /** Put every column back to full height (initial fill, D01 restore, cleanup). */
  restack(site: Site): void {
    const pool = this.pool;
    if (!pool) return;
    this.clearDynamic(site);
    for (const col of site.cols) {
      col.n = col.n0;
      col.queued = false;
      for (let k = 0; k < col.n0; k++) {
        const i = col.base + k;
        if (site.slots[i] >= 0) pool.remove(site.slots[i]);
        site.slots[i] = -1;
        this.slabMatrix(site, col, k, _m);
        _c.setRGB(site.paint[i * 3], site.paint[i * 3 + 1], site.paint[i * 3 + 2]);
        const s = pool.add(_m, _c);
        if (s < 0) {
          col.n = k; // pool full: the column ends here
          break;
        }
        site.slots[i] = s;
      }
      if (site.collOn) this.columnCollider(site, col);
    }
  }

  /** Live bodies, heap slabs, queued promotions of a site go (restack / unload). */
  private clearDynamic(site: Site): void {
    const pool = this.pool;
    for (let i = this.nLive - 1; i >= 0; i--) {
      const l = this.live[i];
      if (l.site !== site) continue;
      if (l.slot >= 0) pool?.remove(l.slot);
      this.dropLive(i, true);
    }
    for (const h of site.heap) {
      if (h.slot >= 0) pool?.remove(h.slot);
      this.ctx.physics.removeCollider(h.coll);
    }
    site.heap.length = 0;
    for (let i = 0; i < this.qLen; i++) {
      const q = this.queue[(this.qHead + i) % this.queue.length];
      if (q.site === site) q.site = null;
    }
  }

  /** Unload a site: every instance and collider goes. */
  clear(site: Site): void {
    const pool = this.pool;
    this.clearDynamic(site);
    for (const col of site.cols) {
      for (let k = 0; k < col.n0; k++) {
        const i = col.base + k;
        if (site.slots[i] >= 0) pool?.remove(site.slots[i]);
        site.slots[i] = -1;
      }
      this.ctx.physics.removeCollider(col.coll);
      col.coll = null;
      col.n = 0;
    }
    site.collOn = false;
  }

  /** Column colliders exist only near the player. */
  setColliders(site: Site, on: boolean): void {
    if (site.collOn === on) return;
    site.collOn = on;
    for (const col of site.cols) {
      if (on) this.columnCollider(site, col);
      else {
        this.ctx.physics.removeCollider(col.coll);
        col.coll = null;
      }
    }
  }

  private columnCollider(site: Site, col: Col): void {
    const { physics } = this.ctx;
    physics.removeCollider(col.coll);
    col.coll = null;
    if (!site.collOn || col.n <= 0) return;
    const Y = YARD;
    const h = col.n * Y.slabH;
    site.toWorld(col.u, h / 2, col.v, _p);
    _q.setFromAxisAngle(UP, site.yaw);
    const c = physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(Y.slabL / 2, h / 2, Y.slabW / 2).setTranslation(_p.x, _p.y, _p.z).setRotation(_q).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)),
    );
    physics.tag(c, { kind: 'staticProp', material: 'metal' });
    col.coll = c;
  }

  private slabMatrix(site: Site, col: Col, k: number, out: THREE.Matrix4): THREE.Matrix4 {
    const i = (col.base + k) * 3;
    const Y = YARD;
    site.toWorld(col.u + site.jit[i], (k + 0.5) * Y.slabH, col.v + site.jit[i + 1], _p);
    _q.setFromAxisAngle(UP, site.yaw + site.jit[i + 2]);
    return out.compose(_p, _q, _s);
  }

  // ─────────────────────────────── hits ───────────────────────────────
  /**
   * Something at LOCAL (x, y, z) moving (vx, vz) with radius r: queue every column it is closing on faster than
   * `minClose`. Returns how many were queued.
   */
  hit(site: Site, x: number, y: number, z: number, vx: number, vz: number, r: number, minClose: number, player: boolean): number {
    if (!site.built) return 0;
    const Y = YARD;
    site.toSite(x, z, _uv);
    const u = _uv.x, v = _uv.y;
    const vu = vx * site.c - vz * site.s;
    const vv = vx * site.s + vz * site.c;
    const hu = Y.slabL / 2 + r + Y.margin, hv = Y.slabW / 2 + r + Y.margin;
    const ry = y - site.y;
    let n = 0;
    const cols = site.cols;
    for (let ci = 0; ci < cols.length; ci++) {
      const col = cols[ci];
      if (col.n <= 0 || col.queued) continue;
      const du = u - col.u, dv = v - col.v;
      if (du > hu || du < -hu || dv > hv || dv < -hv) continue;
      if (ry > col.n * Y.slabH + r || ry < -1.5) continue;
      const d = Math.sqrt(du * du + dv * dv) || 1;
      const closing = -(du * vu + dv * vv) / d;
      if (closing < minClose) continue;
      const k = Math.max(0, Math.min(col.n - 1, Math.floor((ry - r * 0.6) / Y.slabH)));
      const sp = Math.sqrt(vu * vu + vv * vv) || 1;
      this.enqueue(site, ci, k, vu / sp, vv / sp, closing, player);
      n++;
    }
    return n;
  }

  /** A blast / magnet / command: every column within r of LOCAL p, from the height the blast reaches. */
  blast(site: Site, x: number, y: number, z: number, r: number, push: number): number {
    if (!site.built) return 0;
    const Y = YARD;
    site.toSite(x, z, _uv);
    let n = 0;
    for (let ci = 0; ci < site.cols.length; ci++) {
      const col = site.cols[ci];
      if (col.n <= 0 || col.queued) continue;
      const du = col.u - _uv.x, dv = col.v - _uv.y;
      const d = Math.sqrt(du * du + dv * dv);
      if (d > r + 2) continue;
      const reach = Math.sqrt(Math.max(0, (r + 2) * (r + 2) - d * d));
      const k = Math.max(0, Math.min(col.n - 1, Math.floor((y - site.y - reach) / Y.slabH)));
      this.enqueue(site, ci, k, du / (d || 1), dv / (d || 1), push * Math.max(0.2, 1 - d / (r + 2)), false, true);
      n++;
    }
    // heap slabs and live slabs in the blast get thrown
    const r2 = r * r;
    for (let i = site.heap.length - 1; i >= 0; i--) {
      const h = site.heap[i];
      if (!this.pool?.getPosition(h.slot, _p)) continue;
      const dx = _p.x - x, dy = _p.y - y, dz = _p.z - z;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      this.liftHeap(site, i, dx, dz, push * 0.6);
    }
    this.pushLive(x, y, z, r, push);
    return n;
  }

  /** Throw live slabs away from a point (D01 blasts reach DEBRIS bodies only through their owners). */
  pushLive(x: number, y: number, z: number, r: number, dv: number): void {
    for (let i = 0; i < this.nLive; i++) {
      const b = this.live[i].body;
      if (!b) continue;
      const t = b.translation(_rv);
      const dx = t.x - x, dy = t.y - y, dz = t.z - z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > r || d < 1e-3) continue;
      const k = Math.min(25, dv * (1 - d / r));
      const m = b.mass();
      _lin.x = (dx / d) * k * m;
      _lin.y = (Math.max(0.3, dy / d) * k + 2) * m;
      _lin.z = (dz / d) * k * m;
      b.applyImpulse(_lin, true);
    }
  }

  /** The player's car / anything fast near the settled heap: lift the slabs it plows into. */
  hitHeap(site: Site, x: number, y: number, z: number, vx: number, vz: number, r: number, minSpeed: number): void {
    const sp = Math.sqrt(vx * vx + vz * vz);
    if (sp < minSpeed || !this.pool) return;
    const lim = (r + 2.4) * (r + 2.4);
    for (let i = site.heap.length - 1; i >= 0; i--) {
      if (!this.pool.getPosition(site.heap[i].slot, _p)) continue;
      const dx = _p.x - x, dz = _p.z - z;
      if (dx * dx + dz * dz > lim || Math.abs(_p.y - y) > 2.5) continue;
      if (dx * vx + dz * vz <= 0) continue;
      this.liftHeap(site, i, vx / sp, vz / sp, sp * 0.25);
    }
  }

  private liftHeap(site: Site, i: number, dx: number, dz: number, push: number): void {
    const h = site.heap[i];
    if (this.nLive >= this.liveCap && this.forceSettle(1) === 0) return;
    if (!this.pool?.getMatrix(h.slot, _m)) return;
    this.ctx.physics.removeCollider(h.coll);
    site.heap[i] = site.heap[site.heap.length - 1];
    site.heap.length--;
    const d = Math.sqrt(dx * dx + dz * dz) || 1;
    _m.decompose(_p, _q, _s);
    _s.set(1, 1, 1);
    this.makeLive(site, h.slot, _p, _q, (dx / d) * push, push * 0.3 + 1, (dz / d) * push, true);
  }

  /** The yard magnet over a tower: its top slab comes loose (a small hop up). */
  lift(site: Site, ci: number): void {
    const c = site.cols[ci];
    if (!c || c.n <= 0 || c.queued) return;
    this.enqueue(site, ci, c.n - 1, 0, 0, 0, false);
  }

  private enqueue(site: Site, col: number, k: number, du: number, dv: number, speed: number, player: boolean, blast = false): void {
    if (this.qLen >= this.queue.length) return;
    const q = this.queue[(this.qHead + this.qLen++) % this.queue.length];
    q.site = site;
    q.col = col;
    q.k = k;
    q.du = du;
    q.dv = dv;
    q.speed = speed;
    q.player = player;
    q.blast = blast;
    site.cols[col].queued = true;
    if (player) {
      this.cascadeT = 3.5;
    }
  }

  // ─────────────────────────────── promotion ───────────────────────────────
  private promote(q: Pending): number {
    const site = q.site;
    if (!site || !site.built || !this.pool) return 0;
    const col = site.cols[q.col];
    if (!col) return 0;
    col.queued = false;
    if (col.n <= q.k) return 0;
    let m = col.n - q.k;
    const free = this.liveCap - this.nLive;
    if (free < m) this.forceSettle(m - free);
    m = Math.min(m, this.liveCap - this.nLive);
    if (m <= 0) return 0;
    const Y = YARD;
    const from = col.n - m;
    // push direction (site frame → world), with a lean into the main aisle so the canyon folds onto the road
    const aisleK = Math.abs(col.v) < 12 ? -Math.sign(col.v) : 0;
    for (let k = col.n - 1; k >= from; k--) {
      const i = col.base + k;
      const slot = site.slots[i];
      site.slots[i] = -1;
      if (slot < 0 || !this.pool.getMatrix(slot, _m)) continue;
      _m.decompose(_p, _q, _s);
      const f = 1 - (0.7 * (k - from)) / Math.max(1, m);
      const up = (k - from) / Math.max(1, m);
      const push = q.blast ? Math.min(25, q.speed) * (0.6 + 0.4 * up) : Math.min(14, q.speed * Y.pushK * (q.player ? 1.6 : 1)) * f;
      const pu = q.du * push + (Math.random() - 0.5) * 2 * Y.nudge;
      const pv = q.dv * push + aisleK * 0.9 * up + (Math.random() - 0.5) * 2 * Y.nudge;
      const vx = pu * site.c + pv * site.s;
      const vz = -pu * site.s + pv * site.c;
      this.makeLive(site, slot, _p, _q, vx, q.blast ? push * 0.45 + 1 : (Math.random() - 0.3) * 0.5, vz, false);
    }
    col.n = from;
    this.columnCollider(site, col);
    this.stats.promoted += m;
    this.stats.topples++;
    if (this.cascadeT > 0) this.cascadeN += m;
    site.toWorld(col.u, from * Y.slabH + 0.5, col.v, _p);
    this.ctx.events.emit('scrapyard.topple', { site: site.id, position: _p, slabs: m, columns: 1 });
    if (this.soundT <= 0) {
      crunchSound(this.ctx, _p, Math.min(1, 0.35 + m * 0.07));
      this.soundT = 0.12;
    }
    try {
      this.ctx.fx.dust(_p, Math.min(1.5, 0.4 + m * 0.1), 0xa89c88);
    } catch {
      /* fx */
    }
    return m;
  }

  private makeLive(site: Site, slot: number, p: THREE.Vector3, q: THREE.Quaternion, vx: number, vy: number, vz: number, fromHeap: boolean): void {
    const { physics } = this.ctx;
    const Y = YARD;
    const l = this.live[this.nLive];
    if (!l) return;
    _lin.x = vx;
    _lin.y = vy;
    _lin.z = vz;
    _ang.x = (Math.random() - 0.5) * 0.6;
    _ang.y = (Math.random() - 0.5) * 0.4;
    _ang.z = (Math.random() - 0.5) * 0.6;
    const body = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(p.x, p.y, p.z).setRotation(q).setLinvel(vx, vy, vz).setAngvel(_ang).setLinearDamping(0.04).setAngularDamping(0.25),
    );
    if (!this.desc) this.desc = RAPIER.ColliderDesc.cuboid(Y.slabL / 2 - 0.03, Y.slabH / 2 - 0.03, Y.slabW / 2 - 0.03);
    const vol = (Y.slabL - 0.06) * (Y.slabH - 0.06) * (Y.slabW - 0.06);
    const c = physics.world.createCollider(
      this.desc.setDensity(Y.slabMass / vol).setFriction(Y.slabFriction).setRestitution(0.05).setCollisionGroups(groups(G.DEBRIS, G.ALL)),
      body,
    );
    physics.tag(c, { kind: 'debris', material: 'metal' });
    l.body = body;
    l.slot = slot;
    l.site = site;
    l.slow = fromHeap ? -0.5 : 0;
    l.age = 0;
    l.interp.reset(body);
    this.byBody.set(body.handle, l);
    this.nLive++;
    this.ctx.physicsBudget.track(body, { owner: 'scrapyard', priority: 2, onRemove: (b) => this.budgetRemoved(b) });
  }

  /** The physics budget removes one of our slabs (cleanup / over maxBodies): it stays as rubble where it is. */
  private budgetRemoved(b: RAPIER.RigidBody): void {
    const l = this.byBody.get(b.handle);
    if (!l) return;
    const i = this.live.indexOf(l);
    if (i >= 0 && i < this.nLive) this.settle(i, false);
  }

  /** Make room: settle the n slowest live slabs where they are. Returns how many. */
  private forceSettle(n: number): number {
    let done = 0;
    for (let k = 0; k < n && this.nLive > 0; k++) {
      let best = -1, bestV = Infinity;
      for (let i = 0; i < this.nLive; i++) {
        const b = this.live[i].body;
        if (!b) {
          best = i;
          break;
        }
        const v = b.linvel(_rv);
        const s = v.x * v.x + v.y * v.y + v.z * v.z - this.live[i].age * 4;
        if (s < bestV) {
          bestV = s;
          best = i;
        }
      }
      if (best < 0) break;
      this.settle(best, true);
      done++;
    }
    return done;
  }

  /** A live slab at rest → static rubble (instance stays, a fixed box collider). */
  private settle(i: number, removeBody: boolean): void {
    const l = this.live[i];
    const b = l.body;
    const site = l.site;
    if (b && site && site.built && l.slot >= 0 && this.pool) {
      const t = b.translation(_rv);
      const r = b.rotation(_rq);
      _p.set(t.x, t.y, t.z);
      _q.set(r.x, r.y, r.z, r.w);
      this.pool.set(l.slot, _m.compose(_p, _q, _s.set(1, 1, 1)));
      let coll: RAPIER.Collider | null = null;
      if (site.collOn) {
        const Y = YARD;
        coll = this.ctx.physics.world.createCollider(
          RAPIER.ColliderDesc.cuboid(Y.slabL / 2 - 0.03, Y.slabH / 2 - 0.03, Y.slabW / 2 - 0.03).setTranslation(t.x, t.y, t.z).setRotation(r).setFriction(0.9).setCollisionGroups(groups(G.WORLD, G.ALL)),
        );
        this.ctx.physics.tag(coll, { kind: 'staticProp', material: 'metal' });
      }
      site.heap.push({ slot: l.slot, coll });
      l.slot = -1;
      this.stats.settled++;
    }
    this.dropLive(i, removeBody);
  }

  private dropLive(i: number, removeBody: boolean): void {
    const l = this.live[i];
    if (l.body) {
      this.byBody.delete(l.body.handle);
      if (removeBody) this.ctx.physics.removeBody(l.body);
    }
    l.body = null;
    l.site = null;
    l.slot = -1;
    // swap with the last live record
    const last = this.nLive - 1;
    if (i !== last) {
      this.live[i] = this.live[last];
      this.live[last] = l;
    }
    this.nLive = last;
  }

  /** A live slab eaten by the shredder etc.: the caller takes the slot (remove it from the pool). */
  takeLive(body: RAPIER.RigidBody): number {
    const l = this.byBody.get(body.handle);
    if (!l) return -1;
    const i = this.live.indexOf(l);
    const slot = l.slot;
    l.slot = -1;
    if (i >= 0 && i < this.nLive) this.dropLive(i, true);
    return slot;
  }

  /** Live slab bodies within r of LOCAL p (shredder, magnet). */
  forEachLive(fn: (body: RAPIER.RigidBody, slot: number) => void): void {
    for (let i = this.nLive - 1; i >= 0; i--) {
      const l = this.live[i];
      if (l.body) fn(l.body, l.slot);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  postStep(): void {
    for (let i = 0; i < this.nLive; i++) {
      const b = this.live[i].body;
      if (b) this.live[i].interp.capture(b);
    }
  }

  update(dt: number, alpha: number): void {
    const pool = this.pool;
    if (!pool) return;
    this.soundT -= dt;
    this.slowCd -= dt;
    if (this.cascadeT > 0) {
      this.cascadeT -= dt;
      if (this.cascadeN >= YARD.slowmoSlabs && this.slowCd <= 0) {
        this.slowCd = 8;
        this.ctx.game.slowMo(YARD.slowmo, YARD.slowmoS);
        this.ctx.cameraRig.shake(0.5, 0.6);
        // the director films the canyon coming down (F03), the music hits
        const f = this.ctx.vehicle.active ? this.ctx.vehicle.state.position : null;
        if (f) this.ctx.events.emit('bigMoment', { position: _p.copy(f), score: Math.min(2, this.cascadeN / 12), kind: 'scrapyard.topple', radius: 30 });
      }
      if (this.cascadeT <= 0) this.cascadeN = 0;
    }
    // promotions (≤ perFrame columns)
    let budget = YARD.perFrame;
    while (this.qLen > 0 && budget > 0) {
      const q = this.queue[this.qHead];
      this.qHead = (this.qHead + 1) % this.queue.length;
      this.qLen--;
      if (q.site) budget--;
      this.promote(q);
      q.site = null;
    }
    // live slabs: draw, domino, settle
    const Y = YARD;
    for (let i = this.nLive - 1; i >= 0; i--) {
      const l = this.live[i];
      const b = l.body;
      if (!b || !this.ctx.physics.world.bodies.contains(b.handle)) {
        this.dropLive(i, false);
        continue;
      }
      l.age += dt;
      l.interp.apply(_o, alpha);
      if (l.slot >= 0) pool.set(l.slot, _m.compose(_o.position, _o.quaternion, _s.set(1, 1, 1)));
      const v = b.linvel(_rv);
      const sp2 = v.x * v.x + v.y * v.y + v.z * v.z;
      if (sp2 > Y.dominoSpeed * Y.dominoSpeed && l.site) {
        this.hit(l.site, _o.position.x, _o.position.y, _o.position.z, v.x, v.z, 1.1, Y.dominoSpeed, false);
      }
      const w = b.angvel(_rv);
      const slow = sp2 < Y.settleV * Y.settleV && w.x * w.x + w.y * w.y + w.z * w.z < Y.settleW * Y.settleW;
      l.slow = slow || b.isSleeping() ? l.slow + dt : Math.min(l.slow, 0);
      if (l.slow > Y.settleS || l.age > 40 || _o.position.y < -200) this.settle(i, true);
    }
  }

  dispose(): void {
    for (let i = this.nLive - 1; i >= 0; i--) this.dropLive(i, true);
    this.pool?.object.removeFromParent();
    this.pool?.dispose();
    this.pool = null;
  }
}
