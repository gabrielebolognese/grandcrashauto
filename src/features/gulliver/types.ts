import type * as THREE from 'three';
import type { GulliverSystem } from './Gulliver';

declare module '../../game/contracts' {
  interface INpcSystem {
    /** ASK-T2 Gulliver: a person's absolute scale (look × size ray), 0 = gone. */
    personScale?(ref: number): number;
    /** Re-size a person (absolute scale); false = gone. */
    setPersonScale?(ref: number, s: number): boolean;
    /** Feet (1 = upright) or pelvis (2 = down / flying) of a person → out (LOCAL); 0 = gone. */
    personFeet?(ref: number, out: THREE.Vector3): number;
    personYaw?(ref: number): number;
    /** Remove a person now (the size ray's pop). */
    personRemove?(ref: number): void;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    gulliver: GulliverSystem;
  }
}
