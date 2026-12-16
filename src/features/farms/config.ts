import { defineFeatureConfig } from '../../game/features';

/** S03 · Big farms (CONFIG.features.farms, live in ?debug). Read at use time. */
export const FARMS = defineFeatureConfig('farms', {
  /** Farms are built within this radius of the focus (m, per quality) and dropped beyond 1.3×. */
  view: { low: 2200, medium: 3000, high: 3600 },
  /** Full detail (every barn plank section, props, bales, fences) within this distance (m); far LOD boxes beyond. */
  detail: 950,
  /** Fixed colliders (barn / house / shed sections, silos, windmill) within this distance (m). */
  physics: 420,
  /** ctx.tasks slice budget (ms) normal / behind a fade. */
  budgetMs: 1.5,
  budgetFadeMs: 6,
  /** Silos: hit points, fuse (s), grain-dust blast reach (m), fireball (m), impulse (Δv), chance the body topples onto
   *  the next silo in the row, slow-mo for the first blast of a chain within `slowRange` m. */
  silo: { hp: 600, fuse: [0.6, 1.8], radius: 30, fireball: 14, impulse: 22, aimNext: 0.65, slow: 0.35, slowS: 1.3, slowRange: 650 },
  /** Harvest-moon ember column: embers per silo blast, launch speed (m/s: 48 ≈ 120 m up), life (s), pool size. */
  embers: { count: 280, speed: [30, 52], life: [7, 13], pool: 2048 },
  /** Field fire ring lit by a silo's falling embers (s after the blast, ring radius m, fires, fire size, seconds). */
  ring: { delay: 5.5, radius: [38, 70], fires: 12, size: 4.5, seconds: 26 },
  /** D03 segment hit points (wood barn / house, metal shed). */
  barnHp: { wall: 150, door: 130, gable: 220, roof: 120 },
  houseHp: [420, 320, 260, 140],
  shedHp: { wall: 200, columns: 160, roof: 150 },
  /** Windmill tower segment hp, rotor spin per m/s of wind (rad/s). */
  mill: { hp: 110, spin: 0.55 },
  /** Yard lamps at night: glow size (m) and halo (m). */
  lamps: { glow: 1.1, halo: 7 },
});
