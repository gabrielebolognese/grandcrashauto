import type * as THREE from 'three';

/** H07 · Sky Orb phases: idle · gathering (held) · flying (thrown / dropped) · blast (the dome is up). */
export type OrbPhase = 'idle' | 'gather' | 'fly' | 'blast';

/**
 * H07 · the Sky Orb's live state (`ctx.features.heroOrb`): audio (the held hum / the flight roar), the director, status.
 * LOCAL coordinates; the vectors are live (copy what you keep).
 */
export interface HeroOrbApi {
  readonly phase: OrbPhase;
  /** Gather seconds held / charge 0..1 (minHold → fullHold). */
  readonly gatherT: number;
  readonly charge: number;
  /** Orb radius now (m), 0 when there is none. */
  readonly radius: number;
  /** LOCAL orb centre (gathering / flying) or the blast centre. */
  readonly center: THREE.Vector3;
  /** Flight speed (m/s). */
  readonly speed: number;
  /** Dome radius of the live / last blast (m). */
  readonly domeRadius: number;
  /** Seconds since the blast (−1 = none yet). */
  readonly blastT: number;
  /** World light drained 0..1 (the sky dim). */
  readonly dim: number;
  /** Phone: FIRE gathers the next orb (POWER → SKY ORB). */
  readonly armed: boolean;
  readonly stats: { orbs: number; blasts: number; fizzles: number; maxRadius: number; lastDome: number; lastReached: number };
}

declare module '../../game/features' {
  interface FeatureMap {
    heroOrb: HeroOrbApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /**
     * H07: something drains the city's power (the Sky Orb drinking the light): streetlights / headlights / signs within
     * `radius` m may flicker and sag for `seconds` (strength 0..1). position LOCAL (shared temp: copy it).
     */
    powerSurge: { position: THREE.Vector3; radius: number; strength: number; seconds: number; source: string };
    /** H07: a Sky Orb touched something and burst: dome radius, ring reach, water / air burst. position LOCAL (shared temp). */
    orbBlast: { position: THREE.Vector3; radius: number; ring: number; orb: number; water: boolean; air: boolean };
  }
}

declare module '../../game/contracts' {
  interface IEnvironment {
    /**
     * H07 (optional, env/clouds owner): punch a cloud-free disc of radius r (m) in the cloud layer centred at the
     * ABSOLUTE point (ax, az); it closes again over `seconds`. Skipped when absent.
     */
    cloudHole?(ax: number, az: number, r: number, seconds: number): void;
  }
}
