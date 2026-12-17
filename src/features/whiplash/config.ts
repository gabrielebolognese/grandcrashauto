import { defineFeatureConfig } from '../../game/features';

/** T6-N14 · Whiplash tunables: CONFIG.features.whiplash (live in ?debug; read at use time). */
export const WHIP = defineFeatureConfig('whiplash', {
  /** Most links in YOUR chain (desktop / phone); also never more than the Z05 active-body cap minus `budgetReserve`. */
  maxLinks: 48,
  maxLinksPhone: 20,
  budgetReserve: 20,
  /** Coupling: the tail's rear hitch within this (m) of a car's box, or any part of your car within `sideDist`. */
  coupleDist: 0.9,
  sideDist: 0.6,
  /** Closing speed (m/s) above which a touch is a crash, not a coupling. */
  coupleMaxClosing: 25,
  /** Steel cable length between hitch points (m, rope joint max distance). */
  cable: 2.2,
  /** Link mass × this while coupled (a long chain must stay drivable; damage uses the real mass). */
  massScale: 0.6,
  /** N14-b rope stability: each link's coupled mass clamped to [massMin, massRatioMax] × the head's mass. */
  massMin: 0.35,
  massRatioMax: 3,
  /** Link tyres while coupled: side grip × while towing (stable), × linkSideGripWhip during a flick (+ whipGripHold s:
   *  the tail slides out wide like a whip), grip ×. */
  linkSideGrip: 0.7,
  linkSideGripWhip: 0.22,
  whipGripHold: 0.9,
  linkGrip: 0.85,
  /** N14-b speed matching: each link drives toward the speed of the car ahead + (cable − slackTarget × cable) ×
   *  slackGain, × matchGain → accel clamped to [−linkBrake, linkDrive] m/s² (drive × throttle; brakes off in a flick). */
  linkDrive: 5,
  linkBrake: 7,
  matchGain: 2.2,
  slackTarget: 0.8,
  slackGain: 1.5,
  /** The head gets +torquePer10 × (links / 10) of its own mass × headAccel as extra drive (cap torqueCap). Links
   *  drive themselves now (speed matching), so the head only fights the cable's slack and the climb. */
  torquePer10: 0.2,
  torqueCap: 1,
  headAccel: 4,
  /** N14-b: links grip walls with their own Clinger while Clingtread is on (the chain follows you up a tower). */
  cling: true,
  /** N14-b fuel: a hard hit faster than this (m/s Δv) ruptures and ignites a link's tank; tanker-class links (box
   *  trucks, campers, ice-cream vans, fire trucks, tow trucks) at tankerIgnite, burst in a fireball + a burning fuel
   *  river and set the links next to them cooking off (cookMin..cookMax s, chance spread). */
  fuelIgnite: 48,
  tankerIgnite: 32,
  cookMin: 0.5,
  cookMax: 1.3,
  spread: 0.55,
  /** CCD on the last N links (the fast ones). */
  ccdLast: 6,
  /** A cable snapping taut faster than this (m/s) clanks and glows. */
  clankSpeed: 6,
  /** Tail sweep: links faster than sweepSpeed (m/s) hit what they pass (D01 'impact'), buildings above buildingSpeed. */
  sweepSpeed: 15,
  sweepRadius: 3,
  buildingSpeed: 25,
  glassRadius: 12,
  /** Cars batted by a fast link: Δv share of the link's velocity, upward share. */
  batShare: 0.55,
  batUp: 0.22,
  /** A link's velocity jumping by more than this (m/s) between sweeps = a hard hit (it takes D01 damage: may blow). */
  hardHit: 30,
  /** CUT: roll impulse per link (× mass), slow-mo when ≥ cutBigLinks links fly faster than cutBigSpeed. */
  cutRoll: 1.6,
  cutBigLinks: 10,
  cutBigSpeed: 25,
  cutSlowmo: 0.35,
  cutSlowmoS: 1.2,
  /** Whip: tangential assist (m/s² at the tip, ∝ (i/n)²) while you flick (handbrake + steer, or a hard yaw). */
  whipAssist: 22,
  /** N14-b: the assist grows with your yaw rate (|ωy| / 1.1, clamped to [0.6, whipYawMax]): a harder flick, a harder whip. */
  whipYawMax: 2,
  /** × the assist on the last 3 links during a flick (makes the crack reachable about one try in five). */
  crackAssist: 1.5,
  /** Tip speed (m/s) for THE CRACK (340 = the speed of sound; tune it down for fun), the soft whistle crack. */
  crackSpeed: 340,
  softCrackSpeed: 120,
  crackRadius: 18,
  crackGlass: 150,
  softGlass: 40,
  crackSlowmo: 0.25,
  crackSlowmoS: 1.5,
  /** Hard cap on any link's speed (m/s): keeps the solver sane. */
  maxSpeed: 420,
  /** Reel in: hold handbrake this long (s) while (nearly) stopped. Pull (m/s²) toward the hitch ahead. */
  reelHold: 0.8,
  reelPull: 9,
  /** Camera: from camMinLinks links on, the chase distance grows with the chain (up to camMaxK ×). */
  cam: true,
  camMinLinks: 6,
  camMaxK: 2.2,
  /** "Everyone gets a chain": snakes (desktop only), links per snake (4..snakeLinks), search radius (m). */
  snakes: 6,
  snakeLinks: 8,
  snakeRange: 300,
  /** Snake heads: extra pull (m/s² × chain mass) so a cruising car still tows its tail. */
  snakeAssist: 0.8,
});
