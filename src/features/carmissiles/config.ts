import { defineFeatureConfig } from '../../game/features';

/** X02 car missiles: CONFIG.features.carmissiles (live in ?debug). Read at use time. */
export const CM = defineFeatureConfig('carmissiles', {
  rack: {
    /** s to unfold (folding is 1.4× faster). */
    deployS: 0.55,
    /** s after switching to a weapon that is not a launcher before the rack folds away. */
    foldDelayS: 2,
    /** Raised box elevation (deg). */
    elevationDeg: 12,
    /** Launch recoil: nose-up kick of the chassis (m/s at the nose) per missile; salvo rockets 40 %. */
    recoil: 0.6,
  },
  homing: {
    /** Building / structure locks: the missile flies at the wall point on the aim ray (else the centre). */
    wallAim: true,
  },
  rear: {
    /** The rear launch's scripted loop: seconds, own speed (m/s) → radius = speed · s / π (≈ 12.5 m: 25 m up). */
    loopS: 0.8,
    loopSpeed: 49,
    /** Rear lock / seek cone (deg) and range (m) for `rearlaunch`. */
    coneDeg: 40,
    range: 1500,
  },
  salvo: {
    /** Impact ellipse around the aim point (m): width across the line of fire, length along it. */
    width: 30,
    length: 40,
    /** Aim ray range (m); nothing hit → the road ahead (ahead[0] + speed × 2.5 s, ≤ ahead[1]). */
    range: 800,
    ahead: [150, 450],
    /** Traffic kick per rocket (R04 blast strength). */
    traffic: 1.3,
  },
  buster: {
    /** Cruise height above the aim point (m) / at least this high over the ground there. */
    above: 120,
    agl: 150,
    cruise: 180,
    dive: 260,
    /** The tip-over lasts this long (s); the speed sags to `hang` in it ("climbs, hangs, dives"). */
    tipS: 1.2,
    hang: 115,
    /** Through the roof (m) before the blast. */
    penetrate: 6,
    /** MISSILE CAM on the dive (also `bustercam on|off`). */
    cam: true,
    camHoldS: 1.1,
  },
  /** A deployed rack cooks off when the car explodes: its loaded missiles leave in every direction. */
  cookOff: true,
});
