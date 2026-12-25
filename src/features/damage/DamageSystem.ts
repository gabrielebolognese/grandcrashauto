import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { ColliderKind } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { hash32 } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { DAMAGE } from './config';
import { Destructible, type HandleHost } from './Destructible';
import { SpatialHash } from './SpatialHash';
import { DebrisPool } from './DebrisPool';
import { Rubble } from './Rubble';
import { GasTanks } from './GasTank';
import { runDamageCommand } from './agent';
import { PileFinale } from './PileFinale';
import { mostlyLand, onStructure } from '../../fx/water/standing';
import type { FeatureSystem } from '../../game/features';
import type {
  DamageHit, DamageInput, DamageKind, DamageMaterial, DestructibleHandle, DestructibleKind, DestructibleSpec, IDamage,
} from './types';
import { len2, len3 } from '../../core/math';
import { outcomeHash, takeSeeded } from '../../core/take';

/** Recursion depth of apply() (a callback applying again); deeper applies are deferred to the next frame. */
const MAX_DEPTH = 6;
const QUEUE_CAP = 512;
const RING = 24;
const MAX_CANDS = 4096;
const UP = new THREE.Vector3(0, 1, 0);
/** Z08-f: parked in the per-depth hit / event records between applies, so they don't pin the caller's input (target, skip, sourceRef). */
const IDLE_INPUT: Readonly<DamageInput> = { position: new THREE.Vector3(), radius: 0, impulse: 0, kind: 'explosion' };
/** Z08-f: drop the scratch candidate refs [0, n) after a gather (stale slots pinned unloaded handles → owners → closures). */
function clearCands(c: Destructible[], n: number): void {
  (c as (Destructible | null)[]).fill(null, 0, n);
}
const IDENT_ROT = { x: 0, y: 0, z: 0, w: 1 };
/** Player impacts against these collider kinds become impact applies (r 2.5 m). */
const IMPACT_BRIDGE = new Set<ColliderKind>(['building', 'misc', 'staticProp']);
const PUSH_KINDS = new Set<DamageKind>(['explosion', 'flood', 'shake']);
/** Collider groups the legacy emitters already push themselves (bridged events never push these twice). */
const LEGACY_PUSHED = G.PROP | G.PARKED | G.DEBRIS;

/** Mutable DamageHit (one per recursion depth, reused). */
class HitRec implements DamageHit {
  input!: Readonly<DamageInput>;
  seq = 0;
  amount = 0;
  falloff = 0;
  readonly point = new THREE.Vector3();
  readonly dir = new THREE.Vector3();
  part = -1;
}

/** A scheduled apply (secondary blasts, chains, schedule()). Position kept ABSOLUTE. */
interface Queued {
  active: boolean;
  due: number;
  ax: number;
  az: number;
  input: DamageInput;
  pos: THREE.Vector3;
  dir: THREE.Vector3;
  normal: THREE.Vector3;
  vel: THREE.Vector3;
  /** 0 = damage only, 1 = D01 blast visuals too (secondaries, chains, agent blasts) */
  fx: number;
  /** the dying destructible whose secondary blast this is */
  from: Destructible | null;
  /** FR-0033: whose secondary: 0 = none (a scheduled apply), 1 = a vehicle / trailer, 2 = anything else */
  veh: number;
}

/** G09 physics sliders (optional, read at use time). TODO(G09): import its type once src/features/god-physics lands. */
export type SliderCtx = { physicsSliders?: { values?: { explosion?: number; debris?: number; bounce?: number | null }; bounce?: number | null } };

/** X01's WeaponTarget / TargetSource, structurally (TODO(X01): import from src/features/weapons/types once it lands). */
interface WeaponTargetLike {
  key: string; kind: string; label: string; pos: THREE.Vector3; vel: THREE.Vector3; radius: number; heat: number; stealth: number;
  alive(): boolean;
}
type WeaponsLike = { registerTargetSource?(src: { id: string; collect(center: THREE.Vector3, radius: number, out: WeaponTargetLike[]): void }): void };
/** Destructible kind → X01 TargetKind ('' = not a weapon target). */
const TARGET_KIND: Record<DestructibleKind, string> = {
  building: 'building', structure: 'structure', wonder: 'structure', ship: 'ship', train: 'truck', vehicle: 'car', trailer: 'truck',
  plane: 'plane', creature: 'creature', misc: 'structure', tree: '', prop: '', glass: '', pipe: '',
};
const TARGET_LABEL: Record<DestructibleKind, string> = {
  building: 'Building', structure: 'Structure', wonder: 'Wonder', ship: 'Ship', train: 'Train', vehicle: 'Vehicle', trailer: 'Trailer',
  plane: 'Plane', creature: 'Creature', misc: 'Target', tree: 'Tree', prop: 'Prop', glass: 'Glass', pipe: 'Pipe',
};

type FxBlast = (o: { position: THREE.Vector3; velocity?: THREE.Vector3; radius?: number; damage?: boolean; source?: string }) => unknown;

/**
 * D01 destruction core. `apply()` reaches every registered destructible in range through a 64 m absolute spatial
 * hash, scales damage points by falloff × material resistance × the spec's own resistance, notifies, kills, and
 * schedules secondary blasts of dying things (chains run by themselves). It also pushes free debris bodies, bridges
 * the legacy events (car / plane explosions, plane impacts, player crashes into buildings) with a dedupe ring, and
 * owns the pooled physical debris + drivable rubble piles.
 */
export class DamageSystem implements IDamage, HandleHost, FeatureSystem {
  readonly name = 'damage';
  readonly debris: DebrisPool;
  readonly rubble: Rubble;
  /** The reference chain-reaction spawnable (damage.gastank). */
  readonly tanks: GasTanks;
  readonly stats = { hits: 0, reached: 0, destroyed: 0, registered: 0, bodies: 0, instances: 0, piles: 0 };

