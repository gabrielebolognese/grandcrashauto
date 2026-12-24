import { defineFeatureConfig } from '../../game/features';

/** G02 · Teleport tunables: CONFIG.features.teleport (live in ?debug; read at use time). */
export const TP = defineFeatureConfig('teleport', {
  /** Warp cover: fade in (ms), shortest hold (s, the warp reads as a warp), longest wait for streaming (s), fade out (ms). */
  coverInMs: 200,
  minHoldS: 0.55,
  maxWaitS: 3,
  coverOutMs: 380,
  /**
   * T1 hook (Z09-o): a ground arrival waits up to this (ms, wall clock) behind the opaque warp for the target's collider
   * chunk (streaming.early asked the workers for it) instead of routing its exact height on the main thread (250–1100 ms
   * frames in the Z09-o GPU run); 0 = always warm at once (the old way). Timed out → the warm frame as before.
   * Z09-p: 900 → 2000 (a cold chunk took 1-2 s in the GPU run: 13 of 20 hops still paid a 400-1300 ms warm; the
   * reveal waits for the same chunks anyway, so waiting for them before the anchor costs no extra time).
   */
  warmWaitMs: 2000,
  /** Z09-p: the same wait for an air arrival's heights (target + run-up point), shorter: nothing else waits for them. */
  airWarmWaitMs: 1200,
  /**
   * T1 hook (Z09-q): with ctx.streaming, anchor at once (no pre-anchor wait / warm frames) while terrain stays in
   * COARSE mode (uncollided heights from cached routes only: no main-thread routing) until the target's collider chunk
   * is in; the stream phase's own collider wait then covers what the warm wait did before it (Z09-q GPU run: the
   * pre-anchor wait ADDED 1-2 s to ground control, air hops paid 1.2 s + their stream). Ground arrivals whose chunk
   * timed out place with exact heights (the old warm cost, rare). false = the Z09-p wait + warm frames.
   */
  anchorCoarse: true,
  /**
   * T1 hook (Z09-r): a ground arrival whose chunk is still missing at the reveal (stream timed out) places on coarse
   * heights too (frozen car, snapped onto the real ground when its colliders come) instead of exact main-thread
   * routing + landmark pads (400-720 ms frames on 8 of 14 ground hops in the Z09-r GPU run). false = exact as before.
   */
  coarseOnTimeout: true,
  /** Z09-r: … and terrain stays coarse after that reveal until the chunk is in, at most this long (s; 0 = release at once). */
  coarseLingerS: 4,
  /** Colliders that must be loaded around a ground arrival before the reveal (m). */
  readyRadius: 160,
  /** Re-centre the floating origin on the target when it is farther than this from the local origin (m). */
  recentreDist: 1000,
  /** Ground arrival: cars / trucks roll along the road at this speed (m/s; 16.7 = 60 km/h) for holdS seconds (menus, `roll`). */
  groundSpeed: 16.7,
  /** A place's own arrival speed is used for a ground vehicle only up to this (m/s; 40 = 144 km/h). */
  maxGroundRoll: 40,
  holdS: 1.1,
  /** FR-0019: a jump shorter than this (m) stays in the same scene: its fires, smoke and shockwaves go on. */
  sameSceneM: 1500,
  /** Search radius for a road at the destination (m), outside the city. */
  roadSearch: 600,
  /** Planes asked to arrive "on the ground" fly in this high (m AGL); altitude arrivals never lower than minPlaneAgl. */
  planeGroundAgl: 150,
  minPlaneAgl: 120,
  /** Flying arrivals at altitude come in this far back from the place, facing it (m; × altitude share, see backK). */
  airBack: 2000,
  backK: 0.6,
  /** Location caption after the reveal (s; 0 = off). */
  captionS: 2.6,
  // ── ☄ meteor arrival ──
  /** Ride length (s game time) from 3 km on a 50° dive; the F04 rock size; damage radius / impulse at the crater. */
  meteorEta: 5,
  meteorAngle: 50,
  meteorSize: 'big',
  meteorRadius: 40,
  meteorImpulse: 18,
  /**
   * Where you wait during the ride (m to the side of the impact: outside the near-miss launch). Never closer than F01's
   * glass range + 30 m: a huge blast queues its pressure wave for the car by the distance at the flash, and it would
   * land (dents, a burst tyre) after you were put in the crater.
   */
  meteorAnchor: 220,
  /** Seconds you take no damage after you climb out of the crater (spec invincibleS; T6's vehicle.invincible). */
  invincibleS: 2,
  /** Real seconds the camera holds on the crater after the hit before it blends home. */
  meteorAfter: 1.8,
});
