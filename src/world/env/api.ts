import type { WeatherKind, WeatherState } from '../../game/contracts';
import type { SkyOverrideHandle, SkyStateView } from './skyOverride';

/**
 * Optional IEnvironment members added by T3 (O01 seas, lakes & rivers) by module augmentation (contracts.ts stays
 * add-only/untouched). Coordinates LOCAL (absolute = local + ctx.origin.offset).
 */
declare module '../../game/contracts' {
  interface IEnvironment {
    /**
     * O01: wave displacement (m, ± around the still level) of the ACTIVE water body's Gerstner waves at a LOCAL point:
     * the same sum as the ocean vertex shader (shore attenuation, E04 dips included). `level` = the still level of the
     * water you are on (terrain.waterInfo / waterAt): a body that is not the active one (other lakes, rivers) is
     * flat → 0. Surface = level + waveHeightAt(x, z, level). ~0.3 µs.
     */
    waveHeightAt?(x: number, z: number, level?: number): number;
    /**
     * O01 · E04 tsunami drawdown: lower the active body's surface in a smooth disc (LOCAL centre, radius m, depth m).
     * ≤ 2 dips (the oldest is replaced); depth ≤ 0 or radius ≤ 0 clears that slot. Returns the slot (0/1).
     * Uniforms only (no recompiles); `waterInfo.level` and `waveHeightAt` include the dips.
     */
    setWaterDip?(x: number, z: number, radius: number, depth: number, slot?: number): number;
    /**
     * O01: how far the dips lower the water at a LOCAL point (m); NEGATIVE where an E09 rise lifts it.
     * `level` = the water's still level.
     */
    waterDipAt?(x: number, z: number, level?: number): number;
    /**
     * O01 · E09 moonfall tides (ASK-T4): raise the SEA in a smooth disc (LOCAL centre, radius m, height m ≤ 30).
     * Own 2 slots (never evicts a tsunami dip); height ≤ 0 or radius ≤ 0 clears that slot. Returns the slot (0/1).
     * Seas only (a lake shown on the grid stays put). The sea floods the low shore (ground up to ~4 m) and leans
     * against higher land as a steep surge face. `waterInfo.level`, `waveHeightAt` and `waterDipAt` include it, so
     * cars / boats float on the raised sea. Uniforms only (no recompiles).
     */
    setWaterRise?(x: number, z: number, radius: number, height: number, slot?: number): number;
    /** O01 · E07 lava: a glowing, steaming disc on the water (LOCAL, radius m) for `seconds` (≤ 4, oldest replaced). */
    addHotSpot?(x: number, z: number, r: number, seconds?: number): void;
    /** O01: the water body the ocean grid shows ('sea' | 'lake.<key>') and its level. */
    readonly activeWater?: { id: string; kind: 'sea' | 'lake'; level: number; name: string };
    /**
     * B08: the ocean grid's baked water depth (m below the ACTIVE body's level, `activeWater.level`) at a LOCAL point,
     * NaN outside its near field (~1.5 km around the camera). The sea ice builds its tiles from it (= the picture).
     */
    bakedWaterDepthAt?(x: number, z: number): number;
    /** O01: a short local rain burst (dam-burst river column falling back as rain): strength 0..1 for `seconds`. */
    rainBurst?(strength: number, seconds: number): void;
    /**
     * B06-b: the camera biome's afternoon storm cycle (jungle: thunderheads from 14:00, storm ~16:00–18:30, then it
     * rains out): phase 0 none · 1 build-up · 2 storm · 3 clearing, the hours; null when the biome has none.
     */
    stormCycle?(): { phase: number; build: number; peak: number; clear: number; today: boolean } | null;
    /** W04: the camera biome's fog distance multiplier (smoothed; thick jungle air < 1, clear salt flats > 1). */
    readonly biomeDistanceMul?: number;
    /**
     * O01 · liquid light (ASK-T4 B26): the camera biome mix's water glow (smoothed): `level` = Σ weight × water.glow
     * (0..3), `color` = Σ weight × shallow (linear) × glow (what the ocean grid adds at night). River strips and lake
     * polygons carry their own biome's glow (they glow wherever you look at them from).
     */
    readonly waterGlow?: { readonly level: number; readonly color: import('three').Color };

