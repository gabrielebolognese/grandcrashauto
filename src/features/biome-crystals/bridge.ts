import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { GORGE, gorgesNear, type Gorge } from '../../terrain/gen/crystalGorge';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { createCrystalMaterial } from '../../terrain/material';
import { pushPrism, soupGeometry, type PrismSoup } from '../../terrain/models/crystalPrism';
import type { DestructibleHandle } from '../damage/types';
import { CFG } from './config';
import { mat, pushBox } from './geo';
import type { Pulses } from './pulses';
import type { ShardRain } from './shards';
import type { CrystalSound } from './sound';

/**
 * B13-b · the singing crystal bridges: every crystal gorge (src/terrain/gen/crystalGorge.ts, one per 6 km cell where
 * the crystal fields hold the ground) is spanned at its middle by a 200 m glass deck of 10 slabs on a great crystal
 * arch springing from the gorge walls. Each slab rings its own note as you drive over it (a rising scale: the
 * xylophone bridge). Destruction: every slab is a D01 destructible (crystal) with its own colliders: shoot one and it
 * bursts into the shard rain (a gap to jump); blast the arch and it shatters, the middle slabs lose their support and
 * FALL as real bodies into the gorge (≤ 4), bursting when they hit the floor. Slabs hanging off a broken chain
 * (cantilever > 3 slabs from a rim with the arch gone, or nothing on either side) follow 0.25 s apart.
 * Frame: root at the crossing point (ABSOLUTE − origin, core shifts it), local +X = across the gorge, +Z = along it.
 */

const N = 10;
const SL = 20; // slab length (m)
const W = (N * SL) / 2; // half span: 100 m
const DECK_W = 7; // deck half width
const CANTILEVER = 3;
/** The xylophone: a rising pentatonic run across the bridge (Hz). */
const SCALE = [392, 440, 523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66, 1318.51];
const INFO = newInfo();
const MIX = newBiomeMix();

interface Slab {
  i: number;
  /** bridge-local centre, pitch (about local Z), length */
  x: number;
  y: number;
  pitch: number;
  len: number;
  broken: boolean;
  falling: RAPIER.RigidBody | null;
  fallT: number;
  fallV: number;
  cols: RAPIER.Collider[];
  dmg: DestructibleHandle | null;
}

export interface BridgeSite {
  key: string;
  g: Gorge;
  /** ABSOLUTE crossing point, deck heights at both ends (m), yaw (THREE, local +X = across). */
  ax: number;
  az: number;
  yA: number;
  yB: number;
  yaw: number;
}

interface LiveBridge {
  site: BridgeSite;
  root: THREE.Group;
  slabs: Slab[];
  slabMesh: THREE.InstancedMesh;
  archMesh: THREE.Mesh;
  body: RAPIER.RigidBody | null;
  archBroken: boolean;
  /** slab under the focus last frame (-1 = off the deck) */
  on: number;
  queue: { k: number; t: number }[];
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q2 = new THREE.Quaternion();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const UP = new THREE.Vector3(0, 1, 0);
const ZAX = new THREE.Vector3(0, 0, 1);
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };

