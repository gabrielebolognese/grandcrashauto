import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { EC, type RaiseSize } from './config';
import type { VolcanoRec, VolcanoSource, VolcanoState } from './types';

/**
 * E01 · where the volcanoes come from.
 *  - B09 (`ctx.features.volcanoes`, T3) when it exists: wrapped duck-typed (its records are ABSOLUTE).
 *    TODO(B09): replace the duck typing with B09's real types when it lands.
 *  - Until then (and for god-mode "raise a volcano" anywhere): LocalVolcanoes, real cones cut into the terrain with
 *    W06 runtime modifiers (3 stacked mounds = a concave stratovolcano profile + a crater). Height queries, tiles and
 *    collider chunks all see them (workers regenerate); a full world restore heals the terrain, so the records go too.
 * Fall lines (rim → base → steepest descent) are computed here for both sources when B09 has none, sliced through
 * ctx.tasks (≈ 3 k terrain probes per volcano).
 */

const NAMES = [
  'Mount Cinder', 'Ashfang', 'Pyre Peak', 'Mount Ember', 'Smokecrown', 'Kilnback', 'Mount Brimstone', 'Scoria Dome',
  'Redmaw', 'Mount Tephra', 'Hearthstone', 'Old Furnace', 'Mount Clinker', 'Blackspire', 'Sulfur Throne', 'Mount Obsidian',
];
const ISLE_NAMES = [
  'Ember Isle', 'Cinder Key', 'Smoke Atoll', 'Ashreef', 'Pumice Rock', 'Firewater Isle', 'Scoria Key', 'Steamhaven',
  'Kettle Island', 'Brimstone Cay', 'Redwater Isle', 'Coalbank', 'Sulfur Skerry', 'Hissing Rock', 'Lantern of Ash', 'Boilmouth',
];

const rectDist = (x: number, z: number, b: { minX: number; maxX: number; minZ: number; maxZ: number }): number => {
  const dx = Math.max(b.minX - x, 0, x - b.maxX);
  const dz = Math.max(b.minZ - z, 0, z - b.maxZ);
  if (dx > 0 || dz > 0) return Math.sqrt(dx * dx + dz * dz);
  return -Math.min(x - b.minX, b.maxX - x, z - b.minZ, b.maxZ - z);
};

/** Distance (m) from an ABSOLUTE point to the city / airport flat zones (where W06 modifiers are ignored). */
export function flatZoneDist(ax: number, az: number): number {
  const W = CONFIG.world;
  return Math.min(rectDist(ax, az, W.cityBounds), rectDist(ax, az, W.airportBounds));
}

