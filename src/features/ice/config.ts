import { defineFeatureConfig } from '../../game/features';

/** E06 · CONFIG.features.ice (live in ?debug; read at use time). */
export const ICECFG = defineFeatureConfig('ice', {
  // ── natural fronts (arctic shores, deterministic lattice) ──
  cell: 4000, // m, lattice cell (one candidate front per cell)
  arcticMin: 0.55, // arctic biome weight at the shore for a natural front
  chance: 0.75, // share of arctic cells with a shore that get a front
  scanRadius: 7000, // m around the focus scanned for fronts
  buildRadius: 4200, // m: fronts nearer than this are built
  dropRadius: 6500, // m: built fronts beyond this are dropped (calved seracs / collapsed shelves are remembered)
  // ── layout ──
  length: [360, 680], // m of ice front
  height: [40, 80], // m above the water
  colW: [20, 38], // serac column width (m)
  rowDepth: [26, 40], // m per serac row (3 rows + the tongue)
  tongue: [120, 200], // m: the sloping glacier tongue behind the seracs
  shelfChance: 1 / 3,
  shelfLength: [500, 3000], // m seaward
  shelfThick: 30,
  shelfFreeboard: 3.5,
  cells: { high: 60, medium: 40, low: 24 },
  eggChance: 0.25,
  // ── calving ──
  seracHp: 140, // a rocket (dp 160) on a column calves it; bullets chip (≈ 18 hits)
  crackS: [1, 2], // pause between the crack and the lean
  theta0: 0.1, // rad: start lean (sets the topple time, ≈ 5–7 s for an 80 m column)
  omega0: 0.02,
  handoff: 1.2, // rad: the toppling column becomes a free iceberg past this lean
  stagger: [0.25, 1.1], // s between columns of one blast
  ambient: [40, 120], // s between ambient calvings (arctic fronts within ambientReach)
  ambientReach: 3000,
  waveA0: [4, 12], // E04 wave amplitude of a calving (by volume)
  // ── icebergs ──
  density: 917,
  drag: 0.6,
  angDrag: 0.5,
  bergsHigh: 12,
  bergsMedium: 6,
  bergsLow: 3,
  bergsTotal: 36, // floating (kinematic) bergs kept; beyond, the oldest sink
  bob: 0.6, // m
  // ── shelf collapse ──
  collapseRadius: 30, // explosion radius on the shelf that collapses it
  collapseDamage: 2400, // or this much accumulated damage on the shelf
  calvesForShelf: 3, // calvings within 60 s on a front with a shelf collapse it
  crackSpeed: 120, // m/s along the cell graph
  driftSpeed: [0.5, 2],
  tiltMax: 35, // deg
  cellsPhysHigh: 12,
  cellsPhysMedium: 8,
  cellsPhysLow: 4,
  shelfWaveA0: [10, 20],
  iceFriction: 0.05,
});

export type IceCfg = typeof ICECFG;

export const range = (r: readonly number[], t: number): number => r[0] + (r[1] - r[0]) * t;
