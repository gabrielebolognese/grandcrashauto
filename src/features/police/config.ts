import { defineFeatureConfig } from '../../game/features';

/** R06 · CONFIG.features.police (live in ?debug; read at use time). Distances m, times s, speeds m/s. */
export const POLICE = defineFeatureConfig('police', {
  /** 'off' · 'on' (heat from chaos) · 'max' (always heat 5). */
  mode: 'on',
  heat: {
    /** −1 level every decayS without new chaos. */
    decayS: 25,
    /** `wanted N` holds the level this long before it may decay. */
    holdS: 60,
    /** Without Y13: a crash into traffic / a parked car (impact strength ≥ impactMin). */
    impact: 0.3,
    impactMin: 0.35,
    /** An NPC knocked over in view. */
    npc: 0.5,
    /** Blast tiers (huge / nuke within cityR of the city or a town = huge). */
    blastMedium: 0.5,
    blastHuge: 2,
    /** Y13 dollars per 10 s window: over tally1 → +1, over tally2 → +2. */
    tally1: 50_000,
    tally2: 1_000_000,
    /** Hitting / destroying a police unit (or its helicopter). */
    policeHit: 1,
    policeKill: 2,
    /** Line of sight broken this long → heat drops to 0 ("you lost them"). */
    lostS: 20,
  },
  units: {
    /** Physical units per quality tier (roadblock cars and responders count). */
    low: 4,
    medium: 8,
    high: 14,
    /** Chasing units wanted per heat level 0..5. */
    perHeat: [0, 1, 3, 4, 6, 8],
    /** Spawn ring around the player (on the road network, out of view). Max stays inside the collider stream (450 m). */
    spawnMin: 260,
    spawnMax: 420,
    /** Seconds between two spawns. */
    spawnEvery: 1.4,
    despawn: 1200,
    /** Units within this many m of the reset point go away on R. */
    resetClear: 150,
    /** Share of SUVs among cruisers. */
    suv: 0.3,
  },
  pursuit: {
    /** Heat 1: follow distance behind you. Heat ≥ 3: the domino gap between chasing units. */
    follow: 20,
    domino: 7,
    /** Intercept look-ahead cap (s). */
    lead: 1.6,
    /** Max speed = speedK × your speed (+ speedAdd), never above maxSpeed. */
    speedK: 1.2,
    speedAdd: 9,
    maxSpeed: 72,
    /** Direct (off-lane) pursuit when closer than this and in line of sight. */
    direct: 120,
    /** PIT: side ram at your rear wheel, cooldown per unit, lateral shove (m/s) when alongside. */
    pitCooldown: 6,
    pitShove: 3.2,
    /** Out of view and farther than catchUpDist: extra forward push (m/s²) so they keep up with a turbo car. */
    catchUp: 6,
    catchUpDist: 70,
  },
  roadblock: {
    every: 45,
    min: 300,
    max: 600,
    cars: 3,
    barriers: 6,
    cones: 8,
    /** Seconds a roadblock stays (or 120 m after you passed it). */
    life: 100,
    /** Bodies only within this distance of the player (the ground colliders stream within 450 m). */
    live: 380,
  },
  emergency: {
    /** Big crashes within this distance of the player get responders (and a road within roadR of the site). */
    radius: 1500,
    roadR: 600,
    spawnMin: 220,
    spawnMax: 420,
    /** Parking ring around the site. */
    parkMin: 25,
    parkMax: 40,
    /** Seconds of spraying one spot before its fires go out, radius put out, hose reach. */
    spray: 8,
    sprayRadius: 6,
    sprayRange: 46,
    /** Seconds parked before they leave. */
    stay: 60,
    /** Between two dispatches. */
    cooldown: 25,
    maxScenes: 2,
  },
  heli: {
    /** Police helicopter from this heat (ground player; flying player: from heat 2). */
    heat: 4,
    alt: 70,
    radius: 90,
    /** Follows a flying player this far behind. */
    flyDist: 300,
    hp: 140,
    /** News chopper: orbit radius and height above the ground. */
    newsR: 300,
    newsAlt: 140,
  },
});

export type PoliceMode = 'off' | 'on' | 'max';
