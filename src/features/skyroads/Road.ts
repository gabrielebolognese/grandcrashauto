import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import type { FleetVehicleHandle } from '../fleet/types';
import { SR } from './config';
import { buildChunk, deckMaterial, glowMaterial, rightAt } from './Mesh';
import { buildPath, F_CORK, F_GAP, F_LOOP, F_WALL, type RoadPath, type RoadSpec } from './Path';

/**
 * T2-N15 · One sky road: its spec + built path, 40 m segments (streamed trimesh colliders + a D01 destructible
 * each), 400 m mesh chunks, pylons / sky hooks, traffic. Data is ABSOLUTE; meshes are top-level scene children
 * (moved by the floating origin), colliders are built in LOCAL coordinates when the streamer asks for them.
 */

export const SEG_OK = 0;
export const SEG_HINGED = 1;
export const SEG_BROKEN = 2;

export interface Chunk {
  mesh: THREE.Mesh | null;
  glow: THREE.Mesh | null;
  dirty: boolean;
}

export interface Pylon {
  /** Sample index it carries. */
  i: number;
  /** ABSOLUTE base (ground) point, height to the deck bottom. */
  x: number;
  y: number;
  z: number;
  h: number;
  hook: boolean;
  /** Reveal (feature clock). */
  t: number;
  slot: number;
  stream: number;
  dmg: DestructibleHandle | null;
  alive: boolean;
}

export interface TrafficCar {
  h: FleetVehicleHandle;
  hint: number;
  on: boolean;
  off: number;
  age: number;
}

export interface RoadHost {
  readonly ctx: GameContext;
  clock: number;
  /** A segment's D01 destructible was destroyed (deferred to update by the host). */
  onSegDestroyed(road: Road, k: number, at: THREE.Vector3, impulse: number): void;
  onPylonDestroyed(road: Road, p: Pylon, at: THREE.Vector3): void;
  readonly pylonPool: { add(m: THREE.Matrix4): number; remove(slot: number): void } | null;
  readonly hookPool: { add(m: THREE.Matrix4): number; remove(slot: number): void } | null;
  glowOn(): boolean;
  /** Ask the host to (re)build dirty chunks soon (sliced). */
  wantChunks(): void;
}

let nextId = 1;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _R = new THREE.Vector3();
const _U = new THREE.Vector3();
const _T = new THREE.Vector3();

export class Road {
  readonly id = nextId++;
  name: string;
  spec: RoadSpec;
  path!: RoadPath;
  segN = 0;
  /** Segments with colliders + destructibles. */
  committed = 0;
  segT = new Float32Array(0);
  segState = new Uint8Array(0);
  segStream: number[] = [];
  segDmg: (DestructibleHandle | null)[] = [];
  chunks: Chunk[] = [];
  pylons: Pylon[] = [];
  traffic: TrafficCar[] = [];
  trafficLeft = 0;
  trafficT = 0;
  paving = false;
  breaks = 0;
  /** Build start (feature clock) and seconds per segment. */
  t0 = 0;
  perSeg = 0.12;
  private segFilled = 0;
  private lastPylonSample = -1e9;
  private lastHookSample = -1e9;

  constructor(private readonly host: RoadHost, spec: RoadSpec, name: string) {
    this.spec = spec;
    this.name = name;
  }

  get ctx(): GameContext {
    return this.host.ctx;
  }

  /** (Re)compute the path from the spec; keeps committed segment state arrays (grown as needed). */
  rebuildPath(maxLen: number): void {
    this.path = buildPath(this.spec, {
      step: SR.step, width: SR.width, maxLen, bankSpeed: SR.bankSpeed, bankMaxDeg: SR.bankMaxDeg,
      kickerLen: SR.kickerLen, kickerDeg: SR.kickerDeg,
    });
    const S = SR.segSamples;
    const n = Math.max(0, Math.ceil((this.path.n - 1) / S));
    this.segN = n;
    if (this.segT.length < n) {
      const t = new Float32Array(n + 32);
      t.set(this.segT);
      const st = new Uint8Array(n + 32);
      st.set(this.segState);
      this.segT = t;
      this.segState = st;
    }
    // reveal times of new segments (paving: now; a built road: the domino front)
    for (let k = this.segFilled; k < n; k++) this.segT[k] = this.t0 + k * this.perSeg;
    this.segFilled = Math.max(this.segFilled, n);
    const nc = Math.ceil((this.path.n - 1) / SR.chunkSamples);
    while (this.chunks.length < nc) this.chunks.push({ mesh: null, glow: null, dirty: true });
  }