let slabGeo: THREE.BufferGeometry | null = null;
/** One slab (length SL along X, top at y = 0): faceted glass deck, cyan glow seams, crystal railing spikes. */
function slabGeometry(): THREE.BufferGeometry {
  if (slabGeo) return slabGeo;
  const o: PrismSoup = { pos: [], col: [] };
  // two glass strips (lanes) + a darker core
  pushBox(o, mat(_m, 0, -0.75, DECK_W * 0.5, 0), SL / 2, 0.75, DECK_W * 0.5 - 0.15, 0x9ad8ec, 0xe8f6ff);
  pushBox(o, mat(_m, 0, -0.75, -DECK_W * 0.5, 0), SL / 2, 0.75, DECK_W * 0.5 - 0.15, 0x9ad8ec, 0xdcecff);
  // the glowing cyan seams (centre line + edges)
  pushBox(o, mat(_m, 0, -0.02, 0, 0), SL / 2, 0.06, 0.16, 0x5ff0ff, 0x8ff8ff);
  for (const z of [-DECK_W + 0.25, DECK_W - 0.25]) pushBox(o, mat(_m, 0, -0.01, z, 0), SL / 2, 0.06, 0.12, 0x5ff0ff, 0x8ff8ff);
  // underside keel: a shallow faceted prism
  pushBox(o, mat(_m, 0, -1.9, 0, 0), SL / 2 - 0.4, 0.5, DECK_W * 0.55, 0x6a9ab8, 0x86b4cc);
  // railings: a low glass curb + crystal spikes leaning outward
  for (const side of [-1, 1]) {
    pushBox(o, mat(_m, 0, 0.55, side * (DECK_W + 0.25), 0), SL / 2, 0.55, 0.25, 0xb8e4f4, 0xf0fbff);
    for (let k = 0; k < 3; k++) {
      const x = -SL / 2 + (k + 0.5) * (SL / 3);
      const col = (k + (side > 0 ? 1 : 0)) % 2 ? 0xff6ade : 0x5ff0ff;
      pushPrism(o, x, 0.8, side * (DECK_W + 0.3), 0, 1, side * 0.28, 2.6 + (k % 2) * 1.4, 0.45, 6, 0x6a5aa0, col, 0xffffff, 2.2, 0.85, k);
    }
  }
  slabGeo = soupGeometry(o);
  return slabGeo;
}

export class CrystalBridges {
  readonly material: THREE.MeshStandardMaterial;
  readonly slabMaterial: THREE.MeshStandardMaterial;
  private live = new Map<string, LiveBridge>();
  private broken = new Set<string>();
  private scanT = 0;
  private sites = new Map<string, BridgeSite | null>();
  private gl: Gorge[] = [];
  private crystalIdx = -2;
  /** slab breaks requested from D01 callbacks (handled in update) */
  private toBreak: { b: LiveBridge; k: number }[] = [];
  stats = { live: 0, slabsBroken: 0, arches: 0, falls: 0, notes: 0 };

  constructor(private ctx: GameContext, private shards: ShardRain, private pulses: Pulses, private sound: CrystalSound) {
    this.material = createCrystalMaterial('crystals.bridge');
    this.slabMaterial = createCrystalMaterial('crystals.bridgeSlab');
  }

  private weight(ax: number, az: number): number {
    if (this.crystalIdx === -2) this.crystalIdx = biomeIndexOf('crystals');
    const i = this.crystalIdx;
    if (i < 0) return 0;
    const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
    return (m.a === i ? 1 - m.t - m.u : 0) + (m.b === i ? m.t : 0) + (m.c === i ? m.u : 0);
  }

  /** The bridge of a gorge (or null: the crystal fields don't hold it). Memoized. */
  siteOf(g: Gorge): BridgeSite | null {
    const key = `${g.i}_${g.j}`;
    const have = this.sites.get(key);
    if (have !== undefined) return have;
    let site: BridgeSite | null = null;
    const s = Math.sin(g.yaw);
    const c = Math.cos(g.yaw);
    const ax = g.cx + c * g.off;
    const az = g.cz - s * g.off;
    if (this.weight(ax, az) >= 0.85 && this.weight(ax - c * W, az + s * W) >= 0.8 && this.weight(ax + c * W, az - s * W) >= 0.8) {
      const yA = sampleTerrain(ax - c * W, az + s * W, INFO);
      const yB = sampleTerrain(ax + c * W, az - s * W, INFO);
      const floor = sampleTerrain(ax, az, INFO);
      // a real gorge under it (the plateau may be low near a basin) and rims of sane heights
      if (Number.isFinite(yA) && Number.isFinite(yB) && Math.min(yA, yB) - floor > 50 && Math.abs(yA - yB) < 30) site = { key, g, ax, az, yA, yB, yaw: g.yaw };
    }
    if (this.sites.size > 256) this.sites.clear();
    this.sites.set(key, site);
    return site;
  }

