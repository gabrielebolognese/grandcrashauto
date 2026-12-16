import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { SS } from './config';
import { len2 } from '../../core/math';

/** What a strike hit (the `strike` event's `target`). */
export type StrikeKind = 'plane' | 'car' | 'npc' | 'structure' | 'tree' | 'water' | 'ground';
/** Finer target class (outcomes). 'tree' = a terrain scatter tree: position = its crown, height = the tree's. */
export type StrikeSub = 'plane' | 'skyplane' | 'wreck' | 'playercar' | 'car' | 'crowd' | 'tower' | 'building' | 'destructible' | 'roof' | 'tree' | 'water' | 'ground';

export interface StrikeTarget {
  kind: StrikeKind;
  sub: StrikeSub;
  /** Strike point (LOCAL scene coords). */
  position: THREE.Vector3;
  /** Height of the struck thing above its ground (m). */
  height: number;
  score: number;
  /** tower record / sky-plane id / building lot / destructible handle / wreck piece. */
  ref: unknown;
}

interface TowerLike {
  base: THREE.Vector3;
  height: number;
  radius: number;
  broken: boolean;
}

/** Duck-typed D01 registry (TODO(D01): import the real types from src/features/damage/types once it lands). */
interface DamageLike {
  query(center: THREE.Vector3, radius: number, out: { spec: { center: THREE.Vector3; height?: number; kind: string; radius?: number } ; dead: boolean }[], kinds?: readonly string[]): number;
}

const DOWN = new THREE.Vector3(0, -1, 0);
const _o = new THREE.Vector3();
const _f = new THREE.Vector3();
const _tb = new THREE.Vector3();
/**
 * Trees are scored like everything else (height − 0.5·distance), so a tree farther than twice its height can never beat
 * the open ground at the point (score 0): the scatter query never needs a wider circle than this (m).
 */
const TREE_REACH = 48;

/**
 * B25 (any feature): offer extra tall targets near a pick point (LOCAL). `offer(px, py, pz, height, mul, ref)` scores
 * the strike point (px, py, pz) like everything else: height × mul − 0.5 · horizontal distance; ref comes back in the
 * picked target (kind 'structure', sub 'destructible'). Called once per pick: keep it cheap.
 */
export type TargetOffer = (px: number, py: number, pz: number, height: number, mul: number, ref: unknown) => void;
export type TargetProvider = (x: number, z: number, R: number, offer: TargetOffer) => void;

export function newTarget(): StrikeTarget {
  return { kind: 'ground', sub: 'ground', position: new THREE.Vector3(), height: 0, score: -Infinity, ref: null };
}

/**
 * Candidate scan for E03's storm strikes (exported for F05/E01/E08): the tallest thing near a random point,
 * score = height − 0.5 · horizontal distance, over towers, D01 destructibles, city buildings, terrain trees
 * (`terrain.treesNear`), sky-traffic planes, the player car, crowds, open ground (one physics ray for roofs) and water.
 */
export class Targeting {
  private best = newTarget();
  private tmp = newTarget();
  private dq: { spec: { center: THREE.Vector3; height?: number; kind: string; radius?: number }; dead: boolean }[] = [];
  /** Extra target sources (B25: tesla tops, the lightning tree, anvils, rods, fulgurites). */
  readonly providers: TargetProvider[] = [];
  private px = 0;
  private pz = 0;
  private tmp2 = newTarget();
  private readonly offerFn: TargetOffer = (px, py, pz, height, mul, ref) => {
    const score = height * mul - 0.5 * len2(px - this.px, pz - this.pz);
    if (!(score > this.best.score)) return;
    const t = this.tmp2;
    t.kind = 'structure';
    t.sub = 'destructible';
    t.position.set(px, py, pz);
    t.height = height;
    t.score = score;
    t.ref = ref;
    this.consider(t);
  };

  constructor(private ctx: GameContext) {}

  ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Water surface at (x, z) LOCAL if it is above the ground there, else null. */
  water(x: number, z: number, ground: number): number | null {
    let w: number | null = null;
    try {
      w = this.ctx.terrain?.waterAt?.(x, z) ?? null;
    } catch {
      w = null;
    }
    if (w === null) {
      try {
        if (this.ctx.world.isDeepWater(x, z)) w = CONFIG.world.waterLevel;
      } catch {
        /* world not ready */
      }
    }
    return w !== null && w > ground + 0.2 ? w : null;
  }

