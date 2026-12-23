import { defineFeatureConfig } from '../../game/features';
import type { ShipSpec, ShipTypeId } from './types';

/** SH01 · the fleet table (real proportions, docs/part4/SH01.md). Air draft = height above the water. */
export const SHIP_SPECS: Record<ShipTypeId, ShipSpec> = {
  speedboat: { type: 'speedboat', name: 'Rip Tide 38', kind: 'Offshore speedboat', icon: '🚤', L: 11.6, B: 2.6, T: 0.7, deckB: 2.6, airDraft: 2.4, displacement: 5.5, topSpeed: 120, turnDia: 45, color: '#ff5a4e' },
  jetski: { type: 'jetski', name: 'Skeeter', kind: 'Jet ski', icon: '🛥️', L: 3.3, B: 1.2, T: 0.35, deckB: 1.2, airDraft: 1.2, displacement: 0.45, topSpeed: 105, turnDia: 12, color: '#b6f03c' },
  trawler: { type: 'trawler', name: 'Marnie Gale', kind: 'Stern trawler', icon: '🎣', L: 34, B: 8.5, T: 3.8, deckB: 8.5, airDraft: 16, displacement: 520, topSpeed: 22, turnDia: 140, color: '#e0473a' },
  yacht: { type: 'yacht', name: 'Halcyon Azure', kind: 'Superyacht', icon: '🛥️', L: 92, B: 14, T: 4.2, deckB: 14, airDraft: 24, displacement: 3100, topSpeed: 41, turnDia: 380, color: '#3d5a9e' },
  ferry: { type: 'ferry', name: 'Coastline Spirit', kind: 'Car ferry', icon: '⛴️', L: 186, B: 28, T: 6.6, deckB: 28, airDraft: 42, displacement: 24000, topSpeed: 43, turnDia: 850, color: '#f4f4f4' },
  container: { type: 'container', name: 'Meridian Atlas', kind: 'Container ship', icon: '🚢', L: 300, B: 48, T: 14, deckB: 48, airDraft: 62, displacement: 150000, topSpeed: 44, turnDia: 1100, color: '#4aa3ff' },
  tanker: { type: 'tanker', name: 'Pelican Crown', kind: 'Supertanker (VLCC)', icon: '🛢️', L: 330, B: 60, T: 21, deckB: 60, airDraft: 50, displacement: 340000, topSpeed: 29, turnDia: 1400, color: '#c0392b' },
  liner: { type: 'liner', name: 'Solstice Grandeur', kind: 'Cruise liner', icon: '🛳️', L: 300, B: 38, T: 8.6, deckB: 38, airDraft: 66, displacement: 78000, topSpeed: 41, turnDia: 950, color: '#ffd35a' },
  carrier: { type: 'carrier', name: 'Bastion', kind: 'Aircraft carrier', icon: '⚓', L: 320, B: 40, T: 11, deckB: 76, airDraft: 62, displacement: 95000, topSpeed: 59, turnDia: 1100, color: '#9aa4ad' },
  // SH04 · mega ships
  megaliner: { type: 'megaliner', name: 'Colossus Aurelia', kind: 'Mega-liner', icon: '🛳️', L: 450, B: 66, T: 11, deckB: 66, airDraft: 96, displacement: 280000, topSpeed: 44.4, turnDia: 1600, color: '#ffe39a' },
  supercarrier: { type: 'supercarrier', name: 'Dominion', kind: 'Supercarrier', icon: '⚓', L: 420, B: 52, T: 13, deckB: 92, airDraft: 74, displacement: 160000, topSpeed: 63, turnDia: 1400, color: '#8a96a3' },
  // T7-N01 · warships
  dreadnought: { type: 'dreadnought', name: 'Tempest', kind: 'Dreadnought battleship', icon: '⚔️', L: 270, B: 36, T: 10, deckB: 36, airDraft: 52, displacement: 58000, topSpeed: 55.6, turnDia: 1100, color: '#6f8294' },
  cruiser: { type: 'cruiser', name: 'Corsair', kind: 'Heavy cruiser', icon: '🗡️', L: 190, B: 21, T: 6.5, deckB: 21, airDraft: 38, displacement: 17000, topSpeed: 63, turnDia: 800, color: '#8796a6' },
  // T7-N08 · Wildcat oil fields
  fpso: { type: 'fpso', name: 'Wildcat Spirit', kind: 'FPSO (floating production ship)', icon: '🛢️', L: 260, B: 46, T: 16, deckB: 46, airDraft: 104, displacement: 230000, topSpeed: 22, turnDia: 1300, color: '#b0452e' },
  driftcity: { type: 'driftcity', name: 'Driftcity', kind: 'Floating city', icon: '🏙️', L: 1600, B: 600, T: 12, deckB: 600, airDraft: 354, displacement: 10_000_000, topSpeed: 18.5, turnDia: 6000, color: '#b8a6e8' },
};

