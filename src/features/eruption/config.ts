import { defineFeatureConfig } from '../../game/features';

/** E01 eruption scales (docs/part4/E01.md "Scales"). */
export type EruptionScale = 'puff' | 'eruption' | 'paroxysm';
export const ERUPTION_SCALES: readonly EruptionScale[] = ['puff', 'eruption', 'paroxysm'];

/** One row of the scale table. Seconds are GAME time (slow-mo slows the mountain too). */
export interface ScaleCfg {
  /** Unrest length (s, random in the range). */
  unrest: [number, number];
  /** Seconds from the blast until the column starts to wane. */
  plinian: number;
  /** Seconds the column tapers off before the eruption ends. */
  waning: number;
  /** Lava bombs thrown in total (phones × `phoneBombs`). */
  bombs: number;
  /** Seconds over which the bombs are thrown (a third goes in the first 3 s). */
  bombSpread: number;
  /** Bomb launch speed (m/s) and elevation (deg). */
  bombSpeed: [number, number];
  bombElev: [number, number];
  /** Bomb diameter (m). */
  bombSize: [number, number];
  /** Pyroclastic lobes (0 = none) and when they start after the blast (s). */
  lobes: [number, number];
  flowsAt: [number, number];
  /** Lava fountain height (m) and particle rate multiplier (× fountainRate). */
  fountain: [number, number];
  fountainK: number;
  /** Ash column height: clamp(colK · H, min, max) (m above the vent). */
  colK: number;
  colMin: number;
  colMax: number;
  /** Umbrella radius (m). */
  umbrella: number;
  /** Volcanic lightning in the column. */
  lightning: boolean;
  /** Blast size: fx.blast radius = max(blastMin, blastK · H). */
  blastK: number;
  blastMin: number;
  /** F02 shock ring reach (m). */
  shock: number;
}

