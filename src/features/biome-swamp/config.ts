import { defineFeatureConfig } from '../../game/features';

/** B10 · Swamp & bayou: live tunables (CONFIG.features.swamp, ?debug). */
export const CFG = defineFeatureConfig('swamp', {
  /** the live module wakes when the swamp weight within 3 km of the camera is above this */
  nearWeight: 0.02,
  mud: {
    /** V01 fallback: the player's car sinks into the mud below this speed (m/s) */
    slowSpeed: 8,
    /** sink rate at a standstill (m/s; spec −0.4) and the cap (m: the doors) */
    rate: 0.4,
    maxSink: 1.1,
    /** how fast it rises again on firm ground / at speed (m/s) */
    rise: 0.55,
    /** linear damping while stuck (spec 2.5), ramped with the sunk depth from `dampStart` × */
    damping: 2.5,
    dampStart: 0.3,
    /** stuck at the cap, slower than this (m/s), no throttle, for `swallowS` s → the swamp swallows the car (0 = never) */
    swallowSpeed: 1,
    swallowS: 10,
    /** how deep it goes while being swallowed (m) and how long that takes (s) before the reset */
    swallowDepth: 2.4,
    swallowTime: 3.2,
    /** mud spray from spinning wheels (fx.dust) */
    sprayEvery: 0.09,
    color: 0x4a3c2a,
  },
  gas: {
    /** an explosion ignites the nearest pocket within its radius + this (m), if it is ≤ 25 m (or 1.6 r) over the water */
    reach: 45,
    /** the same spot can't flash again for `cool` s within `coolRadius` m */
    cool: 20,
    coolRadius: 120,
    /** the sheet's reach (m, hashed per ignition) and its timing (s): spread, burn on, fade */
    minRadius: 150,
    maxRadius: 250,
    spreadS: 3,
    burnS: 4,
    fadeS: 2.5,
    /** flame curtain height (m) */
    height: 6,
    /** pockets bubble within this radius of the camera (m), one bubble burst every N s (round-robin) */
    bubbleRadius: 220,
    bubbleEvery: 0.12,
  },
  boat: {
    /** D01 hp of the sunken riverboat (a jumbo / a few rockets shatter it) and its flying debris bodies */
    hp: 3500,
    debris: 30,
    /** built within this distance (m) */
    view: 1700,
  },
  village: {
    view: 1400,
    /** D01 hp: a boardwalk section, the fuel tank; D03 hp of a house */
    walkHp: 60,
    tankHp: 30,
    houseHp: 900,
    /** planks of a broken section that fly as bodies (spec ≤ 20) */
    plankBodies: 20,
    /** a burning house gives way after this (s) */
    burnS: 9,
  },
  lift: {
    /** B10-b lift bridge: lift height (m), lift speed (m/s), D01 hp of a tower / the span, bayou bed (m) */
    height: 30,
    speed: 3,
    towerHp: 2600,
    spanHp: 3200,
    bed: -1.3,
    /** a boat (airboat / ship) this far up or down the bayou (m, across the span) lifts it */
    boatReach: 170,
    /** built within this distance (m) */
    view: 1600,
  },
  pump: {
    /** B10-b pumping station: D01 hp of the hall, the chimney, the transformer yard, the diesel tank; geysers (s) */
    hallHp: 4000,
    chimneyHp: 1400,
    yardHp: 250,
    tankHp: 250,
    geyserS: 10,
    view: 1300,
  },
  skid: {
    enabled: true,
    /** the plane's centre within this height over the water (m) and faster than minSpeed (m/s) skates */
    reach: 7,
    minSpeed: 15,
    /** spec shallowDrag 3.5 × dragK = horizontal drag per s (a jumbo at 85 m/s skids ~400 m) */
    shallowDrag: 3.5,
    dragK: 0.06,
    /** nose-down moment (rad/s², × 2 with the gear down), slew (rad/s²) */
    noseDown: 0.35,
    slew: 0.18,
    /** banked past digRoll (rad) above digSpeed (m/s): a wingtip digs in → yaw / roll kicks (rad/s) */
    digRoll: 0.44,
    digSpeed: 30,
    digYaw: 1.4,
    digRoll2: 2.2,
  },
  wisps: {
    enabled: true,
    /** they come out when env.nightFactor is above this */
    night: 0.55,
    /** spawn distance ahead (m), lead distance (you within it → they drift on), lose distance (→ respawn ahead) */
    ahead: 70,
    lead: 55,
    lose: 420,
    /** drift speed (m/s; faster when you drive faster) */
    speed: 7,
    /** riverboat search radius (m) */
    boatReach: 9000,
    /** swirl at the wreck (s), then they're out for `cool` s */
    swirlS: 5,
    cool: 45,
    /** point size scale */
    size: 1,
  },
});