  private hash = new SpatialHash<Destructible>();
  private handles: Destructible[] = [];
  private colliderMap = new Map<number, Destructible>();
  private deadList: Destructible[] = [];
  private nextId = 1;
  private seq = 0;
  /** Floating-origin generation (HandleHost): each shift bumps it, handles refresh spec.center lazily. */
  shiftGen = 0;
  /** game clock (s), slow-mo aware */
  clock = 0;
  private depth = 0;
  private cands: Destructible[][] = [];
  private hitRecs: HitRec[] = [];
  private hitEvents: { input: Readonly<DamageInput>; reached: number; surface: 'ground' | 'water' | 'air' }[] = [];
  /** dedupe ring: ax, y, az, r, t */
  private ring = new Float64Array(RING * 5);
  private ringHead = 0;
  private queue: Queued[] = [];
  private queued = 0;
  private emittingLegacy = false;
  private bridging = false;
  private restoreHooks = new Set<(o?: { near?: THREE.Vector3; radius?: number }) => void>();
  private offs: (() => void)[] = [];
  private ball: RAPIER.Ball | null = null;
  private pushStamp = 1;
  private autoT = 0;
  private targetsDone = false;
  private targetT = 0;
  private targetCache = new WeakMap<Destructible, WeaponTargetLike>();
  /** FR-0033: the pile-up finale (a pile of wrecked cars ends in one fuel blast, then burns out quietly). */
  readonly finale: PileFinale;
  private chainCount = 0;
  private chainT = -10;
  private chainPos = new THREE.Vector3();
  private tmpA = new THREE.Vector3();
  private tmpB = new THREE.Vector3();
  private tmpPos = new THREE.Vector3();
  /** Legacy-bridge inputs, one per nesting level (a registrant's callback may emit a legacy event mid-apply). */
  private bridgeStack: DamageInput[] = [0, 1, 2, 3].map(() => ({ position: new THREE.Vector3(), radius: 1, impulse: 0, kind: 'explosion' as DamageKind }));
  private bridgeDirs: THREE.Vector3[] = [0, 1, 2, 3].map(() => new THREE.Vector3());
  private bridgeVels: THREE.Vector3[] = [0, 1, 2, 3].map(() => new THREE.Vector3());
  private bridgeDepth = 0;
  private get bridgeIn(): DamageInput {
    return this.bridgeStack[Math.min(this.bridgeDepth, 3)];
  }
  private destroyedPos = new THREE.Vector3();

  constructor(private ctx: GameContext) {
    for (let i = 0; i < MAX_DEPTH; i++) {
      this.cands.push([]);
      this.hitRecs.push(new HitRec());
      this.hitEvents.push({ input: this.bridgeStack[0], reached: 0, surface: 'ground' });
    }
    // Z08-f: one spare scratch list for query / raycast / targets run from callbacks at the deepest apply (never
    // shares the list an apply is still walking, now that lists are nulled after use)
    this.cands.push([]);
    for (let i = 0; i < QUEUE_CAP; i++) {
      const pos = new THREE.Vector3();
      this.queue.push({
        active: false, due: 0, ax: 0, az: 0, pos, dir: new THREE.Vector3(), normal: new THREE.Vector3(), vel: new THREE.Vector3(),
        input: { position: pos, radius: 1, impulse: 0, kind: 'explosion' }, fx: 0, from: null, veh: 0,
      });
    }
    this.ring.fill(-1e9);
    const origin = ctx.origin.offset;
    this.finale = new PileFinale({
      ctx,
      get originX() {
        return origin.x;
      },
      get originZ() {
        return origin.z;
      },
    });
    this.debris = new DebrisPool(ctx);
    this.rubble = new Rubble(ctx, this.debris);
    this.tanks = new GasTanks(ctx, this);
  }

  get originX(): number {
    return this.ctx.origin.offset.x;
  }