  /**
   * A random strike point within `radius` of `around` (65 % inside the camera's forward 120° cone, so most bolts are
   * seen), written to out.
   */
  randomPoint(around: THREE.Vector3, radius: number, out: THREE.Vector3): THREE.Vector3 {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_f);
    _f.y = 0;
    if (_f.lengthSq() < 1e-6) _f.set(0, 0, 1);
    _f.normalize();
    const base = Math.atan2(_f.x, _f.z);
    const ang = Math.random() < 0.65 ? base + (Math.random() - 0.5) * (Math.PI * 2 / 3) : Math.random() * Math.PI * 2;
    const r = radius * Math.sqrt(0.02 + 0.98 * Math.random());
    return out.set(around.x + Math.sin(ang) * r, 0, around.z + Math.cos(ang) * r);
  }

  private excl: unknown = null;

  private consider(t: StrikeTarget): void {
    if (this.excl !== null && t.ref === this.excl) return;
    if (t.score > this.best.score) {
      const b = this.best;
      b.kind = t.kind;
      b.sub = t.sub;
      b.position.copy(t.position);
      b.height = t.height;
      b.score = t.score;
      b.ref = t.ref;
    }
  }

  /**
   * The best target near (x, z) LOCAL. `opts.planes` lets sky-traffic planes compete (storm strikes: yes).
   * `opts.exclude` skips the thing with that ref (F05 chains jump to the NEXT tall thing).
   * Returns a target owned by the caller (`out`).
   */
  pick(x: number, z: number, out: StrikeTarget, opts: { planes?: boolean; radius?: number; exclude?: unknown } = {}): StrikeTarget {
    const { ctx } = this;
    const R = opts.radius ?? SS.searchRadius;
    this.excl = opts.exclude ?? null;
    const b = this.best;
    b.score = -Infinity;
    const t = this.tmp;
    // ground / roof / water at the point itself
    const gy = this.ground(x, z);
    const wy = this.water(x, z, gy);
    t.ref = null;
    if (wy !== null) {
      t.kind = 'water';
      t.sub = 'water';
      t.position.set(x, wy, z);
      t.height = 0;
      t.score = 0;
    } else {
      t.kind = 'ground';
      t.sub = 'ground';
      t.position.set(x, gy, z);
      t.height = 0;
      t.score = 0;
      // roofs, props, parked stuff: one ray down
      try {
        _o.set(x, gy + 400, z);
        const hit = ctx.physics.raycast(_o, DOWN, 420, groups(G.ALL, G.WORLD | G.PROP | G.PARKED));
        if (hit && _o.y - hit.toi > gy + 1.2) {
          const car = hit.tag?.kind === 'parkedCar';
          t.kind = car ? 'car' : 'structure';
          t.sub = car ? 'car' : 'roof';
          t.position.set(x, _o.y - hit.toi, z);
          t.height = t.position.y - gy;
          t.score = t.height;
          t.ref = hit.tag;
        }
      } catch {
        /* physics not ready */
      }
    }
    this.consider(t);

    // city buildings (CityData lots)
    const data = ctx.world?.data;
    if (data?.buildings) {
      for (const lot of data.buildings) {
        const dx = lot.x - x, dz = lot.z - z;
        if (Math.abs(dx) > R || Math.abs(dz) > R) continue;
        const d = len2(dx, dz);
        if (d > R) continue;
        const score = lot.h - 0.5 * d;
        if (score <= b.score) continue;
        t.kind = 'structure';
        t.sub = 'building';
        t.position.set(lot.x + (Math.random() - 0.5) * lot.w * 0.5, lot.y + lot.h, lot.z + (Math.random() - 0.5) * lot.d * 0.5);
        t.height = lot.h;
        t.score = score;
        t.ref = lot;
        this.consider(t);
      }
    }

    // terrain trees (T3 scatter: the best standing tree the player can see, by the same score; lake shores too)
    this.tree(x, z, gy, Math.min(R, TREE_REACH), t);

    // towers (src/towers)
    const towers = (ctx.towers as unknown as { list?: TowerLike[] } | undefined)?.list;
    if (towers) {
      for (const tw of towers) {
        if (tw.broken || !(tw.height > 0)) continue;
        const d = len2(tw.base.x - x, tw.base.z - z);
        if (d > R * 2) continue; // towers are lightning rods: they reach further
        const score = tw.height * 1.2 - 0.5 * d;
        if (score <= b.score) continue;
        t.kind = 'structure';
        t.sub = 'tower';
        t.position.set(tw.base.x, tw.base.y + tw.height, tw.base.z);
        t.height = tw.height;
        t.score = score;
        t.ref = tw;
        this.consider(t);
      }
    }

    // D01 destructibles (titan trees, megastructures, wonders, registered buildings)
    const dmg = (ctx as unknown as { damage?: DamageLike }).damage;
    if (dmg?.query) {
      try {
        this.dq.length = 0;
        _o.set(x, gy, z);
        const n = dmg.query(_o, R, this.dq as never, ['building', 'structure', 'wonder', 'tree']);
        for (let i = 0; i < n && i < this.dq.length; i++) {
          const h = this.dq[i];
          if (h.dead) continue;
          const c = h.spec.center;
          const height = h.spec.height ?? (h.spec.radius ?? 10) * 2;
          const d = len2(c.x - x, c.z - z);
          const score = height - 0.5 * d;
          if (score <= b.score) continue;
          const cg = this.ground(c.x, c.z);
          t.kind = 'structure';
          t.sub = 'destructible';
          t.position.set(c.x, cg + height, c.z);
          t.height = height;
          t.score = score;
          t.ref = h;
          this.consider(t);
        }
      } catch {
        /* D01 query failed: ignore */
      }
    }

    // provided targets (B25's realm things)
    if (this.providers.length) {
      this.px = x;
      this.pz = z;
      for (const p of this.providers) {
        try {
          p(x, z, R, this.offerFn);
        } catch {
          /* a provider failed: ignore it this pick */
        }
      }
    }

    // sky-traffic planes (tall targets: they win when they fly near the point)
    if (opts.planes !== false) {
      const sky = ctx.missiles?.sky;
      const o = ctx.origin.offset;
      if (sky) {
        for (const p of sky) {
          if (p.hit) continue;
          const px = p.ax - o.x, pz = p.az - o.z;
          const d = len2(px - x, pz - z);
          if (d > R * 1.5) continue;
          const height = p.alt - this.ground(px, pz);
          const score = height - 0.5 * d;
          if (score <= b.score) continue;
          t.kind = 'plane';
          t.sub = 'skyplane';
          t.position.set(px, p.alt, pz);
          t.height = height;
          t.score = score;
          t.ref = p.id;
          this.consider(t);
        }
      }
    }

    // the player car
    const v = ctx.vehicle;
    if (ctx.game.mode === 'car' && v?.active && !v.state.exploded) {
      const p = v.state.position;
      const d = len2(p.x - x, p.z - z);
      if (d < R) {
        t.kind = 'car';
        t.sub = 'playercar';
        t.position.set(p.x, p.y + 1.2, p.z);
        t.height = 1.6;
        t.score = 1.6 - 0.5 * d;
        t.ref = null;
        this.consider(t);
      }
    }

    // crowds
    try {
      const spots = ctx.npcs?.crowdSpots?.();
      if (spots) {
        for (const s of spots) {
          const d = len2(s.x - x, s.z - z);
          if (d > R) continue;
          const score = 1.8 + Math.min(4, s.count * 0.1) - 0.5 * d;
          if (score <= b.score) continue;
          t.kind = 'npc';
          t.sub = 'crowd';
          t.position.set(s.x, this.ground(s.x, s.z) + 1.7, s.z);
          t.height = 1.8;
          t.score = score;
          t.ref = s;
          this.consider(t);
        }
      }
    } catch {
      /* npcs not ready */
    }

    out.kind = b.kind;
    out.sub = b.sub;
    out.position.copy(b.position);
    out.height = b.height;
    out.score = b.score;
    out.ref = b.ref;
    return out;
  }

  /** The best scatter tree within `radius` of (x, z) LOCAL, considered as a target (bolt into its crown). */
  private tree(x: number, z: number, gy: number, radius: number, t: StrikeTarget): void {
    const terrain = this.ctx.terrain;
    if (!terrain?.treesNear || !(radius > 0)) return;
    let h = 0;
    try {
      h = terrain.treesNear(_o.set(x, gy, z), radius, _tb, 0.5);
    } catch {
      h = 0;
    }
    if (!(h > 0)) return;
    const score = h - 0.5 * len2(_tb.x - x, _tb.z - z);
    if (score <= this.best.score) return;
    t.kind = 'tree';
    t.sub = 'tree';
    t.position.set(_tb.x, _tb.y + h, _tb.z); // the crown's tip (foot = position.y − height)
    t.height = h;
    t.score = score;
    t.ref = null; // the struck tree is felled at impact: it can't be picked again (chains find the next one)
    this.consider(t);
  }

  /** The tallest standing tree near (x, z) LOCAL as a strike target in `out` (crown, height), or null. */
  treeAt(x: number, z: number, radius: number, out: StrikeTarget, distWeight = 0.5): StrikeTarget | null {
    const terrain = this.ctx.terrain;
    if (!terrain?.treesNear || !(radius > 0)) return null;
    let h = 0;
    try {
      h = terrain.treesNear(_o.set(x, 0, z), radius, _tb, distWeight);
    } catch {
      h = 0;
    }
    if (!(h > 0)) return null;
    out.kind = 'tree';
    out.sub = 'tree';
    out.position.set(_tb.x, _tb.y + h, _tb.z);
    out.height = h;
    out.score = h - 0.5 * len2(_tb.x - x, _tb.z - z);
    out.ref = null;
    return out;
  }
}
