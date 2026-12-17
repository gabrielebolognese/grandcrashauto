import { defineFeatureConfig } from '../../game/features';

/** T2-N21 · Sky lens: CONFIG.features.lens (live in ?debug; read at use time). Metres, seconds, m/s. */
export const LC = defineFeatureConfig('lens', {
  /** Lens diameter (m), thickness at the centre / rim (m), height above the focus (m) and the far cap for a low sun. */
  diameter: 400,
  thickCentre: 9,
  thickRim: 1.2,
  height: 1200,
  maxDistance: 3200,
  /** Seconds the lens glides in from the sun's direction; seconds a dismiss takes to rise away. */
  glideIn: 2,
  glideOut: 1.6,
  /** Sun elevation (deg) under which the lens refuses (night); under lowSun the beam goes long and orange. */
  minSunDeg: 4,
  lowSunDeg: 15,
  /** Focus widths (m): Needle · Torch · Burn · Warm (wheel / D-pad / chip cycle them). */
  widths: [2, 8, 25, 80],
  widthNames: ['Needle', 'Torch', 'Burn', 'Warm'],
  width: 8,
  /** The focus follows the aim with this lag (s), capped at maxSpeed (m/s). */
  lag: 0.25,
  maxSpeed: 120,
  /** Intensity multiplier (Shift + wheel): 0.25..2. */
  intensity: 1,
  /** Heat per second at the focus centre for the Needle (2 m); wider foci get rate × (2 / w)^widthPow. */
  heatRate: 30,
  widthPow: 0.75,
  /** Clouds / rain dim the power: × (1 − cloudCover × cloudDim). */
  cloudDim: 0.7,
  /** Heat grid: cell (m), max cells, decay per second (share). */
  cell: 4,
  maxCells: 6000,
  decay: 0.03,
  /** Surface thresholds (heat units). */
  igniteGrass: 1,
  glowAsphalt: 3,
  glassSand: 4,
  cutConcrete: 6,
  /** Beam damage on structures (D01 'beam', every damageEvery s, ≤ damagePerTick applies per tick), base points. */
  damageEvery: 0.25,
  damagePerTick: 2,
  beamDamage: 260,
  /** One fire.ignite at most every igniteEvery s. */
  igniteEvery: 0.2,
  /** Vehicles in the focus: smoke after smokeAt s of full heat, fire at fireAt, cook-off at cookAt. */
  smokeAt: 1,
  fireAt: 3,
  cookAt: 6,
  /** Cook-offs within chainWindow s that make a chain (director follow). */
  chainCount: 3,
  chainWindow: 8,
  /** Ground marks (desktop / phones) and how long a glow takes to cool (s). */
  marks: 1500,
  marksPhone: 400,
  coolSeconds: 30,
  /** Dust motes in the beam (desktop / phones). */
  motes: 300,
  motesPhone: 80,
  /** Prism: radius of the circle of 7 foci (m, wheel while in Prism), rev/s of its spin. */
  prismR: 60,
  prismSpin: 0.15,
  /** Lens HP (D01 glass destructible) and the single hit that shatters it at once. */
  hp: 3000,
  shatterHit: 800,
  /** Panes (desktop / phones), caustic spots at once, the last seconds of a fall where a caustic still burns. */
  panes: 60,
  panesPhone: 24,
  caustics: 12,
  causticBurn: 3,
  /** Planes crossing the beam: damage energy per second at full power. */
  planeBurn: 260,
  /** Line walk speed (m/s), map "Burn here" hold (s). */
  lineSpeed: 40,
  /** `lens write` burn speed (m/s; pen-up travel 4×) and default letter height (m). */
  writeSpeed: 60,
  writeSize: 60,
  holdSeconds: 6,
  /** Summon → the reveal shot from below (real s; 0 = off). */
  revealShot: 2.6,
  /** Shatter: slow-mo scale and real seconds. */
  shatterSlow: 0.3,
  shatterSlowS: 1.5,
});