  /** Bridge sites within `r` m of an ABSOLUTE point, nearest first. */
  near(ax: number, az: number, r: number): BridgeSite[] {
    const out: BridgeSite[] = [];
    for (const g of gorgesNear(CONFIG.game.seed, ax, az, r, this.gl)) {
      const s = this.siteOf(g);
      if (s) out.push(s);
    }
    out.sort((a, b) => len2(a.ax - ax, a.az - az) - len2(b.ax - ax, b.az - az));
    return out;
  }

  /** Deck height (bridge-local x) → m: ends on the rims, a gentle 4 m camber. */
  private deckY(s: BridgeSite, x: number): number {
    const t = (x + W) / (2 * W);
    return s.yA + (s.yB - s.yA) * t + 4 * Math.sin(Math.PI * t) + 0.25;
  }

  update(dt: number, active: boolean): void {
    if (!active || !CFG.bridge.on) {
      if (this.live.size) this.clearAll();
      return;
    }
    this.flush();
    while (this.toBreak.length) {
      const r = this.toBreak.pop()!;
      this.breakSlab(r.b, r.k, false);
    }
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 1;
      try {
        this.scan(f.x + off.x, f.z + off.z);
      } catch (err) {
        reportError('[crystals] bridge scan failed', err);
      }
    }
    for (const b of this.live.values()) this.step(b, dt, f);
  }

  private scan(fx: number, fz: number): void {
    const R0 = CFG.bridge.range;
    const want = this.near(fx, fz, R0 + GORGE.cell);
    for (const s of want) {
      if (len2(s.ax - fx, s.az - fz) > R0 || this.live.has(s.key)) continue;
      try {
        this.build(s);
      } catch (err) {
        reportError('[crystals] bridge build failed', err);
      }
    }
    for (const b of [...this.live.values()]) if (len2(b.site.ax - fx, b.site.az - fz) > R0 + 1000) this.drop(b);
    this.stats.live = this.live.size;
  }

  // ─────────────────────────────── build ───────────────────────────────

  private build(s: BridgeSite): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const root = new THREE.Group();
    root.name = `crystals.bridge.${s.key}`;
    root.userData.owner = 'crystals';
    root.position.set(s.ax - off.x, 0, s.az - off.z);
    root.rotation.y = s.yaw;
    // the arch: two chains of prisms from the gorge walls to under the deck centre + hangers
    const o: PrismSoup = { pos: [], col: [] };
    const cY = this.deckY(s, 0);
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    const foot = (side: number) => {
      const x = side * 62;
      const ax = s.ax + c * x;
      const az = s.az - sn * x;
      return sampleTerrain(ax, az, INFO) - 4;
    };
    for (const side of [-1, 1]) {
      const fy = foot(side);
      const crownY = cY - 9;
      const P = (t: number) => {
        // a parabolic arch from the foot (t = 0) to the crown (t = 1)
        const x = side * 62 * (1 - t);
        const y = fy + (crownY - fy) * (1 - (1 - t) * (1 - t));
        return [x, y] as const;
      };
      for (let k = 0; k < 4; k++) {
        const [x0, y0] = P(k / 4);
        const [x1, y1] = P((k + 1) / 4 + 0.04);
        const dx = x1 - x0;
        const dy = y1 - y0;
        const L = Math.sqrt(dx * dx + dy * dy);
        const r = 4.2 - k * 0.5;
        for (const z of [-3.2, 3.2]) pushPrism(o, x0, y0, z, dx / L, dy / L, 0, L, r, 6, 0x6a4ab0, k % 2 ? 0x5ff0ff : 0xff6ade, 0xf0f6ff, 1.2, 0.92, k * 0.4 + z);
      }
      // hangers: crystal posts from the arch up to the deck at ±20 / ±40
      for (const hx of [20, 40]) {
        const x = side * hx;
        const t = 1 - hx / 62;
        const ay = fy + (crownY - fy) * (1 - (1 - t) * (1 - t));
        const dy = this.deckY(s, x) - 2.2 - ay;
        if (dy > 2) for (const z of [-4, 4]) pushPrism(o, x, ay, z, 0, 1, 0, dy, 1.1, 6, 0x7a5ac0, 0xbff6ff, 0xffffff, 0.01, 1, hx);
      }
      // rim abutment blocks: pale quartz
      const ex = side * (W + 4);
      pushBox(o, mat(_m, ex, this.deckY(s, side * W) - 4, 0, 0), 6, 4.2, DECK_W + 2, 0xc8c4d4, 0xe6e2ec);
      // gate crystals on the rims (the bridge is visible from far away)
      for (const z of [-(DECK_W + 3), DECK_W + 3]) pushPrism(o, ex, this.deckY(s, side * W) - 1, z, side * 0.12, 1, z > 0 ? 0.1 : -0.1, 14, 1.8, 6, 0x5a3aa0, side > 0 ? 0xff4fd8 : 0x5ff0ff, 0xffffff, 2.4, 0.85, z);
    }
    const archGeo = soupGeometry(o);
    const archMesh = new THREE.Mesh(archGeo, this.material);
    archMesh.castShadow = true;
    archMesh.receiveShadow = true;
    archMesh.userData.owner = 'crystals';
    root.add(archMesh);
    const slabMesh = new THREE.InstancedMesh(slabGeometry(), this.slabMaterial, N);
    slabMesh.castShadow = true;
    slabMesh.receiveShadow = true;
    slabMesh.frustumCulled = false;
    slabMesh.userData.owner = 'crystals';
    root.add(slabMesh);
    const slabs: Slab[] = [];
    for (let k = 0; k < N; k++) {
      const x0 = -W + k * SL;
      const x1 = x0 + SL;
      // the end slabs dip 0.3 m into the rims (a smooth roll-on)
      const y0 = this.deckY(s, x0) - (k === 0 ? 0.55 : 0);
      const y1 = this.deckY(s, x1) - (k === N - 1 ? 0.55 : 0);
      const len = Math.sqrt(SL * SL + (y1 - y0) ** 2);
      slabs.push({ i: k, x: (x0 + x1) / 2, y: (y0 + y1) / 2, pitch: Math.atan2(y1 - y0, SL), len, broken: false, falling: null, fallT: 0, fallV: 0, cols: [], dmg: null });
    }
    const b: LiveBridge = { site: s, root, slabs, slabMesh, archMesh, body: null, archBroken: false, on: -1, queue: [] };
    for (const sl of slabs) this.writeSlab(b, sl);
    ctx.engine.scene.add(root);
    this.live.set(s.key, b);
    this.buildBody(b);
    if (this.broken.has(s.key)) {
      // a bridge broken earlier this session stays broken: arch gone, middle down
      b.archBroken = true;
      archMesh.visible = false;
      for (const sl of slabs) if (!this.supported(b, sl.i)) this.removeSlab(b, sl);
    }
  }

  private writeSlab(b: LiveBridge, sl: Slab): void {
    if (sl.broken) {
      b.slabMesh.setMatrixAt(sl.i, ZERO);
    } else {
      _q.setFromAxisAngle(ZAX, sl.pitch);
      b.slabMesh.setMatrixAt(sl.i, _m.compose(_p.set(sl.x, sl.y, 0), _q, _s.set((sl.len + 0.15) / SL, 1, 1)));
    }
    b.slabMesh.instanceMatrix.needsUpdate = true;
  }

  private buildBody(b: LiveBridge): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const root = b.root;
    _q.setFromAxisAngle(UP, b.site.yaw);
    b.body = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(root.position.x, 0, root.position.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    for (const sl of b.slabs) this.slabColliders(b, sl);
  }

  private slabColliders(b: LiveBridge, sl: Slab): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    if (!b.body) return;
    const lq = new THREE.Quaternion().setFromAxisAngle(ZAX, sl.pitch);
    const cs = Math.cos(sl.pitch);
    const sn = Math.sin(sl.pitch);
    const tag = { kind: 'building' as const, material: 'glass' as const, data: { crystalBridge: b.site.key, slab: sl.i } };
    const add = (dy: number, dz: number, hx: number, hy: number, hz: number) => {
      // offset (0, dy) rotated by the pitch about Z
      const c = w.createCollider(
        R.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(sl.x - dy * sn, sl.y + dy * cs, dz)
          .setRotation({ x: lq.x, y: lq.y, z: lq.z, w: lq.w })
          .setFriction(0.9)
          .setCollisionGroups(groups(G.WORLD, G.ALL)),
        b.body!,
      );
      ctx.physics.tag(c, tag);
      sl.cols.push(c);
    };
    add(-0.75, 0, sl.len / 2 + 0.05, 0.75, DECK_W);
    add(0.55, -(DECK_W + 0.25), sl.len / 2, 0.55, 0.3);
    add(0.55, DECK_W + 0.25, sl.len / 2, 0.55, 0.3);
    const dmg = ctx.damage;
    if (dmg) {
      const c = Math.cos(b.site.yaw);
      const s = Math.sin(b.site.yaw);
      // slab centre → LOCAL world (root rotation: local +X → (cos yaw, −sin yaw))
      _p.set(b.root.position.x + sl.x * c, sl.y, b.root.position.z - sl.x * s);
      sl.dmg = dmg.register({
        kind: 'structure',
        material: 'crystal',
        center: _p,
        half: new THREE.Vector3(sl.len / 2, 1.6, DECK_W + 0.5),
        yaw: b.site.yaw,
        hp: CFG.bridge.slabHp,
        height: 3,
        colliders: sl.cols.map((q) => q.handle),
        onHit: (_h, hit) => {
          if (hit.amount > 25) this.ctx.damage?.debris.burst(hit.point, { count: 4, size: 0.7, look: 'crystal', speed: 9 });
        },
        onDestroyed: () => {
          if (!sl.broken) this.toBreak.push({ b, k: sl.i });
        },
      });
    }
  }

  // ─────────────────────────────── breaking ───────────────────────────────

  /** A slab holds: the arch stands, or a chain of standing slabs reaches a rim within the cantilever. */
  private supported(b: LiveBridge, k: number): boolean {
    if (b.slabs[k].broken) return false;
    let a = true;
    for (let i = k - 1; i >= 0; i--) if (b.slabs[i].broken) a = false;
    let z = true;
    for (let i = k + 1; i < N; i++) if (b.slabs[i].broken) z = false;
    if (!b.archBroken) return a || z || (b.slabs[k].x > -62 && b.slabs[k].x < 62);
    return (a && k < CANTILEVER) || (z && N - 1 - k < CANTILEVER);
  }

  private removeSlab(b: LiveBridge, sl: Slab): void {
    sl.broken = true;
    if (sl.dmg) {
      try {
        sl.dmg.unregister();
      } catch {
        /* gone */
      }
      sl.dmg = null;
    }
    const w = this.ctx.physics.world;
    for (const c of sl.cols) {
      try {
        if (w.colliders.contains(c.handle)) w.removeCollider(c, true);
      } catch {
        /* gone */
      }
    }
    sl.cols.length = 0;
    this.writeSlab(b, sl);
  }

  /** The slab's crystal segment (LOCAL world a → b, radius) for the shard rain. */
  private slabSeg(b: LiveBridge, sl: Slab, out: number[]): number[] {
    const c = Math.cos(b.site.yaw);
    const s = Math.sin(b.site.yaw);
    const hx = (sl.len / 2) * Math.cos(sl.pitch);
    const hy = (sl.len / 2) * Math.sin(sl.pitch);
    const rx = b.root.position.x;
    const rz = b.root.position.z;
    out.length = 0;
    out.push(rx + (sl.x - hx) * c, sl.y - hy - 0.8, rz - (sl.x - hx) * s, rx + (sl.x + hx) * c, sl.y + hy - 0.8, rz - (sl.x + hx) * s, 3);
    return out;
  }

  private seg: number[] = [];
  /** Break slab k: it bursts (shot / blast), or — `fall` — drops into the gorge as a body and bursts on the floor. */
  breakSlab(b: LiveBridge, k: number, fall: boolean): void {
    const sl = b.slabs[k];
    if (!sl || sl.broken) return;
    this.removeSlab(b, sl);
    this.stats.slabsBroken++;
    const cam = this.ctx.engine.camera.position;
    const rx = b.root.position.x + sl.x * Math.cos(b.site.yaw);
    const rz = b.root.position.z - sl.x * Math.sin(b.site.yaw);
    const dist = len2(rx - cam.x, rz - cam.z);
    let fell = false;
    if (fall && this.fallers() < CFG.bridge.maxFalling) fell = this.makeFaller(b, sl);
    if (!fell) {
      this.shards.burst(this.slabSeg(b, sl, this.seg), CFG.bridge.slabShards, 0, 0, false, 2);
      this.sound.shatter(dist, 0.6);
      this.ctx.fx.glassShards(_p.set(rx, sl.y, rz), 18);
    } else {
      this.sound.crack(dist);
    }
    this.pulses.ring(rx, rz, 60, 1.2, 0x9af4ff, 1.8, 12);
    // whatever now hangs off nothing follows
    this.cascade(b);
  }

  private cascade(b: LiveBridge): void {
    let t = 0.25;
    for (const sl of b.slabs) {
      if (sl.broken || this.supported(b, sl.i) || b.queue.some((q) => q.k === sl.i)) continue;
      b.queue.push({ k: sl.i, t });
      t += 0.25;
    }
  }

  private fallers(): number {
    let n = 0;
    for (const b of this.live.values()) for (const sl of b.slabs) if (sl.falling) n++;
    return n;
  }

  /** A slab drops as a real body (cars on it go down with it); it bursts when it hits the gorge floor. */
  private makeFaller(b: LiveBridge, sl: Slab): boolean {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const c = Math.cos(b.site.yaw);
    const s = Math.sin(b.site.yaw);
    _q.setFromAxisAngle(UP, b.site.yaw).multiply(_q2.setFromAxisAngle(ZAX, sl.pitch));
    try {
      const body = w.createRigidBody(
        R.RigidBodyDesc.dynamic()
          .setTranslation(b.root.position.x + sl.x * c, sl.y - 0.75, b.root.position.z - sl.x * s)
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setAngvel({ x: (Math.random() - 0.5) * 0.6, y: 0, z: (Math.random() - 0.5) * 0.4 })
          .setCcdEnabled(true),
      );
      const col = w.createCollider(R.ColliderDesc.cuboid(sl.len / 2 - 0.3, 0.75, DECK_W - 0.2).setMass(30000).setFriction(0.8).setCollisionGroups(groups(G.DEBRIS, G.ALL)), body);
      ctx.physics.tag(col, { kind: 'debris', material: 'glass' });
      ctx.physicsBudget?.track(body, { owner: 'crystals', priority: 3, onRemove: () => this.landFaller(b, sl, true) });
      sl.falling = body;
      sl.fallT = 0;
      sl.fallV = 0;
      this.stats.falls++;
      return true;
    } catch (err) {
      reportError('[crystals] slab fall failed', err);
      return false;
    }
  }

  /** The falling slab hit the floor (or timed out): it bursts into the shard rain. */
  private landFaller(b: LiveBridge, sl: Slab, budget = false): void {
    const body = sl.falling;
    if (!body) return;
    sl.falling = null;
    const w = this.ctx.physics.world;
    const t = w.bodies.contains(body.handle) ? body.translation(_t as RAPIER.Vector) : null;
    const q = t ? body.rotation(_r as RAPIER.Rotation) : null;
    if (t && q) {
      _q.set(q.x, q.y, q.z, q.w);
      _v.set(sl.len / 2, 0, 0).applyQuaternion(_q);
      const seg = this.seg;
      seg.length = 0;
      seg.push(t.x - _v.x, t.y - _v.y, t.z - _v.z, t.x + _v.x, t.y + _v.y, t.z + _v.z, 3);
      this.shards.burst(seg, CFG.bridge.slabShards, 0, 0, false, 2);
      _p.set(t.x, t.y, t.z);
      const cam = this.ctx.engine.camera.position;
      const d = len2(t.x - cam.x, t.z - cam.z);
      this.sound.shatter(d, 0.8);
      this.ctx.fx.dust(_p, 2.5, 0xe8e4f4);
      try {
        this.ctx.damage?.apply({ position: _p, radius: 14, impulse: 12000, kind: 'crush', damage: 500, source: 'crystals.slab' });
      } catch (err) {
        reportError('[crystals] slab crush failed', err);
      }
    }
    if (!budget) {
      try {
        this.ctx.physicsBudget?.untrack(body);
        if (w.bodies.contains(body.handle)) w.removeRigidBody(body);
      } catch {
        /* gone */
      }
    }
    b.slabMesh.setMatrixAt(sl.i, ZERO);
    b.slabMesh.instanceMatrix.needsUpdate = true;
  }

  /** Blast the arch: it shatters (big chunks fly), the middle of the deck loses its support and falls. */
  breakArch(b: LiveBridge): void {
    if (b.archBroken) return;
    b.archBroken = true;
    this.broken.add(b.site.key);
    b.archMesh.visible = false;
    this.stats.arches++;
    const c = Math.cos(b.site.yaw);
    const s = Math.sin(b.site.yaw);
    const rx = b.root.position.x;
    const rz = b.root.position.z;
    const cY = this.deckY(b.site, 0) - 9;
    const seg = this.seg;
    seg.length = 0;
    for (const side of [-1, 1]) {
      const x = side * 60;
      const fy = sampleTerrain(b.site.ax + c * x, b.site.az - s * x, INFO);
      seg.push(rx + x * c, fy, rz - x * s, rx + side * 4 * c, cY, rz - side * 4 * s, 4);
    }
    this.shards.burst(seg, 420, 0, 0, false, 8);
    const cam = this.ctx.engine.camera.position;
    const d = len2(rx - cam.x, rz - cam.z);
    this.sound.shatter(d, 1);
    this.ctx.fx.flash?.(rx, cY, rz, 4, 0.45, 300);
    if (d < 1200) this.ctx.cameraRig.shake(Math.min(0.7, 0.7 * (1 - d / 1200)), 1);
    this.pulses.ring(rx, rz, 120, 2, 0xff4fd8, 2.6, 20);
    this.ctx.game.slowMo(0.4, 1.6);
    this.ctx.events.emit('toast', { text: '💎 The crystal bridge is coming down', ms: 2200 });
    // the middle falls as bodies (the nearest the deck centre first), the rest bursts
    let t = 0.35;
    const order = b.slabs.filter((sl) => !sl.broken && !this.supported(b, sl.i)).sort((p, q) => Math.abs(p.x) - Math.abs(q.x));
    for (const sl of order) {
      b.queue.push({ k: sl.i, t });
      t += 0.22;
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  private step(b: LiveBridge, dt: number, f: THREE.Vector3): void {
    // queued cascade: the unsupported slabs drop one after another
    for (let i = b.queue.length - 1; i >= 0; i--) {
      const q = b.queue[i];
      q.t -= dt;
      if (q.t > 0) continue;
      b.queue.splice(i, 1);
      this.breakSlab(b, q.k, true);
    }
    // falling slabs follow their bodies; a sudden stop = the floor
    const w = this.ctx.physics.world;
    for (const sl of b.slabs) {
      const body = sl.falling;
      if (!body) continue;
      if (!w.bodies.contains(body.handle)) {
        sl.falling = null;
        continue;
      }
      sl.fallT += dt;
      const t = body.translation(_t as RAPIER.Vector);
      const r = body.rotation(_r as RAPIER.Rotation);
      const lv = body.linvel(_lv as RAPIER.Vector);
      const v = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
      // body → root-local matrix (the instanced mesh lives under the root)
      _q.set(r.x, r.y, r.z, r.w);
      _v.set(0, 0.75, 0).applyQuaternion(_q);
      _m.compose(_p.set(t.x + _v.x, t.y + _v.y, t.z + _v.z), _q, _s.set((sl.len + 0.15) / SL, 1, 1));
      _m2.copy(b.root.matrixWorld).invert();
      b.slabMesh.setMatrixAt(sl.i, _m2.multiply(_m));
      b.slabMesh.instanceMatrix.needsUpdate = true;
      if ((sl.fallT > 0.5 && sl.fallV - v > 8) || sl.fallT > 12) this.landFaller(b, sl);
      else sl.fallV = v;
    }
    // the xylophone: each slab rings its note as you cross it
    const c = Math.cos(b.site.yaw);
    const s = Math.sin(b.site.yaw);
    const dx = f.x - b.root.position.x;
    const dz = f.z - b.root.position.z;
    const lx = dx * c - dz * s;
    const lz = dx * s + dz * c;
    let on = -1;
    if (Math.abs(lx) < W && Math.abs(lz) < DECK_W + 1) {
      const k = Math.min(N - 1, Math.floor((lx + W) / SL));
      const sl = b.slabs[k];
      if (!sl.broken && Math.abs(f.y - this.deckY(b.site, lx)) < 4) on = k;
    }
    if (on >= 0 && on !== b.on) {
      const sl = b.slabs[on];
      this.sound.bell(SCALE[on], 0.7, 2.6, 0.7);
      this.pulses.ring(b.root.position.x + sl.x * c, b.root.position.z - sl.x * s, 40, 0.9, on % 2 ? 0xff4fd8 : 0x5ff0ff, 2, 8);
      this.stats.notes++;
    }
    b.on = on;
  }

  /** A blast at a LOCAL point: the arch breaks when it reaches a leg / the crown (slabs take D01 damage on their own). */
  blastAt(p: THREE.Vector3, radius: number): void {
    for (const b of this.live.values()) {
      if (b.archBroken) continue;
      const c = Math.cos(b.site.yaw);
      const s = Math.sin(b.site.yaw);
      const dx = p.x - b.root.position.x;
      const dz = p.z - b.root.position.z;
      const lx = dx * c - dz * s;
      const lz = dx * s + dz * c;
      if (Math.abs(lz) > 10 + radius || Math.abs(lx) > 66 + radius) continue;
      if (p.y > this.deckY(b.site, 0) - 2 + radius * 0.5) continue; // on the deck: the slabs take it
      this.queueArch.push(b);
    }
  }
  private queueArch: LiveBridge[] = [];

  /** Called by the module each frame after D01 (never break inside a D01 callback). */
  flush(): void {
    while (this.queueArch.length) this.breakArch(this.queueArch.pop()!);
  }

  // ─────────────────────────────── api ───────────────────────────────

  nearest(fx: number, fz: number): LiveBridge | null {
    let best: LiveBridge | null = null;
    let bd = Infinity;
    for (const b of this.live.values()) {
      const d = len2(b.site.ax - fx, b.site.az - fz);
      if (d < bd) {
        bd = d;
        best = b;
      }
    }
    return best;
  }

  /** Approach pose 150 m before the west / first rim (ABSOLUTE) + heading along the deck. */
  approach(s: BridgeSite, side = -1): { x: number; z: number; dx: number; dz: number } {
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    const d = side * (W + 150);
    return { x: s.ax + c * d, z: s.az - sn * d, dx: -side * c, dz: side * sn };
  }

  /** Commands: break the middle slab / blow the arch. */
  breakMiddle(b: LiveBridge): void {
    this.breakSlab(b, N >> 1, false);
  }

  private drop(b: LiveBridge): void {
    for (const sl of b.slabs) {
      if (sl.falling) {
        try {
          this.ctx.physicsBudget?.untrack(sl.falling);
          this.ctx.physics.world.removeRigidBody(sl.falling);
        } catch {
          /* gone */
        }
        sl.falling = null;
      }
      if (sl.dmg) {
        try {
          sl.dmg.unregister();
        } catch {
          /* gone */
        }
        sl.dmg = null;
      }
    }
    if (b.body) {
      try {
        this.ctx.physics.world.removeRigidBody(b.body);
      } catch {
        /* gone */
      }
      b.body = null;
    }
    b.root.removeFromParent();
    b.archMesh.geometry.dispose();
    b.slabMesh.dispose();
    this.live.delete(b.site.key);
    this.stats.live = this.live.size;
  }

  restore(): void {
    this.broken.clear();
    for (const b of [...this.live.values()]) this.drop(b);
    this.scanT = 0;
  }

  private clearAll(): void {
    for (const b of [...this.live.values()]) this.drop(b);
  }

  dispose(): void {
    this.clearAll();
    this.material.dispose();
    this.slabMaterial.dispose();
    slabGeo?.dispose();
    slabGeo = null;
  }
}
