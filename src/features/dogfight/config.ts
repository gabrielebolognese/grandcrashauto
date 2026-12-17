import { defineFeatureConfig } from '../../game/features';

/** P08 AI dogfights: CONFIG.features.dogfight (live in ?debug). Read at use time. */
export const DCFG = defineFeatureConfig('dogfight', {
  spawn: {
    /** Fight altitude above the ground at the centre (m): random in [altMin, altMax] unless `alt` is given. */
    altMin: 1500,
    altMax: 3500,
    /** Teams start this far apart (m), heading at each other. */
    separation: 6000,
    /** Wingmen spacing inside a team (m): line abreast + stacked. */
    spacing: 260,
    /** Per side by quality (low / medium / high); 6 v 6 only by explicit choice on high. */
    sizeLow: 2,
    sizeMedium: 3,
    sizeHigh: 4,
    maxHigh: 6,
    maxOther: 4,
    /** Starting speed (m/s). */
    speed: 300,
  },
  ai: {
    /** Decision loop (Hz). */
    hz: 10,
    /** Max load factor (g) per type. */
    gViper: 7,
    gHammerhead: 5.5,
    gWraith: 6.5,
    /** Flight path angle limit (deg). */
    pitchMax: 45,
    /** Speed band (m/s), cruise the engine settles to without afterburner. */
    vMin: 180,
    vMax: 520,
    vCruise: 320,
    /** Energy: bleed per g above 1 (m/s² per g), afterburner push (m/s²), dry-thrust settle rate (m/s²). */
    bleedPerG: 1.2,
    abAccel: 12,
    dryAccel: 3,
    /** Below this speed: extend (unload + afterburner) until `extendTo`. */
    extendBelow: 230,
    extendTo: 330,
    /** Hard floor over the ground (m AGL) and the look-ahead (s) of the floor check. */
    floor: 150,
    floorLook: 4,
    /** Engage: nearest enemy within (m); the player counts `playerWeight`× closer. */
    engageR: 10000,
    playerWeight: 1.5,
    /** Guns: range (m), angle off (deg), burst (s), pause between bursts (s), rounds at 1/rateDiv of the gun's rate. */
    gunR: 900,
    gunDeg: 6,
    burstS: 0.8,
    burstGapMin: 0.5,
    burstGapMax: 1.4,
    rateDiv: 3,
    /** Spread (deg) at skill 1 → skill 0. */
    spreadGood: 0.6,
    spreadBad: 2,
    /** Missiles: range band (m), cone (deg), lock time (s) at skill 1 → 0, per-jet count, gap after a launch (s). */
    aamMin: 2000,
    aamMax: 6000,
    aamDeg: 20,
    lockGood: 1.0,
    lockBad: 1.6,
    aamMinCount: 2,
    aamMaxCount: 4,
    aamGap: 5,
    /** Defend: an incoming homing projectile within (m): break, flares (count, cooldown s), dive for `breakS`. */
    threatR: 3000,
    flares: 8,
    flareGap: 3,
    flareDivert: 0.75,
    breakS: 3.5,
    /** Overshoot → lag pursuit inside this range (m) when the target's heading crosses ours by more than lagDeg. */
    lagR: 650,
    lagDeg: 60,
    /** Max shooters at once (perf: ≤ 3 guns firing). */
    maxShooters: 3,
    /** Skill band per pilot. */
    skillMin: 0.3,
    skillMax: 0.9,
  },
  lastStand: {
    /** Chance an AI jet with a burning engine and an enemy on its tail turns and rams it. */
    chance: 0.25,
    /** "On its tail": an enemy within (m) behind it. */
    tailR: 1800,
    /** Ram: the hit happens within (m); its controller gives up after (s). */
    hitR: 28,
    maxS: 25,
    /** Damage of the ram to both (energy). */
    energy: 6000,
  },
  end: {
    /** Every fighter farther than (m) from the focus for `farS` s: handed to the sky traffic. */
    farR: 12000,
    farS: 60,
    /** One team gone: the winners circle this long (s) before they are released. */
    victoryS: 12,
  },
  cam: {
    on: false,
    /** Fights within this distance (m) offer the cam (chip). */
    nearR: 10000,
    /** Pair search: both within (m) of each other. */
    pairR: 4000,
    /** Keep a pair at least (s) unless it ends; a new pair must score × better to cut. */
    holdS: 4,
    better: 1.6,
    /** Over-the-shoulder offsets (m): back along the line of sight, up, sideways. */
    back: 42,
    up: 9,
    side: 7,
    /** A kill: the falling jet for (s), slow-mo on missile kills (scale, real s). */
    killS: 3,
    slowScale: 0.4,
    slowS: 1.2,
  },
});
