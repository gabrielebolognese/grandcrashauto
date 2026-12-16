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
}

declare module '../../game/features' {
  interface FeatureMap {
    heroBeams: HeroBeamsApi;
  }
}
