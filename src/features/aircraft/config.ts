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
