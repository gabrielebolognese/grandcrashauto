import { defineFeatureConfig } from '../../game/features';

/** T4-N03 · CONFIG.features.bloom (live in ?debug; read at use time). */
export const BC = defineFeatureConfig('bloom', {
  // ── sizes (front radius, m) ──
  radius: { patch: 150, bloom: 450, plague: 900 },
  /** Share of the spire pool one field may use (patch / bloom / plague). */
  share: { patch: 0.3, bloom: 0.6, plague: 1 },
  maxFields: 3,
  // ── seed ──
  seedHeight: 1500,
  seedSpeed: 300,
  seedSlowMoReach: 300,
  // ── front ──
  speed: [15, 25] as [number, number], // m/s per lobe
  lobes: 12,
  roadBoost: 1.4,
  gradePenalty: 3, // −30 % per 10 % grade
  // ── lattice ──
  cell: 9, // m (grows for big fields so the count fits the pool)
  density: 0.55,
  clusterChance: 0.16,
  rampChance: 0.1,
  crownBig: 300,
  crownSmall: 140,
  // ── growth ──
  growS: [0.25, 0.6] as [number, number],
  overshoot: 1.06,
  growers: { high: 400, medium: 250, low: 120 },
  capacity: { high: 6000, medium: 2500, low: 1200 },
  lodDistance: 170,
  maxDraw: 4200,
  // ── launch / skewer ──
  launchK: 0.7,
  launchMax: 45,
  skewerChance: 0.25,
  scanHz: 4,
  candidates: 64,
  // ── breaking ──
  breakBase: 60, // D01 damage points to snap a spire = base + perM × height
  breakPerM: 8,
  ramBreak: 20, // m/s: a car this fast breaks small spires
  ramMaxH: 12,
  pieces: 24,
  // ── resonance ──
  hornReach: 150,
  hornRate: 0.33,
  hornNear: 40,
  decay: 0.08,
  engineRate: 0.03,
  chain: { speed: 120, high: 80, medium: 50, low: 30 },
  slowMo: 0.35,
  slowMoS: 5,
  colliderRadius: { high: 450, medium: 300, low: 200 },
});

export type BloomSize = 'patch' | 'bloom' | 'plague';
export const BLOOM_SIZES: readonly BloomSize[] = ['patch', 'bloom', 'plague'];
export type BloomColor = 'mixed' | 'amethyst' | 'teal' | 'rose' | 'neon';
export const BLOOM_COLORS: readonly BloomColor[] = ['mixed', 'amethyst', 'teal', 'rose', 'neon'];

/** Palettes (sRGB hex): 3 variants each. */
export const PALETTES: Record<BloomColor, readonly number[]> = {
  mixed: [0x9b5cff, 0x2fd8c8, 0xff6fa8, 0xc08bff, 0x5ef0e0, 0xff9cc8],
  amethyst: [0x9b5cff, 0xc08bff, 0x6a3df0, 0xb47cff],
  teal: [0x2fd8c8, 0x5ef0e0, 0x1aa3b8, 0x8ff7ea],
  rose: [0xff6fa8, 0xff9cc8, 0xe0508a, 0xffb8d8],
  neon: [0xff2bd6, 0x23f5ff, 0xb6ff2b, 0x7a3bff],
};

export const qKey = (level: string): 'high' | 'medium' | 'low' => (level === 'low' ? 'low' : level === 'medium' ? 'medium' : 'high');
