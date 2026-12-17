import type * as THREE from 'three';
import type { CreatureInfo, CreatureKind } from './Giant';

/** C06 · public API: `ctx.features.creatures`. LOCAL coordinates unless named ABSOLUTE. */
export interface CreaturesApi {
  /** Spawn one at a LOCAL ground point (sky whales fly above it, whales need deep water nearby). */
  spawn(kind: CreatureKind, x: number, z: number, yaw?: number): CreatureInfo | null;
  list(): CreatureInfo[];
  clear(all?: boolean): number;
  /** Does `giant <args>` belong to the creatures (spawn / walk / list / clear, topple of a creature)? */
  claims(args: readonly string[]): boolean;
  command(args: string[]): string;
}

declare module '../../core/events' {
  interface GameEvents {
    /** A Strider foot lands (strength 0..1). LOCAL. */
    'creatures.step': { position: THREE.Vector3; strength: number; water: boolean };
    /** A creature groans (flinch / stumble / fall / lying), size 0..1. */
    'creatures.groan': { position: THREE.Vector3; size: number; kind: CreatureKind };
    /** A provoked beam starts. */
    'creatures.beam': { position: THREE.Vector3; target: THREE.Vector3 };
    /** A whale breaches / slaps / blows. */
    'creatures.whale': { position: THREE.Vector3; what: 'blow' | 'breach' | 'land' | 'slap' | 'dive' };
    /** A topple / fall lands (Strider body, sky whale). */
    'creatures.land': { position: THREE.Vector3; kind: CreatureKind; water: boolean };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    creatures: CreaturesApi;
  }
}

export {};