/** Ground height at an ABSOLUTE point (world + terrain, modifiers included). */
export function groundAbs(ctx: GameContext, ax: number, az: number): number {
  const off = ctx.origin.offset;
  try {
    const g = ctx.world.groundHeightAt(ax - off.x, az - off.z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

/** Water depth (m) at an ABSOLUTE point (0 = dry). */
export function waterDepthAbs(ctx: GameContext, ax: number, az: number): number {
  const off = ctx.origin.offset;
  try {
    const w = ctx.terrain?.waterInfo?.(ax - off.x, az - off.z);
    return w && w.kind !== 'none' && w.depth > 0 ? w.depth : 0;
  } catch {
    return 0;
  }
}

interface LocalExtra {
  rec: VolcanoRec;
  vents: number[];
  lines: number[][] | null;
  lineJob: boolean;
  /** Modifier sources this cone added (eviction check). */
  mods: { kind: 'crater' | 'trench' | 'mound'; ax: number; az: number; r: number; depth: number; rim?: number; source: string; shade?: number }[];
  blown: boolean;
}

/**
 * Fall lines: 8 rim-to-base polylines (ABSOLUTE x, y, z), then steepest descent until the slope flattens, water or
 * `runout` m. A generator: yields every few steps (each step = 5 terrain probes).
 */
export function* fallLinesJob(ctx: GameContext, rec: VolcanoRec, out: number[][]): Generator<void, void, void> {
  const STEP = 140;
  const runout = EC.flow.runout;
  const maxSteps = Math.ceil(runout / STEP) + 4;
  const n = 8;
  for (let k = 0; k < n; k++) {
    const a = ((k + 0.5) / n) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
    let dx = Math.sin(a), dz = Math.cos(a);
    let x = rec.ax + dx * rec.craterR * 1.15;
    let z = rec.az + dz * rec.craterR * 1.15;
    const line: number[] = [x, groundAbs(ctx, x, z), z];
    let run = 0, flat = 0;
    for (let s = 0; s < maxSteps; s++) {
      const e = 35;
      const hx0 = groundAbs(ctx, x - e, z), hx1 = groundAbs(ctx, x + e, z);
      const hz0 = groundAbs(ctx, x, z - e), hz1 = groundAbs(ctx, x, z + e);
      const gx = (hx1 - hx0) / (2 * e), gz = (hz1 - hz0) / (2 * e);
      const g = Math.sqrt(gx * gx + gz * gz);
      if (g > 0.017) {
        // downhill, smoothed with the previous heading (no zig-zag across a gully floor)
        const ux = -gx / g, uz = -gz / g;
        const w = g > 0.08 ? 0.6 : 0.35;
        dx = dx * (1 - w) + ux * w;
        dz = dz * (1 - w) + uz * w;
        const l = Math.sqrt(dx * dx + dz * dz) || 1;
        dx /= l;
        dz /= l;
        flat = 0;
      } else if (++flat > 6) break;
      x += dx * STEP;
      z += dz * STEP;
      run += STEP;
      line.push(x, groundAbs(ctx, x, z), z);
      if (waterDepthAbs(ctx, x, z) > 1.5 || run >= runout) break;
      if ((s & 3) === 3) yield;
    }
    out.push(line);
    yield;
  }
}

export class LocalVolcanoes implements VolcanoSource {
  readonly kind = 'local' as const;
  private list: LocalExtra[] = [];
  private seq = 0;

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.list.length;
  }

  all(): VolcanoRec[] {
    return this.list.map((e) => e.rec);
  }

  near(ax: number, az: number, r: number): VolcanoRec[] {
    const out: { rec: VolcanoRec; d: number }[] = [];
    for (const e of this.list) {
      const d = Math.sqrt((e.rec.ax - ax) ** 2 + (e.rec.az - az) ** 2);
      if (d <= r) out.push({ rec: e.rec, d });
    }
    out.sort((a, b) => a.d - b.d);
    return out.map((o) => o.rec);
  }

  get(id: string): VolcanoRec | null {
    return this.list.find((e) => e.rec.id === id)?.rec ?? null;
  }

  setState(id: string, s: VolcanoState): void {
    const e = this.list.find((x) => x.rec.id === id);
    if (e && !(e.rec.state === 'blown' && s !== 'dormant')) e.rec.state = s;
  }

  ventPoints(id: string): number[] {
    return this.list.find((x) => x.rec.id === id)?.vents ?? [];
  }

  fallLines(id: string): number[][] | null {
    const e = this.list.find((x) => x.rec.id === id);
    if (!e) return null;
    if (e.lines) return e.lines;
    if (!e.lineJob) {
      e.lineJob = true;
      const out: number[][] = [];
      const it = fallLinesJob(this.ctx, e.rec, out);
      this.ctx.tasks.enqueue('eruption', () => {
        try {
          if (!it.next().done) return false;
        } catch (err) {
          reportError('[eruption] fall lines failed', err);
        }
        e.lines = out;
        return true;
      });
    }
    return null;
  }

  /**
   * Raise a cone centred at an ABSOLUTE point. Sizes from CONFIG.features.eruption.raise. Refused (null) inside or
   * too close to the city / airport flat zones (W06 ignores modifiers there) or right under the player.
   */
  raise(ax: number, az: number, size: RaiseSize = 'big'): VolcanoRec | null {
    const T = this.ctx.terrain;
    if (!T?.addModifier) return null;
    const [R, H, cr] = EC.raise[size] ?? EC.raise.big;
    if (flatZoneDist(ax, az) < R * 1.02) return null;
    for (const e of this.list) {
      const d = Math.sqrt((e.rec.ax - ax) ** 2 + (e.rec.az - az) ** 2);
      if (d < (R + e.rec.coneR) * 0.75) return null; // overlapping cones would stack into a mess
    }
    const id = `v${++this.seq}`;
    // natural ground: the base = the mean of a ring at 0.9 R (the mounds add on top of whatever is there)
    let ring = 0;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      ring += groundAbs(this.ctx, ax + Math.sin(a) * R * 0.9, az + Math.cos(a) * R * 0.9);
    }
    const baseY = ring / 8;
    const src = `eruption:${id}`;
    // concave stratovolcano: broad base + mid cone + steep summit (sum = H at the centre) + the crater
    const mods: LocalExtra['mods'] = [
      { kind: 'mound', ax, az, r: R, depth: H * 0.45, source: src, shade: 1 },
      { kind: 'mound', ax, az, r: R * 0.55, depth: H * 0.35, source: src },
      { kind: 'mound', ax, az, r: R * 0.28, depth: H * 0.25, source: src },
      // E02: a deep bowl (0.85 cr) with a lava lake filling its lower 30 % (the dive needs a lake to hit)
      { kind: 'crater', ax, az, r: cr, depth: cr * 0.85, rim: cr * 0.12, source: src },
    ];
    for (const m of mods) T.addModifier(m);
    // an island when the sea (or a big lake) surrounds most of the footprint (O02-style volcanic island)
    let wet = 0;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      if (waterDepthAbs(this.ctx, ax + Math.sin(a) * R * 1.05, az + Math.cos(a) * R * 1.05) > 2) wet++;
    }
    const isle = wet >= 6;
    const names = isle ? ISLE_NAMES : NAMES;
    const rec: VolcanoRec = {
      id,
      name: names[(Math.abs(Math.floor(ax / 97) * 31 + Math.floor(az / 89) * 17) + this.seq) % names.length],
      ax,
      az,
      baseY,
      coneR: R,
      peakY: 0,
      craterR: cr,
      rimY: 0,
      craterFloorY: 0,
      lavaY: 0,
      state: 'dormant',
      sectors: false,
      island: isle,
      local: true,
      source: 'local',
    };
    this.measure(rec);
    const vents: number[] = [];
    for (let k = 0; k < 6; k++) {
      const a = ((k + Math.random() * 0.6) / 6) * Math.PI * 2;
      const u = 0.18 + Math.random() * 0.2;
      const x = ax + Math.sin(a) * R * u, z = az + Math.cos(a) * R * u;
      vents.push(x, groundAbs(this.ctx, x, z), z);
    }
    this.list.push({ rec, vents, lines: null, lineJob: false, mods, blown: false });
    return rec;
  }

  /** Crater geometry from the live terrain (after the modifiers). */
  private measure(rec: VolcanoRec): void {
    let rim = -Infinity;
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      rim = Math.max(rim, groundAbs(this.ctx, rec.ax + Math.sin(a) * rec.craterR, rec.az + Math.cos(a) * rec.craterR));
    }
    rec.rimY = rim;
    rec.peakY = rim;
    rec.craterFloorY = groundAbs(this.ctx, rec.ax, rec.az);
    rec.lavaY = rec.craterFloorY + 0.3 * Math.max(0, rim - rec.craterFloorY);
  }

  /** The summit detonates: a caldera (two craters: wide + inner, so the floor is a bowl, not a central bump). */
  blowApart(id: string, _dirX: number, _dirZ: number): boolean {
    const e = this.list.find((x) => x.rec.id === id);
    const T = this.ctx.terrain;
    if (!e || e.blown || !T?.addModifier) return false;
    const r = e.rec;
    const H = Math.max(200, r.peakY - r.baseY);
    const src = `eruption:${r.id}:caldera`;
    const a = { kind: 'crater' as const, ax: r.ax, az: r.az, r: r.coneR * 0.38, depth: H * 0.55, rim: H * 0.08, source: src };
    const b = { kind: 'crater' as const, ax: r.ax, az: r.az, r: r.coneR * 0.2, depth: H * 0.25, rim: 0, source: src };
    T.addModifier(a);
    T.addModifier(b);
    e.mods.push(a, b);
    e.blown = true;
    r.craterR = r.coneR * 0.36;
    this.measure(r);
    r.state = 'blown';
    e.lines = null; // the summit changed: fall lines start at the new rim
    e.lineJob = false;
    return true;
  }

  /** Re-add a cone's modifiers when W06 evicted some (≤ 96 live, the oldest goes). Returns how many came back. */
  heal(id: string): number {
    const e = this.list.find((x) => x.rec.id === id);
    const T = this.ctx.terrain;
    if (!e || !T?.addModifier || !T.modifiers) return 0;
    const live = T.modifiers();
    let n = 0;
    for (const m of e.mods) {
      if (live.some((l) => l.source === m.source && l.kind === m.kind && Math.abs(l.r - m.r) < 0.5 && Math.abs(l.depth - m.depth) < 0.5)) continue;
      T.addModifier(m);
      n++;
    }
    if (n) this.measure(e.rec);
    return n;
  }

  /** World restore healed the terrain (W06 clearModifiers): every raised cone is gone. */
  clear(): void {
    this.list.length = 0;
  }

  remove(id: string): boolean {
    const i = this.list.findIndex((x) => x.rec.id === id);
    if (i < 0) return false;
    this.list.splice(i, 1);
    return true;
  }
}

