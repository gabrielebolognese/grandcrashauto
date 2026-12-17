import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len3 } from '../../core/math';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { camGround } from '../camMath';
import { castSolid } from '../Occluder';

/**
 * T2-N12 · Shrapnel cam: the blast intake ring and the candidate pieces (T2). Everything LOCAL; preallocated slots,
 * Float64Array handles (Rapier handles are bit-cast f64s), no per-frame allocations.
 *  - intake: every big blast (explosion / blast / planeExplosion / damage.destroyed / collapse.fall / planeBreak) is one
 *    entry of an 8-slot ring (duplicates within 0.4 s / 12 m merge: F01 emits `blast` then its legacy `explosion`).
 *  - gather: Rapier sphere query (dynamic bodies only, after physicsBudget.thawNear) + C03 ragdolls (`flying?`) →
 *    ≤ 64 slots with position, velocity, size, kind; then score + the ballistic predictor (eta, impact point, what).
 */

export const SRC_BODY = 0;
export const SRC_RAGDOLL = 1;

export const MAX_CANDS = 64;
const RING = 8;
const Q_GROUPS = groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
const RAY_GROUPS = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.PLANE);
const ROT = { x: 0, y: 0, z: 0, w: 1 };
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _bt = { x: 0, y: 0, z: 0 };
const _he = { x: 0, y: 0, z: 0 };
const _ct = { x: 0, y: 0, z: 0 };

/** What a predictor run found (impact point LOCAL, eta in game seconds, -1 = nothing within the horizon). */
export interface Prediction {
  eta: number;
  x: number;
  y: number;
  z: number;
  hit: string;
}

/** Ballistic predictor shared by the candidates and the live ride. */
export class Predictor {
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 });

  constructor(private readonly ctx: GameContext) {}

  /**
   * x(t) = x0 + v t + ½ g t² with the REAL Rapier gravity vector (T2-N11 tilts it) and the body's linear damping,
   * marched in 0.1 s steps (0.4 s above 300 m AGL) against the ground every step and `castRay` every 3rd step.
   */
  run(x: number, y: number, z: number, vx: number, vy: number, vz: number, damp: number, exclude: RAPIER.RigidBody | null, steps: number, out: Prediction): number {
    const { ctx } = this;
    const world = ctx.physics?.world;
    const g = world?.gravity ?? { x: 0, y: -9.81, z: 0 };
    const gx = Number.isFinite(g.x) ? g.x : 0, gy = Number.isFinite(g.y) ? g.y : -9.81, gz = Number.isFinite(g.z) ? g.z : 0;
    const water = CONFIG.world.waterLevel;
    let t = 0;
    let sx = x, sy = y, sz = z, st = 0; // the segment start of the next ray (3 steps back)
    out.eta = -1;
    out.x = x;
    out.y = y;
    out.z = z;
    out.hit = '';
    let gnd0 = groundAt(ctx, x, z);
    for (let i = 0; i < steps; i++) {
      const dt = y - gnd0 > 300 ? 0.4 : 0.1;
      const k = Math.max(0, 1 - damp * dt);
      vx = (vx + gx * dt) * k;
      vy = (vy + gy * dt) * k;
      vz = (vz + gz * dt) * k;
      const nx = x + vx * dt, ny = y + vy * dt, nz = z + vz * dt;
      t += dt;
      const gnd = groundAt(ctx, nx, nz);
      if (ny <= gnd) {
        const a = y - gnd0, b = ny - gnd;
        const f = a > 0 && a - b > 1e-6 ? a / (a - b) : 1;
        out.x = x + (nx - x) * f;
        out.y = gnd;
        out.z = z + (nz - z) * f;
        out.eta = t - dt + dt * f;
        out.hit = gnd <= water + 0.05 ? 'the water' : 'the ground';
        return out.eta;
      }
      x = nx;
      y = ny;
      z = nz;
      gnd0 = gnd;
      if (world && (i % 3 === 2 || i === steps - 1)) {
        const dx = x - sx, dy = y - sy, dz = z - sz;
        const len = len3(dx, dy, dz);
        if (len > 0.05) {
          const r = this.ray;
          r.origin.x = sx;
          r.origin.y = sy;
          r.origin.z = sz;
          r.dir.x = dx / len;
          r.dir.y = dy / len;
          r.dir.z = dz / len;
          let hit: RAPIER.RayColliderHit | null = null;
          try {
            hit = world.castRay(r, len, true, undefined, RAY_GROUPS, undefined, exclude ?? undefined);
          } catch {
            hit = null;
          }
          if (hit) {
            const f = hit.timeOfImpact / len;
            out.x = sx + dx * f;
            out.y = sy + dy * f;
            out.z = sz + dz * f;
            out.eta = st + (t - st) * f;
            out.hit = hitName(ctx, hit.collider);
            return out.eta;
          }
        }
        sx = x;
        sy = y;
        sz = z;
        st = t;
      }
    }
    out.x = x;
    out.y = y;
    out.z = z;
    return -1;
  }
}