export const KN = 0.514444; // m/s per knot

/**
 * SH02 table: a = 0→90 % top-speed time (s), stop = crash-stop distance from full speed (m), GM = metacentric height
 * (m), spool = engine response (s, 0 → full), slew = rudder slew (°/s); small = throttle boat (W gas / S brake) instead
 * of a telegraph; planing = dynamic lift above `planeFrom` × top speed; thruster = bow thruster; latG = most lateral g in
 * a turn (small fast boats: the turning circle widens with speed past it).
 */
export interface ShipDriveSpec {
  a: number;
  stop: number;
  GM: number;
  spool: number;
  slew: number;
  small: boolean;
  planing: number;
  planeFrom: number;
  thruster: boolean;
  latG: number;
}
export const SHIP_DRIVE: Record<ShipTypeId, ShipDriveSpec> = {
  speedboat: { a: 6, stop: 35, GM: 0.8, spool: 0.4, slew: 120, small: true, planing: 0.62, planeFrom: 0.22, thruster: false, latG: 1.3 },
  jetski: { a: 4, stop: 15, GM: 0.2, spool: 0.3, slew: 200, small: true, planing: 0.7, planeFrom: 0.2, thruster: false, latG: 1.6 },
  trawler: { a: 40, stop: 60, GM: 0.7, spool: 3, slew: 15, small: false, planing: 0, planeFrom: 1, thruster: false, latG: 0.6 },
  yacht: { a: 45, stop: 140, GM: 1.5, spool: 4, slew: 12, small: false, planing: 0.22, planeFrom: 0.7, thruster: true, latG: 0.6 },
  ferry: { a: 90, stop: 400, GM: 2.0, spool: 8, slew: 8, small: false, planing: 0, planeFrom: 1, thruster: true, latG: 0.6 },
  container: { a: 150, stop: 900, GM: 1.5, spool: 15, slew: 6, small: false, planing: 0, planeFrom: 1, thruster: false, latG: 0.6 },
  tanker: { a: 180, stop: 1100, GM: 6.0, spool: 25, slew: 5, small: false, planing: 0, planeFrom: 1, thruster: false, latG: 0.6 },
  liner: { a: 120, stop: 650, GM: 2.0, spool: 12, slew: 8, small: false, planing: 0, planeFrom: 1, thruster: true, latG: 0.6 },
  carrier: { a: 90, stop: 600, GM: 3.0, spool: 10, slew: 8, small: false, planing: 0, planeFrom: 1, thruster: true, latG: 0.6 },
  megaliner: { a: 150, stop: 900, GM: 2.5, spool: 14, slew: 7, small: false, planing: 0, planeFrom: 1, thruster: true, latG: 0.6 },
  supercarrier: { a: 100, stop: 750, GM: 3.2, spool: 10, slew: 8, small: false, planing: 0, planeFrom: 1, thruster: true, latG: 0.6 },
  dreadnought: { a: 100, stop: 700, GM: 2.6, spool: 10, slew: 8, small: false, planing: 0, planeFrom: 1, thruster: false, latG: 0.6 },
  cruiser: { a: 70, stop: 450, GM: 1.6, spool: 7, slew: 10, small: false, planing: 0, planeFrom: 1, thruster: false, latG: 0.6 },
  fpso: { a: 200, stop: 1100, GM: 5.0, spool: 25, slew: 5, small: false, planing: 0, planeFrom: 1, thruster: true, latG: 0.6 },
  driftcity: { a: 400, stop: 2000, GM: 40, spool: 30, slew: 4, small: false, planing: 0, planeFrom: 1, thruster: true, latG: 0.3 },
};

