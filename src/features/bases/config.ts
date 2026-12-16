import { defineFeatureConfig } from '../../game/features';

/** S09 · Military bases (CONFIG.features.bases, live in ?debug). Read at use time. */
export const BASES = defineFeatureConfig('bases', {
  /** Parked V04 tanks spawn when the tank park is within `tankNear` m and go (if still on their spot) beyond `tankFar`. */
  tankNear: 1300,
  tankFar: 1450,
  /** Tanks per base by quality (the layout has 10 spots). */
  tanks: { low: 4, medium: 8, high: 10 },
  /** Radars per base by quality (dish turns at `radarSpin` rad/s; dish hp → it falls off the mast). */
  radars: { low: 1, medium: 2, high: 2 },
  radarSpin: 0.6,
  radarDishHp: 500,
  /** Bunkers: hp (only big explosives / a bunker buster crack them), inner blast when they crack. */
  bunkerHp: 20000,
  /** Ammo dump cook-off: seconds, tracer bursts per s [min, max], rounds per burst, mortar every s, mortar range (m),
   *  mortar landing blast (m), final blast reach / fireball (m), tracer scale on low quality. */
  cook: { seconds: 20, bursts: [4, 8], rounds: [3, 6], mortarEvery: 0.8, mortarRange: [80, 600], mortarR: 12, finalR: 90, finalFireball: 34, lowTracers: 0.5 },
  /** Final blast slow-mo (scale, real seconds) when the player is within `slowRange` m. */
  slow: { scale: 0.3, seconds: 1.4, slowRange: 1500 },
  /** Hangar: roof section hp, wall hp, s between roof sections folding one after another. */
  hangar: { roofHp: 700, wallHp: 2600, fold: [0.3, 0.75] },
  /** Watchtowers: segment hp; the final blast's ring topples every standing tower of the base (shock speed m/s). */
  tower: { hp: 900, shock: 340 },
  /** Air-defence turrets: hp, head turn rate (rad/s), sky-plane tracking range (m). S09-b live SAMs: `skyFire` = they
   *  shoot at sky traffic within `skyRange` (3D) unprovoked; at you (alerted base) within `playerRange`, never inside
   *  `minRange`; `salvo` rounds `salvoGap` s apart, reload s per target kind, `baseGap` s between any two launches of a
   *  base; `warnEvery` s between the "SAM launch" toasts. */
  turret: { hp: 450, turn: 1.1, range: 6000, skyFire: true, skyRange: 4200, playerRange: 4000, minRange: 90, salvo: 2, salvoGap: 0.45, reloadSky: 11, reloadPlayer: 6, baseGap: 0.7, warnEvery: 8 },
  /** Turrets swing onto the player after the player damages the base (else they track sky traffic). */
  hostile: true,
  /** Fuel bladder hp and blast reach (m). */
  bladder: { hp: 160, radius: 24 },
});