    // ── W07 · biome skies & perpetual night (src/world/env/skyOverride.ts) ──
    /** W07: the raw world weather sim (`weather` is the EFFECTIVE local state: biome-sky floors / ceilings applied). */
    readonly worldWeather?: WeatherState;
    /** W07: max(world storm, Σ preset weight × its storm floor): drives the lightning schedulers (E03, B25). */
    readonly stormEffective?: number;
    /** W07: strike-rate multiplier of the active sky presets (the storm sky: 3.5 = "constant lightning"). */
    readonly lightningRate?: number;
    /** W07: true = E03 owns ambient storm lightning (env's own scheduler stays quiet). */
    suppressAmbientLightning?: boolean;
    /**
     * W07: an external flash (strike, bolide, blast) brightens sky, clouds, sun and hemi like a lightning flash:
     * flash = max(own, external), decaying over `decayS`; `color` tints it (default lightning blue-white).
     */
    addFlash?(peak: number, decayS?: number, color?: import('three').ColorRepresentation): void;
    /** W07: push a registered sky preset anywhere (weight 0..1, fade-in seconds); null when the preset is unknown. */
    pushSkyOverride?(id: string, weight?: number, fadeS?: number): SkyOverrideHandle | null;
    /** W07: fade a pushed override out (seconds). */
    releaseSkyOverride?(handle: SkyOverrideHandle | null | undefined, fadeS?: number): void;
    /** B05: change a pushed override's weight 0..1 (it fades there with the handle's own τ). */
    setSkyOverrideWeight?(handle: SkyOverrideHandle | null | undefined, weight: number): void;
    /** W07: is this sky preset registered? */
    hasSkyPreset?(id: string): boolean;
    /** W07: the sky you see: dominant preset (≥ 0.5), live weights per preset, their sum. */
    readonly sky?: SkyStateView;
    /**
     * B03: the ambient particle cloud shows `want` (kind = a W03 ParticleKind: 'embers', 'ash', 'snow'…) at `weight`
     * 0..1 instead of the camera biome's; null hands it back. Call every frame or on changes (it keeps the last one).
     */
    setParticleOverride?(want: { kind: string; density: number; color?: number; nightOnly?: boolean } | null, weight?: number): void;

    // ── G10 · time & weather holds (src/world/env/holds.ts); the player's own locks stay in settings and win ──
    /** Hold (on) or release the clock for `owner` ('flatworld', 'timeweather'…): any hold stops it. */
    holdClock?(owner: string, on: boolean): void;
    /** Hold the weather at `kind` for `owner` (null releases): the newest hold wins; settings.weather beats every hold. */
    holdWeather?(owner: string, kind: WeatherKind | null): void;
    /**
     * Like holdWeather, but the sky jumps to `kind` at once (no blend, no rain carried in, roads dry unless it rains)
     * unless the player's own lock wins. The first call per owner keeps a snapshot of the sim; null releases the hold
     * and puts that snapshot back exactly (the player's shower, wet roads, snow cover). Try this! presets, G10 'snap'.
     */
    settleWeather?(owner: string, kind: WeatherKind | null): void;
    /** Is the clock moving (not locked in settings, not held)? */
    readonly clockRunning?: boolean;
    /** Who holds what, for status lines ('' = nothing held). */
    readonly holdsInfo?: string;
    /**
     * G07: the world the sky dresses: Earth or a flat world (its kind). While flat: no sea / islands, no biome under you,
     * the kind's hour and weather held (see Environment.onWorldProfile). Live view, don't keep a copy.
     */
    readonly worldProfile?: { readonly profile: 'earth' | 'flat'; readonly kind: string | null };
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** O01: the ocean grid now shows this body (camera came within 3 km of it): 'sea' or 'lake.<key>'. */
    waterBody: { id: string; kind: 'sea' | 'lake'; level: number; name: string };
    /**
     * O01: a dynamic body hit the water faster than 15 m/s (once per entry: the car, debris, props, ragdolls…;
     * plane parts have Breakup's own splash). LOCAL position (on the surface), velocity at entry, mass (kg), water
     * depth there (m), body kind. F09 turns big ones into huge impacts; F18 lights up where it happened.
     */
    waterEntry: { position: import('three').Vector3; velocity: import('three').Vector3; mass: number; depth: number; kind: 'sea' | 'lake' | 'river' };
  }
}

export {};
