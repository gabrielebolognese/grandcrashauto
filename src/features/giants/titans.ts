/**
 * T3 · W04 × B16 (ASK-T4-mxq0ciye): the titan trees in W04's giant commands, and one domino line across both kinds.
 * The titans are T4's live module (src/features/biome-titans → `ctx.features.titans`): it draws, collides and fells
 * them; the B16 def deliberately has NO W04 giant rule (never add one). Here W04 only:
 *  - lists them next to its own giants (`giants`), resolves them for `giant fell | go | info` and the `giant …` homing
 *    target ('titan-<i>_<j>' keys, 'nearest', titan words, a titan's name);
 *  - joins the dominoes: a falling giant whose trunk sweeps through a titan fells it (Giants.sweep), a falling titan
 *    strikes every W04 giant in its path (`titans.fall` → polled against the trunk's tilt), so a line can run
 *    mushroom → titan → titan → neon titan …
 * ABSOLUTE x/z everywhere except the event positions (LOCAL, read at once).
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { GiantInfo } from '../../terrain/giants/Giants';
import { titansInRect, titansPossibleInRect, type TitanSite } from '../../terrain/titans/gen';
import { len2 } from '../../core/math';

type TitansApi = NonNullable<GameContext['features']['titans']>;
type TitanRec = TitansApi['recs'] extends Map<string, infer R> ? R : never;
type NearTitan = NonNullable<TitanRec['near']>;

export type TitanState = 'standing' | 'falling' | 'fallen';

export interface TitanEntry {
  site: TitanSite;
  /** Horizontal distance (m) and bearing (deg, 0 = north) from the asking point. */
  distance: number;
  bearing: number;
  state: TitanState;
}

/** Words that only mean titan trees ('titan' / 'titans' also match W04's neon titans: the nearer one wins). */
const TITAN_ONLY = new Set(['tree', 'trees', 'titantree', 'titantrees', 'titan-tree', 'titan_tree', 'b16', 'eldest', 'canopy', 'city']);
const TITAN_ALSO = new Set(['titan', 'titans']);
const KEY_RE = /^titan-(-?\d+)_(-?\d+)$/;

export const isTitanKey = (w: string): boolean => KEY_RE.test(w);
/** A word W04's own giants never answer (resolve it on the titans only). */
export const titanOnlyWord = (w: string): boolean => KEY_RE.test(w) || TITAN_ONLY.has(w);

export function titansOf(ctx: GameContext): TitansApi | null {
  return ctx.features?.titans ?? null;
}

export function titanState(sys: TitansApi, key: string): TitanState {
  const st = sys.recs.get(key)?.near?.state;
  if (st === 'cracking' || st === 'falling') return 'falling';
  if (st === 'down' || sys.wrecked.get(key)?.fallen) return 'fallen';
  return 'standing';
}

/** How far the titan answers reach: W04's horizon or B16's own far band, at least 20 km. */
export function titanReach(ctx: GameContext): number {
  return Math.max(20000, ctx.terrain?.horizon ?? 0, titansOf(ctx)?.reach ?? 0);
}

function entryOf(sys: TitansApi, s: TitanSite, ax: number, az: number): TitanEntry {
  const dx = s.ax - ax;
  const dz = s.az - az;
  return { site: s, distance: len2(dx, dz), bearing: ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360, state: titanState(sys, s.key) };
}

const LATTICE: TitanSite[] = [];
/**
 * The n nearest titans to an ABSOLUTE point within maxDist: B16's scanned records + a lattice pass ≤ 15 km around the
 * point (right after a teleport B16's sliced scan hasn't caught up yet). Commands only (allocates).
 */
export function titansAround(ctx: GameContext, ax: number, az: number, n: number, maxDist = titanReach(ctx)): TitanEntry[] {
  const sys = titansOf(ctx);
  if (!sys) return [];
  const sites = new Map<string, TitanSite>();
  for (const r of sys.recs.values()) sites.set(r.site.key, r.site);
  const R = Math.min(maxDist, 15000);
  try {
    if (titansPossibleInRect(ax - R, az - R, ax + R, az + R)) {
      LATTICE.length = 0;
      for (const s of titansInRect(ax - R, az - R, ax + R, az + R, CONFIG.game.seed, LATTICE)) if (!sites.has(s.key)) sites.set(s.key, s);
    }
  } catch {
    /* the biome field isn't ready yet */
  }
  const out: TitanEntry[] = [];
  for (const s of sites.values()) {
    const e = entryOf(sys, s, ax, az);
    if (e.distance <= maxDist) out.push(e);
  }
  out.sort((a, b) => a.distance - b.distance);
  if (out.length > n) out.length = Math.max(0, n);
  return out;
}