  get originZ(): number {
    return this.ctx.origin.offset.z;
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    this.ball = new RAPIER.Ball(1);
    this.debris.init();
    this.rubble.init();
    this.tanks.init();
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('explosion', (e) => this.bridgeExplosion(e.position, e.radius, e.force)),
      ev.on('planeExplosion', (e) => {
        if (!e.replay) this.bridgePlaneExplosion(e.position, e.radius, e.kind);
      }),
      ev.on('planeImpact', (e) => {
        if (!e.replay && e.outcome !== 'landing') this.bridgePlaneImpact(e.position, e.velocity, e.normalSpeed, e.energy);
      }),
      ev.on('impact', (e) => {
        if (e.other && IMPACT_BRIDGE.has(e.other.kind)) this.bridgeCarImpact(e.position, e.normal, e.speed, e.strength);
      }),
      ev.on('carReset', () => {
        if (DAMAGE.restoreOnReset) this.restoreAll();
      }),
      ev.on('originShift', () => this.onOriginShift()),
    );
    this.tryTargets();
  }

  /** X01: register 'damage.structures' as a weapon target source once ctx.weapons exists. */
  private tryTargets(): void {
    if (this.targetsDone) return;
    const w = (this.ctx as { weapons?: WeaponsLike }).weapons;
    if (!w?.registerTargetSource) return;
    this.targetsDone = true;
    w.registerTargetSource({ id: 'damage.structures', collect: (c, r, out) => this.collectTargets(c, r, out) });
  }

  private collectTargets(center: THREE.Vector3, radius: number, out: WeaponTargetLike[]): void {
    const c = this.cands[Math.min(this.depth, MAX_DEPTH)];
    const ox = this.originX, oz = this.originZ;
    const ax = center.x + ox, az = center.z + oz;
    const stamp = this.hash.nextStamp();
    const m = this.hash.gatherBox(ax - radius, az - radius, ax + radius, az + radius, c, 0, stamp, MAX_CANDS);
    for (let i = 0; i < m && out.length < 256; i++) {
      const h = c[i];
      if (h._dead || !h.registered || h.spec.noTarget) continue;
      const kind = TARGET_KIND[h.spec.kind];
      if (!kind) continue;
      if (h.closest(center.x, center.y, center.z, this.tmpA) > radius) continue;
      let t = this.targetCache.get(h);
      if (!t) {
        const hh = h;
        t = {
          key: `damage:${h.id}`, kind, label: TARGET_LABEL[h.spec.kind], pos: new THREE.Vector3(), vel: new THREE.Vector3(),
          radius: h.vr, heat: 0.2, stealth: 0, alive: () => hh.registered && !hh._dead,
        };
        this.targetCache.set(h, t);
      }
      t.pos.set(h.ax - ox, h.ay, h.az - oz);
      t.radius = h.vr;
      const b = h.spec.pushBody;
      if (b && b.isValid()) {
        const v = b.linvel();
        t.vel.set(v.x, v.y, v.z);
      } else t.vel.set(0, 0, 0);
      out.push(t);
    }
    clearCands(c, m);
  }

  warmup(): void {
    this.debris.warmup();
    this.rubble.warmup();
  }

  fixedUpdate(dt: number): void {
    this.debris.fixedUpdate(dt);
  }

  postStep(): void {
    this.debris.postStep();
  }

  update(dt: number, alpha: number): void {
    this.clock += dt;
    if (this.queued > 0) this.runQueue();
    this.finale.update(dt);
    this.debris.update(dt, alpha);
    this.rubble.update(dt);
    this.tanks.update(dt);
    this.stats.bodies = this.debris.bodies;
    this.stats.instances = this.debris.instances;
    this.stats.piles = this.rubble.piles;
    this.autoT += dt;
    if (this.autoT > 1) {
      this.autoT = 0;
      this.autoRestore();
    }
    if (!this.targetsDone && (this.targetT += dt) > 2) {
      this.targetT = 0;
      this.tryTargets();
    }
    // a chain reaction just ended: call it out
    if (this.chainCount > 0 && this.clock - this.chainT > 1.4) {
      if (this.chainCount >= 3) {
        this.ctx.events.emit('toast', { text: `🔥 CHAIN REACTION ×${this.chainCount}`, ms: 2200 });
        this.ctx.events.emit('vibrate', { pattern: [40, 30, 80] });
      }
      this.chainCount = 0;
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.finale.dispose();
    this.tanks.dispose();
    this.debris.dispose();
    this.rubble.dispose();
    this.hash.clear();
    this.handles.length = 0;
    this.colliderMap.clear();
    this.deadList.length = 0;
  }

  // ─────────────────────────────── registry ───────────────────────────────
  register(spec: DestructibleSpec): DestructibleHandle {
    const h = new Destructible(this, this.nextId++, spec);
    this.hash.insert(h);
    h.listIdx = this.handles.length;
    this.handles.push(h);
    this.stats.registered++;
    if ((spec.kind === 'vehicle' || spec.kind === 'trailer') && spec.pushBody) this.finale.add(h);
    return h;
  }

  rehash(h: Destructible): void {
    if (h.registered) this.hash.update(h);
  }

  bindCollider(h: Destructible, collider: number): void {
    if (!h.registered) return;
    this.colliderMap.set(collider, h);
    if (!h.colliders.includes(collider)) h.colliders.push(collider);
  }

  byCollider(handle: number): DestructibleHandle | null {
    const h = this.colliderMap.get(handle);
    if (!h) return null;
    h.syncCenter();
    return h;
  }

  unregisterHandle(h: Destructible): void {
    if (!h.registered) return;
    h.registered = false;
    if (h.spec.kind === 'vehicle' || h.spec.kind === 'trailer') this.finale.remove(h);
    this.hash.remove(h);
    for (const c of h.colliders) if (this.colliderMap.get(c) === h) this.colliderMap.delete(c);
    this.unlistDead(h);
    // O(1) swap-remove (chunks streaming out unregister in bursts; indexOf over every handle was O(N) each)
    const i = h.listIdx;
    if (i >= 0 && this.handles[i] === h) {
      const last = this.handles.pop()!;
      if (last !== h) {
        this.handles[i] = last;
        last.listIdx = i;
      }
    }
    h.listIdx = -1;
    for (const q of this.queue) if (q.active && q.from === h) q.from = null;
    this.stats.registered--;
  }

  query(center: THREE.Vector3, radius: number, out: DestructibleHandle[], kinds?: readonly DestructibleKind[]): number {
    const c = this.cands[Math.min(this.depth, MAX_DEPTH)];
    const ox = this.originX, oz = this.originZ;
    const ax = center.x + ox, az = center.z + oz;
    const stamp = this.hash.nextStamp();
    const m = this.hash.gatherBox(ax - radius, az - radius, ax + radius, az + radius, c, 0, stamp, MAX_CANDS);
    let n = 0;
    for (let i = 0; i < m; i++) {
      const h = c[i];
      if (kinds && !kinds.includes(h.spec.kind)) continue;
      if (h.closest(center.x, center.y, center.z, this.tmpA) > radius) continue;
      h.syncCenter(); // callers read h.spec.center (LOCAL)
      out[n++] = h;
    }
    clearCands(c, m);
    out.length = n;
    return n;
  }

  private rayOut = { handle: null as unknown as DestructibleHandle, part: -1, dist: 0 };

  /** Nearest destructible along a ray (LOCAL origin, any dir). The returned object is REUSED. */
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, max: number): { handle: DestructibleHandle; part: number; dist: number } | null {
    const len = dir.length();
    if (!(len > 1e-9) || !(max > 0)) return null;
    const dx = dir.x / len, dy = dir.y / len, dz = dir.z / len;
    const c = this.cands[Math.min(this.depth, MAX_DEPTH)];
    const stamp = this.hash.nextStamp();
    const h2 = len2(dx, dz);
    const m = this.hash.gatherRay(origin.x + this.originX, origin.z + this.originZ, h2 > 1e-9 ? dx / h2 : 1, h2 > 1e-9 ? dz / h2 : 0, max * Math.max(h2, 1e-3), c, 0, stamp, MAX_CANDS);
    let best: Destructible | null = null, bestT = max, bestPart = -1;
    for (let i = 0; i < m; i++) {
      const h = c[i];
      if (h._dead) continue;
      const t = h.rayHit(origin.x, origin.y, origin.z, dx, dy, dz, bestT);
      if (t < 0 || t > bestT) continue;
      let part = -1;
      if (h.spec.parts && h.spec.parts.length) {
        let pt = Infinity;
        for (let p = 0; p < h.spec.parts.length; p++) {
          const tp = h.rayHit(origin.x, origin.y, origin.z, dx, dy, dz, bestT, p);
          if (tp >= 0 && tp < pt) {
            pt = tp;
            part = p;
          }
        }
        if (part < 0) continue; // inside the hull bounds but between sections
        bestT = pt;
      } else bestT = t;
      best = h;
      bestPart = part;
    }
    clearCands(c, m);
    if (!best) return null;
    best.syncCenter();
    this.rayOut.handle = best;
    this.rayOut.part = bestPart;
    this.rayOut.dist = bestT;
    return this.rayOut;
  }

  onRestore(fn: (o?: { near?: THREE.Vector3; radius?: number }) => void): () => void {
    this.restoreHooks.add(fn);
    return () => this.restoreHooks.delete(fn);
  }

  // ─────────────────────────────── apply ───────────────────────────────
  apply(input: DamageInput): number {
    const p = input?.position;
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z) || !(input.radius >= 0)) return 0;
    // T2 hook (T2-N08): an explosion centred inside a stasis dome is held as a fireball until the dome pops
    if (input.kind === 'explosion' && !input.noDedupe && this.ctx.features.stasis?.swallow(p, input.radius, input.impulse, 0, input.source ?? 'damage')) return 0;
    // T8 hook (T8-N10): a ki dome splits a hit at its shell: what is on the other side of it from the centre takes nothing
    const bw = this.ctx.features.heroBulwark;
    if (bw?.up) input = bw.clip(input);
    if (this.depth >= MAX_DEPTH) {
      this.schedule(input, 0);
      return 0;
    }
    const depth = this.depth++;
    try {
      return this.applyAt(input, depth);
    } finally {
      this.depth--;
    }
  }

  private applyAt(input: DamageInput, depth: number): number {
    const cfg = DAMAGE;
    const S = this.stats;
    const seq = ++this.seq;
    S.hits++;
    const p = input.position;
    const kind = input.kind;
    // G09 "Explosion power" slider: impulse × p, radius × p^⅓ (explosions); CONFIG powerScale scales every kind
    const exSlider = kind === 'explosion' ? (this.ctx as SliderCtx).physicsSliders?.values?.explosion : undefined;
    const exP = typeof exSlider === 'number' && Number.isFinite(exSlider) ? Math.max(0, exSlider) : 1;
    const r = Math.max(0, input.radius) * (exP !== 1 ? Math.cbrt(exP) : 1);
    if (r >= 2) onStructure(this.ctx, p); // T7 hook (FR-0026): asked before the damage takes the roof away
    const ox = this.originX, oz = this.originZ;
    // dedupe ring (legacy events within 0.35 s and max(3 m, 0.3 r) of this apply are skipped); steady ticks stay out
    if (!input.noDedupe) {
      const ri = this.ringHead * 5;
      this.ring[ri] = p.x + ox;
      this.ring[ri + 1] = p.y;
      this.ring[ri + 2] = p.z + oz;
      this.ring[ri + 3] = r;
      this.ring[ri + 4] = this.clock;
      this.ringHead = (this.ringHead + 1) % RING;
    }

    const power = (Number.isFinite(cfg.powerScale) ? Math.max(0, cfg.powerScale) : 1) * exP;
    const kScale = (cfg.kindScale as Record<string, number>)[kind] ?? 1;
    const base = (input.damage ?? Math.max(0, input.impulse) * kScale) * power;
    const mode = input.falloff ?? 'linear';
    const inner = Math.max(0, input.innerRadius ?? 0);
    const pushOn = input.push !== false && PUSH_KINDS.has(kind) && input.impulse > 0;
    const pushImp = Math.max(0, input.impulse) * power;
    const bridged = this.bridging;
    const pstamp = ++this.pushStamp;

    // ── gather candidates ──
    const cands = this.cands[depth];
    let n = 0;
    let direct: Destructible | null = null;
    const beam = input.length !== undefined && input.length > 0 && input.dir !== undefined;
    let sx = p.x, sy = p.y, sz = p.z, ex = p.x, ey = p.y, ez = p.z; // capsule segment (beams)
    if (beam) {
      const d = input.dir!;
      const dl = d.length() || 1;
      ex = p.x + (d.x / dl) * input.length!;
      ey = p.y + (d.y / dl) * input.length!;
      ez = p.z + (d.z / dl) * input.length!;
    }
    if (input.target) {
      const t = input.target as Destructible;
      if (t.registered) cands[n++] = t;
      direct = t;
    } else {
      const stamp = this.hash.nextStamp();
      if (input.collider !== undefined) {
        const h = this.colliderMap.get(input.collider);
        if (h) {
          h.stamp = stamp;
          cands[n++] = h;
          direct = h;
        }
      }
      const x0 = Math.min(sx, ex) + ox - r, x1 = Math.max(sx, ex) + ox + r;
      const z0 = Math.min(sz, ez) + oz - r, z1 = Math.max(sz, ez) + oz + r;
      n = this.hash.gatherBox(x0, z0, x1, z1, cands, n, stamp, MAX_CANDS);
      if (n > 1 && takeSeeded()) sortByPlace(cands, n);
    }

    // ── per target ──
    const hit = this.hitRecs[depth];
    hit.input = input;
    hit.seq = seq;
    let reached = 0;
    const q = this.tmpA;
    for (let i = 0; i < n; i++) {
      const h = cands[i];
      if (!h.registered) continue;
      if (input.skip !== undefined && input.skip(h)) continue;
      const spec = h.spec;
      // distance from the centre (or the beam segment) to the closest point of the bounds
      let qx = p.x, qy = p.y, qz = p.z;
      if (beam) {
        const cx = h.ax - ox, cy = h.ay, cz = h.az - oz;
        const vx = ex - sx, vy = ey - sy, vz = ez - sz;
        const vv = vx * vx + vy * vy + vz * vz;
        const t = vv > 1e-9 ? Math.max(0, Math.min(1, ((cx - sx) * vx + (cy - sy) * vy + (cz - sz) * vz) / vv)) : 0;
        qx = sx + vx * t;
        qy = sy + vy * t;
        qz = sz + vz * t;
      }
      const isDirect = h === direct;
      let d = h.closest(qx, qy, qz, hit.point);
      if (isDirect) d = 0;
      else {
        if (d > r) continue;
        if (inner > 0 && h.farthest(qx, qy, qz) < inner) continue; // annulus: entirely inside the ring
      }
      let f = 1;
      if (!isDirect && r > 0) {
        const de = Math.max(d, inner) / r;
        f = mode === 'none' ? 1 : mode === 'smooth' ? (1 - de * de) * (1 - de * de) : 1 - de;
        if (f < 0) f = 0;
      }
      // push registered bodies (fleet cars, trailers, train cars): once per apply
      if (pushOn && spec.pushBody && f > 0) {
        const body = spec.pushBody;
        if (h.pushStamp !== pstamp && body.isValid() && body.isDynamic()) {
          h.pushStamp = pstamp;
          const g = body.numColliders() > 0 ? body.collider(0).collisionGroups() >>> 16 : 0;
          if (!bridged || (g & LEGACY_PUSHED) === 0) this.pushBodyAt(body, p, pushImp * f);
        }
      }
      if (h._dead) continue;
      if (input.sourceRef !== undefined && spec.owner !== undefined && spec.owner === input.sourceRef) continue;
      let amount = base * f * this.resistOf(spec.material, kind) * (spec.resist?.[kind] ?? 1);
      if (kind === 'shake' && (spec.kind === 'building' || spec.kind === 'structure' || spec.kind === 'wonder')) {
        const height = spec.height ?? h.hy * 2;
        amount *= 1 + Math.max(0, height) / Math.max(1, cfg.shakeHeightRef);
      }
      if (!(amount >= (spec.minAmount ?? cfg.minAmount))) continue;
      reached++;
      hit.amount = amount;
      hit.falloff = f;
      // direction: beam/dir given → that; else from the centre to the hit point
      if (input.dir && (beam || isDirect)) hit.dir.copy(input.dir).normalize();
      else {
        hit.dir.set(hit.point.x - p.x, hit.point.y - p.y, hit.point.z - p.z);
        const l = hit.dir.length();
        if (l > 1e-4) hit.dir.multiplyScalar(1 / l);
        else if (input.dir) hit.dir.copy(input.dir).normalize();
        else hit.dir.copy(UP);
      }
      if (isDirect && input.normal) {
        // a direct (hitscan) hit lands where the shot hit, not on the closest bound
        hit.point.copy(p);
      }
      // parts (hull sections, floors, train cars)
      hit.part = -1;
      const partHp = h.partHp;
      let destroyedParts = 0;
      if (partHp && spec.parts) {
        if (input.part !== undefined && isDirect && input.part >= 0 && input.part < partHp.length) {
          hit.part = input.part;
          const pm = spec.parts[input.part].material ?? spec.material;
          const pa = base * this.resistOf(pm, kind) * (spec.resist?.[kind] ?? 1);
          if (partHp[input.part] > 0) {
            partHp[input.part] -= pa;
            if (partHp[input.part] <= 0) destroyedParts |= 1;
          }
        } else {
          let bestF = -1;
          for (let k = 0; k < spec.parts.length; k++) {
            if (partHp[k] <= 0) continue;
            const dp = h.closest(qx, qy, qz, q, k);
            if (dp > r && !isDirect) continue;
            let fp = 1;
            if (r > 0) {
              const de = Math.max(dp, inner) / r;
              fp = mode === 'none' ? 1 : mode === 'smooth' ? (1 - de * de) * (1 - de * de) : 1 - de;
              if (fp <= 0) {
                if (!isDirect) continue;
                fp = 0.05;
              }
            }
            const pm = spec.parts[k].material ?? spec.material;
            const pa = base * fp * this.resistOf(pm, kind) * (spec.resist?.[kind] ?? 1);
            if (fp > bestF) {
              bestF = fp;
              hit.part = k;
            }
            partHp[k] -= pa;
            if (partHp[k] <= 0 && k < 31) destroyedParts |= 1 << k;
            else if (partHp[k] <= 0) destroyedParts |= 1 << 31;
          }
        }
      }
      if (Number.isFinite(h.hp)) h.hp -= amount;
      h.syncCenter(); // callbacks may read h.spec.center
      try {
        spec.onHit(h, hit);
      } catch (err) {
        reportError(`[damage] onHit (${spec.kind}) threw`, err);
      }
      if (destroyedParts && spec.onPartDestroyed && partHp) {
        if (input.part !== undefined && isDirect && hit.part >= 0 && (destroyedParts & 1)) this.partDestroyed(h, hit.part, hit);
        else
          for (let k = 0; k < partHp.length; k++) {
            if (partHp[k] > 0) continue;
            const bit = k < 31 ? 1 << k : 1 << 31;
            if (destroyedParts & bit) this.partDestroyed(h, k, hit);
          }
      }
      if (h.hp <= 0 && !h._dead) this.killHandle(h, hit);
    }
    clearCands(cands, n);
    S.reached += reached;

    // ── push free debris (props, parked cars, NPCs react to the legacy event in their own modules) ──
    if (pushOn && !bridged && r > 0) this.sweepDebris(p, r, pushImp, mode);

    // ── events ──
    const he = this.hitEvents[depth];
    he.input = input;
    he.reached = reached;
    he.surface = this.surfaceOf(p, r);
    this.ctx.events.emit('damage.hit', he);
    if (input.legacyEvent) this.emitLegacy(p, r, input.impulse);
    hit.input = IDLE_INPUT;
    he.input = IDLE_INPUT;
    return reached;
  }

  private partDestroyed(h: Destructible, part: number, hit: DamageHit): void {
    h.syncCenter();
    try {
      h.spec.onPartDestroyed?.(h, part, hit);
    } catch (err) {
      reportError(`[damage] onPartDestroyed (${h.spec.kind}) threw`, err);
    }
  }

  private resistOf(material: DamageMaterial, kind: DamageKind): number {
    const m = DAMAGE.resist[material];
    const v = m ? m[kind] : undefined;
    return v === undefined ? 1 : v;
  }

  private pushBodyAt(body: RAPIER.RigidBody, from: THREE.Vector3, dv: number): void {
    const cfg = DAMAGE;
    if (!(dv > 0.01)) return;
    dv = Math.min(cfg.pushCap, dv);
    const t = body.translation();
    let dx = t.x - from.x, dy = t.y - from.y, dz = t.z - from.z;
    const d = len3(dx, dy, dz);
    if (d > 1e-3) {
      dx /= d;
      dy /= d;
      dz /= d;
    } else {
      dx = 0;
      dy = 1;
      dz = 0;
    }
    dy = Math.max(0, dy) + cfg.pushUpBias;
    const l = len3(dx, dy, dz) || 1;
    const m = body.mass();
    const k = (dv * m) / l;
    body.applyImpulse({ x: dx * k, y: dy * k, z: dz * k }, true);
    const s = dv * m * 0.08;
    body.applyTorqueImpulse({ x: (Math.random() - 0.5) * s, y: (Math.random() - 0.5) * s, z: (Math.random() - 0.5) * s }, true);
  }

  private sweepDebris(p: THREE.Vector3, r: number, imp: number, mode: 'linear' | 'smooth' | 'none'): void {
    const world = this.ctx.physics.world;
    const ball = this.ball;
    if (!world || !ball) return;
    ball.radius = r;
    const seen = this.pushedBodies;
    seen.clear();
    try {
      world.intersectionsWithShape(p, IDENT_ROT, ball, (collider) => {
        const body = collider.parent();
        if (!body || !body.isDynamic() || !body.isEnabled() || seen.has(body.handle)) return true;
        seen.add(body.handle);
        const t = body.translation();
        const de = Math.min(1, len3(t.x - p.x, t.y - p.y, t.z - p.z) / r);
        const f = mode === 'none' ? 1 : mode === 'smooth' ? (1 - de * de) * (1 - de * de) : 1 - de;
        if (f > 0) this.pushBodyAt(body, p, imp * f);
        return true;
      }, undefined, groups(G.ALL, G.DEBRIS));
    } catch (err) {
      reportError('[damage] debris push failed', err);
    }
  }

  private pushedBodies = new Set<number>();

  private surfaceOf(p: THREE.Vector3, r: number): 'ground' | 'water' | 'air' {
    try {
      const tol = Math.max(3, r * 0.5);
      const g = this.ctx.world.groundHeightAt(p.x, p.z);
      const w = this.ctx.terrain?.waterAt?.(p.x, p.z);
      const wet = (w !== null && w !== undefined && w > g && p.y < w + tol) || (this.ctx.world.isDeepWater(p.x, p.z) && p.y < tol);
      if (wet) {
        // T7 hook (FR-0026): a roof over a pond is no water; a nuke in a pond hits the land around it
        if (r >= 250) return mostlyLand(this.ctx, p.x, p.z, 80) ? 'ground' : 'water';
        return onStructure(this.ctx, p) ? 'air' : 'water';
      }
      return p.y - g < tol ? 'ground' : 'air';
    } catch {
      return 'ground';
    }
  }

  private emitLegacy(p: THREE.Vector3, r: number, impulse: number): void {
    if (this.emittingLegacy) return;
    this.emittingLegacy = true;
    try {
      const force = Math.min(4, Math.max(0.2, impulse / Math.max(1, DAMAGE.bridge.carImpulsePerForce)));
      this.ctx.events.emit('explosion', { position: p, radius: r, force });
    } finally {
      this.emittingLegacy = false;
    }
  }

  // ─────────────────────────────── death / restore ───────────────────────────────
  killHandle(h: Destructible, hit: DamageHit | null, silent = false): void {
    if (h._dead || !h.registered) return;
    h._dead = true;
    if (h.hp > 0 || !Number.isFinite(h.hp)) h.hp = 0;
    h.diedAt = this.clock;
    h.seenAt = this.clock;
    h.deadIdx = this.deadList.length;
    this.deadList.push(h);
    // silent (a wreck spawned already burnt): dead for hits / targets, restorable, but no death, event or blast
    if (silent) {
      h.spent = true; // FR-0033: a burnt-out wreck holds no fuel (no part of a pile-up finale)
      return;
    }
    this.stats.destroyed++;
    const spec = h.spec;
    h.syncCenter();
    try {
      spec.onDestroyed?.(h, hit);
    } catch (err) {
      reportError(`[damage] onDestroyed (${spec.kind}) threw`, err);
    }
    h.localCenter(this.destroyedPos);
    this.ctx.events.emit('damage.destroyed', { kind: spec.kind, material: spec.material, position: this.destroyedPos, size: h.vr, source: hit?.input.source ?? 'kill' });
    // chain bookkeeping: deaths caused by secondary blasts (counted with the first death that started it)
    if (spec.explodes) {
      if (hit?.input.source === 'damage.secondary' && this.clock - this.chainT < 1.4) this.chainCount++;
      else if (this.chainCount === 0 || this.clock - this.chainT >= 1.4) {
        this.chainCount = 1;
        this.chainPos.copy(this.destroyedPos);
      } else this.chainCount++;
      this.chainT = this.clock;
    }
    // FR-0033: in a pile-up that went up in its finale the cars die without a blast of their own
    if (spec.explodes && spec.explodes.radius > 0 && !(spec.explodes.radius <= DAMAGE.finale.hushMax && this.finale.hushing && this.finale.hushed(h.ax, h.az, spec.kind === 'vehicle' || spec.kind === 'trailer'))) {
      const [a, b] = spec.explodes.delay ?? DAMAGE.explodeDelay;
      const frac = (takeSeeded() ? outcomeHash('explode', Math.round(h.ax), Math.round(h.ay), Math.round(h.az)) : hash32(h.id, this.seq, 0x5eed)) / 4294967296;
      const delay = Math.max(0, a + (b - a) * frac);
      h.localCenter(this.tmpPos);
      const q = this.enqueue(this.tmpPos, delay);
      if (q) {
        const inp = q.input;
        inp.radius = spec.explodes.radius;
        inp.impulse = spec.explodes.impulse;
        inp.kind = 'explosion';
        inp.source = 'damage.secondary';
        inp.sourceRef = h;
        inp.legacyEvent = true;
        q.fx = 1;
        q.from = h;
        q.veh = spec.kind === 'vehicle' || spec.kind === 'trailer' ? 1 : 2;
      }
    }
  }

  restoreHandle(h: Destructible): void {
    if (!h.registered) return;
    const wasDamaged = h._dead || h.hp !== h.spec.hp;
    h._dead = false;
    h.spent = false;
    h.hp = h.spec.hp;
    if (h.partHp && h.spec.parts) for (let i = 0; i < h.partHp.length; i++) h.partHp[i] = h.spec.parts[i].hp;
    this.unlistDead(h);
    h.diedAt = -1;
    if (!wasDamaged && !h.partHp) return;
    h.syncCenter();
    try {
      h.spec.onRestore?.(h);
    } catch (err) {
      reportError(`[damage] onRestore (${h.spec.kind}) threw`, err);
    }
  }

  private unlistDead(h: Destructible): void {
    const i = h.deadIdx;
    if (i < 0) return;
    const last = this.deadList.pop()!;
    if (last !== h) {
      this.deadList[i] = last;
      last.deadIdx = i;
    }
    h.deadIdx = -1;
  }

  restoreAll(o?: { near?: THREE.Vector3; radius?: number }): void {
    const near = o?.near;
    const r2 = (o?.radius ?? Infinity) ** 2;
    let count = 0;
    const ox = this.originX, oz = this.originZ;
    // every damaged handle (dead or hurt), in place: iterate a snapshot since restore hooks may unregister
    for (let i = this.handles.length - 1; i >= 0; i--) {
      const h = this.handles[i];
      if (!h) continue;
      const damaged = h._dead || h.hp < h.spec.hp || (h.partHp !== null && h.spec.parts !== undefined && h.partHp.some((v, k) => v < h.spec.parts![k].hp));
      if (!damaged) continue;
      if (near) {
        const dx = h.ax - ox - near.x, dz = h.az - oz - near.z;
        if (dx * dx + dz * dz > r2) continue;
      }
      this.restoreHandle(h);
      count++;
    }
    if (!near) {
      for (const q of this.queue) q.active = false;
      this.queued = 0;
      this.finale.forget();
      this.debris.clear();
      this.rubble.clear();
    } else {
      this.rubble.removeNear(near, o?.radius ?? 0);
    }
    for (const fn of this.restoreHooks) {
      try {
        fn(o);
      } catch (err) {
        reportError('[damage] restore hook threw', err);
      }
    }
    this.stats.bodies = this.debris.bodies;
    this.stats.instances = this.debris.instances;
    this.stats.piles = this.rubble.piles;
    this.ctx.events.emit('damage.restored', { count, near: near ?? null, radius: o?.radius }); // T1 hook (HEALTH-245): partial restores say so
  }

  /** Silent auto-restore: dead handles far from the focus and unseen for a while (keeps memory flat). */
  private autoRestore(): void {
    if (this.deadList.length === 0) return;
    const cam = this.ctx.engine.camera.position;
    const ox = this.originX, oz = this.originZ;
    const far2 = DAMAGE.autoRestoreDist ** 2;
    for (let i = this.deadList.length - 1; i >= 0; i--) {
      const h = this.deadList[i];
      if (!h) continue;
      const dx = h.ax - ox - cam.x, dz = h.az - oz - cam.z;
      if (dx * dx + dz * dz < far2) {
        h.seenAt = this.clock;
        continue;
      }
      if (this.clock - h.seenAt > DAMAGE.autoRestoreUnseen) this.restoreHandle(h);
    }
  }

  private onOriginShift(): void {
    // hash + queue + ring are ABSOLUTE: only the LOCAL spec.center copies go stale. O(near), not O(handles) (Z02-b):
    // bump the generation (every handle refreshes lazily when D01 hands it out), refresh the ones near the focus now
    // for owners that read their own handle's spec.center. The boot warm-up (zero delta) runs the same path.
    this.shiftGen = (this.shiftGen + 1) | 0;
    const R = DAMAGE.shiftSyncRadius;
    if (R > 0) {
      // the focus sits within half a shift step of the new local origin: absolute = the new offset
      const ax = this.originX, az = this.originZ;
      const c = this.cands[Math.min(this.depth, MAX_DEPTH)];
      const m = this.hash.gatherBox(ax - R, az - R, ax + R, az + R, c, 0, this.hash.nextStamp(), MAX_CANDS);
      for (let i = 0; i < m; i++) c[i].syncCenter();
      clearCands(c, m);
    }
    this.debris.onOriginShift();
    this.rubble.onOriginShift();
  }

  // ─────────────────────────────── schedule / chain ───────────────────────────────
  private enqueue(pos: THREE.Vector3, delay: number): Queued | null {
    let q: Queued | null = null;
    for (let i = 0; i < QUEUE_CAP; i++) {
      if (!this.queue[i].active) {
        q = this.queue[i];
        break;
      }
    }
    if (!q) return null;
    q.active = true;
    q.due = this.clock + Math.max(0, delay);
    q.ax = pos.x + this.originX;
    q.az = pos.z + this.originZ;
    q.pos.copy(pos);
    q.fx = 0;
    q.from = null;
    q.veh = 0;
    const inp = q.input;
    inp.position = q.pos;
    inp.source = undefined;
    inp.sourceRef = undefined;
    inp.damage = undefined;
    inp.innerRadius = undefined;
    inp.dir = undefined;
    inp.normal = undefined;
    inp.length = undefined;
    inp.collider = undefined;
    inp.target = undefined;
    inp.part = undefined;
    inp.velocity = undefined;
    inp.falloff = undefined;
    inp.push = undefined;
    inp.legacyEvent = undefined;
    inp.skip = undefined;
    inp.noDedupe = undefined;
    this.queued++;
    return q;
  }

  private copyInto(q: Queued, src: Omit<DamageInput, 'position'>): void {
    const inp = q.input;
    inp.radius = src.radius;
    inp.impulse = src.impulse;
    inp.kind = src.kind;
    inp.source = src.source;
    inp.sourceRef = src.sourceRef;
    inp.damage = src.damage;
    inp.innerRadius = src.innerRadius;
    inp.dir = src.dir ? q.dir.copy(src.dir) : undefined;
    inp.normal = src.normal ? q.normal.copy(src.normal) : undefined;
    inp.velocity = src.velocity ? q.vel.copy(src.velocity) : undefined;
    inp.length = src.length;
    inp.collider = src.collider;
    inp.target = src.target;
    inp.part = src.part;
    inp.falloff = src.falloff;
    inp.push = src.push;
    inp.legacyEvent = src.legacyEvent;
    inp.skip = src.skip;
    inp.noDedupe = src.noDedupe;
  }

  schedule(input: DamageInput, delayS: number): void {
    if (!input?.position) return;
    const q = this.enqueue(input.position, delayS);
    if (q) this.copyInto(q, input);
  }

  /** Internal: schedule with D01 blast visuals (agent blasts, chains). */
  scheduleBlast(input: DamageInput, delayS: number): boolean {
    const q = this.enqueue(input.position, delayS);
    if (!q) return false;
    this.copyInto(q, input);
    q.fx = 1;
    return true;
  }

  chain(o: { points: THREE.Vector3[]; speed: number; spacing: number; input: Omit<DamageInput, 'position'> }): number {
    const pts = o.points;
    if (!pts || pts.length === 0) return 0;
    const spacing = Math.max(0.5, o.spacing || 10);
    const speed = Math.max(0.1, o.speed || 50);
    let count = 0;
    const pos = this.tmpB;
    const emit = (x: number, y: number, z: number, dist: number): boolean => {
      pos.set(x, y, z);
      const q = this.enqueue(pos, dist / speed);
      if (!q) return false;
      this.copyInto(q, o.input);
      q.fx = 1;
      count++;
      return count < 256;
    };
    if (pts.length === 1) {
      emit(pts[0].x, pts[0].y, pts[0].z, 0);
      return count;
    }
    let walked = 0; // distance along the polyline
    let next = 0; // distance of the next blast
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      const seg = a.distanceTo(b);
      if (seg < 1e-6) continue;
      while (next <= walked + seg + 1e-6) {
        const t = (next - walked) / seg;
        if (!emit(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t, next)) return count;
        next += spacing;
      }
      walked += seg;
    }
    return count;
  }

  private runQueue(): void {
    const now = this.clock;
    const ox = this.originX, oz = this.originZ;
    for (let i = 0; i < QUEUE_CAP; i++) {
      const q = this.queue[i];
      if (!q.active || q.due > now) continue;
      // keep the slot taken while it runs: a nested enqueue (a secondary blast) must not overwrite this input
      q.due = Infinity;
      q.pos.set(q.ax - ox, q.pos.y, q.az - oz);
      try {
        // FR-0033: a secondary that was on its way when the pile-up finale began is part of the finale
        if (q.veh && q.input.radius <= DAMAGE.finale.hushMax && this.finale.hushing && this.finale.hushed(q.ax, q.az, q.veh === 1)) {
          /* swallowed */
        } else if (q.fx) this.blastNow(q.input, q.from);
        else this.apply(q.input);
      } catch (err) {
        reportError('[damage] scheduled apply threw', err);
      } finally {
        q.active = false;
        q.from = null;
        q.input.target = undefined;
        q.input.sourceRef = undefined;
        this.queued--;
      }
      if (this.queued <= 0) break;
    }
    if (this.queued < 0) this.queued = 0;
  }

  /**
   * A D01-owned blast (secondaries, chains, agent): damage first (so the legacy event F01 may emit is deduped), then
   * the visuals: F01's fx.blast (damage:false) when present, else fx.explosionEx + a few physical chunks.
   */
  blastNow(input: DamageInput, from: Destructible | null = null): number {
    // T2 hook (T2-N08): a secondary inside a stasis dome hangs as a held fireball (no visuals, no damage yet)
    if (this.ctx.features.stasis?.swallow(input.position, input.radius, input.impulse, 0, input.source ?? 'damage')) return 0;
    const fx = this.ctx.fx as unknown as { blast?: FxBlast };
    const hasBlast = typeof fx.blast === 'function';
    const legacy = input.legacyEvent;
    if (hasBlast) input.legacyEvent = false; // F01 emits the legacy event itself for its blasts
    else input.legacyEvent = legacy ?? true;
    // visuals FIRST for the fallback path: Fx dedupes the legacy event's generic fireball against explosionEx
    if (!hasBlast) this.fallbackBlastFx(input.position, input.radius, from);
    const reached = this.apply(input);
    input.legacyEvent = legacy;
    if (hasBlast) {
      try {
        fx.blast!({ position: input.position, velocity: input.velocity, radius: input.radius, damage: false, source: input.source ?? 'damage' });
      } catch (err) {
        reportError('[damage] fx.blast threw', err);
      }
    }
    return reached;
  }

  private fallbackBlastFx(p: THREE.Vector3, r: number, from: Destructible | null): void {
    const cfg = DAMAGE;
    const fx = this.ctx.fx;
    const fr = Math.min(cfg.fireballMax, Math.max(cfg.fireballMin, r * cfg.fireballK));
    try {
      if (fx.explosionEx) fx.explosionEx({ position: p, radius: fr, kind: 'secondary', light: true });
      else fx.explosion(p, fr / 6);
    } catch (err) {
      reportError('[damage] explosion fx failed', err);
    }
    // a few hot physical chunks + dirt for big blasts on the ground (F01 does its own when present)
    if (r >= 8) {
      const surface = this.surfaceOf(p, r);
      if (surface === 'ground') {
        const n = Math.min(10, Math.round(2 + r / 6));
        this.debris.burst(p, { count: n, size: Math.min(1.1, 0.35 + r / 60), look: 'dirt', speed: Math.min(26, 8 + r * 0.5), hot: 0.6 });
      }
    }
    void from;
  }

  // ─────────────────────────────── legacy bridge ───────────────────────────────
  private recentApply(p: THREE.Vector3): boolean {
    const cfg = DAMAGE;
    const ax = p.x + this.originX, az = p.z + this.originZ;
    for (let i = 0; i < RING; i++) {
      const o = i * 5;
      if (this.clock - this.ring[o + 4] > cfg.dedupeWindow) continue;
      const lim = Math.max(cfg.dedupeDist, cfg.dedupeRadiusK * this.ring[o + 3]);
      const dx = ax - this.ring[o], dy = p.y - this.ring[o + 1], dz = az - this.ring[o + 2];
      if (dx * dx + dy * dy + dz * dz <= lim * lim) return true;
    }
    return false;
  }

  private bridged(): number {
    const was = this.bridging;
    const input = this.bridgeIn;
    this.bridging = true;
    this.bridgeDepth++;
    try {
      return this.apply(input);
    } finally {
      this.bridgeDepth--;
      this.bridging = was;
    }
  }

  private resetBridge(p: THREE.Vector3, radius: number, impulse: number, kind: DamageKind, source: string): DamageInput {
    const b = this.bridgeIn;
    b.position.copy(p);
    b.radius = radius;
    b.impulse = impulse;
    b.kind = kind;
    b.source = source;
    b.sourceRef = undefined;
    b.damage = undefined;
    b.innerRadius = undefined;
    b.dir = undefined;
    b.normal = undefined;
    b.length = undefined;
    b.collider = undefined;
    b.target = undefined;
    b.part = undefined;
    b.velocity = undefined;
    b.falloff = undefined;
    b.push = undefined;
    b.legacyEvent = false;
    return b;
  }

  private bridgeExplosion(p: THREE.Vector3, radius: number, force: number): void {
    if (this.emittingLegacy || !p) return;
    if (this.recentApply(p)) return;
    const f = Number.isFinite(force) && force > 0 ? force : 1;
    this.resetBridge(p, Math.max(1, radius || 6), DAMAGE.bridge.carImpulsePerForce * f, 'explosion', 'legacy.explosion');
    this.bridged();
  }

  private bridgePlaneExplosion(p: THREE.Vector3, radius: number, kind: string): void {
    if (this.emittingLegacy || !p) return;
    if (this.recentApply(p)) return;
    const B = DAMAGE.bridge;
    if (kind === 'nuke') {
      this.resetBridge(p, B.nukeRadius, B.nukeImpulse, 'explosion', 'plane.nuke');
      this.bridged();
      this.resetBridge(p, B.nukeRadius, B.nukeImpulse * 0.5, 'shake', 'plane.nuke');
      this.bridgeIn.push = false;
      this.bridged();
      return;
    }
    const r = Math.max(2, radius || 10);
    this.resetBridge(p, r * B.planeRadiusK, B.planeImpulseBase + B.planeImpulsePerR * r, 'explosion', `plane.${kind}`);
    this.bridged();
  }

  private bridgePlaneImpact(p: THREE.Vector3, v: THREE.Vector3, normalSpeed: number, energy: number): void {
    if (this.emittingLegacy || !p) return;
    if (this.recentApply(p)) return;
    const B = DAMAGE.bridge;
    const speed = v ? v.length() : Math.abs(normalSpeed);
    const ns = Math.abs(normalSpeed || speed);
    const r = Math.min(B.impactRadiusMax, Math.max(B.impactRadiusMin, ns * B.impactRadiusPerSpeed));
    // impulse = closing speed × √(mass in t); mass from the impact energy (E = ½ m v²)
    const massT = speed > 0.5 && energy > 0 ? (2 * energy) / (speed * speed) / 1000 : 20;
    const impulse = Math.max(ns, speed * 0.5) * Math.sqrt(Math.min(600, Math.max(0.5, massT)));
    this.resetBridge(p, r, impulse, 'impact', 'plane.impact');
    const k = Math.min(this.bridgeDepth, 3);
    if (v && speed > 0.5) this.bridgeIn.dir = this.bridgeDirs[k].copy(v).multiplyScalar(1 / speed);
    if (v) this.bridgeIn.velocity = this.bridgeVels[k].copy(v);
    this.bridged();
  }

  private bridgeCarImpact(p: THREE.Vector3, normal: THREE.Vector3, speed: number, strength: number): void {
    if (this.emittingLegacy || !p) return;
    const B = DAMAGE.bridge;
    if (!(speed >= B.buildingImpactMinSpeed)) return;
    if (this.recentApply(p)) return;
    const closing = speed * Math.min(1, Math.max(0, 0.35 + 0.65 * (strength || 0)));
    const massKg = this.ctx.vehicle?.visual?.dims.mass ?? B.carMassKg;
    const impulse = closing * Math.sqrt(Math.max(0.3, massKg / 1000));
    this.resetBridge(p, B.buildingImpactRadius, impulse, 'impact', 'vehicle');
    this.bridgeIn.sourceRef = this.ctx.vehicle; // V05: the car's own handle takes its crashes through Damage zones
    const k = Math.min(this.bridgeDepth, 3);
    if (normal) this.bridgeIn.dir = this.bridgeDirs[k].copy(normal).negate();
    const v = this.ctx.vehicle?.state.velocity;
    if (v) this.bridgeIn.velocity = this.bridgeVels[k].copy(v);
    this.bridged();
  }

  // ─────────────────────────────── helpers for tools ───────────────────────────────
  /** Every live handle (debug / agent). */
  get registeredCount(): number {
    return this.handles.length;
  }

  get deadCount(): number {
    return this.deadList.length;
  }

  get pendingCount(): number {
    return this.queued;
  }

  /** Run a `damage …` command line (the same as gca.do('damage …')). */
  command(line: string): string {
    return runDamageCommand(this.ctx, this, this.tanks, String(line ?? '').toLowerCase().replace(/[,]/g, ' ').split(/\s+/).filter(Boolean));
  }
}

/** FR-0027 (seeded takes): targets in the order of their place, not of the streaming that registered them. */
function sortByPlace(c: Destructible[], n: number): void {
  const s = c.slice(0, n).sort((a, b) => a.ax - b.ax || a.az - b.az || a.ay - b.ay);
  for (let i = 0; i < n; i++) c[i] = s[i];
}
