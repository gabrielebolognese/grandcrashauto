import { defineFeatureConfig } from '../../game/features';

/** P06 bomber runs: CONFIG.features.bomber (live in ?debug). Read at use time. The airframe is CONFIG.planes.bomber. */
export const BCFG = defineFeatureConfig('bomber', {
  run: {
    /** Line length clamp (m) and the default when only a start + heading is given. */
    minLength: 300,
    maxLength: 2500,
    length: 1200,
    /** Height over the highest ground along the line and `preCheck` m before it (m): default / 'low' / 'high'. */
    alt: 900,
    altLow: 450,
    altHigh: 2500,
    preCheck: 3000,
    /** Speed (m/s) along the run. */
    speed: 200,
    /** One bomb every `spacing` m (≤ maxBombs); low quality: lowSpacing, lowMaxBombs. */
    spacing: 30,
    maxBombs: 60,
    lowSpacing: 40,
    lowMaxBombs: 30,
    /** The bomber appears this far (m) before the release start on the line's extension (spec 12 km = 60 s inbound:
     * shortened to ≈ 25 s, the spec's run timing). */
    spawnDist: 5000,
    /** The exit leg: this far beyond B (m), then a 400 m climb-out and the sky takes it back. */
    exitDist: 15000,
    climbOut: 400,
    /** Bay doors open this far (m) before the first release. */
    bayOpenDist: 3000,
    /** Escorts: m off each wing tip, m higher, m back. */
    escortSide: 300,
    escortUp: 40,
    escortBack: 30,
    escorts: true,
    /** Max runs in the air at once. */
    maxActive: 2,
    /** The last bomb is a dud: it sticks in the road ticking and goes off this many s after landing. */
    dud: true,
    dudFuseS: 8,
    /** Full-bay crash: fireball × the plane's explosionRadius, one ring of secondaries per `perRing` bombs left. */
    crashFireball: 2,
    perRing: 5,
    ringGap: 0.22,
    /** Incendiary impacts: D05 fire radius (m). */
    fireR: 14,
    /** A bomb landing this close to you (m) flashes DANGER CLOSE. */
    dangerClose: 60,
  },
  cam: {
    /** BOMBER CAM on by default for called runs (saved). */
    on: true,
    /** Approach shot until this many s before the first release; ground eye this far (m) beside A. */
    approachLeadS: 4,
    approachSide: 400,
    /** Bay shot: m behind the bay, m under the fuselage; seconds after the first release. */
    bayBack: 25,
    bayDown: 9,
    bayS: 2.5,
    /** Walk shot: m off the line, m up; held until the last impact + walkHoldS. */
    walkSide: 700,
    walkUp: 350,
    walkHoldS: 2,
    /** Slow motion at the first impact. */
    slowScale: 0.5,
    slowS: 1.5,
    /** Aftermath: crane-up seconds. */
    afterS: 3,
  },
});
