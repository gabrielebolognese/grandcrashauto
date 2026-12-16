import { defineFeatureConfig } from '../../game/features';

/** E01 eruption scales (docs/part4/E01.md "Scales"). */
export type EruptionScale = 'puff' | 'eruption' | 'paroxysm';
export const ERUPTION_SCALES: readonly EruptionScale[] = ['puff', 'eruption', 'paroxysm'];
/** Raised volcano sizes (`island` = a volcanic island raised in the sea, until O02's islands land). */
export type RaiseSize = 'small' | 'big' | 'huge' | 'island';
export const RAISE_SIZES: readonly RaiseSize[] = ['small', 'big', 'huge', 'island'];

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
    /** E01-b: a plane inside a lobe chars (PlaneVisual.setCharred) this much per second. */
    charRate: 0.2,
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
    /** E01-b: a volcanic island raised in the sea (O02's volcanic islands: cone R 600–1500 m, peak 300–900 m). */
    island: [1500, 950, 170] as [number, number, number],
    /** `erupt nearest` with no volcano within this (m) raises one ahead first. */
    searchR: 30000,
    /** Distance ahead of the camera (m) for an automatic volcano (car / flying). */
    ahead: [6500, 9000] as [number, number],
  },
  // ── E01-b · the island surprise: a paroxysm drops one flank into the sea (also coastal cones) ──
  slide: {
    /** Slab width / thickness (m); rock chunks across × along (phones / low: about half). */
    width: 400,
    thick: 70,
    across: 6,
    along: 13,
    /** Gravity × this on the slab (it has to read from 8 km away), basal friction range (front … back). */
    gK: 1.5,
    mu: [0.02, 0.13] as [number, number],
    /** Seconds after the detonation: the head scarp cracks, then the slab lets go. */
    crackAt: 2.2,
    goAt: 4.2,
    /** Water within this × coneR of the crater (along some azimuth) → that flank can fall (coastal cones too). */
    seaReach: 1.8,
    coastal: true,
    /** Tsunami source amplitude A0 = clamp(aK · entry speed · width / 400, A0) (m). */
    A0: [25, 60] as [number, number],
    aK: 0.6,
    /** The debris deposit offshore: hummocky islets poking out of the sea (W06 mounds). */
    islets: 3,
    isletR: [170, 360] as [number, number],
    isletH: [10, 34] as [number, number],
    /** Seconds the hot scar glows and steams. */
    scarGlow: 70,
  },
  // ── E01-b · the slide's tsunami (local ring until E04's ctx.features.tsunami lands) ──
  wave: {
    /** Front speed = clamp(√(g · depth) · speedK, cMin, cMax) m/s (the real √(gh) is slow for a short-form toy). */
    speedK: 1.6,
    cMin: 25,
    cMax: 140,
    /** Spreading reference radius (m): A = A0 · √(R0 / r) · shoaling. */
    R0: 350,
    maxR: 16000,
    /** Run-up: the surge climbs to runupK · A above the water and runs inland ≤ runupMax m. */
    runupK: 2.8,
    runupMax: 1500,
    life: 240,
    /** Drawdown: the sea pulls back off the shore in front of you before the wall arrives (O01 env.setWaterDip). */
    drawdown: true,
  },
  // ── E01-b · pumice rafts drifting around the island ──
  pumice: {
    /** Rafts at most (phones half), rocks per raft (phones ~half), seconds a raft floats. */
    rafts: 16,
    per: 36,
    life: 600,
    /** Drift = wind × drift + outward spread (m/s, decays). */
    drift: 0.06,
    spread: [0.5, 1.4] as [number, number],
  },
  // ── planes in the cloud (the extra touch) ──
  /** Seconds inside the column / umbrella before an engine chokes on ash (then the next one at 2×). */
  ashEngine: 4,
  /** Share of the column's bolts that go for a plane flying inside it (E03 strikePlayer: St. Elmo, then the hit). */
  planeBolt: 0.4,
  // ── E02 · dive into the volcano (src/features/eruption/craterDive.ts) ──
  dive: {
    /** Crater zone: a cylinder zoneK·craterR around the crater, from the lava to rimY + top (m). */
    zoneK: 1.3,
    top: 600,
    /** Thermal updraft a = up·(1 − r / (upK·craterR))²·k m/s² (k by state), full from rim − 0.5 depth to rim + upFull,
     * fading out at rim + top; turbulence jolts (Δω rad/s at the core) every jolt[0..1] s. */
    up: 18,
    upK: 1.15,
    upFull: 300,
    k: { dormant: 1, rumbling: 1.6, erupting: 3, blown: 2 } as Record<string, number>,
    jolt: [0.2, 0.6] as [number, number],
    joltW: 0.06,
    /** Heat = (rimY + heatAbove − y) / (rimY + heatAbove − lavaY): the air turns orange just before the rim. */
    heatAbove: 120,
    /** W07 'volcanic' sky weight = sky · heat. */
    sky: 0.8,
    /** Paint blisters: charring + charRate · heat per second (PlaneVisual.setCharred, every part). */
    charRate: 0.15,
    /** Engine fires: heat > fireHeat for fireAfter s, or a deep-heat dose ∫2.2·max(0, heat − 0.45) dt ≥ fireDose (a dive
     * is too short for the 2 s rule; a skim at rim level stays under it), then one more every fireEvery s. */
    fireHeat: 0.7,
    fireAfter: 2,
    fireDose: 1.0,
    fireEvery: 3,
    /** Instruments flicker (planes.blackout) above this heat. */
    flicker: 0.35,
    // ── lava ──
    /** Lava drag F = −drag·m·v (horizontal); the lava carries the weight and the body relaxes to a `sink` m/s sink;
     * frozen under the crust after freezeS s. */
    drag: 6,
    sink: 2,
    freezeS: 8,
    /** Crown splash: blobs = blobMin + (blobMax − blobMin)·√(E / 10 GJ) (× quality), launch speed (m/s). */
    blobMin: 40,
    blobMax: 160,
    blobCap: { low: 40, medium: 80, high: 160 } as Record<string, number>,
    blobSpeed: [20, 60] as [number, number],
    /** Answer thresholds (J): E < puff → puff; < spit → eruption; ≥ spit → eruption + spit-back. */
    puffJ: 20e6,
    spitJ: 2e9,
    /** The mountain answers this long after the contact (s) (E01 unrest shortened to it). */
    answer: [3, 6] as [number, number],
    /** Dives into one volcano within `angryS` s that make it blow (paroxysm). */
    angry: 3,
    angryS: 120,
    /** Spit-back: up to `spitN` pieces, vy and horizontal speed (m/s). */
    spitN: 6,
    spitVy: [120, 200] as [number, number],
    spitVh: [20, 60] as [number, number],
    /** `craterdive`: spawn distance from the crater (m), height above the rim (m), dive slope (rad), gate above the rim (m). */
    spawnDist: 4200,
    spawnUp: 500,
    slope: 0.5,
    gate: 50,
    /** Lava lakes drawn in craters within this (m) of the camera (local cones / islands; B09 draws its own). */
    lakeView: 16000,
    /** Show the heat vignette / windscreen crazing (cockpit view; other views at `vignetteOut`). */
    vignette: true,
    vignetteOut: 0.35,
  },
  debug: false,
});
