import { defineFeatureConfig } from '../../game/features';

/** Y02 · It's raining cars: CONFIG.features.skyrain (live in ?debug, read at use time). */
export const SKYRAIN = defineFeatureConfig('skyrain', {
  /** Rain area radius (m) around you / the crosshair point. */
  radius: 120,
  /** Spawn height above the ground under the spawn point (m). */
  altitude: [220, 350] as [number, number],
  /** Initial downward speed (m/s), gravity (m/s²) and a wind drift (m/s, random heading per rain). */
  startSpeed: 20,
  gravity: 14,
  wind: 3,
  /** Spin rate range (rad/s). */
  spin: [0.5, 3] as [number, number],
  /** Peak spawns per second per kind (phones × phoneRate, low quality × lowRate). */
  rates: { cars: 2.5, cows: 4, pianos: 3, barrels: 5, mix: 4 },
  phoneRate: 0.5,
  lowRate: 0.4,
  /** Ramp in / taper out (s). */
  ramp: 4,
  /** Terminal speeds (m/s): air drag clamps the fall. */
  terminal: { cars: 75, cows: 55, pianos: 70, barrels: 60 },
  /** Spawn points lead the player by velocity × leadS (objects land ahead, not only behind). */
  leadS: 4,
  /** Share of spawns aimed within aimR m of where you will be (it rains ON you). */
  aimShare: 0.2,
  aimR: 22,
  /** The real body takes over this high above the contact (m); its speed is capped (no tunnelling). */
  handoffAgl: 30,
  handoffMaxSpeed: 45,
  /** Max live objects (falling + landed physical): desktop / phone. */
  liveCap: 60,
  liveCapPhone: 18,
  /** Landed objects count as live this long (the physics budget freezes them after), despawn after fadeAfter (s). */
  freezeAfter: 8,
  fadeAfter: 60,
  /** Landing car: share that bursts into flames / blows up (F01 medium). */
  carFire: 0.25,
  carBlast: 0.08,
  /** Impact damage = ½ m v² / dmgDiv (D01 points), capped. */
  dmgDiv: 2000,
  dmgMax: 2500,
  /** Landing shadows (one instanced draw). */
  shadows: true,
  /** The finale: one oversized object at the centre, dropped finaleLead s before the end. */
  finale: true,
  finaleLead: 3,
  /** Default duration (s) and kind of the god menu / U. */
  duration: 30,
  kind: 'cars' as 'cars' | 'cows' | 'pianos' | 'barrels' | 'mix',
  area: 'me' as 'me' | 'crosshair',
  /** Sounds (whistles, KLANG, moos, thuds). */
  sound: true,
});

export type RainKind = 'cars' | 'cows' | 'pianos' | 'barrels' | 'mix';
export const RAIN_KINDS: RainKind[] = ['cars', 'cows', 'pianos', 'barrels', 'mix'];
/** Faller kinds (index = the instanced mesh / table row). */
export const K_CAR = 0, K_COW = 1, K_PIANO = 2, K_BARREL = 3;
export const KIND_OF: Record<Exclude<RainKind, 'mix'>, number> = { cars: K_CAR, cows: K_COW, pianos: K_PIANO, barrels: K_BARREL };
export const KIND_NAME = ['cars', 'cows', 'pianos', 'barrels'] as const;
/** Mass (kg) for the impact energy. */
export const MASS = [1400, 650, 480, 220];
/** Half heights (m) of the analytic shapes (contact = centre this high over the surface). */
export const HALF_H = [0.8, 0.8, 0.75, 0.45];