// ── B09 (T3) wrapper: duck-typed until it lands ──
type B09Like = {
  near?(x: number, z: number, r: number): unknown;
  get?(id: string): unknown;
  setState?(id: string, s: string): void;
  ventPoints?(id: string): unknown;
  fallLines?(id: string): unknown;
  blowApart?(id: string, dir: { x: number; z: number }): unknown;
};

const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/** Normalise one B09 record into E01's shape (null when it isn't one). */
function fromB09(o: unknown): VolcanoRec | null {
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  const id = r.id;
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  const ax = num(r.ax, NaN), az = num(r.az, NaN);
  if (!Number.isFinite(ax) || !Number.isFinite(az)) return null;
  const peakY = num(r.peakY, 2000);
  const rimY = num(r.rimY, peakY);
  const floor = num(r.craterFloorY, rimY - 150);
  const st = r.state;
  return {
    id: String(id),
    name: typeof r.name === 'string' ? r.name : `Volcano ${String(id)}`,
    ax,
    az,
    baseY: num(r.baseY, 0),
    coneR: num(r.coneR, 6000),
    peakY,
    craterR: num(r.craterR, 400),
    rimY,
    craterFloorY: floor,
    lavaY: num(r.lavaY, floor + 20),
    state: st === 'rumbling' || st === 'erupting' || st === 'blown' ? st : 'dormant',
    sectors: r.sectors !== false && r.island !== true,
    island: r.island === true || r.type === 'volcanic',
    local: false,
    source: 'b09',
  };
}

