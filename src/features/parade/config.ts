import { defineFeatureConfig } from '../../game/features';

/** T8-N02 · the Giant Balloon Parade: CONFIG.features.parade (live in ?debug; read at use time). */
export const PARADE = defineFeatureConfig('parade', {
  /** Walking pace (m/s). */
  speed: 1.4,
  /** Column length (m) from the first balloon to the last float. */
  column: 700,
  /** Hidden stretch (m of travel) between the route's end and its start (the side-street turn). */
  loopGap: 40,
  /** Dissolve length (m of travel) in / out at the route ends. */
  dissolve: 3,
  route: {
    /** Max turn per node (deg) and the shortest acceptable city route (m). */
    maxTurnDeg: 25,
    minLen: 400,
    /** Crosshair routes: extend both ways up to this (m). */
    hereMax: 2000,
  },
  balloon: {
    /** Buoyancy = weight × lift × pressure. */
    lift: 1.08,
    linDamp: 0.6,
    angDamp: 0.3,
    /** Hole leak rate (P/s per size) and thrust (N per size). `wild` scales the thrust so a rocket hole makes a rocket. */
    leak: 0.06,
    thrust: 2800,
    wild: 7,
    /** Max holes per balloon (SoA). */
    maxHoles: 24,
    /** Below this pressure the balloon drapes. */
    drapeP: 0.15,
    /** Drape fall time (s). */
    drapeFall: 3,
    /** Rope spring (N per m per kg of balloon) and damping (per s), max tension per rope (N) before the handler lets go. */
    ropeK: 6,
    ropeC: 1.8,
    gripN: 9000,
    /** Free balloons climb to this altitude (m above the start) then leak slowly. */
    ceiling: 900,
    freeLeak: 0.002,
    /** Wind drag (N per (m/s) per m² of area). */
    windK: 0.5,
    /** Pop: blasts at least this radius within 1.2 × the balloon radius pop it. */
    popRadius: 8,
  },
  puff: {
    /** Seconds to inflate, size factor. */
    inflateS: 0.6,
    inflate: 2,
    /** Confetti storm radius (m) and duration (s). */
    stormR: 300,
    stormS: 20,
  },
  team: {
    /** Handlers per team (desktop scale; phones × 0.4). */
    scale: 1,
    /** Share of a team that must be lost before the balloon slips (ropes +8 m, sway ×2). */
    slip: 0.5,
    /** A balloon with fewer than this share of its ropes held rises free. */
    freeShare: 0.3,
    /** Car speed (m/s) that knocks people (and cuts the rope of a handler). */
    knockSpeed: 4,
  },
  band: {
    /** Players (desktop; phones 24). */
    players: 48,
    bpm: 112,
    level: 0.6,
    /** Hearing distance of the march (m). */
    hear: 600,
  },
  floats: {
    hp: 900,
  },
  cannons: {
    every: 20,
  },
  crowd: {
    density: 0.9,
    /** Strip chunk length (m) and total length around the column (m). */
    chunk: 60,
    length: 900,
  },
  confetti: {
    /** Particles per second out of each hole. */
    perHole: 30,
  },
  /** Night glow of the balloons (emissive, 0 = off). */
  nightGlow: 0.55,
});
