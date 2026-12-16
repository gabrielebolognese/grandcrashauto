import { defineFeatureConfig } from '../../game/features';

/** H02 · Ki blasts, Nova Beam, ground pound: CONFIG.features.heroBeams (live in ?debug; read at use time). */
export const BEAMS = defineFeatureConfig('heroBeams', {
  blast: {
    /** A blast bursting on a ship's hull opens this hole (m², T7's SH03 floods it). */
    shipHole: 2.5,
    /** Flight speed (m/s), max range (m), orb radius (m). */
    speed: 220,
    range: 1500,
    radius: 0.45,
    /** Homing: turn rate (deg/s) toward the locked target while it stays inside the cone (deg). */
    homeRate: 6,
    homeCone: 8,
    /** Impact: fireball radius (fx.explosionEx impact), D01 explosion reach (m) and push Δv (m/s), ragdoll reach / speed. */
    fireball: 4,
    damageR: 5,
    impulse: 13,
    ragR: 8,
    ragSpeed: 14,
    /** Cars inside damageR are thrown: Δv (m/s) outward + up, roll spin. */
    carDv: 11,
    /** Live orbs per quality. */
    pool: { low: 24, medium: 40, high: 48 } as Record<string, number>,
    /** Hero camera trauma per shot. */
    shake: 0.12,
  },
  beam: {
    /** Seconds held: below minHold = cancelled, charge c ramps 0 → 1 between chargeFrom and chargeTo. */
    minHold: 0.15,
    chargeFrom: 0.4,
    chargeTo: 2.5,
    /** Radius (m) at c = 0 / 1, length (m), duration (s) at c = 0 / 1. */
    r0: 1.5,
    r1: 6,
    length: 3000,
    dur0: 1.2,
    dur1: 3,
    /** c ≥ pierce: the beam goes through buildings to the terrain (else it stops at the first solid hit). */
    pierce: 0.7,
    /** T7's ships: hole area (m²) per 0.1 s tick at c = 0 / 1; held on one hull shipCut s at charge ≥ shipCutCharge =
     * the hull is cut in two there (SH03 split). */
    shipHole0: 0.5,
    shipHole1: 6,
    shipCut: 1,
    shipCutCharge: 0.45,
    /** Max sweep rate (deg/s) of the beam toward the aim. */
    sweep: 45,
    /** Recoil drift backwards in the air (m/s). */
    recoil: 3,
    /** D01 capsule every tick (s): damage points per tick at c = 0 / 1, push Δv. */
    tick: 0.1,
    dp0: 140,
    dp1: 520,
    impulse: 16,
    /** People in it fly along it (m/s); cars take Δv along + up (m/s). */
    personSpeed: 40,
    carDv: 9,
    carUp: 6,
    /** Impact blast at the end point every (s): fireball × radius. */
    blastEvery: 0.25,
    /** Camera: trauma while firing, FOV punch on release (deg). */
    shake: 0.6,
    punch: 6,
    /** Brightness multiplier (HDR core). */
    glow: 1,
  },
  pound: {
    /** Ring radius (m) on the ground; dive slam: radius + agl / 10 up to maxR. */
    radius: 25,
    maxR: 70,
    /** Cars: Δv up (m/s) + outward (m/s at the centre), roll spin (rad/s). People: outward m/s. */
    carUp: 9,
    carOut: 7,
    spin: 6,
    personSpeed: 18,
    /** D01 impact at the centre (reach = radius × k), push Δv. */
    damageK: 0.35,
    impulse: 14,
  },
  trench: {
    /** Glassing (c ≥ pierce): molten trench glow life (s), fires every (m), max fires per beam (0 on low). */
    life: 20,
    fireEvery: 30,
    maxFires: 10,
  },
});
