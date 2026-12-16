/**
 * G06 · The layout model (JSON, versioned). Positions are metres RELATIVE to the anchor; the anchor is ABSOLUTE
 * (absolute = local + origin.offset), so a layout reopens in the same spot whatever the floating origin did.
 * Rotations in degrees ([yaw, pitch, roll]; yaw uses the game convention: 0 = +Z, + = toward +X), scale 0.1–10.
 */

export type Vec3 = [number, number, number];

export interface LayoutObject {
  /** Unique inside the layout. */
  id: number;
  /** Spawnable id (registry.spawnables()). */
  t: string;
  /** Metres relative to the anchor (LOCAL = anchor + p − origin.offset). */
  p: Vec3;
  /** Degrees: yaw, pitch, roll. */
  r: Vec3;
  /** Uniform scale or per axis, 0.1–10. */
  s: number | Vec3;
  /** Params: delay (s, effects), colour, behaviour… (what the spawnable understands). */
  o?: Record<string, unknown>;
  /** Group id (slice C). */
  g?: number;
}

export type WorldKind = 'earth' | 'flat';

export interface LayoutStart {
  /** Playable id (car, plane.viper, hero.ki, foot…). */
  playable: string;
  /** Relative to the anchor, like objects. */
  p: Vec3;
  /** Degrees, game convention. */
  yaw: number;
  /** m/s along the heading (0 = standing). */
  speed?: number;
}

export interface Layout {
  v: 1;
  name: string;
  world: { kind: WorldKind; flat?: string; seed: number; anchor: { ax: number; ay: number; az: number } };
  env?: { hours: number; weather: string; locked: boolean };
  start?: LayoutStart;
  objects: LayoutObject[];
  /** Other features' state (G05 crowd strokes…): registerLayoutPart(key, save, load). */
  extras?: Record<string, string>;
}

export function newLayout(name: string, ax: number, ay: number, az: number, seed: number, flat?: string | null): Layout {
  return {
    v: 1,
    name,
    world: { kind: flat ? 'flat' : 'earth', ...(flat ? { flat } : {}), seed, anchor: { ax: Math.round(ax), ay: Math.round(ay * 10) / 10, az: Math.round(az) } },
    objects: [],
  };
}

export function cloneObj(o: LayoutObject): LayoutObject {
  return {
    id: o.id,
    t: o.t,
    p: [o.p[0], o.p[1], o.p[2]],
    r: [o.r[0], o.r[1], o.r[2]],
    s: Array.isArray(o.s) ? [o.s[0], o.s[1], o.s[2]] : o.s,
    ...(o.o ? { o: { ...o.o } } : {}),
    ...(o.g !== undefined ? { g: o.g } : {}),
  };
}

export function cloneLayout(l: Layout): Layout {
  return {
    v: 1,
    name: l.name,
    world: { kind: l.world.kind, ...(l.world.flat ? { flat: l.world.flat } : {}), seed: l.world.seed, anchor: { ...l.world.anchor } },
    ...(l.env ? { env: { ...l.env } } : {}),
    ...(l.start ? { start: { ...l.start, p: [l.start.p[0], l.start.p[1], l.start.p[2]] as Vec3 } } : {}),
    objects: l.objects.map(cloneObj),
    ...(l.extras ? { extras: { ...l.extras } } : {}),
  };
}

/** Uniform scale factor (the mean of a per-axis scale). */
export function uniformScale(s: number | Vec3): number {
  return Array.isArray(s) ? (s[0] + s[1] + s[2]) / 3 : s;
}

export function clampScale(v: number, lo: number, hi: number): number {
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : 1;
}

/** Validate / repair a parsed layout (codes and saves from older builds). Returns null when it is not a layout. */
export function sanitizeLayout(x: unknown): Layout | null {
  if (!x || typeof x !== 'object') return null;
  const l = x as Partial<Layout>;
  if (!Array.isArray(l.objects) || !l.world || typeof l.world !== 'object') return null;
  const a = (l.world as Layout['world']).anchor ?? { ax: 0, ay: 0, az: 0 };
  const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const vec = (v: unknown, d = 0): Vec3 => (Array.isArray(v) ? [num(v[0], d), num(v[1], d), num(v[2], d)] : [d, d, d]);
  const out: Layout = {
    v: 1,
    name: typeof l.name === 'string' && l.name ? l.name.slice(0, 40) : 'layout',
    world: {
      kind: l.world.kind === 'flat' ? 'flat' : 'earth',
      ...(l.world.kind === 'flat' && typeof l.world.flat === 'string' ? { flat: l.world.flat } : {}),
      seed: num(l.world.seed, 0),
      anchor: { ax: num(a.ax), ay: num(a.ay), az: num(a.az) },
    },
    objects: [],
  };
  if (l.env && typeof l.env === 'object') out.env = { hours: num(l.env.hours, 12), weather: String(l.env.weather ?? 'clear'), locked: !!l.env.locked };
  if (l.start && typeof l.start === 'object' && typeof l.start.playable === 'string') {
    out.start = { playable: l.start.playable, p: vec(l.start.p), yaw: num(l.start.yaw), ...(num(l.start.speed) ? { speed: num(l.start.speed) } : {}) };
  }
  let maxId = 0;
  const seen = new Set<number>();
  for (const o of l.objects as unknown[]) {
    if (!o || typeof o !== 'object') continue;
    const ob = o as Partial<LayoutObject>;
    if (typeof ob.t !== 'string' || !ob.t) continue;
    let id = Math.floor(num(ob.id, 0));
    if (id <= 0 || seen.has(id)) id = 0;
    const s = Array.isArray(ob.s) ? vec(ob.s, 1) : num(ob.s, 1);
    const lo: LayoutObject = { id, t: ob.t, p: vec(ob.p), r: vec(ob.r), s };
    if (ob.o && typeof ob.o === 'object') lo.o = { ...(ob.o as Record<string, unknown>) };
    if (typeof ob.g === 'number') lo.g = ob.g;
    if (id) {
      seen.add(id);
      maxId = Math.max(maxId, id);
    }
    out.objects.push(lo);
  }
  for (const o of out.objects) if (!o.id) o.id = ++maxId;
  if (l.extras && typeof l.extras === 'object') {
    const ex: Record<string, string> = {};
    for (const [k, v] of Object.entries(l.extras)) if (typeof v === 'string') ex[k] = v;
    if (Object.keys(ex).length) out.extras = ex;
  }
  return out;
}
