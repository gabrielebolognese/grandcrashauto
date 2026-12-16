import type { GameContext } from '../../game/contracts';
import { DENSITIES, TRAFFIC, type TrafficDensity } from './config';
import type { KindId } from './kinds';
import type { TrafficSystem } from './TrafficSystem';

/** Video-maker commands for R04 (registered in index.ts). */

export const CARS_DOC =
  'cars [off|light|normal|rush|jam|stats|clear] · road traffic density (cars per km per lane 0/4/9/18/60, jam = everybody crawls) · "cars" alone = stats · "cars clear" tows every wreck · "cars crush [n 8] [r 80]" = the n nearest cars within r m stamped flat one after another (35 % height, glass out, tyres flat, dead wrecks you can drive over)';
export const JAM_DOC = 'jam [here|highway|at X Z] [length 1500] · a traffic jam ahead of you on your road (or the nearest highway / an ABSOLUTE point)';
export const CONVOY_DOC = 'convoy <tankers|trucks|carriers|buses|vans> [n 6] [at highway|here] · a truck convoy in the right lane ahead of you';
export const PILEUP_DOC = 'pileup [setup] · fog + rush-hour highway + a jackknifed tanker 400 m ahead of you: drive into the chain reaction';

const KIND_ALIAS: Record<string, KindId> = {
  tanker: 'tanker', tankers: 'tanker', fuel: 'tanker',
  truck: 'semi', trucks: 'semi', semi: 'semi', semis: 'semi', lorry: 'semi',
  carrier: 'carrier', carriers: 'carrier', 'car-carrier': 'carrier',
  bus: 'bus', buses: 'bus', coach: 'bus',
  van: 'van', vans: 'van', box: 'box', delivery: 'box',
};

function where(args: string[]): string {
  const i = args.indexOf('at');
  if (i >= 0) {
    const x = Number(args[i + 1]), z = Number(args[i + 2]);
    if (Number.isFinite(x) && Number.isFinite(z)) return `at ${x} ${z}`;
    if (args[i + 1] === 'highway') return 'highway';
  }
  if (args.includes('highway')) return 'highway';
  return 'here';
}

function num(args: string[], key: string, def: number): number {
  const i = args.indexOf(key);
  if (i >= 0 && Number.isFinite(Number(args[i + 1]))) return Number(args[i + 1]);
  for (const a of args) if (/^\d+(\.\d+)?$/.test(a)) return Number(a);
  return def;
}

export function runCars(sys: TrafficSystem, args: string[]): string {
  const w = args[0] ?? 'stats';
  if (w === 'stats' || w === 'stat' || w === '') return sys.describe();
  if (w === 'clear') return `cars: towed ${sys.clearWrecks()} wrecks`;
  if (w === 'crush' || w === 'flatten' || w === 'squash') {
    // R04 crush: "cars crush [n] [r]" (or "cars crush all": every car within r)
    const nums = args.slice(1).filter((a) => /^\d+(\.\d+)?$/.test(a)).map(Number);
    const n = args.includes('all') ? 9999 : Math.max(1, Math.min(200, nums[0] ?? 8));
    const r = Math.max(5, Math.min(1500, nums[args.includes('all') ? 0 : 1] ?? 80));
    const q = sys.crushNear(n, r);
    return q ? `cars: ${q} car${q === 1 ? '' : 's'} within ${Math.round(r)} m about to be stamped flat (nearest first)` : `error: no traffic within ${Math.round(r)} m to crush (cars rush, or drive onto a busy road)`;
  }
  if (w === 'pause' || w === 'resume') {
    TRAFFIC.paused = w === 'pause';
    return `cars ${w}d`;
  }
  if ((DENSITIES as readonly string[]).includes(w)) {
    sys.setDensity(w as TrafficDensity);
    return `cars ${w} (${TRAFFIC.perKm[w as TrafficDensity]} per km per lane)`;
  }
  return 'error: ' + CARS_DOC;
}

export function runJam(sys: TrafficSystem, args: string[]): string {
  return sys.spawnJam(where(args), Math.max(100, Math.min(4000, num(args, 'length', 1500))));
}

export function runConvoy(sys: TrafficSystem, args: string[]): string {
  const kw = args.find((a) => KIND_ALIAS[a]);
  const kind: KindId = kw ? KIND_ALIAS[kw] : 'tanker';
  const n = num(args, 'n', 6);
  return sys.spawnConvoy(args.includes('here') ? 'here' : where(args) === 'here' ? 'highway' : where(args), kind, n);
}

export function runPileup(sys: TrafficSystem, _args: string[], _ctx: GameContext): string {
  return sys.pileupSetup();
}