  /** Samples of segment k: [a, b]. */
  segRange(k: number): [number, number] {
    const S = SR.segSamples;
    return [k * S, Math.min(this.path.n - 1, (k + 1) * S)];
  }

  /** Register colliders + destructibles + pylons for segments [committed, upTo). */
  commit(upTo: number): void {
    upTo = Math.min(upTo, this.segN);
    for (let k = this.committed; k < upTo; k++) this.commitSeg(k);
    if (upTo > this.committed) {
      this.placePylons(this.committed, upTo);
      for (let c = Math.floor((this.committed * SR.segSamples) / SR.chunkSamples); c <= Math.floor(((upTo * SR.segSamples) - 1) / SR.chunkSamples) && c < this.chunks.length; c++) this.chunks[c].dirty = true;
      this.committed = upTo;
      this.host.wantChunks();
    }
  }

  /** Forget segments ≥ from (paving end: the kicker reshapes the tail). */
  uncommit(from: number): void {
    for (let k = from; k < this.committed; k++) this.dropSeg(k);
    for (const p of this.pylons) if (p.i >= from * SR.segSamples && p.alive) this.killPylon(p, false);
    this.pylons = this.pylons.filter((p) => p.alive || p.i < from * SR.segSamples);
    this.lastPylonSample = this.lastHookSample = -1e9;
    for (const p of this.pylons) if (p.alive) (p.hook ? (this.lastHookSample = p.i) : (this.lastPylonSample = p.i));
    this.committed = Math.min(this.committed, from);
    for (let c = Math.floor((from * SR.segSamples) / SR.chunkSamples); c < this.chunks.length; c++) this.chunks[c].dirty = true;
  }

  private commitSeg(k: number): void {
    const ctx = this.ctx;
    const [a, b] = this.segRange(k);
    const p = this.path.p;
    const pad = SR.width / 2 + 3;
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = a; i <= b; i++) {
      const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    this.segState[k] = SEG_OK;
    this.segStream[k] = ctx.colliders
      ? ctx.colliders.addStatic('skyroads', { minX: minX - pad, minY: minY - pad, minZ: minZ - pad, maxX: maxX + pad, maxY: maxY + pad, maxZ: maxZ + pad }, () => this.buildSegColliders(k))
      : 0;
    // D01: one destructible per segment (a sphere over its middle)
    this.segDmg[k] = null;
    const D = ctx.damage;
    if (D) {
      const m = Math.floor((a + b) / 2);
      const o = ctx.origin.offset;
      const r = Math.max(14, Math.sqrt((p[b * 3] - p[a * 3]) ** 2 + (p[b * 3 + 1] - p[a * 3 + 1]) ** 2 + (p[b * 3 + 2] - p[a * 3 + 2]) ** 2) / 2 + 4);
      try {
        this.segDmg[k] = D.register({
          kind: 'structure', material: 'concrete', center: _v.set(p[m * 3] - o.x, p[m * 3 + 1], p[m * 3 + 2] - o.z), radius: r,
          hp: SR.segHp, resist: { impact: 0.15, bullet: 0.25, fire: 0.1, beam: 0.6 }, noTarget: true, owner: this, height: 2,
          onHit: () => {},
          onDestroyed: (_h, hit) => {
            const at = hit ? hit.point : _v.set(p[m * 3] - ctx.origin.offset.x, p[m * 3 + 1], p[m * 3 + 2] - ctx.origin.offset.z);
            this.host.onSegDestroyed(this, k, at, hit ? hit.input.impulse : SR.breakImpulse);
          },
        });
      } catch {
        this.segDmg[k] = null;
      }
    }
  }

  /** Remove a segment's colliders + destructible (break / hinge / removal). */
  dropSeg(k: number): void {
    const s = this.segStream[k];
    if (s) this.ctx.colliders?.remove(s);
    this.segStream[k] = 0;
    const d = this.segDmg[k];
    if (d) {
      try {
        d.unregister();
      } catch {
        /* D01 gone */
      }
    }
    this.segDmg[k] = null;
  }

