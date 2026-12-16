import { registry, type SpawnableDef } from '../../game/registry';

/** G04 · Words of the `spawn` command and the spawnable resolver (pure: no ctx). */

export type Formation = 'auto' | 'line' | 'grid' | 'ring' | 'scatter';
export type Placement = 'front' | 'crosshair' | 'map' | 'sky' | 'at';

export const FORMATIONS: readonly Formation[] = ['auto', 'line', 'grid', 'ring', 'scatter'];

/** What a `spawn …` line asks for (every field optional except the query). */
export interface SpawnArgs {
  query: string;
  count?: number;
  formation?: Formation;
  /** front (default) · crosshair · map (pick on the map) · at (ABSOLUTE x/z) · sky = above the target. */
  how?: Placement;
  /** The target in ABSOLUTE coordinates (`at X Z`, a map pick). */
  at?: { ax: number; az: number };
  ahead?: number;
  sky?: boolean;
  skyH?: number;
  moving?: boolean;
  toward?: boolean;
  /** m/s */
  speed?: number;
  /** Degrees, the game's yaw (0 = +Z). Bookmark lines restore it. */
  yaw?: number;
  seed?: number;
  quiet?: boolean;
}

const num = (s: string | undefined): number => (s === undefined ? NaN : parseFloat(s));
const isNum = (s: string | undefined): boolean => s !== undefined && /^-?\d+(\.\d+)?$/.test(s);

/**
 * `spawn <id|name> [xN] [line|grid|ring|scatter] [ahead M | crosshair | at X Z | map] [sky [H]] [moving [toward]]
 * [toward] [speed V [kmh]] [yaw D] [seed S] [quiet]` → SpawnArgs. Words that are not options form the query (so
 * names with spaces work: `spawn fuel tanker x5`). Returns an error string on a malformed option.
 */
export function parseSpawnArgs(args: readonly string[]): SpawnArgs | string {
  const out: SpawnArgs = { query: '' };
  const q: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^x\d+$/.test(a)) {
      out.count = parseInt(a.slice(1), 10);
      continue;
    }
    if (a === 'x' && isNum(args[i + 1])) {
      out.count = Math.round(num(args[++i]));
      continue;
    }
    if ((FORMATIONS as readonly string[]).includes(a) || a === 'wall' || a === 'circle' || a === 'random' || a === 'row') {
      out.formation = a === 'wall' || a === 'row' ? 'line' : a === 'circle' ? 'ring' : a === 'random' ? 'scatter' : (a as Formation);
      continue;
    }
    switch (a) {
      case 'ahead':
      case 'front':
        if (isNum(args[i + 1])) out.ahead = num(args[++i]);
        if (out.how !== 'at' && out.how !== 'map') out.how = 'front';
        continue;
      case 'crosshair':
      case 'aim':
      case 'centre':
      case 'center':
        out.how = 'crosshair';
        continue;
      case 'map':
      case 'pick':
        out.how = 'map';
        continue;
      case 'at': {
        if (!isNum(args[i + 1]) || !isNum(args[i + 2])) return 'error: spawn … at <X> <Z> (absolute coordinates)';
        out.at = { ax: num(args[i + 1]), az: num(args[i + 2]) };
        out.how = 'at';
        i += 2;
        continue;
      }
      case 'sky':
      case 'rain':
      case 'drop':
        out.sky = true;
        if (isNum(args[i + 1])) out.skyH = Math.max(5, num(args[++i]));
        continue;
      case 'moving':
      case 'move':
      case 'driving':
        out.moving = true;
        continue;
      case 'toward':
      case 'towards':
      case 'oncoming':
      case 'me':
        out.moving = true;
        out.toward = true;
        continue;
      case 'still':
      case 'static':
        out.moving = false;
        out.toward = false;
        continue;
      case 'speed': {
        if (!isNum(args[i + 1])) return 'error: spawn … speed <m/s> (or speed 100 kmh)';
        let v = num(args[++i]);
        if (args[i + 1] === 'kmh' || args[i + 1] === 'km/h') {
          v /= 3.6;
          i++;
        } else if (args[i + 1] === 'mph') {
          v *= 0.44704;
          i++;
        } else if (args[i + 1] === 'ms' || args[i + 1] === 'm/s') i++;
        out.speed = Math.max(0, Math.min(400, v));
        out.moving = true;
        continue;
      }
      case 'yaw':
      case 'heading':
        if (isNum(args[i + 1])) out.yaw = num(args[++i]);
        continue;
      case 'seed':
        if (isNum(args[i + 1])) out.seed = Math.floor(Math.abs(num(args[++i])));
        continue;
      case 'quiet':
        out.quiet = true;
        continue;
      case 'here':
        out.how = 'front';
        out.ahead = 0;
        continue;
    }
    q.push(a);
  }
  out.query = q.join(' ').trim();
  return out;
}