export const EC = defineFeatureConfig('eruption', {
  scales: {
    puff: {
      unrest: [5, 7], plinian: 16, waning: 6, bombs: 12, bombSpread: 12, bombSpeed: [55, 120], bombElev: [55, 85], bombSize: [1.5, 4],
      lobes: [0, 0], flowsAt: [99, 99], fountain: [120, 260], fountainK: 0.45, colK: 0.9, colMin: 1200, colMax: 2600, umbrella: 1500,
      lightning: false, blastK: 0.02, blastMin: 40, shock: 700,
    } as ScaleCfg,
    eruption: {
      unrest: [12, 25], plinian: 120, waning: 30, bombs: 60, bombSpread: 45, bombSpeed: [80, 220], bombElev: [50, 85], bombSize: [2, 9],
      lobes: [3, 6], flowsAt: [35, 60], fountain: [300, 600], fountainK: 1, colK: 4, colMin: 6000, colMax: 14000, umbrella: 6000,
      lightning: true, blastK: 0.04, blastMin: 80, shock: 2000,
    } as ScaleCfg,
    paroxysm: {
      unrest: [9, 12], plinian: 180, waning: 30, bombs: 150, bombSpread: 50, bombSpeed: [100, 240], bombElev: [45, 85], bombSize: [2.5, 9],
      lobes: [5, 6], flowsAt: [16, 24], fountain: [400, 650], fountainK: 1.2, colK: 4.5, colMin: 8000, colMax: 14000, umbrella: 7000,
      lightning: true, blastK: 0.05, blastMin: 120, shock: 8000,
    } as ScaleCfg,
  },
  /** Phones: bomb count × this, lobes ≤ 3, fountain × 0.5 (spec "Phones"). */
  phoneBombs: 0.4,
  phoneLobes: 3,
  phoneFountain: 0.5,
  // ── unrest ──
  /** Camera shake 0.6·(1 − d/shakeReach) at the end of the unrest (ramps up). */
  shake: 0.6,
  shakeReach: 8000,
  rockfall: 8,
  /** Steam puffs per second per vent point, dust puffs per second on the slopes. */
  steamRate: 0.5,
  dustRate: 1.2,
  // ── column (ash puffs: ONE billboard draw shared with flows / steam / dust / glows) ──
  /** Puff caps per quality (the spec's 380 / 160 / 80 icosahedra became cheap sorted billboards). */
  puffCap: { low: 96, medium: 200, high: 480 },
  /** Column puffs per second at the vent (× quality share), initial jet speed (m/s), top speed when the column is up. */
  colRate: 1.7,
  jet: 240,
  rise: 110,
  /** Column radius at the vent (m) and widening per metre of height. */
  colR0: 260,
  colWiden: 0.12,
  /** Umbrella spread speed (m/s) and wind shear aloft (× env wind, min wind m/s when calm). */
  spread: 25,
  shear: 2.2,
  minWind: 7,
  // ── fountain (fx glow pool) ──
  fountainRate: 420,
  // ── bombs ──
  /** Bombs landing within this distance of the player become Rapier balls, at most physCap at once (phones physCapPhone). */
  physReach: 400,
  physCap: 8,
  physCapPhone: 3,
  physLife: 22,
  /** Downwind bias of the bomb azimuth (0 = uniform, 1 = all downwind ±60°). */
  downwind: 0.55,
  // ── lightning (E03 BoltPool) ──
  boltEvery: [0.5, 2] as [number, number],
  boltLen: [300, 1500] as [number, number],
  /** Fraction of bolts that reach the flanks (cloud-to-ground). */
  boltGround: 0.25,
  // ── sky (W07 'volcanic' preset under the umbrella) ──
  sky: true,
  // ── pyroclastic flows ──
  flow: {
    // v' = g·(sinθ − mu·cosθ) − drag·v² (the spec's 0.002 capped the flows near 50 m/s even on 40° slopes: a
    // fluidised flow is far slicker; mu = basal friction so they still die out on the plain)
    v0: 60, vMax: 160, drag: 0.0004, mu: 0.03, w0: 300, w1: 900, h0: 120, h1: 400, runout: 10000,
    stopSlopeDeg: 3, stopV: 15, puffEvery: 120, damageEvery: 0.25, push: [30, 80] as [number, number], plane: 1.5,
    /** Over water: the flow runs on as a steam surge for this far (m). */
    surge: 1500,
  },
  // ── paroxysm ──
  silence: 3,
  ejecta: 40,
  ejectaSize: [20, 90] as [number, number],
  ejectaPhys: 12,
  collapseDust: 10,
  // ── limits ──
  maxConcurrent: 2,
  /** Seconds a volcano rests after an eruption before random triggers may wake it again. */
  cooldown: [480, 900] as [number, number],
  /** One eruption ≥ 'eruption' scale within this radius (m); a manual trigger ends the older one. */
  exclusive: 30000,
  // ── triggers ──
  /** Crater hits: a D01 blast this big (radius m) inside the crater wakes it; nuke-sized → paroxysm. */
  hitEruption: 45,
  hitParoxysm: 300,
  // ── raised volcanoes (local fallback until B09) ──
  raise: {
    /** Cone radius (m), height above the natural ground (m), crater radius (m) per size. */
    small: [1700, 750, 170] as [number, number, number],
    big: [3200, 1500, 260] as [number, number, number],
    huge: [5000, 2400, 380] as [number, number, number],
    /** `erupt nearest` with no volcano within this (m) raises one ahead first. */
    searchR: 30000,
    /** Distance ahead of the camera (m) for an automatic volcano (car / flying). */
    ahead: [6500, 9000] as [number, number],
  },
  // ── planes in the cloud (the extra touch) ──
  /** Seconds inside the column / umbrella before an engine chokes on ash (then the next one at 2×). */
  ashEngine: 4,
  /** Share of the column's bolts that go for a plane flying inside it (E03 strikePlayer: St. Elmo, then the hit). */
  planeBolt: 0.4,
  debug: false,
});