  /** Trimesh (deck top + rail walls + underside) of segment k, LOCAL, relative to `anchor` ABS (default: its first sample). */
  segTrimesh(k: number, ax: number, ay: number, az: number): { verts: Float32Array; idx: Uint32Array } | null {
    const [a, b] = this.segRange(k);
    const path = this.path;
    const hw = SR.width / 2, W = hw + 0.35, rh = SR.rail, d = SR.deck;
    // profile: rail top L, deck L, deck R, rail top R, under R, under L
    const prof: [number, number][] = [
      [-hw, rh],
      [-hw, 0],
      [hw, 0],
      [hw, rh],
      [W, -d],
      [-W, -d],
    ];
    const n = b - a + 1;
    if (n < 2) return null;
    const verts = new Float32Array(n * prof.length * 3);
    const p = path.p, u = path.u;
    for (let j = 0; j < n; j++) {
      const i = a + j;
      rightAt(path, i, _R);
      const k3 = i * 3;
      for (let q = 0; q < prof.length; q++) {
        const [r, h] = prof[q];
        const o = (j * prof.length + q) * 3;
        verts[o] = p[k3] - ax + _R.x * r + u[k3] * h;
        verts[o + 1] = p[k3 + 1] - ay + _R.y * r + u[k3 + 1] * h;
        verts[o + 2] = p[k3 + 2] - az + _R.z * r + u[k3 + 2] * h;
      }
    }
    const idx: number[] = [];
    const P = prof.length;
    const edges: [number, number][] = [
      [0, 1],
      [1, 2],
      [2, 3],
      [4, 5],
    ];
    for (let j = 0; j < n - 1; j++) {
      const i = a + j;
      if (path.f[i] & F_GAP || path.f[i + 1] & F_GAP) continue;
      for (const [e0, e1] of edges) {
        const a0 = j * P + e0, b0 = j * P + e1, a1 = (j + 1) * P + e0, b1 = (j + 1) * P + e1;
        idx.push(a0, b0, a1, b0, b1, a1);
      }
    }
    if (!idx.length) return null;
    return { verts, idx: new Uint32Array(idx) };
  }

