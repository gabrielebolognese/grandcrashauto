import { defineFeatureConfig } from '../../game/features';

/**
 * F11 · Cinematic sound: CONFIG.features.cinesound (live in ?debug; read at use time). Slice 1 = traffic (R04
 * 'traffic.honk' / 'traffic.crash'), slice 2 = weapons (X01 events), slice 3 = sirens + chaos (F06 'chaos.level',
 * the silence beat, the nuke EMP: `sirens raid stinger alert silence emp`). The rest of F11 (sub layer, pressure duck,
 * stretch, crowd bed…) adds its blocks here, next to `traffic` and `weapons`.
 */
export const CINE = defineFeatureConfig('cinesound', {
  traffic: {
    enabled: true,
    horn: {
      level: 0.3, // one horn at its ref distance (the player's own horn is CONFIG.audio.horn.level 0.27 at 7 m)
      ref: 20, // m: horns carry
      maxDist: 760, // m (R04 only honks within 600 m of you)
      perEvent: 3, // horns voiced per 'traffic.honk' (its count can be higher)
      maxLive: { low: 2, medium: 4, high: 6 }, // concurrent traffic horns (the rest are dropped, never queued)
      airChance: 0.16, // truck / bus air horns
      compactChance: 0.22, // small-car beeps
      vanChance: 0.18,
      angerRise: 0.045, // per horn: a jam that keeps honking gets angrier (stutters, leaning on the horn)
      angerDecay: 0.03, // per second
    },
    crash: {
      level: 0.8,
      ref: 30, // × (1 + severity)
      maxDist: 1400,
      perSecond: 5, // crunch tokens per second: a 20-car chain reaction is a rolling series, not 20 stacked voices
      burst: 4,
      stuckChance: 0.3, // a driver slumped on the wheel: that wreck's horn drones on (× 0.6 + severity)
      stuckSeconds: [4, 9],
      stuckLevel: 0.26,
      alarmChance: 0.35, // a car alarm wakes up near a crash within alarmDist (R04's far pileups: 380–700 m)
      alarmDist: 650,
      alarmCooldown: 12,
    },
    replies: {
      chance: 0.55, // honk at traffic (H / L3 / horn button) and the drivers around you honk back
      radius: 70,
      max: 3,
      cooldown: 2.2,
    },
  },
  /**
   * Slice 2 (T7 ask): X01's weaponFired / weaponHit / lockTone / weaponClick voiced through the mixer (compressor,
   * reverb, voice cap, distance delay). While enabled, X01's fallback synth (CONFIG.features.weapons.sound) is off.
   */
  weapons: {
    enabled: true,
    level: 1, // trim for every weapon sound
    shot: {
      mg: 0.55, minigun: 0.6, cannon: 0.8, rocket: 0.7, launcher: 0.6, thump: 0.65, // per flavour (WeaponDef.sound)
      ref: 14, // m: gunfire is loud
      maxDist: 1800, // m: distant gunfire still pops (rockets 1500, cannons 2500)
      farPerSecond: 14, // shots per second from other shooters (far bursts are thinned, never queued 40 a second)
    },
    // the player's minigun (40 rounds/s): one looping voice with the barrels spinning up and down
    stream: { level: 0.62, whir: 0.07, idle: 0.085, spinUp: 0.3, spinDown: 1.7 },
    hits: { level: 0.5, ref: 8, maxDist: 160, perSecond: 22, ricochet: 0.12, ricochetLevel: 0.32 },
    snaps: { level: 0.7, radius: 7, perSecond: 8 }, // rounds cracking past the camera (somebody else's line of fire)
    passby: { level: 0.6, radius: 18 }, // rockets tearing past the camera
    casings: { level: 0.2, perSecond: 10, delay: [0.28, 0.65] }, // brass tinkling on the road after a burst
    beam: { level: 0.3, sizzle: 0.22 },
    whistle: { level: 0.3, minFall: 2.2, max: 3 }, // falling bombs whistle down (fall time ≥ minFall s)
    clicks: { level: 0.5 },
    tone: { level: 0.07 }, // lock-on: seeker beeps speed up with the lock, then a steady tone
  },
  /**
   * Slice 3 (T4 ask, F06 chaos director): emergency sirens with Doppler. Attachable to any moving thing
   * (`ctx.audio.cineSirens.attach`: R06 police / V02 service cars), plus unseen responders racing from far away to
   * chaos events and huge blasts, more of them as the chaos level rises.
   */
  sirens: {
    enabled: true,
    level: 0.3, // one siren at its ref distance
    ref: 45, // m: sirens carry
    maxDist: 2600,
    maxLive: { low: 1, medium: 2, high: 3 }, // concurrent emergency sirens (attached ones first, then responders)
    doppler: 1, // 0 = off, 1 = physical (343 m/s)
    speed: [24, 33], // m/s: responders race in
    minPass: 170, // m: an unseen responder never comes closer than this (it "arrives" behind the buildings)
    respond: {
      enabled: true, // R06 may switch the unseen responders off once its real ones drive in
      chance: [0.5, 0.35, 0.6, 0.85, 1], // per chaos level: a chaos event brings responders (calm = a manual trigger)
      delay: [4, 12], // s before they set off
      blastDelay: [12, 22], // s after a huge blast (F11 spec: ~20 s)
      perMinute: [3, 3, 5, 9, 16], // dispatches per minute per chaos level
      maxDist: 3000, // m: farther events bring nobody you could hear
      from: [750, 1250], // m: where they start, away from the event
    },
    wander: [0, 0, 0, 22, 9], // s between unprompted far sirens per chaos level (0 = none)
    alarms: [0, 0, 0, 12, 5], // s between far car alarms waking up per chaos level
  },
  /** Apocalypse (chaos level 4): civil-defence sirens wind up across the land, wail, and wind down on the all-clear. */
  raid: {
    enabled: true,
    level: 0.42,
    ref: 260, // m: heard for kilometres
    maxDist: 7000,
    towers: { low: 2, medium: 3, high: 3 },
    dist: [650, 1700], // m from the camera
    relocate: 3400, // m: a tower left this far behind fades; the next town's siren winds up ahead
    pitch: [360, 450], // Hz at the top of the wail
    chord: 1.2, // the second rotor (a minor third up)
    windUp: 7.5, // s from standstill to full pitch
    hold: 1.4, // s at the top of each wail
    fall: 5.2,
    rise: 4.2,
    low: 0.56, // bottom of the wail × top
    rotate: [11, 17], // s per turn of the horn (the swell as it faces you)
    windDown: 12,
    allClear: 9, // s of steady tone when the apocalypse ends, then the wind-down
    stagger: 2.6, // s between towers joining in
  },
  stinger: { enabled: true, level: 0.5 }, // the apocalypse entry hit (choir, low brass, timpani, sub drop)
  alert: { enabled: true, level: 0.05 }, // the emergency-alert tone under F06's EMERGENCY ALERT banner
  /** The silence beat: a far huge / nuke flash empties the ambience until its wave arrives. */
  silence: { enabled: true, minDist: 400, huge: 0.22, nuke: 0.05, recover: 2.2, maxWait: 20 },
  /** A nuke's EMP: electronic sirens glitch out, air-raid motors lose power and spin back up after the rumble. */
  emp: { enabled: true, radius: 12000, restart: 3.5 },
  /**
   * Slice 4 (T3 ask, W04 'giantFall' / 'giantImpact'; D03 'collapse.*'; D02 'citydamage.collapse'): creaks & giant
   * falls. The base cracks, the trunk groans as it leans (retarded time: what you hear left it d / 343 s ago), the crown
   * roars through the sky (Doppler), the impact rolls along the trunk point by point, a sub rumble and a debris tail.
   */
  creaks: {
    enabled: true,
    level: 1, // trim for everything below
    crack: 0.9, // the base giving way
    groan: 0.42, // the held groan / creak while it leans
    roar: 0.5, // the crown's air roar (by crown speed)
    impact: 1, // each grain of the rolling impact
    sub: 0.85, // the sub layer under a landing (55 → 24 Hz sweep + brown rumble)
    tail: 0.6, // the debris tail after a landing
    // distances: reference = refBase + refK × height (m), audibility = min(maxCap, maxBase + maxK × height)
    refBase: 15,
    refK: 0.22,
    maxBase: 2500,
    maxK: 5,
    maxCap: 24000,
    groanMax: 14000, // m: held voices (groan / roar) beyond this are not started
    maxFalls: { low: 1, medium: 2, high: 3 } as Record<string, number>, // falls with held voices at once
    grains: [3, 5, 7], // impact grains along the trunk: < 400 m, < 1500 m, taller
    hush: 0.35, // ambience × this while a far landing is seen but not yet heard (> hushMin m)
    hushMin: 400,
    hushMax: 20, // s: the hush never lasts longer
    birdsHush: 0.55, // ambience × this for a few s after a near crack (the forest falls silent)
    shake: 0.55, // camera ground roll when the landing rumble arrives (trauma at the reference distance)
    crownBoom: 290, // m/s: a crown sweeping faster than this cracks the air (transonic canopy): a double boom
    phoneSub: 0.5, // phones: the sub layer × this (small speakers)
  },
  /**
   * Slice 5 (T7 ask, SH02 'shipImpact' / 'ships.horn' / 'shipHorn' / 'shipTelegraph'): hulls boom, ring and grind,
   * horns echo back off cliffs, hillsides and the city, crowds turn to a big horn, and the engine room answers the
   * telegraph (repeater bell, compressed-air start, turbo spool, wind-down, cavitation on a crash stop). SH02 keeps its
   * own bridge bell, engine drone and steel groan; SH01 its horn synth (these are layers on top).
   */
  ships: {
    enabled: true,
    level: 1, // trim for everything below
    impact: {
      level: 0.95,
      ref: 30, // m × (1 + 3 × hull size): a supertanker's hit carries
      maxDist: 7000,
      minE: 1e5, // J: k = 0 here, 1 at 10 000 × this (a ram of a few hundred MJ ≈ 0.85)
      perSecond: 3, // fresh hits voiced per second (a pileup of hulls is a rolling series)
      burst: 3,
    },
    // one held grind while a hull slides along a pier / another hull (SH02 re-emits a contact every 0.35 s)
    scrape: { level: 0.5, ref: 25, maxDist: 2500, window: 0.8, hold: 0.7, fullSpeed: 8, bangSpeed: 2.5 },
    sub: { level: 0.8, minE: 3e8 }, // J: rams above this get a sub rumble under the boom
    echo: {
      enabled: true,
      level: 0.9,
      reach: 2600, // m: horns farther from you than this are not scanned
      max: 4, // echoes per horn (the nearest reflectors first)
      rise: 12, // m: terrain this much above the horn reflects it (cliffs, hills); the start city always does
      city: 0.55, // reflectivity of the city's walls (terrain: 0.3–0.85 by height)
      dull: 0.6, // × the far-sound cutoff of the echo's path
    },
    telegraph: { enabled: true, minLength: 25, ref: 45, answer: 0.6, air: 0.7, spool: 0.6, wind: 0.6, cavitation: 0.8 },
    crowd: { enabled: true, radius: 300, perMetre: 3 }, // a horn turns heads within radius + perMetre × ship length
    /** SH01's horn pitch per ship type (mirrors src/features/ships/Life.ts HORN_HZ: the echo must match the horn). */
    hornHz: { jetski: 520, speedboat: 410, trawler: 128, yacht: 150, ferry: 96, container: 62, tanker: 57, liner: 66, carrier: 72 } as Record<string, number>,
  },
  /**
   * Slice 6 (T6 ask, D05 'wildfire.cluster' / 'wildfire.whirl' / 'wildfire.ignite'): the 3 nearest fires each get ONE
   * held voice placed on the fire's edge nearest you (inside a fire = all around you): a breathing roar (louder in
   * wind), the burning bed, crackle + sap pops scheduled on the audio clock, a firestorm sub for huge fires, trunks
   * splitting near you. A fire whirl howls (a rotating vortex whistle + debris whoosh) and spins up with a WHOOMP.
   * While this runs (enabled), D05's own fallback voice stays quiet (T8 hook in WildfireSystem.uiUpdate).
   */
  fire: {
    enabled: true,
    level: 0.75, // trim for the held fire voices
    ref: 14, // m + 0.5 × the fire's radius (a burning forest is a big source)
    maxDist: 4000, // m (≤ 1200 + 10 × radius)
    forget: 2.6, // s without a 'wildfire.cluster' for that fire → fade out (events come at 1 Hz)
    fullCells: 7, // √cells at which a fire is full size (49 cells ≈ 1.2 ha)
    roar: 0.9,
    bed: 0.45, // the baked burning loop under it
    crackle: { level: 0.55, rate: 34, hzMin: 1300, hzMax: 5600 }, // rate = pops / s of a full, hot fire
    sap: { level: 0.7, rate: 3.5 }, // lower, fatter pops (sap / knots bursting)
    trunk: { level: 0.55, near: 420, every: [2.5, 7] as [number, number] }, // trunks splitting (wood structCrack) within `near` m
    storm: { cells: 90, level: 0.9 }, // firestorm sub from `cells` (full at 4×)
    phoneSub: 0.5,
    windFull: 15, // m/s: the roar × 1.4 and brighter
    whirl: { level: 0.9, ref: 40, maxDist: 3500, hz: 340, whoomp: 1 },
    ignite: { minCells: 6, level: 0.9, ref: 30, maxDist: 3000, perSecond: 1, burst: 2 },
  },
  /**
   * F11 core mix (src/audio/cine/CineMix.ts). Settings → Audio "Cinematic mix" (settings.cineMix) switches every block
   * below off at once (and the silence beat); "Ear ringing" (settings.earRinging) only the ring.
   * Sub layer (LFE) per F01 tier: [seconds, level, maxDist m]; far ones lose highs (farCutoff, 9 kHz → 300 Hz at 8 km).
   */
  sub: {
    enabled: true,
    small: [0.4, 0.35, 900] as number[],
    medium: [1.2, 0.6, 3000] as number[],
    huge: [4, 0.9, 12000] as number[],
    nuke: [12, 1.1, 40000] as number[],
    ref: 60, // m × (1 + seconds)
    phone: 0.5, // phones: −6 dB and tails × phoneTail
    phoneTail: 0.6,
  },
  /** Pressure duck: the world gain dips −`db` with a `cutoff` Hz lowpass for hold s, then recovers over `recover` s. */
  duck: {
    enabled: true,
    db: 12,
    cutoff: 600,
    hold: [0.4, 1.5] as number[], // s (weak … strong hit)
    recover: 2,
    hugeDist: 150, // a huge (or nuke) blast within this, a medium within mediumDist, or an F02 front passing the camera
    mediumDist: 25,
    nukeDist: 1500,
  },
  /** Ear ringing (tinnitus): a 4.1 kHz sine fading over `seconds` from a duck of at least `minK`. */
  ring: { hz: 4100, level: 0.07, seconds: 2.5, minK: 0.35 },
  /** Glass rain 1–3 s after a close duck: 20–60 tinkles all around the listener (3 voices, prio 4: dropped first). */
  glassRain: { enabled: true, min: 20, max: 60, level: 0.22, minK: 0.4 },
  /**
   * Slow-motion stretch (reads the effective engine.timeScale every frame, smoothed): one-shots at rate
   * 0.45 + 0.55 × scale, world lowpass → `cutoff` Hz at scale 0.1, reverb send +6 dB, heartbeat (70 bpm) under
   * `heartBelow`, a reverse swell in / rising snap out on F08's 'slowmo' event, engine loops pitched with it.
   */
  stretch: { enabled: true, rate0: 0.45, cutoff: 900, sendDb: 6, tau: 0.12, heartBelow: 0.2, bpm: 70, heart: 0.55, whoosh: 0.45, loops: true },
  /** Sonic booms ('sonicBoom': F15 jets, F04 meteors, gravity-gun cracks): distance-delayed double crack + rumble + shake. */
  sonicBoom: { enabled: true, level: 1, tail: 2.5, tailLevel: 0.55, shake: 0.3, maxDist: 25000 },
  /** Doppler pass-bys: real sky planes faster than minSpeed passing within `near` m get a pitch-bent whoosh. */
  doppler: { enabled: true, near: 200, minSpeed: 60, level: 0.6, max: 2 },
  /** Musical hit for big moments ('bigMoment' score > minScore) while F14 has no stinger; ≥ gap s apart. */
  hit: { enabled: true, minScore: 1.5, level: 0.42, gap: 9 },
  /** Falling trees (D01 'damage.destroyed' kind tree, size ≥ minSize): a deep wooden crack. */
  trees: { enabled: true, minSize: 4, level: 0.8, perSecond: 2 },
  /**
   * Y10 fireworks (FireworkSounds): mortar thumps, whistles, bursts + their echo, crackle, all distance-delayed
   * (d / 343 on the audio clock). Token buckets per kind (per second, burst): a 12-shell/s finale is a rolling
   * barrage, not 30 stacked voices.
   */
  fireworks: {
    enabled: true,
    launch: { level: 0.55, ref: 30, maxDist: 2600, perSecond: 4, burst: 3 },
    whistle: { level: 0.5, ref: 25, maxDist: 1600, perSecond: 1.5, burst: 2 },
    boom: { level: 0.85, ref: 70, maxDist: 6000, perSecond: 5, burst: 4 },
    crackle: { level: 0.5, ref: 40, maxDist: 2500, perSecond: 2, burst: 2 },
  },
  /**
   * T6-N05 thin ice (IceSounds = IAudio.cineIce; while `enabled`, T6's boomSound / pingSound hand over to it).
   * Boom: through the ice the crack arrives first (iceSpeed m/s) as a DISPERSIVE chirp (high first, gliding down; it
   * stretches `dispersion` s per m travelled: the far lake "pew-oww" whale song), echoed off the shores `echoes`
   * times; then the air report at d / 343. The ice-borne path only when the listener is within `onIce` m (height)
   * of the sheet. Sing = after a big crack the lake keeps singing (far quiet chirps around it, `level` × k).
   */
  ice: {
    enabled: true,
    boom: { level: 0.75, ref: 45, maxDist: 2600, iceSpeed: 1500, dispersion: 1 / 380, maxChirp: 3.4, echoes: 3, onIce: 30, perSecond: 6, burst: 4 },
    ping: { level: 0.32, ref: 14, maxDist: 900, perSecond: 10, burst: 4 },
    sing: { gain: 0.35, decay: 0.12, min: 0.12, every: [0.45, 1.6] as [number, number], near: 80, far: 420, level: 0.45 },
    clink: { level: 0.38, ref: 16, maxDist: 600, perSecond: 3, burst: 2 },
    plunge: { level: 0.85, ref: 20, maxDist: 1400, muffle: 1.9, cutoff: 280, db: 7 },
  },
});