/**
 * A titan for a command word near an ABSOLUTE point: a key ('titan-12_-80', any state), 'nearest' / a titan word /
 * 'eldest' / 'canopy' / a titan's name (the nearest STANDING one, like W04's own kind words). Null = not a titan word
 * or none within reach.
 */
export function findTitan(ctx: GameContext, word: string, ax: number, az: number): TitanEntry | null {
  const sys = titansOf(ctx);
  if (!sys) return null;
  const q = (word || 'nearest').toLowerCase().replace(/^giant\./, '');
  if (isTitanKey(q)) {
    const s = sys.siteByKey(q);
    return s ? entryOf(sys, s, ax, az) : null;
  }
  const any = q === 'nearest' || q === 'near' || q === 'any';
  const kind = TITAN_ONLY.has(q) || TITAN_ALSO.has(q);
  const named = !any && !kind && /^[a-z]{4,}$/.test(q);
  if (!any && !kind && !named) return null;
  for (const e of titansAround(ctx, ax, az, 64)) {
    if (e.state !== 'standing') continue;
    if (q === 'eldest' && !e.site.eldest) continue;
    if ((q === 'canopy' || q === 'city') && !e.site.city) continue;
    if (named && e.site.name.toLowerCase() !== q) continue;
    return e;
  }
  return null;
}

/** Aim height (scene Y) of the last titan handed out as a `giant …` homing target, when (ax, az) is it. */
let lastAim: { x: number; z: number; y: number } | null = null;
export function titanAimFor(ctx: GameContext, s: TitanSite): void {
  const sys = titansOf(ctx);
  if (!sys) return;
  lastAim = { x: s.ax, z: s.az, y: sys.recOf(s).baseY + s.H * 0.6 };
}
export function titanAimAt(ax: number, az: number): number | null {
  const l = lastAim;
  return l && Math.abs(l.x - ax) < 40 && Math.abs(l.z - az) < 40 ? l.y : null;
}

// ─────────────────────────────── cross-kind dominoes ───────────────────────────────

interface TitanFall {
  key: string;
  near: NearTitan;
  /** W04 giants standing within its reach when it cracked (ABSOLUTE infos). */
  cands: GiantInfo[];
  struck: Set<string>;
  t: number;
}

interface QueuedFall {
  rec: TitanRec;
  dirX: number;
  dirZ: number;
  t: number;
}

const _pt = new THREE.Vector3();

