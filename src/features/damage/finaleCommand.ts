import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { DAMAGE } from './config';
import { groundAt } from './agent';
import type { PileFinale } from './PileFinale';

/**
 * FR-0033 · `pileup finale …` and `pileup crash …` (also `damage pileup finale …`: the traffic feature owns the word
 * `pileup` and hands these two on).
 */
export const FINALE_DOC =
  'pileup finale [auto|off] [big|huge|mega | size M] [cars N] [quiet S] [hush S] [chain S] [now | in S] (a pile of N or more wrecked cars, default 20, ends in ONE fuel blast that is the biggest fireball of the scene, then burns out without more blasts for hush S, default 60; now = blow the pile there is, in S = the blast lands exactly S game seconds from now; no words = its state) · pileup crash [N] [speed V] [gap M] [truck|bus] (N cars, default 50, in rows of 3 come at you at the same speed, default 30 m/s, into a truck stalled across the road 70 m ahead of you)';

const SIZES: Record<string, number> = { big: 1, huge: 1.5, mega: 2 };
const DEFAULTS = { on: true, cars: 20, quiet: 5, hush: 60, chain: 1.8, size: 1, metres: 0 };
const CARS = ['sedan', 'hatch', 'wagon', 'suv2', 'taxi', 'coupe2', 'minivan', 'pickup'];
const _v = new THREE.Vector3();

/** words = what follows `pileup` (lower case): `finale …` or `crash …`. */
export function runPileup(ctx: GameContext, fin: PileFinale, words: string[]): string {
  const w = words.map((s) => s.toLowerCase());
  if (w[0] === 'crash') return crash(ctx, w.slice(1));
  if (w[0] === 'finale') return finale(fin, w.slice(1));
  return 'error: ' + FINALE_DOC;
}

function finale(fin: PileFinale, w: string[]): string {
  const F = DAMAGE.finale;
  if (!w.length || w[0] === 'state' || w[0] === 'stats') return JSON.stringify(fin.state());
  const val = (key: string): number => {
    const i = w.indexOf(key);
    return i < 0 ? NaN : parseFloat(w[i + 1] ?? '');
  };
  const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
  let known = false;
  if (w.includes('reset') || w.includes('default')) {
    Object.assign(F, DEFAULTS);
    fin.cancel();
    known = true;
  }
  if (w.includes('auto') || w.includes('on')) {
    F.on = true;
    known = true;
  }
  if (w.includes('off')) {
    F.on = false;
    fin.cancel();
    known = true;
  }
  for (const k in SIZES) {
    if (!w.includes(k)) continue;
    F.size = SIZES[k];
    F.metres = 0;
    known = true;
  }
  const m = val('size');
  if (Number.isFinite(m)) {
    F.metres = clamp(m, 4, F.max);
    known = true;
  }
  const n = val('cars');
  if (Number.isFinite(n)) {
    F.cars = Math.round(clamp(n, 2, 200));
    known = true;
  }
  const q = val('quiet');
  if (Number.isFinite(q)) {
    F.quiet = clamp(q, 0.5, 120);
    known = true;
  }
  const h = val('hush');
  if (Number.isFinite(h)) {
    F.hush = clamp(h, 0, 900);
    known = true;
  }
  const c = val('chain');
  if (Number.isFinite(c)) {
    F.chain = clamp(c, 0, 6);
    known = true;
  }
  if (w.includes('now')) return fin.now();
  const s = val('in');
  if (Number.isFinite(s)) return fin.inSeconds(clamp(s, 0, 3600));
  if (!known) return 'error: ' + FINALE_DOC;
  const size = F.metres > 0 ? `fireball ${F.metres} m` : F.size === 1 ? 'big' : F.size === 1.5 ? 'huge' : F.size === 2 ? 'mega' : `size × ${F.size}`;
  return F.on
    ? `pile-up finale auto: a pile of ${F.cars}+ wrecked cars goes up in one fuel blast (${size}, always the biggest fireball of the scene) once nothing new happened in it for ${F.quiet} s; after it the pile burns out without more blasts for ${F.hush} s`
    : `pile-up finale off (${size}; pileup finale now / in S still blow a pile)`;
}

/** The A pile-up: N cars in rows of 3 at the same speed into a truck stalled across the road. */
function crash(ctx: GameContext, w: string[]): string {
  const fleet = ctx.fleet;
  if (!fleet) return 'error: the vehicle fleet is not ready';
  const val = (key: string, d: number): number => {
    const i = w.indexOf(key);
    const v = i < 0 ? NaN : parseFloat(w[i + 1] ?? '');
    return Number.isFinite(v) ? v : d;
  };
  const first = parseFloat(w[0] ?? '');
  const N = Math.round(Math.min(90, Math.max(6, Number.isFinite(first) ? first : val('cars', 50))));
  const V = Math.min(60, Math.max(8, val('speed', 30)));
  const gap = Math.min(400, Math.max(40, val('gap', Math.max(90, V * 3.5))));
  const me = playerPose(ctx);
  const px = me.position.x, py = me.position.y, pz = me.position.z;
  const fx = me.forward.x, fz = me.forward.z;
  const rx = -fz, rz = fx;
  // the wall: a truck broadside 70 m ahead of you
  const wallId = w.includes('bus') && fleet.def('bus') ? 'bus' : fleet.def('boxtruck') ? 'boxtruck' : 'random';
  const tx = px + fx * 70, tz = pz + fz * 70;
  const wall = fleet.spawn(wallId, { position: { x: tx, y: groundAt(ctx, tx, py, tz), z: tz }, yaw: me.yaw + Math.PI / 2 }, { ai: 'parked' });
  if (!wall) return 'error: could not put the truck on the road (the fleet is full: fleet clear)';
  // the cars: beyond it, facing you, all at V from the first frame
  const ids = CARS.filter((id) => fleet.def(id));
  const rows = Math.ceil(N / 3);
  let ok = 0;
  _v.set(-fx * V, 0, -fz * V);
  for (let i = 0; i < N; i++) {
    const row = Math.floor(i / 3);
    const inRow = Math.min(3, N - row * 3);
    const k = (i % 3) - (inRow - 1) / 2;
    const d = 70 + gap + row * 9;
    const x = px + fx * d + rx * k * 3.5, z = pz + fz * d + rz * k * 3.5;
    const id = ids.length ? ids[row % ids.length] : 'random';
    const h = fleet.spawn(id, { position: { x, y: groundAt(ctx, x, py, z), z }, yaw: me.yaw + Math.PI }, { ai: 'cruise', speed: V, velocity: _v });
    if (!h) continue;
    h.driveTo?.(px - fx * 400, pz - fz * 400, V);
    ok++;
  }
  if (!ok) return 'error: no cars could be spawned (the fleet is full: fleet clear)';
  const F = DAMAGE.finale;
  const t0 = gap / V;
  return `pile-up: ${ok} cars in ${rows} rows of 3 come at you at ${V} m/s (${Math.round(V * 3.6)} km/h) into a ${wallId === 'bus' ? 'bus' : 'truck'} stalled across the road 70 m ahead; first hit in ${t0.toFixed(1)} s, the last row ${((gap + (rows - 1) * 9) / V).toFixed(1)} s from now. ` +
    (F.on
      ? `Finale auto: with ${F.cars}+ wrecked cars in the pile it ends in one fuel blast, the biggest of the scene, ${F.quiet} s after the pile went quiet (pileup finale in S puts it on an exact second)`
      : 'Finale off: pileup finale now / in S blows the pile');
}
