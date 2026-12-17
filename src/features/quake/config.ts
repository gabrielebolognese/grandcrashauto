import { defineFeatureConfig } from '../../game/features';

/** F13 · Earthquakes & sinkholes: every tunable number (CONFIG.features.quake, live in ?debug). Read at use time. */

export type SinkSize = 'small' | 'big' | 'giant';

export const QC = defineFeatureConfig('quake', {
  /** Magnitude range of the slider / commands. */
  mag: [4, 9] as [number, number],
  /** Default magnitude (god menu slider start, bare `quake`). */
  defaultMag: 7.5,
  /** Duration = durBase + durPerMag · (M − 4) s. P-wave tremor for pWave s, then the S-wave (strongShare of the rest), then the tail. */
  durBase: 8,
  durPerMag: 3,
  pWave: 2,
  pLevel: 0.28,
  strongShare: 0.42,
  /** Ground acceleration (g) = accelK · 10^(0.5 (M − 7)) / (1 + d / accelDist), capped accelCap. */
  accelK: 0.4,
  accelDist: 2000,
  accelCap: 1.5,
  /** Shaking frequency (Hz) at M 4 → M 9. */
  freq: [4, 1.5] as [number, number],
  /** Bodies: scan radius (m) round the player every scanS s; cap per quality (low / medium / high). */
  scanR: 380,
  scanS: 0.5,
  bodiesCap: { low: 20, medium: 40, high: 60 },
  /** × the ground acceleration as a horizontal shove (cinematic: real ground motion is far too small to read). */
  bodyK: 2.6,
  /** Vertical jolts: chance per body per second at 1 g, Δv (m/s) per g. */
  joltRate: 3,
  joltDv: 1.6,
  /** Fixed props (lamp posts, signs) topple above this acceleration (g), chance per scan per g. */
  toppleG: 0.22,
  toppleChance: 0.35,
  /** People stumble and fall above this acceleration (g). */
  knockG: 0.3,
  /** Camera vibration = clamp(camK · a, 0, camMax) on the vibration channel; low sway trauma every swayS s. */
  camK: 9,
  camMax: 10,
  swayS: 0.9,
  /** Buildings: D01 'shake' every dmgS s within dmgR m; damage = dmgK · a² · env. */
  dmgS: 0.5,
  dmgR: 650,
  dmgK: 24,
  /** Weak buildings that fall per quake (by magnitude: M ≥ 6 → collapses[M − 6]), at a ≥ collapseG, ≥ collapseGap s apart. */
  collapses: [1, 3, 6, 10] as [number, number, number, number],
  collapseG: 0.3,
  collapseGap: 1.5,
  collapseR: 900,
  /** Aftershocks for M ≥ 7: 1–3 of M − 2 within aftershockWindow s. Surprise sinkhole after a quake: chance, within surpriseR m. */
  aftershockWindow: 60,
  surpriseChance: 0.3,
  surpriseR: 300,
  /** Liquefaction (M ≥ 8): parked cars / props on grass / sand / dirt sink this deep (m) over sinkS s, max count. */
  liquefy: { depth: [0.5, 1] as [number, number], sinkS: 3, max: 14 },
  fault: {
    minMag: 7,
    /** Length (m) at M 7 → M 9; propagation speed m/s (both ways from the epicentre). */
    length: [600, 2500] as [number, number],
    speed: 300,
    /** Ribbon step (m) by quality, crack width range (m). */
    step: { low: 6, medium: 4, high: 3 },
    width: [1, 3] as [number, number],
    /** Step / trench depth (m) cut into open terrain (W06 trench), every trenchStep m, cap per fault. */
    depth: 1.5,
    trenchStep: 140,
    trenchMax: 16,
    /** Things along the crack (every N m): dust, D01 crush, road potholes, gas mains (chance), geysers. */
    dustStep: 18,
    crushStep: 40,
    potholeStep: 30,
    gasStep: 80,
    gasChance: 0.3,
    geyserStep: 170,
    geyserH: 20,
    geyserS: 15,
    geyserMax: 8,
    /** Faults kept drawn (the oldest goes). */
    keep: 2,
  },
  sinkhole: {
    sizes: { small: 12, big: 30, giant: 70 } as Record<SinkSize, number>,
    /** Fake-pit depth = depthK · r (m); real terrain bowl depth = bowlK · r (drivable out). */
    depthK: 2.5,
    bowlK: 0.45,
    /** Timeline (s): cracks → sagS → collapseS. */
    sagS: 1.5,
    collapseS: 3,
    /** Bodies this far below the original ground go (the player: reset). */
    removeDepth: 25,
    /** An open pit stays this long (s), max live pits. */
    life: 120,
    max: 6,
    /** Pull toward the centre while sagging (m/s² at the rim). */
    pull: 5,
    scanS: 0.2,
    bodiesMax: 48,
  },
  /** Sound: rumble bed volume, master. */
  sound: true,
  volume: 0.9,
});
