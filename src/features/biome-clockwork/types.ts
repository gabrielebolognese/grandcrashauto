import type * as THREE from 'three';

/** B20 events (module augmentation, Z00 rule). Positions are LOCAL. */
declare module '../../core/events' {
  interface GameEvents {
    /** Something was crushed / swatted / ground by a mechanism (D01 hit applied). kind: piston | pendulum | cogwheel | wheel. */
    'clockwork.crush': { kind: string; position: THREE.Vector3; key: string };
    /** Overclock phases: start (mainspring shot / command), fail (the cascade), seized, restored. */
    'clockwork.overclock': { phase: 'start' | 'fail' | 'seized' | 'restored'; position: THREE.Vector3; count: number };
    /** The strike of twelve (12:00 / 00:00). */
    'clockwork.strike': { hour: number; pistons: number; towers: number };
  }
}

export {};
