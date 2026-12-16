import { defineFeatureConfig } from '../../game/features';

/** G04 · Spawn anything: CONFIG.features.spawn (live in ?debug; read at use time). */
export const SPAWN = defineFeatureConfig('spawn', {
  /** front: the target point is this far ahead (m), grown by the item's footprint, clamped to [frontMin, frontMax]. */
  frontMin: 25,
  frontMax: 60,
  /** crosshair: ray length (m) from the camera through the screen centre; fallback distance ahead on a miss. */
  crosshairRange: 2000,
  crosshairFallback: 40,
  /** sky: base height above the target ground (m) and the extra random stagger for a batch (count > 1). Spec 300–600:
   *  other lanes' bodies tunnel through the terrain at 80–110 m/s and a chase camera sees nothing for 8 s, so the
   *  default rain is 80–160 m; `spawn … sky 300` gives the long drop. */
  skyHeight: 80,
  skyStagger: 80,
  /** Initial fall speed of sky items (m/s, down). */
  skyDropSpeed: 4,
  /** moving: initial speed along the formation heading (m/s; 28 = 100 km/h). */
  moveSpeed: 28,
  /** ONCOMING ("moving toward me"): the formation appears this far ahead (m); planes and jets further out. */
  oncomingDist: 150,
  oncomingDistAir: 900,
  /** Formations: spacing = footprint × spacing; ring radius = max(ringMin, n × footprint × ringK); scatter radius. */
  spacing: 2.2,
  ringMin: 12,
  ringK: 0.6,
  scatterRadius: 30,
  /** Budget (local adapters until Z07 / Z05): spawned items alive at once by quality level (phones × capPhone). */
  capLow: 16,
  capMedium: 32,
  capHigh: 80,
  capPhone: 0.75,
  /** Active physics bodies (phones / desktop medium / desktop high); a spawn is trimmed to stay `bodyMargin` below. */
  maxBodiesPhone: 150,
  maxBodiesMedium: 250,
  maxBodiesHigh: 400,
  bodyMargin: 20,
  /** A batch spawns synchronously within this many ms; the rest goes to ctx.tasks (≤ 2 ms slices per frame). */
  syncBudgetMs: 4,
  /** Log of spawned items (ring) used for the cap, `spawned`, `despawn`, bookmarks and U. */
  logMax: 200,
  /** The phone ↻ AGAIN chip stays this many seconds after a spawn (real time). */
  againChipS: 20,
  /** Sky drops: a target ring on the ground under each falling item (max markers). */
  markers: true,
  markerMax: 48,
  /** Spawn-in puff + pop (ground spawns) and the falling whistle (sky). */
  puffs: true,
  sound: true,
  /** Built-in crates (god.crate*): edge (m), mass (kg), splinter force window (N; harder hits break more of them). */
  crateSize: 1.25,
  crateMass: 70,
  crateBreakMin: 45000,
  crateBreakMax: 220000,
  /** Capacity of the crate pool (instances + bodies; desktop / phones). */
  crateMaxDesktop: 600,
  crateMaxPhone: 240,
  /** TNT crate blast (radius m, impulse). */
  tntRadius: 14,
  tntImpulse: 34,
  /** Dumb cars: low-friction box (rolls like a car with its wheels locked straight); moving ones hold their speed
   *  (cruise) until a hard hit, a flip or 0.5 hp, with at most dumbCarDrive × g of push. */
  dumbCarFriction: 0.15,
  dumbCarDrive: 0.45,
  /** Kicker ramp (m): length, width, height. The mega ramp is ×megaScale. */
  rampLength: 14,
  rampWidth: 7,
  rampHeight: 3.6,
  megaScale: 2.6,
});

export type SpawnConfig = typeof SPAWN;