export class TitanDominoes {
  private falls: TitanFall[] = [];
  private queue: QueuedFall[] = [];
  /** Giant id → the titan keys its trunk already struck (no allocation per frame once struck). */
  private swept = new Map<string, Set<string>>();
  private offs: (() => void)[] = [];
  /** Cross-kind strikes since boot (gca.json). */
  hits = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const { ctx } = this;
    this.offs.push(ctx.events.on('titans.fall', (e) => this.onTitanFall(e.key, e.position.x, e.position.z, e.height)));
    this.offs.push(ctx.events.on('damage.restored', (e) => !e.near && this.clear())); // T1 hook (HEALTH-245): skip partial restores
  }

  clear(): void {
    this.falls.length = 0;
    this.queue.length = 0;
    this.swept.clear();
  }

  /** Giants.sweep: a W04 giant's falling trunk (ABSOLUTE pivot p0 → tip p1) vs the titans B16 knows around. */
  readonly sweep = (id: string, p0: Readonly<THREE.Vector3>, p1: Readonly<THREE.Vector3>, halfW: number, ux: number, uz: number, length: number, kick: number): void => {
    const sys = titansOf(this.ctx);
    if (!sys || !sys.recs.size) return;
    const dx = p1.x - p0.x;
    const dz = p1.z - p0.z;
    const h2 = dx * dx + dz * dz;
    if (h2 < 1) return;
    const hl = Math.sqrt(h2);
    const done = this.swept.get(id);
    for (const r of sys.recs.values()) {
      const s = r.site;
      const ox = s.ax - p0.x;
      const oz = s.az - p0.z;
      const reach = s.R0 + halfW;
      if (ox * ox + oz * oz > (hl + reach + 50) * (hl + reach + 50)) continue;
      const t = Math.max(0, Math.min(1, (ox * dx + oz * dz) / h2));
      const px = p0.x + dx * t - s.ax;
      const pz = p0.z + dz * t - s.az;
      if (px * px + pz * pz > reach * reach) continue;
      const py = p0.y + (p1.y - p0.y) * t;
      if (py > r.baseY + s.H * 0.9 || py < r.baseY - 60) continue;
      if (done?.has(s.key) || titanState(sys, s.key) !== 'standing') continue;
      this.markSwept(id, s.key);
      // the blow: on the trunk's near side where the falling trunk meets it
      const off = this.ctx.origin.offset;
      _pt.set(s.ax - ux * s.R0 - off.x, Math.max(r.baseY, Math.min(r.baseY + s.H, py)), s.az - uz * s.R0 - off.z);
      this.ctx.fx.dust(_pt, 3);
      this.ctx.damage?.apply({ position: _pt, radius: Math.max(30, s.R0 * 1.2), impulse: 6000 * kick, kind: 'crush', source: 'giant.domino' });
      // a mushroom doesn't fell a 3 km titan: the trunk must be a good fraction of the titan's height
      if (length < 0.3 * s.H) continue;
      // it goes the same way, deflected by where it was hit (like the giants' own dominoes)
      const side = ox * uz - oz * ux;
      const defl = Math.max(-0.35, Math.min(0.35, (side / Math.max(1, reach)) * 0.35));
      this.fellTitan(r, ux + uz * defl, uz - ux * defl);
      this.hits++;
      this.ctx.events.emit('toast', { text: `🌳 The falling giant takes the titan tree ${s.name} with it`, ms: 3500 });
    }
  };

  private markSwept(id: string, key: string): void {
    let set = this.swept.get(id);
    if (!set) {
      if (this.swept.size > 64) this.swept.clear();
      set = new Set();
      this.swept.set(id, set);
    }
    set.add(key);
  }

  /** B16's own domino path: build the full model sliced (no hitch), fell it once ready (≤ 8 s). */
  private fellTitan(rec: TitanRec, dirX: number, dirZ: number): void {
    const sys = titansOf(this.ctx);
    if (!sys || this.queue.some((q) => q.rec === rec)) return;
    rec.pin = Math.max(rec.pin, 70);
    sys.buildNear(rec, false);
    this.queue.push({ rec, dirX, dirZ, t: 0 });
  }

  /** A titan cracked (any cause): remember the W04 giants standing within its reach for the per-frame test. */
  private onTitanFall(key: string, lx: number, lz: number, height: number): void {
    const sys = titansOf(this.ctx);
    const G = this.ctx.terrain?.giants;
    const near = sys?.recs.get(key)?.near;
    if (!G || !near) return;
    const cands = G.near(lx, lz, height + 800).filter((g) => g.state === 'standing');
    if (!cands.length) return;
    for (let i = this.falls.length - 1; i >= 0; i--) if (this.falls[i].key === key) this.falls.splice(i, 1);
    this.falls.push({ key, near, cands, struck: new Set(), t: 0 });
  }

  update(dt: number): void {
    if (this.queue.length) this.stepQueue(dt);
    if (this.falls.length) this.stepFalls(dt);
  }

  private stepQueue(dt: number): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i];
      q.t += dt;
      const n = q.rec.near;
      if (n?.ready) {
        n.fell(q.dirX, q.dirZ); // false when a D01 hit already felled it
        this.queue.splice(i, 1);
      } else if (q.t > 8) {
        this.queue.splice(i, 1);
      } else if (!n && !q.rec.building) {
        titansOf(this.ctx)?.buildNear(q.rec, false);
      }
    }
  }

  /** A falling titan's trunk (a rod about its pivot, tilt θ from vertical) vs the W04 giants it may reach. */
  private stepFalls(dt: number): void {
    const G = this.ctx.terrain?.giants;
    for (let i = this.falls.length - 1; i >= 0; i--) {
      const f = this.falls[i];
      f.t += dt;
      const n = f.near;
      const sys = titansOf(this.ctx);
      if (!G || !sys || sys.recs.get(f.key)?.near !== n || f.t > 90 || (n.state === 'standing' && f.t > 20)) {
        this.falls.splice(i, 1);
        continue;
      }
      const sinT = Math.sin(n.theta);
      const cosT = Math.cos(n.theta);
      if (sinT > 0.05) {
        const s = n.site;
        const px = s.ax + n.dirX * s.R0 * 0.75;
        const pz = s.az + n.dirZ * s.R0 * 0.75;
        for (const o of f.cands) {
          if (f.struck.has(o.id)) continue;
          const rx = o.ax - px;
          const rz = o.az - pz;
          const along = rx * n.dirX + rz * n.dirZ;
          if (along <= 0 || along > s.H * sinT) continue;
          const side = rx * n.dirZ - rz * n.dirX;
          const reach = o.radius + s.R0 * 0.6;
          if (Math.abs(side) > reach) continue;
          // the rod's height above the giant's base at that distance
          if (n.baseY + (along * cosT) / sinT - o.ay > o.height * 0.9) continue;
          f.struck.add(o.id);
          const defl = Math.max(-0.35, Math.min(0.35, (side / Math.max(1, reach)) * 0.35));
          if (G.strike(o.id, n.dirX + n.dirZ * defl, n.dirZ - n.dirX * defl, 2.5)) {
            this.hits++;
            this.ctx.events.emit('toast', { text: `🌳 ${s.name} comes down on a giant: it goes too`, ms: 3500 });
          }
        }
      }
      if (n.down) this.falls.splice(i, 1);
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clear();
  }
}