  private buildSegColliders(k: number): RAPIER_T.Collider[] {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world || this.segState[k] !== SEG_OK) return [];
    const [a] = this.segRange(k);
    const p = this.path.p;
    const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
    const tm = this.segTrimesh(k, ax, ay, az);
    const out: RAPIER_T.Collider[] = [];
    const o = ctx.origin.offset;
    if (tm) {
      const desc = RAPIER.ColliderDesc.trimesh(tm.verts, tm.idx);
      if (desc) {
        desc.setTranslation(ax - o.x, ay, az - o.z).setFriction(1.1).setRestitution(0).setCollisionGroups(groups(G.WORLD, G.ALL));
        const c = world.createCollider(desc);
        ctx.physics.tag(c, { kind: 'road', material: 'asphalt', id: this.id * 1000 + k, data: 'skyroads' });
        out.push(c);
      }
    }
    // crate wall at the end
    const [, b] = this.segRange(k);
    if (this.path.f[b] & F_WALL && b === this.path.n - 1) {
      rightAt(this.path, b, _R);
      _U.set(this.path.u[b * 3], this.path.u[b * 3 + 1], this.path.u[b * 3 + 2]);
      _T.set(this.path.t[b * 3], this.path.t[b * 3 + 1], this.path.t[b * 3 + 2]);
      _m.makeBasis(_R, _U, _T);
      _q.setFromRotationMatrix(_m);
      const h = 3.9;
      const desc = RAPIER.ColliderDesc.cuboid(SR.width / 2 + 0.5, h, 1.3)
        .setTranslation(p[b * 3] - o.x + _U.x * h, p[b * 3 + 1] + _U.y * h, p[b * 3 + 2] - o.z + _U.z * h)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = world.createCollider(desc);
      ctx.physics.tag(c, { kind: 'staticProp', material: 'wood', data: 'skyroads' });
      out.push(c);
    }
    return out;
  }

  // ───────────────────────────── pylons / sky hooks ─────────────────────────────
  private placePylons(k0: number, k1: number): void {
    const ctx = this.ctx;
    const path = this.path;
    const S = SR.segSamples;
    const every = Math.max(4, Math.round(SR.pylonEvery / SR.step));
    const o = ctx.origin.offset;
    for (let i = k0 * S; i < Math.min(path.n, k1 * S); i++) {
      if (i < 2) continue;
      const f = path.f[i];
      if (f & (F_GAP | F_LOOP | F_CORK)) continue;
      const ux = path.u[i * 3], uy = path.u[i * 3 + 1], uz = path.u[i * 3 + 2];
      if (uy < 0.55) continue;
      const x = path.p[i * 3] - ux * SR.deck, y = path.p[i * 3 + 1] - uy * SR.deck, z = path.p[i * 3 + 2] - uz * SR.deck;
      let g = 0;
      try {
        g = ctx.world.groundHeightAt(x - o.x, z - o.z);
      } catch {
        g = 0;
      }
      if (!Number.isFinite(g)) g = 0;
      const agl = y - g;
      if (agl < 2.5) continue;
      const hook = agl >= SR.pylonMaxAgl;
      if (hook) {
        if (i - this.lastHookSample < every * 2) continue;
        this.lastHookSample = i;
      } else {
        if (i - this.lastPylonSample < every) continue;
        this.lastPylonSample = i;
      }
      const seg = Math.floor(i / S);
      const pl: Pylon = { i, x, y: hook ? y : g, z, h: hook ? 420 : agl, hook, t: this.segT[seg] ?? this.host.clock, slot: -1, stream: 0, dmg: null, alive: true };
      this.pylons.push(pl);
      if (!hook) this.registerPylon(pl);
    }
  }

  private registerPylon(pl: Pylon): void {
    const ctx = this.ctx;
    const r = SR.pylonRadius;
    if (ctx.colliders) {
      pl.stream = ctx.colliders.addStatic('skyroads', { minX: pl.x - r, minY: pl.y, minZ: pl.z - r, maxX: pl.x + r, maxY: pl.y + pl.h, maxZ: pl.z + r }, () => {
        const world = ctx.physics.world;
        if (!world || !pl.alive) return [];
        const o = ctx.origin.offset;
        const d = RAPIER.ColliderDesc.cylinder(pl.h / 2, r).setTranslation(pl.x - o.x, pl.y + pl.h / 2, pl.z - o.z).setCollisionGroups(groups(G.WORLD, G.ALL));
        const c = world.createCollider(d);
        ctx.physics.tag(c, { kind: 'staticProp', material: 'concrete', data: 'skyroads' });
        return [c];
      });
    }
    const D = ctx.damage;
    if (D) {
      const o = ctx.origin.offset;
      try {
        pl.dmg = D.register({
          kind: 'structure', material: 'concrete', center: _v.set(pl.x - o.x, pl.y + pl.h / 2, pl.z - o.z),
          half: _s.set(r + 0.6, pl.h / 2, r + 0.6), hp: SR.pylonHp, resist: { impact: 0.3, bullet: 0.3, fire: 0.1 }, noTarget: true, owner: this, height: pl.h,
          onHit: () => {},
          onDestroyed: (_h, hit) => {
            const at = hit ? hit.point : _v.set(pl.x - ctx.origin.offset.x, pl.y + pl.h * 0.7, pl.z - ctx.origin.offset.z);
            this.host.onPylonDestroyed(this, pl, at);
          },
        });
      } catch {
        pl.dmg = null;
      }
    }
  }

  /** Show pylons whose segment has flipped in. */
  revealPylons(clock: number): void {
    const o = this.ctx.origin.offset;
    for (const pl of this.pylons) {
      if (!pl.alive || pl.slot >= 0 || clock < pl.t) continue;
      const pool = pl.hook ? this.host.hookPool : this.host.pylonPool;
      if (!pool) continue;
      const r = pl.hook ? 1 : SR.pylonRadius;
      _m.compose(_v.set(pl.x - o.x, pl.y, pl.z - o.z), _q.identity(), _s.set(r, pl.h, r));
      pl.slot = pool.add(_m);
    }
  }

  killPylon(pl: Pylon, keepDmg: boolean): void {
    if (!pl.alive) return;
    pl.alive = false;
    if (pl.slot >= 0) (pl.hook ? this.host.hookPool : this.host.pylonPool)?.remove(pl.slot);
    pl.slot = -1;
    if (pl.stream) this.ctx.colliders?.remove(pl.stream);
    pl.stream = 0;
    if (pl.dmg && !keepDmg) {
      try {
        pl.dmg.unregister();
      } catch {
        /* gone */
      }
    }
    pl.dmg = null;
  }

  // ───────────────────────────── chunk meshes ─────────────────────────────
  /** Rebuild one dirty chunk; false = none left. */
  buildDirtyChunk(): boolean {
    for (let c = 0; c < this.chunks.length; c++) {
      if (!this.chunks[c].dirty) continue;
      this.buildChunkNow(c);
      return true;
    }
    return false;
  }

  buildChunkNow(c: number): void {
    const ch = this.chunks[c];
    ch.dirty = false;
    const ctx = this.ctx;
    const path = this.path;
    const a = c * SR.chunkSamples;
    const b = Math.min(path.n - 1, (c + 1) * SR.chunkSamples, this.committed * SR.segSamples);
    this.disposeChunk(ch);
    if (b <= a) return;
    const ax = path.p[a * 3], ay = path.p[a * 3 + 1], az = path.p[a * 3 + 2];
    const glowOn = this.host.glowOn();
    const st = this.segState;
    const committed = this.committed;
    const built = buildChunk(path, a, b, ax, ay, az, { width: SR.width, deck: SR.deck, rail: SR.rail, segSamples: SR.segSamples, glow: glowOn }, this.segT, (k) => k >= committed || st[k] !== SEG_OK);
    const o = ctx.origin.offset;
    if (built.deck) {
      const m = new THREE.Mesh(built.deck, deckMaterial(ctx));
      m.position.set(ax - o.x, ay, az - o.z);
      m.castShadow = true;
      m.receiveShadow = true;
      m.name = `skyroad#${this.id}.${c}`;
      m.userData.owner = 'skyroads';
      ctx.engine.scene.add(m);
      ch.mesh = m;
    }
    if (built.glow) {
      const m = new THREE.Mesh(built.glow, glowMaterial());
      m.position.set(ax - o.x, ay, az - o.z);
      m.name = `skyroad#${this.id}.${c}.glow`;
      m.userData.owner = 'skyroads';
      ctx.engine.scene.add(m);
      ch.glow = m;
    }
  }

  /** Mark the chunk holding segment k dirty. */
  dirtySeg(k: number): void {
    const c = Math.floor((k * SR.segSamples) / SR.chunkSamples);
    if (this.chunks[c]) this.chunks[c].dirty = true;
    // a segment on a chunk boundary draws its last quad in the next chunk too
    const c2 = Math.floor(((k + 1) * SR.segSamples - 1) / SR.chunkSamples);
    if (c2 !== c && this.chunks[c2]) this.chunks[c2].dirty = true;
    this.host.wantChunks();
  }

  private disposeChunk(ch: Chunk): void {
    for (const m of [ch.mesh, ch.glow]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
    }
    ch.mesh = ch.glow = null;
  }

  /** Everything this road made (traffic too). */
  dispose(): void {
    for (let k = 0; k < this.committed; k++) this.dropSeg(k);
    for (const p of this.pylons) this.killPylon(p, false);
    this.pylons.length = 0;
    for (const ch of this.chunks) this.disposeChunk(ch);
    this.chunks.length = 0;
    for (const t of this.traffic) {
      try {
        if (t.h.alive) t.h.despawn();
      } catch {
        /* fleet gone */
      }
    }
    this.traffic.length = 0;
    this.committed = 0;
  }

  /** Point at fraction / sample → ABSOLUTE into out. */
  sampleAbs(i: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.path.p;
    i = Math.max(0, Math.min(this.path.n - 1, i));
    return out.set(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
  }

  elementsSummary(): string[] {
    return this.spec.elements.map((e) => `${e.kind}@${e.at.toFixed(2)}`).concat(this.spec.ending !== 'none' ? [`end:${this.spec.ending}`] : []);
  }
}