/**
 * SH03 · midships hull girder strength (GN·m, tapering to 30 % at the ends): the liner's 6.5 GN·m from the spec,
 * the others scaled by displacement × length (the still-water moment of a hull scales with W·L).
 */
export function hullStrengthOf(t: ShipTypeId): number {
  const s = SHIP_SPECS[t];
  return Math.round(5.8 * ((s.displacement * s.L) / (78000 * 300)) * 1000) / 1000;
}

/**
 * SH03-b · how many pieces a hull may end in by BENDING (the hull girder): long pieces of these types keep a hull beam
 * after the first break, so a broken tanker / box ship snaps a second time (3 pieces). Everything else breaks in two.
 */
export const BREAK_INTO: Partial<Record<ShipTypeId, number>> = { fpso: 3, tanker: 3, container: 3, megaliner: 3, supercarrier: 3, driftcity: 4 };

/** CONFIG.features.ships (live in ?debug; read at use time). */
export const SHIPS_CFG = defineFeatureConfig('ships', {
  /** SH04: a sunk mega ship sails its home loop again after this long (s, out of view) */
  megaReturnS: 180,
  /** traffic density 0 off · 1 normal · 2 dense (`ships traffic off|on|dense`) */
  traffic: 1,
  /** lanes are gathered within this radius of the camera (m); phones use `radiusPhone` */
  radius: 13000,
  radiusPhone: 9000,
  /** most traffic records kept (nearest first) */
  maxShips: 24,
  maxShipsPhone: 12,
  /** real (kinematic rail) traffic ships at once by quality: low / medium / high (phones: low) */
  nearCap: [2, 4, 6],
  /** spawned ships that may be real at once (beyond: impostors) */
  spawnCap: 12,
  spawnCapPhone: 6,
  /** materialise inside nearBase + nearPerL × L (phones: nearBasePhone + nearPerLPhone × L) */
  nearBase: 900,
  nearPerL: 4,
  nearBasePhone: 600,
  nearPerLPhone: 3,
  /** impostors drawn within (m) */
  farDraw: 16000,
  /** SH04: Driftcity's skyline is drawn from this far (m) */
  farDrawCity: 22000,
  /** T1 hook (TODO-Z04): a far ship becomes a ctx.lod impostor card (every type in ONE draw) once it is smaller on
   *  screen than this share of a baked view (128 px views, 64 on phones). Off until someone has looked at them (`lod ships on`) */
  cards: false,
  cardShare: 0.25,
  cardSharePhone: 0.4,
  /** lane ships sail at this share of the top speed (random in the range) */
  laneSpeedMin: 0.7,
  laneSpeedMax: 0.9,
  /** spawned ships: default share of the top speed (0 = anchored) */
  spawnSpeed: 0.6,
  /** crossing rule: the later ship slows to this share until clear */
  crossSlow: 0.3,
  /** LOD switch: lod0 within lod0Base + lod0PerL × L, lod1 within lod1Base + lod1PerL × L (capped below the near radius) */
  lod0Base: 180,
  lod0PerL: 2.6,
  lod1Base: 420,
  lod1PerL: 5.2,
  /** phones / low: one LOD coarser */
  lodBiasPhone: 1,
  /** container tiers drawn on phones / low */
  containerTiersLow: 3,
  /** wave response smoothing τ = waveTau × √L (s) */
  waveTau: 0.11,
  /** gentle natural roll amplitude (deg) on top of the waves, small ships roll more */
  rollDeg: 1.6,
  /** horn volume (0..1) */
  hornVolume: 0.7,
  /** gulls around trawlers */
  gulls: 22,
  /** wakes (1 draw for every ship) */
  wakes: true,
  /** spiral water search for spawns: grid step (m) and reach (m) */
  searchStep: 50,
  searchReach: 3000,
  /** spawn: keep this under the keel (m) */
  keelClear: 2,

  // ── free ships (released / thrown / dropped / split / holed / beaching): ShipFloat.ts ──
  /** physics mass cap (t): hydro forces scale with it, so accelerations stay exact while contacts stay stable */
  physMassCapT: 40000,
  /** ships fall with real gravity (m/s²), not the arcade world's */
  gravity: 9.81,
  /** hull stations sampled per free body (SH02 ≤ 24) */
  stations: 20,
  /** drag in the water (per immersed share): a = c1·v + c2·v|v| per hull axis; c2 = k / L (long, lat) or k / T (vertical) */
  dragLong1: 0.02,
  dragLongK: 0.6,
  dragLat1: 0.12,
  dragLatK: 6,
  dragVertK: 0.6,
  /** heave/pitch and roll damping ratios (SH02 ζ 0.25 / 0.08) */
  zetaHeave: 0.25,
  zetaRoll: 0.08,
  /** roll angle (deg) past which the righting arm reverses (it capsizes) */
  capsizeDeg: 70,
  /** ground contact: sinking (m) at which the whole keel carries the weight; friction (sand / rock) */
  groundSink: 0.18,
  groundZeta: 0.55,
  frictionSand: 0.5,
  frictionRock: 0.8,
  /** ground / water samples along a free hull per second (faster while moving) */
  sampleHz: 10,
  /** flooding time scale (SH03 sinkSpeed: 6 = a scuttled liner in ~3 min) and the open face of a split (×) */
  sinkSpeed: 6,
  openFace: 3.5,
  /** a free ship floating upright and slow this long sails on (s) */
  settleS: 4,
  /** free bodies at once (desktop / phone): the farthest wreck goes first */
  maxFree: 8,
  maxFreePhone: 4,
  /** a free wreck this far beyond its near radius (m) for `wreckFarS` s is removed */
  wreckFar: 600,
  wreckFarS: 20,
  /** ram: OVERDRIVE thrust × (SH02: ×4) and speed × top speed; keeps driving this long after grounding (s) */
  ramThrust: 4,
  ramSpeed: 1.25,
  ramPushS: 7,
  /** split: separation Δv (m/s) and the sag spin of each piece's torn end (rad/s) */
  splitKick: 0.6,
  splitSag: 0.12,
  /** T6-N07 Sever cut: extra separation Δv (m/s) along the cut normal (the falling side drifts off) */
  severKick: 1.8,

  // ── SH02 · driving (ShipDynamics.ts / ShipController.ts / ShipPlayer.ts) ──
  /** per type: a, stop, GM, spool, slew… (the SH02 table; Ø = the spec table's turnDia) */
  types: Object.fromEntries(Object.entries(SHIP_DRIVE).map(([k, d]) => [k, { drive: { ...d }, hullStrength: hullStrengthOf(k as ShipTypeId), breakInto: BREAK_INTO[k as ShipTypeId] ?? 2 }])) as Record<ShipTypeId, { drive: ShipDriveSpec; hullStrength: number; breakInto: number }>,
  /** OVERDRIVE (hold Shift): thrust × and the top speed it reaches (× top speed) */
  overdriveThrust: 4,
  overdriveTop: 1.25,
  /** nondimensional yaw time constant T' (yaw lag = T' · L / v) */
  yawT: 1.4,
  /** prop wash: rudder flow² at standstill = wash × order × vTop² (ships turn while gathering way) */
  wash: 0.05,
  /** hull lateral resistance a = latLin · v + latQuad / L · v|v| (applied at mid-draft: big ships heel out) */
  latLin: 0.6,
  latQuad: 6,
  /** bow thruster side acceleration (m/s²), works below thrusterMaxV (m/s) */
  thrusterAcc: 0.05,
  thrusterMaxV: 3,
  /** astern-going thrust share of ahead (astern top speed ≈ √ of it) */
  asternShare: 0.36,
  /** throttle boats (speedboat, jet ski): astern top ≈ √0.04 = 20 % */
  asternShareSmall: 0.04,
  /** planing hulls bank into turns up to this (deg), small boats */
  leanDeg: 28,
  /** telegraph: held W/S repeats a step every (s) */
  telegraphRepeat: 0.35,
  /** anchor: drop above this speed runs the chain (m/s), it parts above anchorSnap (m/s); rest length × depth */
  anchorRun: 4,
  anchorSnap: 12,
  anchorScope: 3,
  /** boarding reach (m): on foot / car to a boarding point, small boats / big ships */
  boardSmall: 12,
  boardBig: 30,
  /** last safe pose: recorded every (s) */
  safeEvery: 5,
  /** shipImpact: contact force threshold × m g */
  impactG: 0.15,
  /** AI: real traffic ships on dynamics while you drive (low / medium / high; phones = low), within max(aiReach, 2.5 (L1 + L2)) m */
  aiCap: [2, 4, 6],
  aiReach: 1500,
  /** a driven hull aground heels over in the sand up to this (deg) */
  beachHeelDeg: 10,
  /** a ram involving your ship above this energy (MJ) gets a slow-mo beat */
  ramSlowMJ: 150,

  // ── SH03 · damage, flooding, hull beam, breakup, sinking (sink/*.ts) ──
  /** downflooding: opening width (m) per metre of compartment length once the still sea is downfloodSill (m: door
   * sills, vents) above its lowest deck corner */
  downflood: 0.015,
  downfloodSill: 1.5,
  /** progressive flooding: share of a bulkhead crest that lets water over (weir width × this) */
  spillOpen: 0.1,
  /** cross-flooding ducts between the port / starboard compartments: area = crossDuct × capacity^⅔ (m²) */
  crossDuct: 0.05,
  /** an intact hull's bilge pumps: share of a compartment cleared per second (real time, not × sinkSpeed) */
  pumpRate: 0.01,
  /** split pieces: torn internal bulkheads leak: crest at this share of the hull depth, spill × pieceSpill */
  pieceCrest: 0.85,
  pieceSpill: 1,
  /** the stern sequence (stern pieces of hulls ≥ sternSeqMinL m): falls back (s), rises to sternDeg over sternRiseS (s),
   * hangs hangMinS..hangMaxS (s) sinking no faster than hangSink (m/s), then slides under */
  sternSeqMinL: 120,
  sternFallS: 4,
  sternRiseS: 14,
  sternDeg: 78,
  hangMinS: 20,
  hangMaxS: 40,
  hangSink: 0.25,
  /** a bow piece under water planes away nose down at this angle (deg) */
  diveDeg: 40,
  /** free-surface GM loss × (1 = the full Σ i / ∇) */
  freeSurfaceK: 1,
  /** hull beam: evaluated every (s); hulls shorter than beamMinL (m) never snap from bending */
  beamEvery: 0.2,
  beamMinL: 150,
  /** groans above this share of a joint's strength; snaps above 1 once held breakHold (s) */
  groanAt: 0.8,
  breakHold: 0.35,
  /** joint strength × while a section beside it burns / for good after an explosion within 0.25 B of it */
  weakFire: 0.6,
  weakBlast: 0.2,
  /** a flooding intact hull past this trim (deg) snaps at its most loaded joint anyway (the Titanic moment) */
  breakTrimDeg: 13,
  /** SH03-b: pieces of types that break into 3 (types.<id>.breakInto) keep a hull beam when at least this long (m); their
   * torn girder holds × pieceWeak; no second snap within pieceBreakMinS (s) of the first; a flooding piece past
   * pieceBreakTrimDeg (deg, either way) snaps anyway */
  beamPieceMinL: 90,
  pieceWeak: 0.5,
  pieceBreakMinS: 7,
  pieceBreakTrimDeg: 26,
  /** SH03-b: F03 director takes (score ≈ worth a take-over next to you; the director × proximity × novelty): the break,
   * a stern standing up, a big hull going under (× its length / 300 m) */
  dirBreakScore: 2.6,
  dirSternScore: 1.8,
  dirSinkScore: 1.9,
  /** SCUTTLE: the bow seacocks are sized to sink the ship in about this long (s of game time at sinkSpeed 6) */
  scuttleS: 260,
  /** X: engine-room hole (m², both sides) */
  engineHole: 30,
  /** a traffic ship that sank is replaced on its lane after this long (s) */
  laneRefillS: 120,
  /** removal: a sunk body goes once its top is this deep (m), or after sunkMaxS (s) */
  sunkDepth: 80,
  sunkMaxS: 150,
  /** split cinematic: slow-mo scale / seconds and the break camera (s), when the camera is within reach + L (m) */
  splitSlow: 0.25,
  splitSlowS: 2.5,
  splitCamS: 6,
  splitCamReach: 1500,
  /** pieces per ship, sinking pieces at once (desktop / phone) */
  maxPieces: 4,
  maxSinking: 8,
  maxSinkingPhone: 4,
  /** fires: per ship / in all; spread to a neighbour every fireSpreadS (± 35 %) with fireSpreadP; soot to 1 over charS (s) */
  firesPerShip: 6,
  firesMax: 12,
  fireSpreadS: 11.5,
  fireSpreadP: 0.4,
  charS: 60,
  /** oil: a burning slick every oilEvery (± 1) s per holed cargo tank; slicks alive at once (phone) */
  oilEvery: 5,
  oilMax: 24,
  oilMaxPhone: 10,
  /** whirlpool: bodies heavier than whirlMinT (t) going under spawn one for whirlS s: radius × length, swirl / inward (m/s) */
  whirlMinT: 20000,
  whirlS: 25,
  whirlR: 0.6,
  whirlSwirl: 6,
  whirlIn: 2,
  /** lifeboats: lowered at this flooded share (or ABANDON SHIP); one davit every boatEvery s, lower / motor speeds (m/s) */
  boatsAt: 0.3,
  boatEvery: 1.5,
  boatLower: 2,
  boatSpeed: 3,
  /** people go over the side past this list (deg) or after the split; at most (phone) */
  jumpListDeg: 8,
  jumpers: 24,
  jumpersPhone: 8,

  // ── SH03-b / SH05 · loose containers (vs/Spill.ts) ──
  /** a break empties the bays within spillReach (m) of the tear: up to spillSplit boxes per piece (phones spillSplitPhone) */
  spillSplit: 30,
  spillSplitPhone: 12,
  spillReach: 14,
  /** past this heel / trim (deg) the top boxes on the low side slide off at spillRate boxes/s (more the steeper) */
  spillListDeg: 20,
  spillRate: 4,
  /** boxes going over within this distance of the camera (m) get a physical pool body; farther ones fall ballistic */
  spillBodyReach: 1500,
  /** a floating box leaks and goes under after boxSinkMin..boxSinkMax (s) */
  boxSinkMin: 30,
  boxSinkMax: 300,
  /** a floating box drifts at this share of the wind */
  boxLeeway: 0.03,
  /** SH05 Ducks.ts: one spilled box in 1 / duckChance bursts into rubber ducks when it hits the sea (count per burst,
   * phones), they float duckLife s, size × (≈ 0.45 m at 1), drift at duckLeeway × the wind */
  duckChance: 0.025,
  duckCount: 1500,
  duckCountPhone: 300,
  duckLife: 600,
  duckSize: 1.6,
  duckLeeway: 0.05,

  // ── SH05 · planes vs ships (vs/ShipHits.ts) ──
  /** joint energy (GJ) of a 300 m hull's superstructure / hull, scaled by (L / 300)² (0.03..4) */
  superGJ: 6,
  hullGJ: 20,
  /** a superstructure block hit with more than punchFrac × its joint energy lets the wreck through (collider off
   * punchS s; the wreck keeps punchKeep..punchKeepMax of its speed); ≥ 1 × on a top block tears it off for good */
  punchFrac: 0.12,
  punchS: 1.5,
  punchKeep: 0.5,
  punchKeepMax: 0.7,
  /** hits below holeMinMJ only scorch (no hole: a trainer's bump doesn't cripple a liner); decks take deckMinMJ */
  holeMinMJ: 6,
  deckMinMJ: 60,
  /** heel (deg) = heelK · E / (20 · displacement kg), ≤ heelMaxDeg; skipped below 0.4° */
  heelK: 3,
  heelMaxDeg: 8,
  /** impacts / blasts above spillMJ within spillReachImpact (m) of a container stack throw boxes off */
  spillMJ: 50,
  spillReachImpact: 30,
  /** burning wreck patches riding a deck (fx.attachFire), at most */
  deckFires: 8,
});

export type ShipsCfg = typeof SHIPS_CFG;