/** B09's volcanoes, or null when B09 isn't loaded. Lines / vents fall back to E01's own computation. */
export class B09Volcanoes implements VolcanoSource {
  readonly kind = 'b09' as const;
  private lines = new Map<string, { lines: number[][] | null; job: boolean }>();

  constructor(private ctx: GameContext) {}

  private api(): B09Like | null {
    const v = (this.ctx.features as unknown as { volcanoes?: B09Like }).volcanoes;
    return v && typeof v.near === 'function' ? v : null;
  }

  get available(): boolean {
    return !!this.api();
  }

  near(ax: number, az: number, r: number): VolcanoRec[] {
    const v = this.api();
    if (!v?.near) return [];
    try {
      const list = v.near(ax, az, r);
      if (!Array.isArray(list)) return [];
      const out: VolcanoRec[] = [];
      for (const o of list) {
        const rec = fromB09(o);
        if (rec) out.push(rec);
      }
      out.sort((a, b) => (a.ax - ax) ** 2 + (a.az - az) ** 2 - ((b.ax - ax) ** 2 + (b.az - az) ** 2));
      return out;
    } catch (err) {
      reportError('[eruption] volcanoes.near threw', err);
      return [];
    }
  }

  get(id: string): VolcanoRec | null {
    try {
      return fromB09(this.api()?.get?.(id));
    } catch {
      return null;
    }
  }

  setState(id: string, s: VolcanoState): void {
    try {
      this.api()?.setState?.(id, s);
    } catch (err) {
      reportError('[eruption] volcanoes.setState threw', err);
    }
  }