/** Ground or water surface under (x, z), LOCAL. */
export function groundAt(ctx: GameContext, x: number, z: number): number {
  let g = NaN;
  try {
    g = camGround(ctx, x, z);
  } catch {
    /* world not ready */
  }
  const w = CONFIG.world.waterLevel;
  return Number.isFinite(g) ? Math.max(g, w) : w;
}

/** The postcard's "hit: …" for a collider (its tag). */
export function hitName(ctx: GameContext, c: RAPIER.Collider | null): string {
  if (!c) return 'something';
  const t = ctx.physics.tagOf(c.handle);
  if (!t) {
    const p = c.parent();
    return p && p.isDynamic() ? 'debris' : 'a wall';
  }
  const d = t.data as { kind?: unknown; name?: unknown } | null | undefined;
  if (d && typeof d.name === 'string' && d.name.length < 28) return d.name;
  switch (t.kind) {
    case 'building':
      return t.material === 'glass' ? 'a window' : 'a building';
    case 'road':
      return 'the road';
    case 'ground':
      return t.material === 'water' ? 'the water' : t.material === 'sand' ? 'the beach' : t.material === 'snow' ? 'the snow' : 'the ground';
    case 'water':
      return 'the water';
    case 'parkedCar':
      return 'a parked car';
    case 'player':
      return 'your car';
    case 'npc':
      return 'a passer-by';
    case 'plane':
      return 'a plane';
    case 'wreck':
      return 'wreckage';
    case 'debris':
      return 'debris';
    case 'prop':
    case 'staticProp':
      return t.material === 'glass' ? 'a shop window' : t.material === 'wood' ? 'a wooden prop' : t.material === 'foliage' ? 'a tree' : 'street furniture';
    default:
      return 'something';
  }
}

