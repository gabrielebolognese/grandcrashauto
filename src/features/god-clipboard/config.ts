import { defineFeatureConfig } from '../../game/features';

/** T2-N17 · World clipboard: CONFIG.features.clipboard (live in ?debug; read at use time). Metres, seconds, kg. */
export const CB = defineFeatureConfig('clipboard', {
  /** Max box (W × H × D, m): desktop / phones. */
  maxBox: [400, 600, 400] as number[],
  maxBoxPhone: [200, 300, 200] as number[],
  /** Auto box from a ground hit (cube edge, m); min box edge. */
  groundBox: 60,
  minBox: 4,
  /** Triangle caps (high / low / phone). */
  triCap: 120000,
  triCapLow: 50000,
  triCapPhone: 25000,
  /** Triangles crossing a box face larger than this (m, longest edge) are clipped by the face (clean cuts). */
  sliceEdge: 6,
  /** Cell edge = max(cellMin, longest box edge / cellDiv); ≤ maxCells (phones maxCellsPhone). */
  cellMin: 4,
  cellDiv: 10,
  maxCells: 600,
  maxCellsPhone: 200,
  /** Ground skirt: sample step (m), soil below the ground (m, min) and the deepest skirt (m below ground). */
  skirtStep: 4,
  skirtSoil: 2,
  skirtMaxDepth: 40,
  /** Scan job: ms per frame slice; the scanner sweep lasts at least this (real s). */
  sliceMs: 2,
  minScanSeconds: 0.8,
  /** Clips kept (session). */
  maxClips: 6,
  /** Mass model: kg per m² of surface (walls, floors, rock faces); solid ground skirt kg per m³; cap (kg). */
  surfaceKg: 900,
  soilKg: 1800,
  massCap: 40000000,
  /** Compound collider boxes on a paste (coarse grid at ≥ 2× cell). */
  maxColliders: 64,
  /** Paste: the shimmer-in (real s); sky drop altitude (m above ground) / ghost distance when the crosshair hits sky. */
  revealSeconds: 0.5,
  skyAlt: 800,
  skyLook: 600,
  stampAlt: 300,
  /** Scale steps (Shift+wheel / D-pad ↑↓). */
  scales: [0.25, 0.35, 0.5, 0.7, 1, 1.4, 2, 4, 8] as number[],
  /** Rotation step (deg). */
  rotStep: 15,
  /** Live pastes (desktop / phones); beyond it the oldest breaks apart in place. Total kept incl. rubble = × 2. */
  maxPastes: 20,
  maxPastesPhone: 6,
  /** Stamp: one paste every stampEvery real s while place is held (or each stampDist m of drag). */
  stampEvery: 0.25,
  stampDist: 30,
  /** Breaking: impact speed (m/s, Δv of the paste or the speed of what hit it) that breaks; radius = r0 + k·v, clamped. */
  breakSpeed: 6,
  breakR0: 4,
  breakRk: 0.9,
  breakRMin: 8,
  breakRMax: 80,
  /** Contact force threshold = mass × this (N/kg) (≈ 40 g of deceleration). */
  forcePerKg: 400,
  /** Big landing: faster than this (m/s) → a cascade over cascadeSeconds (from the contact point up). */
  cascadeSpeed: 25,
  cascadeSeconds: 0.6,
  /** What the remaining body keeps of its pre-impact velocity after a big landing (the top keeps going over). */
  keepGoing: 0.55,
  topple: 0.35,
  /** Chunks: new bodies per frame; spread speed (m/s) of a broken chunk. */
  perFrame: 40,
  spread: 5,
  /** Hit-stop + bigMoment above this mass (kg); dust + explosionEx (no fire) above dustMass. */
  bigMass: 2000000,
  dustMass: 5000000,
  /** Director: anticipation shot for pastes ≥ this mass falling more than directorDrop m. */
  directorMass: 2000000,
  directorDrop: 100,
  /** Aim ray reach (m). */
  aimRange: 3000,
});
