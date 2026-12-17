import { defineFeatureConfig } from '../../game/features';

/** T2-N08 · Stasis domes: CONFIG.features.stasis (live in ?debug; read at use time). Metres, seconds, m/s. */
export const ST = defineFeatureConfig('stasis', {
  /** Live domes (the oldest pops when a new one goes over); phones. */
  maxDomes: 3,
  maxDomesPhone: 1,
  /** Frozen bodies per dome / in total (the farthest from the centre stay unfrozen past the cap); phones. */
  perDome: 160,
  perDomePhone: 100,
  total: 300,
  /** Default radius and the S / M / L / XL presets; phones max L. Wheel while 8 is held = × / ÷ wheelStep. */
  radius: 60,
  sizeS: 25,
  sizeM: 60,
  sizeL: 140,
  sizeXL: 300,
  minRadius: 12,
  wheelStep: 1.15,
  /** Auto-pop after this many seconds (0 = never). A dome farther than leaveDist from you pops quietly. */
  maxHold: 120,
  leaveDist: 3000,
  /** Entry polls per second per dome; colliders read per poll. */
  pollHz: 10,
  pollCap: 640,
  /** Frozen things drift at stored velocity × crawl (rotation too). A body flying in slows over the outer shell (m). */
  crawl: 0.015,
  shell: 6,
  /** Loading: stored Δv cap (m/s), × gain on every load, min contact force (N) and × the other body's weight. */
  maxStoredSpeed: 260,
  loadGain: 2,
  contactMin: 30000,
  contactWeightK: 3,
  /** Δv cap of one D01 hit (m/s). */
  hitCap: 40,
  /** Pop: release wave over this many seconds (centre first), anticipation (the suck) before a user pop. */
  popSpread: 0.25,
  anticipation: 0.4,
  /** Hold 8 / POWER this long = pop ALL. */
  popAllHold: 0.6,
  /** Held fireballs: visual size × the blast's fireball (min m), merged reach capped at × the biggest one. */
  fireballHeld: 0.05,
  fireballMin: 1.4,
  fireballCap: 2.5,
  /** Big pop (stored energy J or any fireball): hit-stop s, slow-mo scale for slowSeconds (real), director cut. */
  bigEnergy: 4e6,
  hitStop: 0.1,
  slowScale: 0.35,
  slowSeconds: 1,
  /** The player's own body is immune unless this is on. */
  freezeMe: false,
  /** Aim: camera ray reach; nothing hit = this far ahead. A ground hit lifts the centre by r × groundLift. */
  aimRange: 800,
  aimDefault: 80,
  groundLift: 0.2,
  /** Look: shards on pop (phones), dust motes per dome (0 on phones / low), grade strength inside a dome. */
  shards: 400,
  shardsPhone: 150,
  motes: 500,
  grade: 0.45,
});

export type DomeSize = 'S' | 'M' | 'L' | 'XL';
export const SIZES: readonly DomeSize[] = ['S', 'M', 'L', 'XL'];
export function sizeRadius(s: DomeSize): number {
  return s === 'S' ? ST.sizeS : s === 'M' ? ST.sizeM : s === 'L' ? ST.sizeL : ST.sizeXL;
}