  ventPoints(id: string): number[] {
    try {
      const v = this.api()?.ventPoints?.(id);
      if (Array.isArray(v)) {
        const out: number[] = [];
        for (const p of v) {
          if (typeof p === 'number') out.push(p);
          else if (p && typeof p === 'object') {
            const q = p as Record<string, unknown>;
            out.push(num(q.ax ?? q.x), num(q.y ?? q.ay), num(q.az ?? q.z));
          }
        }
        if (out.length >= 3) return out;
      }
    } catch {
      /* fall through */
    }
    const r = this.get(id);
    if (!r) return [];
    const out: number[] = [];
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2 + 0.4;
      const x = r.ax + Math.sin(a) * r.coneR * 0.3, z = r.az + Math.cos(a) * r.coneR * 0.3;
      out.push(x, groundAbs(this.ctx, x, z), z);
    }
    return out;
  }

  fallLines(id: string): number[][] | null {
    try {
      const v = this.api()?.fallLines?.(id);
      if (Array.isArray(v) && v.length) {
        const out: number[][] = [];
        for (const line of v) {
          if (!Array.isArray(line)) continue;
          const flat: number[] = [];
          for (const p of line) {
            if (typeof p === 'number') flat.push(p);
            else if (p && typeof p === 'object') {
              const q = p as Record<string, unknown>;
              flat.push(num(q.ax ?? q.x), num(q.y ?? q.ay), num(q.az ?? q.z));
            }
          }
          if (flat.length >= 6) out.push(flat);
        }
        if (out.length) return out;
      }
    } catch {
      /* fall back to our own */
    }
    let e = this.lines.get(id);
    if (!e) this.lines.set(id, (e = { lines: null, job: false }));
    if (e.lines) return e.lines;
    const rec = this.get(id);
    if (!rec || e.job) return null;
    e.job = true;
    const out: number[][] = [];
    const it = fallLinesJob(this.ctx, rec, out);
    const entry = e;
    this.ctx.tasks.enqueue('eruption', () => {
      try {
        if (!it.next().done) return false;
      } catch (err) {
        reportError('[eruption] fall lines failed', err);
      }
      entry.lines = out;
      return true;
    });
    return null;
  }

  blowApart(id: string, dirX: number, dirZ: number): boolean {
    try {
      const r = this.api()?.blowApart?.(id, { x: dirX, z: dirZ });
      this.lines.delete(id);
      return r !== false;
    } catch (err) {
      reportError('[eruption] volcanoes.blowApart threw', err);
      return false;
    }
  }
}

// ── O02 (T3) volcanic islands: `ctx.terrain.islandsInRect` (src/terrain/gen/islands.ts, ABSOLUTE records) ──
// Read duck-typed so `?no=islands` / a terrain without it just yields no island volcanoes.
type IslandsLike = { islandsInRect?(minX: number, minZ: number, maxX: number, maxZ: number, seed?: number): unknown };

/**
 * O02's volcanic islands wrapped into E01 records (cone R 600–1500 m, peak 300–900 m, no summit sectors): the crater
 * and the seabed are measured from the live terrain once per island; a paroxysm cuts E01's own W06 caldera.
 */
export class O02Volcanoes implements VolcanoSource {
  readonly kind = 'o02' as const;
  private recs = new Map<string, VolcanoRec>();
  private lines = new Map<string, { lines: number[][] | null; job: boolean }>();
  private blown = new Set<string>();

  constructor(private ctx: GameContext) {}

  private api(): IslandsLike | null {
    const t = this.ctx.terrain as unknown as IslandsLike | undefined;
    if (t && typeof t.islandsInRect === 'function') return t;
    const f = (this.ctx.features as unknown as { islands?: IslandsLike }).islands;
    return f && typeof f.islandsInRect === 'function' ? f : null;
  }

  get available(): boolean {
    return !!this.api();
  }

