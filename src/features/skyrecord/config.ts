import { defineFeatureConfig } from '../../game/features';

/**
 * T8-N09 · Thousand-Way: CONFIG.features.skyrecord (live in ?debug; read at use time). Metres, seconds, m/s.
 */
export const SR = defineFeatureConfig('skyrecord', {
  /** Jumpers per quality (phones use `phone`); ships desktop / phone. */
  count: { high: 400, medium: 200, low: 100, phone: 100 },
  ships: { desktop: 6, phone: 3 },
  ship: {
    type: 'airliner',
    speed: 75,
    /** Exit altitude above the ground under the target. */
    agl: 4500,
    /** V spacing between ships (m) and how far out they start (m, upwind). */
    spacing: 120,
    approach: 1400,
    /** Jumpers out of each ramp per second; the green light comes this far before overhead (m). */
    exitRate: 8,
    exitLead: 260,
  },
  fall: {
    /** Formation centre fall rate (belly terminal) and the jumpers' head-down dive cap (m/s). */
    belly: 52,
    dive: 80,
    /** Vertical rate matching by body pose ± m/s around the centre's (arch slower / track faster) once close. */
    match: 4,
    /** Horizontal tracking cap (m/s), acceleration (m/s²), approach stiffness (1/s). */
    track: 24,
    accel: 9,
    stiff: 0.55,
    /** Dock when closer than this (m) and slower than dockV (m/s) relative. */
    dockR: 0.8,
    dockV: 1,
    /** Exit air: relative wind decays the plane's forward speed with this time constant (s). */
    exitTau: 3.5,
  },
  formation: {
    spacing: 2.2,
    /** Rotation deg/s, overall size (m across, the shapes scale to it). */
    spin: 4,
    size: 140,
    /** Complete at this share docked (or below completeAgl), second point after this many s. */
    complete: 0.95,
    completeAgl: 2200,
    transitionS: 8,
    /** Breakoff altitude (AGL), track-out seconds, deploy ripple seconds (outside → in). */
    breakAgl: 1500,
    trackS: 5,
    rippleS: 3,
    /** Broken formation: breakoff this many s after it tore. */
    brokenBreakS: 6,
  },
  hit: {
    /** Body / controllable through the formation within this (m) of a jumper (planes: max(r, span · 0.45)). */
    r: 3,
    /** Link ripple: seconds per hop, hops, jolt (m/s) at hop 1 (decays). */
    hop: 0.12,
    hops: 5,
    jolt: 7,
    /** Real C03 ragdolls per record (the rest flail on the instanced body). */
    ragdolls: 28,
    /** Air blast: radial scatter speed at the centre (m/s) over radius × this. */
    blastScale: 2.2,
    blastV: 40,
  },
  canopy: {
    fwd: 10,
    sink: 5,
    turn: 0.35, // rad/s seeded turns
    homing: 0.6, // how strongly they spiral toward the drop zone
    span: 9,
    chord: 3.6,
    lineLen: 6.8,
    /** Collision grid (m), wrap → spiral (m/s), cut-away height (AGL). */
    grid: 12,
    wrapR: 4.5,
    wrapSink: 20,
    cutAgl: 300,
    /** Lines drawn for the nearest this many canopies. */
    lines: 24,
    /** Plane through the canopy field: wraps within span · this. */
    planeR: 0.6,
    wingWrapS: 3,
  },
  land: {
    /** Gone after this many s on the ground (stand, wave, pack). */
    stayS: 30,
    dropZoneR: 50,
  },
  trail: {
    points: 24,
    /** s between stored points (life = points × step). */
    step: 0.25,
    width: 1.1,
    grow: 0.9,
    alpha: 0.55,
    wind: 2.2,
  },
  render: {
    /** LOD distances (m): hero body, mid body; sticks beyond, culled past `cull`. */
    lod0: 30,
    lod1: 150,
    cull: 9000,
    heroCap: 12,
  },
  photo: {
    holdS: 0.9,
    enabled: true,
  },
  night: { led: 1, flare: 1 },
});

export type SkyRecordConfig = typeof SR;