/** What a body is (the postcard's title, novelty, the 1.6× "reads best" bonus). */
export function bodyKind(ctx: GameContext, body: RAPIER.RigidBody, col: RAPIER.Collider | null): string {
  const pieces = ctx.breakup?.pieces;
  if (pieces) {
    const h = body.handle;
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i];
      if (p.body.handle !== h) continue;
      const parts = p.parts;
      for (let j = 0; j < parts.length; j++) if (/engine|nacelle|pod/i.test(parts[j])) return 'jet engine';
      for (let j = 0; j < parts.length; j++) if (/tail|fin|stab/i.test(parts[j])) return 'tail fin';
      for (let j = 0; j < parts.length; j++) if (/wing/i.test(parts[j])) return 'wing';
      return p.hasCockpit ? 'cockpit' : 'fuselage';
    }
  }
  const mesh = ctx.physicsBudget?.meshOf(body) ?? null;
  const name = mesh?.name ?? '';
  if (name) {
    if (/wheel|tyre|tire/i.test(name)) return 'tyre';
    if (/door/i.test(name)) return 'car door';
    if (/hood|bonnet/i.test(name)) return 'bonnet';
    if (/bumper/i.test(name)) return 'bumper';
    if (/trunk|boot/i.test(name)) return 'boot lid';
    if (/spoiler|wing/i.test(name)) return 'spoiler';
    if (/engine/i.test(name)) return 'engine';
    if (/carHalf|half/i.test(name)) return 'half a car';
  }
  const t = col ? ctx.physics.tagOf(col.handle) : null;
  if (t) {
    switch (t.kind) {
      case 'player':
        return 'your car';
      case 'parkedCar':
        return 'car';
      case 'npc':
        return 'person';
      case 'plane':
        return 'plane';
      case 'wreck':
        return 'wreck';
      case 'prop':
        return t.material === 'wood' ? 'crate' : t.material === 'glass' ? 'glass' : t.material === 'foliage' ? 'shrub' : 'prop';
      case 'debris':
        return t.material === 'concrete' || t.material === 'rock' ? 'rubble' : t.material === 'wood' ? 'timber' : t.material === 'glass' ? 'glass' : 'debris';
      default:
        break;
    }
  }
  return 'debris';
}

/** Body size (m, longest AABB edge of its first collider, 0.3–40) + the collider's box (body frame) into `box`. */
export function bodySize(body: RAPIER.RigidBody, box: Float32Array): number {
  let hx = 0.4, hy = 0.4, hz = 0.4, cx = 0, cy = 0, cz = 0;
  const n = body.numColliders();
  const c = n > 0 ? body.collider(0) : null;
  if (c) {
    try {
      const st = c.shapeType();
      if (st === RAPIER.ShapeType.Cuboid || st === RAPIER.ShapeType.RoundCuboid) {
        const h = c.halfExtents(_he);
        if (h) {
          hx = h.x;
          hy = h.y;
          hz = h.z;
        }
      } else if (st === RAPIER.ShapeType.Ball) {
        hx = hy = hz = c.radius();
      } else if (st === RAPIER.ShapeType.Capsule || st === RAPIER.ShapeType.Cylinder || st === RAPIER.ShapeType.RoundCylinder) {
        hx = hz = c.radius();
        hy = c.halfHeight() + (st === RAPIER.ShapeType.Capsule ? c.radius() : 0);
      } else {
        // convex hulls, meshes: guess from the mass (≈ 300 kg/m³ of debris)
        const m = Math.max(1, body.mass());
        hx = hy = hz = Math.cbrt(m / 300) * 0.5;
      }
      const tr = c.translationWrtParent(_ct);
      if (tr) {
        cx = tr.x;
        cy = tr.y;
        cz = tr.z;
      }
    } catch {
      /* keep the default box */
    }
  }
  box[0] = hx;
  box[1] = hy;
  box[2] = hz;
  box[3] = cx;
  box[4] = cy;
  box[5] = cz;
  const s = 2 * Math.max(hx, hy, hz);
  return s < 0.3 ? 0.3 : s > 40 ? 40 : s;
}

/** The blast ring + the scored candidate slots. */
export class Candidates {
  // ── intake ring (LOCAL centres, real + game time) ──
  readonly bx = new Float32Array(RING);
  readonly by = new Float32Array(RING);
  readonly bz = new Float32Array(RING);
  readonly bmag = new Float32Array(RING);
  readonly breal = new Float64Array(RING).fill(-1e9);
  readonly bgame = new Float64Array(RING).fill(-1e9);
  private bHead = 0;

