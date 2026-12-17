import { defineFeatureConfig } from '../../game/features';

/**
 * P07 · more aircraft: live tunables (CONFIG.features.aircraft, ?debug panel). Flight-model numbers of the four plane
 * types (Packhorse, Gullwing, Leviathan, Thermal) live in CONFIG.planes.<type>; this block is the feature's own:
 * cargo drops, thermals, the airship and the paraglider.
 */
export const ACFG = defineFeatureConfig('aircraft', {
  cargo: {
    /** Bay contents per kind (a full bay comes back reloadS after the last item left). */
    caps: { cars: 6, crates: 40, cows: 10, barrels: 30 },
    /** Seconds between items while FIRE is held / a `cargo drop all` runs. */
    dropEveryS: 0.5,
    /** Items leave at the plane's velocity + this much backward (m/s) + a random tumble (rad/s). */
    backSpeed: 3,
    tumble: 1.6,
    /** Items still falling / sliding at once (the drop waits for the oldest to land); low quality. */
    liveCap: 12,
    liveCapLow: 6,
    /** Dropped items kept in the world (oldest despawned beyond), seconds an item counts as live at most. */
    keep: 50,
    lifeS: 30,
    reloadS: 10,
    /** Landing impact: D01 damage points per kJ of ½mv² (clamped), radius (m) + per MJ, dust size. */
    dpPerKJ: 0.08,
    dpMax: 320,
    radius: 2.5,
    radiusPerMJ: 1.5,
  },
  /** P07 Marigold airship (mode 'airship'). */
  airship: {
    mass: 22000,
    thrustN: 24000,
    topKmh: 120,
    /** Ballast (Space) / vent (Ctrl) lift change at full input. */
    ballastFrac: 0.06,
    maxPitchDeg: 15,
    yawRateDeg: 5,
    /** Burn: the fire jumps to the next cell after spreadS (both ways), a cell's skin peels after peelS, its gas is
     * gone burnGasS after ignition; a holed cell (0 HP) leaks out over leakS. */
    spreadS: 0.75,
    peelS: 1.2,
    burnGasS: 3,
    leakS: 8,
    cellHp: 100,
    /** D01 damage points of the falling frame per cell landing at 10 m/s (≤ × 2). */
    crushDp: 450,
    /** Sky traffic: one slow pilotless Marigold per 20 km cell (seeded), shown 2–3.5 km from the camera, gone > 12 km. */
    ambient: true,
  },
  /** P07 paraglider (mode 'paraglider'): trim / speed-bar / full-brake speeds, sink at trim (m/s), full one-side brake
   * turn rate (deg/s), line length (m). */
  paraglider: { trimKmh: 35, barKmh: 50, minKmh: 25, sink: 1.1, turnRateDeg: 26, lineLen: 7 },
  /** P07-b Gullwing seaplanes hopping between the lakes (AI sky traffic): on, max at once (× density, quality 1/2/3),
   * lakes searched within lakeR of the camera, a hopper farther than despawnR leaves the sky. */
  lakePlanes: { on: true, max: 4, lakeR: 5000, despawnR: 7000 },
  thermals: {
    /** × every thermal's strength (2.5–4.5 m/s by day), ridge lift per m/s of wind blowing up the slope. */
    strength: 1,
    ridgeK: 0.9,
    /** Dust swirls drawn in the columns while you ride them; variometer volume (0 = off). */
    dust: true,
    vario: 0.07,
    /** The glider's thermal autopilot (`thermal circle`): orbit radius (m) and max bank (deg). */
    circleR: 85,
    circleBankDeg: 48,
  },
});

export type CargoKind = 'cars' | 'crates' | 'cows' | 'barrels';
export const CARGO_KINDS: readonly CargoKind[] = ['cars', 'crates', 'cows', 'barrels'];
export const CARGO_ICON: Record<CargoKind, string> = { cars: '🚗', crates: '📦', cows: '🐄', barrels: '🛢️' };
/** Rough masses (kg) for the landing-impact energy of items whose body we do not read. */
export const CARGO_MASS: Record<CargoKind, number> = { cars: 1300, crates: 400, cows: 650, barrels: 220 };
