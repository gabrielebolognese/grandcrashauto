import { defineFeatureConfig } from '../../game/features';

/** T6-N05 · CONFIG.features.thinice (live in ?debug; read at use time). */
export const ICE = defineFeatureConfig('thinice', {
  tile: 16, // m per tile (grid cell)
  maxRadius: 900, // m from the freeze point
  maxTiles: 6400,
  maxSheets: 2,
  thickness: 0.5, // default thickness (m) for `freeze` without a number
  roadThickness: 1.2, // the ice road strip (m)
  roadSide: 0.4, // beside the road on a default freeze (m)
  roadHalf: 9, // m either side of the ice road centre line
  freeboardLake: 0.18, // ice top above the still level (m)
  freeboardSea: 0.55, // sea sheets ride higher (waves under them)
  growS: 3, // freeze animation (s)
  thawS: 4,
  // bearing: capacity (kg) = gold × (thickness cm)² (Gold's rule; 3.5–7 kg/cm²)
  gold: 6,
  crackedWeak: 0.55, // capacity lost on a fully cracked tile
  neighbour: 0.45, // share of a load felt by the 8 neighbours
  riseRate: 2.2, // 1/s: stress climbing toward the load
  decay: 0.06, // stress lost per s when unloaded
  waveK: 0.7, // flexural wave: × (1 + waveK) at the critical speed √(g·depth)
  waveWidth: 0.4, // fraction of the critical speed around the peak
  impactK: 0.06, // stress per (m/s of landing × t) / capacity t
  blastK: 1.0, // damage.hit: stress = blastK × impulse / (capacity t × (1 + r/tile)²)
  holeK: 0.25, // instant hole radius = holeK × blast radius
  crackAt: 0.6,
  breakAt: 1.0,
  crackSpeed: 60, // m/s the crack tips race
  crackReach: 9, // tiles a seeded crack runs (more with stress)
  branch: 0.25,
  maxTips: 80,
  // floes
  floeGrid: 2, // each broken tile → floeGrid² pieces
  floeCap: 40,
  floeCapPhone: 16,
  floeMassK: 0.4, // "rotten ice": lighter floes tip more (buoyancy scaled the same: they still float level)
  tipK: 3.5, // extra push of a load on a floe edge (× its weight)
  floeFriction: 0.06,
  iceFriction: 0.12,
  refreeze: 90, // s; 0 = never
  // grip (PlayerVehicle hook)
  grip: 0.35,
  gripHeavy: 0.55, // trucks (> 6 t): studded tyres
  // sinking (fleet / debris through the ice)
  sinkS: 8,
  // dressing
  huts: 12,
  skaters: 8,
  poleEvery: 40,
  pondDepth: 2.4, // m: a spawned pond's water level above its highest ground (the snow berm hides the rise)
  rink: true, // T6-N05-b: a hockey rink (boards, goals, a 3-on-3 game) on lakes and ponds that have room
  // auto freeze
  autoFreeze: true,
  autoRadius: 1500,
  autoSnow: 0.6, // env weather.snow above this freezes lakes near you at autoThick
  autoThick: 0.3,
  coldThick: 0.6, // arctic / alpine lakes
  dropBeyond: 6000, // auto sheets farther than this are dropped
  // under-ice camera
  underS: 6,
  // T6-N05-b pressure ridges (big blasts push the ice into a ring of tilted slabs)
  ridgeMin: 3, // blast power (impulse × kind / 10) for a ridge (a car bomb ≈ 2.5, `ice crack … 2` = 5)
  ridgeMax: 6, // ridges alive at once (the oldest goes)
  ridgeSegs: 140, // segments per ring at most (3 slabs + 1 collider each)
  ridgeMaxR: 170, // m: bigger blasts shatter the sheet instead
});

export type IceCfg = typeof ICE;