  // ── candidate slots ──
  n = 0;
  readonly handle = new Float64Array(MAX_CANDS);
  readonly src = new Uint8Array(MAX_CANDS);
  readonly px = new Float32Array(MAX_CANDS);
  readonly py = new Float32Array(MAX_CANDS);
  readonly pz = new Float32Array(MAX_CANDS);
  readonly vx = new Float32Array(MAX_CANDS);
  readonly vy = new Float32Array(MAX_CANDS);
  readonly vz = new Float32Array(MAX_CANDS);
  readonly size = new Float32Array(MAX_CANDS);
  readonly speed = new Float32Array(MAX_CANDS);
  readonly score = new Float32Array(MAX_CANDS);
  readonly eta = new Float32Array(MAX_CANDS);
  readonly ix = new Float32Array(MAX_CANDS);
  readonly iy = new Float32Array(MAX_CANDS);
  readonly iz = new Float32Array(MAX_CANDS);
  readonly kind: string[] = new Array<string>(MAX_CANDS).fill('debris');
  readonly hit: string[] = new Array<string>(MAX_CANDS).fill('');
  /** Recently ridden kinds (novelty: not in the last 3 rides). */
  readonly recent: string[] = [];

  private readonly predictor: Predictor;
  private readonly pred: Prediction = { eta: -1, x: 0, y: 0, z: 0, hit: '' };
  private ball: RAPIER.Ball | null = null;
  private ballR = 0;
  private gathered = 0;
  private gx = 0;
  private gy = 0;
  private gz = 0;
  private gr2 = 0;
  private excl = -1;
  private readonly box = new Float32Array(6);
  private readonly mark = new Uint8Array(MAX_CANDS);
  private readonly rag = new Float64Array(7 * 32);
  private readonly onCollider = (c: RAPIER.Collider): boolean => this.collect(c);

  constructor(private readonly ctx: GameContext) {
    this.predictor = new Predictor(ctx);
  }

  get predict(): Predictor {
    return this.predictor;
  }

  // ─────────────────────────────── intake ───────────────────────────────
  /** A blast (LOCAL). Merges with one at the same spot within 0.4 s. Returns its ring index. */
  intake(x: number, y: number, z: number, mag: number, realT: number, gameT: number): number {
    for (let i = 0; i < RING; i++) {
      if (realT - this.breal[i] > 0.4) continue;
      const dx = this.bx[i] - x, dy = this.by[i] - y, dz = this.bz[i] - z;
      if (dx * dx + dy * dy + dz * dz > 144) continue;
      if (mag > this.bmag[i]) this.bmag[i] = mag;
      return i;
    }
    const i = this.bHead;
    this.bHead = (this.bHead + 1) % RING;
    this.bx[i] = x;
    this.by[i] = y;
    this.bz[i] = z;
    this.bmag[i] = mag;
    this.breal[i] = realT;
    this.bgame[i] = gameT;
    return i;
  }

