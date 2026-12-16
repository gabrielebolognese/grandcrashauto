import { defineFeatureConfig } from '../../game/features';

/** Y13 damage counter: every number live in ?debug (CONFIG.features.damagecounter). Dollars, fictional but believable. */
export const DC = defineFeatureConfig('damagecounter', {
  values: {
    carImpact: 4000, // × impact strength (0..1) of YOUR car
    carDestroyed: 28000,
    flip: 2000,
    truck: 120000,
    tanker: 260000,
    bus: 300000,
    perHp: 1200, // D01 HP lost on buildings / structures (estimated: damage points × reached × hpShare)
    hpShare: 0.35, // average falloff share of one damage.hit's points that lands on each target reached
    hitCap: 6e8, // one damage.hit is never worth more than this
    perM3: 900, // a dropped building: height × footprint × $/m³
    footprint: 420, // m² when the event has no footprint
    dropCap: 4e8,
    window: 550,
    tree: 1500,
    titanTree: 25e6,
    prop: 2500,
    structure: 2.5e6,
    wonder: 80e6,
    train: 4e6,
    pipe: 60000,
    trafficWreck: 28000, // R04 pile-up, × pile size
    explosionPerM: 9000, // fallback (no D01): radius² × this
    prop_plane: 1.2e6,
    bizjet: 18e6,
    airliner: 95e6,
    jumbo: 350e6,
    fighter: 80e6,
    priceless: 1e12, // UFO / kaiju: "priceless"
  },
  ships: { jetski: 25000, speedboat: 250000, trawler: 5e6, yacht: 40e6, ferry: 90e6, container: 180e6, tanker: 250e6, liner: 700e6, carrier: 900e6 } as Record<string, number>,
  combo: { window: 1.5, show: 3 },
  milestones: [1e6, 1e7, 1e8, 1e9, 1e12],
  receipt: { minScore: 1.5, windowS: 8, showS: 5, delayS: 1.1, top: 5, minTotal: 2e6, quietS: 1.6 },
  roll: { minS: 0.3, maxS: 2, hz: 15 },
  /** Rate ($/s, smoothed) where the digits turn gold / red. */
  rate: { gold: 2e6, red: 1.5e8, tau: 1.2 },
  /** Crash subtotal: a new crash starts after this many seconds of quiet. */
  crashQuietS: 4,
  confettiS: 1.2,
  tapExpandS: 4,
  newsTicker: true,
  sound: true,
});
