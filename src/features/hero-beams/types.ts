import type * as THREE from 'three';

/**
 * H02 · Ki blasts, Nova Beam, ground pound: the live state other modules read (`ctx.features.heroBeams`): audio (the
 * charge hum / beam roar voice), the director, status. LOCAL coordinates; the vectors are live (copy what you keep).
 */
export interface HeroBeamsApi {
  /** ALT held: the Nova Beam is charging (seconds held, charge 0..1 over 0.4–2.5 s). */
  readonly charging: boolean;
  readonly chargeT: number;
  readonly charge: number;
  /** The beam fires now: its charge, radius (m), LOCAL origin (palms) / end point, seconds fired / total. */
  readonly beamOn: boolean;
  readonly beamCharge: number;
  readonly beamRadius: number;
  readonly beamOrigin: THREE.Vector3;
  readonly beamEnd: THREE.Vector3;
  readonly beamT: number;
  readonly beamDur: number;
  /** The beam's end bites into something (not open sky). */
  readonly beamBiting: boolean;
  /** Live ki blasts in flight. */
  readonly liveBlasts: number;
  /** What a blast / the beam / the pound hit last: 'plane' | 'car' | 'building' | 'person' | 'prop' | 'ground' | 'water' | 'ship' | ''. */
  readonly lastHit: string;
  readonly stats: { blasts: number; hits: number; beams: number; pounds: number; planes: number; trench: number };
  /**
   * A ki blast from anywhere (Y12 clones, H09 rival): `from` toward the LOCAL point `to`, colour `col` (linear rgb).
   * owner = a foe id (src/features/hero/foes.ts: never hits itself, can hit the hero), extra = pool slots on top of the
   * hero's cap for this owner, speed m/s (0 = the hero's). False = the pool is full.
   */
  fireFrom?(from: THREE.Vector3, to: THREE.Vector3, col?: readonly number[], owner?: string, extra?: number, speed?: number): boolean;
  /** H10: a beam struggle holds the beam on a LOCAL clash point (aim + end, keeps firing; call every step); null =
   *  released (it fires on ≥ linger s). */
  clashLock?(p: THREE.Vector3 | null, linger?: number): void;
  /** H10: stop charging / firing at once (a finisher takes the hands). */
  cancel?(): void;
  /** T8-N01 Atlas form: the beam's width multiplier while he is 80 m tall (1 = normal). */
  widthK?: number;
}

declare module '../../game/features' {
  interface FeatureMap {
    heroBeams: HeroBeamsApi;
  }
}
