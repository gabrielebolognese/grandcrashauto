import { defineFeatureConfig } from '../../game/features';

/** T5-N05 · Galleria megamalls (CONFIG.features.mall, live in ?debug). Read at use time. */
export const MALL = defineFeatureConfig('mall', {
  /** Glass: shop fronts / doors break on contact above this speed (m/s), balustrades above `railBreak`. */
  frontBreak: 4,
  railBreak: 6,
  /** Contact radius of the player (m) by mode (car, plane, other). */
  reach: { car: 2.3, plane: 9, other: 1.0 },
  /** Automatic doors slide open within this distance (m) below this speed (m/s). */
  doorOpen: { dist: 9, speed: 9 },
  /** D03 hit points: atrium columns, walkway slab sections, vault bays. */
  colHp: 1600,
  slabHp: 2400,
  bayHp: 1800,
  /** Vault pane wave front (m/s), falling shard life (s), D06 shard bursts per second (cap). */
  waveSpeed: 60,
  shardLife: 60,
  burstsPerS: 8,
  /** Festive tree topple time scale (s to fall ~ this), baubles desktop / phone. */
  treeFall: 2.5,
  baubles: { desktop: 300, phone: 120 },
  /** Lockdown: shutter close time (s), stagger (s), reopen after (s), wet grip, escape slow-mo gap (m). */
  lockdown: { close: 6, spread: 0.4, reopen: 40, grip: 0.55, gap: 0.3, tearSpeed: 25, sirenVolume: 0.5 },
  /** Props: fling speed multiplier, bounce, settle speed (m/s). */
  fling: 1.15,
  bounce: 0.3,
  /** Shopping carts in the lot corrals (flagship). */
  carts: 300,
  /** C04 shoppers per m² on the walkways / food court (0 = none). */
  shoppers: 0.07,
  /** Highway malls: lattice cell (m), build radius (m), far view (m). */
  hwCell: 25000,
  buildR: 1400,
  sound: true,
  volume: 0.8,
});
