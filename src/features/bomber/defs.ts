import type { WeaponDef } from '../weapons/types';

/**
 * P06 bombs (X01 `dropped` projectiles, `persist`: a Reset doesn't stop bombs already falling). Impulses are N·s-scale
 * (Δv = impulse / 700): the spec's 40 000 (Δv 57 m/s) throws buses into orbit, 30 000 (43 m/s) still flips them.
 * `merge` 31 m / 0.2 s: the next bomb of a string (30 m, 0.15 s later) shares its neighbour's fireball → ≤ 30 fireballs
 * per 60-bomb run (spec ≤ 32), ≤ 8 per 0.25 s (4 on low); every bomb still damages (D01: fractures, craters, fires).
 */
export const BOMB250: WeaponDef = {
  id: 'bomb250', name: '250 kg bomb', icon: '💣', hosts: [], category: 'air',
  fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none', mag: 1, reloadS: 0,
  projectile: { kind: 'dropped', speed: 1, gravity: 1, drag: 0.012, life: 60, model: 'bomb', persist: true },
  hit: { kind: 'explosion', radius: 22, impulse: 30000, fx: 'big', dp: 250, merge: 31, mergeS: 0.2 },
  color: 0xffc290, sound: 'none', blurb: 'The Stormcrow bomber\'s bay: a string of 250 kg bombs walking down your line (P06).',
};

/** Incendiary option: smaller blast, every impact lights a fire (D05). */
export const BOMB_INC: WeaponDef = {
  ...BOMB250,
  id: 'bomb250inc', name: 'Incendiary bomb', icon: '🔥',
  hit: { kind: 'explosion', radius: 14, impulse: 16000, fx: 'medium', dp: 160, merge: 15 },
  color: 0xff9a50, blurb: 'Incendiary bomber string: smaller blasts, every impact starts a fire (P06).',
};

/** The last bomb of a run: no blast on impact (it sticks in the road ticking: Dud.ts sets it off later). */
export const BOMB_DUD: WeaponDef = {
  ...BOMB250,
  id: 'bomb250dud', name: 'Dud bomb', icon: '⏱',
  hit: { kind: 'impact', radius: 0.5, impulse: 0, fx: 'none', dp: 0 },
  blurb: 'The last bomb of every bomber run: a dud… for 8 seconds (P06).',
};

/** The full-bay crash: every bomb left goes at once (damage + the giant fireball are ours). */
export const BAY_BLAST: WeaponDef = {
  ...BOMB250,
  id: 'bomberFullBay', name: 'Bomber bay (full)', icon: '☢',
  hit: { kind: 'explosion', radius: 60, impulse: 60000, fx: 'huge', dp: 900 },
  blurb: 'A Stormcrow going down with a full bay (P06).',
};

export const P06_BOMBS = [BOMB250, BOMB_INC, BOMB_DUD, BAY_BLAST];