  /** The most recent blast newer than `maxAge` real seconds (index), or -1. */
  latest(realT: number, maxAge: number): number {
    let best = -1;
    for (let i = 0; i < RING; i++) if (realT - this.breal[i] <= maxAge && (best < 0 || this.breal[i] > this.breal[best])) best = i;
    return best;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < RING; i++) {
      this.bx[i] -= dx;
      this.bz[i] -= dz;
    }
    for (let i = 0; i < this.n; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
      this.ix[i] -= dx;
      this.iz[i] -= dz;
    }
  }

  clear(): void {
    this.breal.fill(-1e9);
    this.bgame.fill(-1e9);
    this.n = 0;
  }

  // ─────────────────────────────── gather ───────────────────────────────
  /**
   * Fill the slots with what flies within r of (x, y, z): dynamic Rapier bodies (≤ 64 checked) + flying ragdolls.
   * `exclude` = a body handle / ragdoll id to leave out (the ridden piece), -1 none.
   */
  gather(x: number, y: number, z: number, r: number, exclude = -1, excludeSrc = -1): number {
    const { ctx } = this;
    this.n = 0;
    this.gathered = 0;
    const world = ctx.physics?.world;
    if (!world) return 0;
    this.gx = x;
    this.gy = y;
    this.gz = z;
    this.gr2 = r * r;
    this.excl = excludeSrc === SRC_BODY ? exclude : -1;
    try {
      ctx.physicsBudget?.thawNear(x, y, z, r);
    } catch {
      /* budget not ready */
    }
    const rb = Math.max(1, Math.round(r));
    if (!this.ball || this.ballR !== rb) {
      this.ball = new RAPIER.Ball(rb);
      this.ballR = rb;
    }
    _v.set(x, y, z);
    try {
      world.intersectionsWithShape(_v, ROT, this.ball, this.onCollider, RAPIER.QueryFilterFlags.ONLY_DYNAMIC, Q_GROUPS);
    } catch {
      /* query failed: keep what we have */
    }
    // the slots hold collider handles now: resolve bodies (never touch the world inside the query callback)
    let w = 0;
    const minV = 4;
    for (let i = 0; i < this.n; i++) {
      const col = world.getCollider(this.handle[i]);
      const body = col?.parent() ?? null;
      if (!col || !body || !body.isDynamic()) continue;
      let dup = false;
      const bh = body.handle;
      for (let j = 0; j < w; j++) if (this.handle[j] === bh) dup = true;
      if (dup || bh === this.excl) continue;
      const lv = body.linvel(_bt);
      const sp = len3(lv.x, lv.y, lv.z);
      if (!(sp >= minV)) continue;
      const t = body.translation(_bt);
      this.handle[w] = bh;
      this.src[w] = SRC_BODY;
      this.px[w] = t.x;
      this.py[w] = t.y;
      this.pz[w] = t.z;
      const v2 = body.linvel(_bt);
      this.vx[w] = v2.x;
      this.vy[w] = v2.y;
      this.vz[w] = v2.z;
      this.speed[w] = sp;
      this.size[w] = bodySize(body, this.box);
      this.kind[w] = bodyKind(ctx, body, col);
      w++;
    }
    this.n = w;
    // C03 ragdolls: verlet people are not Rapier bodies
    const rd = ctx.ragdolls;
    if (rd?.flying && this.n < MAX_CANDS) {
      const m = rd.flying(this.rag, (this.rag.length / 7) | 0);
      for (let k = 0; k < m && this.n < MAX_CANDS; k++) {
        const o = k * 7;
        const id = this.rag[o];
        if (excludeSrc === SRC_RAGDOLL && id === exclude) continue;
        const px = this.rag[o + 1], py = this.rag[o + 2], pz = this.rag[o + 3];
        const dx = px - x, dy = py - y, dz = pz - z;
        if (dx * dx + dy * dy + dz * dz > this.gr2) continue;
        const vx = this.rag[o + 4], vy = this.rag[o + 5], vz = this.rag[o + 6];
        const sp = len3(vx, vy, vz);
        if (!(sp >= minV)) continue;
        const i = this.n++;
        this.handle[i] = id;
        this.src[i] = SRC_RAGDOLL;
        this.px[i] = px;
        this.py[i] = py;
        this.pz[i] = pz;
        this.vx[i] = vx;
        this.vy[i] = vy;
        this.vz[i] = vz;
        this.speed[i] = sp;
        this.size[i] = 1.8;
        this.kind[i] = 'person';
      }
    }
    // TODO(T2-N12): F01 pooled debris (`fx.debrisList?()`) once it exists: position + velocity, followed kinematically.
    return this.n;
  }

  /** intersectionsWithShape callback: keep collider handles (≤ 64), resolved after the query. */
  private collect(c: RAPIER.Collider): boolean {
    if (this.gathered >= MAX_CANDS) return false;
    this.gathered++;
    this.handle[this.n++] = c.handle;
    return this.n < MAX_CANDS;
  }

  // ─────────────────────────────── scoring ───────────────────────────────
  /**
   * score = speed^1.2 × size^0.5 × airtime × novelty × visibility (one ray from `from`, null = skip) × 1.6 for people
   * and wheels. Runs the predictor for every slot (eta, impact point, what it hits).
   */
  scoreAll(from: THREE.Vector3 | null, steps: number, top = 12): void {
    const { ctx } = this;
    const world = ctx.physics?.world;
    // cheap pre-score; the predictor + visibility ray run for the top N only (budget)
    const mark = this.mark;
    for (let i = 0; i < this.n; i++) {
      const k = this.kind[i];
      this.score[i] = Math.pow(this.speed[i], 1.2) * Math.sqrt(this.size[i]) * (k === 'person' || k === 'tyre' ? 1.6 : 1);
      mark[i] = 0;
    }
    for (let p = 0; p < top && p < this.n; p++) {
      let best = -1;
      for (let i = 0; i < this.n; i++) if (!mark[i] && (best < 0 || this.score[i] > this.score[best])) best = i;
      if (best < 0) break;
      mark[best] = 1;
    }
    for (let i = 0; i < this.n; i++) {
      if (!mark[i]) {
        this.eta[i] = -1;
        this.hit[i] = '';
        this.ix[i] = this.px[i];
        this.iy[i] = this.py[i];
        this.iz[i] = this.pz[i];
        this.score[i] *= 0.5;
        continue;
      }
      const body = this.src[i] === SRC_BODY ? world?.getRigidBody(this.handle[i]) ?? null : null;
      let damp = 0;
      if (body) {
        try {
          damp = body.linearDamping();
        } catch {
          damp = 0;
        }
      }
      const eta = this.predictor.run(this.px[i], this.py[i], this.pz[i], this.vx[i], this.vy[i], this.vz[i], damp, body, steps, this.pred);
      this.eta[i] = eta;
      this.ix[i] = this.pred.x;
      this.iy[i] = this.pred.y;
      this.iz[i] = this.pred.z;
      this.hit[i] = this.pred.hit;
      const air = eta < 0 ? 6 : Math.max(0.3, eta);
      const k = this.kind[i];
      let nov = 1;
      for (let j = 0; j < this.recent.length; j++) if (this.recent[j] === k) nov = 0.55;
      let vis = 1;
      if (from) {
        _d.set(this.px[i] - from.x, this.py[i] - from.y, this.pz[i] - from.z);
        const len = _d.length();
        if (len > 1) {
          _d.divideScalar(len);
          if (castSolid(ctx, from, _d, len - 0.5) !== null) vis = 0.35;
        }
      }
      const bonus = k === 'person' || k === 'tyre' ? 1.6 : 1;
      this.score[i] = Math.pow(this.speed[i], 1.2) * Math.sqrt(this.size[i]) * air * nov * vis * bonus;
    }
  }

  /** The best slot by a pick rule: best | fastest | biggest | person | wheel | <kind word>. -1 when none. */
  pick(rule: string): number {
    let best = -1;
    let bv = -Infinity;
    for (let i = 0; i < this.n; i++) {
      let v: number;
      if (rule === 'fastest') v = this.speed[i];
      else if (rule === 'biggest') v = this.size[i] * 100 + this.score[i] * 1e-3;
      else if (rule === 'best' || !rule) v = this.score[i];
      else {
        const k = this.kind[i];
        const want = rule === 'wheel' || rule === 'tire' || rule === 'tyre' ? 'tyre' : rule === 'people' || rule === 'ped' || rule === 'pedestrian' ? 'person' : rule;
        if (k !== want && k.indexOf(want) < 0) continue;
        v = this.score[i];
      }
      if (v > bv) {
        bv = v;
        best = i;
      }
    }
    return best;
  }

  /** Remember a ridden kind (novelty window of 3). */
  rode(kind: string): void {
    this.recent.push(kind);
    while (this.recent.length > 3) this.recent.shift();
  }
}