  near(ax: number, az: number, r: number): VolcanoRec[] {
    const api = this.api();
    if (!api?.islandsInRect) return [];
    let list: unknown;
    try {
      list = api.islandsInRect(ax - r, az - r, ax + r, az + r, CONFIG.game.seed);
    } catch (err) {
      reportError('[eruption] islandsInRect threw', err);
      return [];
    }
    if (!Array.isArray(list)) return [];
    const out: VolcanoRec[] = [];
    for (const o of list) {
      if (!o || typeof o !== 'object') continue;
      const q = o as Record<string, unknown>;
      if (q.type !== 'volcanic') continue;
      const x = num(q.ax, NaN), z = num(q.az, NaN);
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      if ((x - ax) ** 2 + (z - az) ** 2 > r * r) continue;
      const id = `isle-${String(q.key ?? `${Math.round(x)}_${Math.round(z)}`)}`;
      let rec = this.recs.get(id);
      if (!rec) {
        const R = Math.max(300, num(q.R, 1000));
        // O02 gives the crater exactly (m above sea level = y 0); probe the live terrain only if a field is missing
        const cr = num(q.craterR, 0) > 0 ? num(q.craterR, 0) : Math.max(60, Math.min(200, R * 0.11));
        let sea = 0;
        for (let k = 0; k < 8; k++) {
          const a = (k / 8) * Math.PI * 2;
          sea += groundAbs(this.ctx, x + Math.sin(a) * R * 1.08, z + Math.cos(a) * R * 1.08);
        }
        let rim = num(q.rimY, NaN);
        if (!(rim > 0)) {
          rim = -Infinity;
          for (let k = 0; k < 6; k++) {
            const a = (k / 6) * Math.PI * 2;
            rim = Math.max(rim, groundAbs(this.ctx, x + Math.sin(a) * cr, z + Math.cos(a) * cr));
          }
        }
        let floor = num(q.floorY, NaN);
        if (!Number.isFinite(floor) || floor >= rim) floor = groundAbs(this.ctx, x, z);
        rec = {
          id,
          name: typeof q.name === 'string' ? q.name : `Isle ${String(q.key ?? id)}`,
          ax: x,
          az: z,
          baseY: sea / 8,
          coneR: R,
          peakY: Math.max(rim, num(q.peak, rim)),
          craterR: cr,
          rimY: rim,
          craterFloorY: floor,
          lavaY: floor + 0.3 * Math.max(0, rim - floor),
          state: 'dormant',
          sectors: false,
          island: true,
          local: false,
          source: 'o02',
        };
        this.recs.set(id, rec);
      }
      out.push(rec);
    }
    return out;
  }

  get(id: string): VolcanoRec | null {
    return this.recs.get(id) ?? null;
  }

  setState(id: string, s: VolcanoState): void {
    const r = this.recs.get(id);
    if (r && !(r.state === 'blown' && s !== 'dormant')) r.state = s;
  }

  ventPoints(id: string): number[] {
    const r = this.recs.get(id);
    if (!r) return [];
    const out: number[] = [];
    for (let k = 0; k < 5; k++) {
      const a = (k / 5) * Math.PI * 2 + 0.3;
      const x = r.ax + Math.sin(a) * r.coneR * 0.3, z = r.az + Math.cos(a) * r.coneR * 0.3;
      out.push(x, groundAbs(this.ctx, x, z), z);
    }
    return out;
  }

  fallLines(id: string): number[][] | null {
    let e = this.lines.get(id);
    if (!e) this.lines.set(id, (e = { lines: null, job: false }));
    if (e.lines) return e.lines;
    const rec = this.recs.get(id);
    if (!rec || e.job) return null;
    e.job = true;
    const out: number[][] = [];
    const it = fallLinesJob(this.ctx, rec, out);
    const entry = e;
    this.ctx.tasks.enqueue('eruption', () => {
      try {
        if (!it.next().done) return false;
      } catch (err) {
        reportError('[eruption] fall lines failed', err);
      }
      entry.lines = out;
      return true;
    });
    return null;
  }

  /** No summit sectors on an island: E01's caldera fallback (detonate) cuts the W06 crater when this says false. */
  blowApart(id: string, _dirX: number, _dirZ: number): boolean {
    const r = this.recs.get(id);
    if (!r || this.blown.has(id)) return false;
    this.blown.add(id);
    this.lines.delete(id);
    return false;
  }

  clear(): void {
    this.recs.clear();
    this.lines.clear();
    this.blown.clear();
  }
}
