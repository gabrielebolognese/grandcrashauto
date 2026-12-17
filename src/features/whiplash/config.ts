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
  /** Link tyres while coupled: side grip × (low = the tail slides out wide like a whip), grip × . */
  linkSideGrip: 0.35,
  linkGrip: 0.85,
  /** Links roll with you: engine force per link = throttle × this × link mass (m/s²). */
  linkDrive: 1.4,
  /** The head gets +torquePer10 × (links / 10) of its own mass × headAccel as extra drive (cap torqueCap). */
  torquePer10: 0.3,
  torqueCap: 1.5,
  headAccel: 4,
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
  whipAssist: 18,
  /** × the assist on the last 3 links during a flick (makes the crack reachable about one try in five). */
  crackAssist: 1.3,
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
  snakeAssist: 1.8,
});