/** Kind words → candidate ids (first registered wins) or id prefixes (ending with '.'). */
const KIND: Record<string, readonly string[]> = {
  car: ['fleet.random', 'god.dumb-car.coupe', 'fleet.'],
  cars: ['fleet.random', 'god.dumb-car.coupe', 'fleet.'],
  vehicle: ['fleet.random', 'fleet.'],
  truck: ['trucks.ai.tanker', 'trucks.ai.', 'trucks.', 'fleet.'],
  trucks: ['trucks.ai.tanker', 'trucks.ai.', 'trucks.'],
  tanker: ['trucks.ai.tanker', 'fleet.tanker'],
  'fuel tanker': ['trucks.ai.tanker', 'fleet.tanker'],
  plane: ['plane.jumbo', 'plane.airliner', 'plane.'],
  planes: ['plane.jumbo', 'plane.airliner', 'plane.'],
  airliner: ['plane.airliner', 'plane.jumbo', 'plane.'],
  jet: ['jet.viper', 'jet.'],
  crate: ['god.crate'],
  crates: ['god.crate'],
  box: ['god.crate'],
  boxes: ['god.crate'],
  tnt: ['god.crate-tnt'],
  ramp: ['god.ramp'],
  kicker: ['god.ramp'],
  crowd: ['god.crowd'],
  people: ['god.crowd', 'person.'],
  person: ['person.idle', 'person.'],
  bomb: ['blast.medium', 'blast.'],
  explosion: ['blast.medium', 'blast.'],
  barrel: ['barrel.explosive', 'damage.gastank'],
  barrels: ['barrel.explosive', 'damage.gastank'],
  meteor: ['meteor.medium', 'meteor.'],
  nuke: ['blast.nuke'],
};

const pick = (all: readonly SpawnableDef[], cands: readonly string[]): SpawnableDef | undefined => {
  for (const c of cands) {
    const hit = c.endsWith('.') ? all.find((s) => s.id.startsWith(c)) : all.find((s) => s.id === c);
    if (hit) return hit;
  }
  return undefined;
};

/**
 * A spawnable from what a player / script typed: exact id → kind words (car, truck, tanker, crate, plane…) → scored
 * match on id segments (`truck.tanker` → trucks.ai.tanker: segment prefixes count, the last segment most) and names.
 */
export function resolveSpawnable(query: string): SpawnableDef | undefined {
  const q = query.toLowerCase().trim();
  if (!q) return undefined;
  const all = registry.spawnables();
  const exact = all.find((s) => s.id === q);
  if (exact) return exact;
  const kind = KIND[q];
  if (kind) {
    const k = pick(all, kind);
    if (k) return k;
  }
  const qs = q.split(/[.\s]+/).filter(Boolean);
  const last = qs[qs.length - 1] ?? q;
  let best: SpawnableDef | undefined;
  let bestS = 0;
  for (const s of all) {
    const id = s.id.toLowerCase();
    const name = s.name.toLowerCase();
    const segs = id.split(/[.]/);
    let sc = 0;
    if (id.endsWith('.' + q)) sc += 90;
    if (id.startsWith(q + '.')) sc += 45;
    if (name === q) sc += 95;
    else if (new RegExp(`(^|\\W)${escapeRe(q)}`).test(name)) sc += 35;
    if (segs[segs.length - 1] === last || segs[segs.length - 1].split('-')[0] === last) sc += 55;
    // every typed segment is a prefix of some id segment (truck → trucks, dumb → dumb-car)
    if (qs.length > 1 && qs.every((w) => segs.some((g) => g.startsWith(w) || w.startsWith(g)))) sc += 40;
    if (sc === 0 && id.includes(q)) sc += 15;
    if (sc === 0 && name.includes(q)) sc += 10;
    if (sc > bestS || (sc === bestS && sc > 0 && best && id.length < best.id.length)) {
      bestS = sc;
      best = s;
    }
  }
  return bestS > 0 ? best : undefined;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Sky planes / helicopters fly in (they keep their own speed, at your height when you fly). Parked jets don't. */
export function isAirSpawnable(d: SpawnableDef): boolean {
  return /^(plane|heli|airship|blimp)\./.test(d.id) || /sky plane|helicop|airship/i.test(d.group);
}

/** One-shot effects (explosions, meteors, strikes): no ONCOMING motion, no spawn puff. */
export function isEffectSpawnable(d: SpawnableDef): boolean {
  return /^(blast|shockwave|meteor|lightning|strike|traffic)\./.test(d.id) || /explosion|meteor|disaster|airstrike|traffic/i.test(d.group);
}
