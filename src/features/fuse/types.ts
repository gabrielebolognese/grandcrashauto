import type * as THREE from 'three';

/** T6-N12 · Fuse: explosive cord drawn on the world, then lit. Coordinates LOCAL unless stated. */
export type CordKind = 0 | 1 | 2;
/** 0 detcord · 1 slow fuse · 2 thermite. */
export const KIND_NAMES = ['det', 'slow', 'thermite'] as const;
export const KIND_LABELS = ['Detcord', 'Slow fuse', 'Thermite'] as const;

export interface FuseStats {
  kind: string;
  laying: boolean;
  spoolM: number;
  lines: number;
  samples: number;
  fronts: number;
  rings: number;
  knots: number;
  burntM: number;
  ringsFired: number;
  knotsFired: number;
}

export interface IFuse {
  /** Hold the laying on / off (the agent's latch; FIRE hold does the same by hand). */
  lay(on: boolean): void;
  /** Tie a knot charge where the cord is being laid (or where you are). */
  knot(): boolean;
  /** Light the end nearest to you, both ends of that line, or every line. Returns the fronts started. */
  light(which?: 'near' | 'both' | 'all'): number;
  /** Cut the cord here: the next FIRE starts a new line. */
  cut(): void;
  /** Lay a word in letters `size` m tall centred on a LOCAL point, facing the camera heading. Returns the metres laid. */
  write(text: string, at: THREE.Vector3, size: number, kind?: CordKind): number;
  /** Lay a closed ring (a ring charge) of `radius` m round a LOCAL point. */
  ring(at: THREE.Vector3, radius: number, kind?: CordKind): number;
  clear(): void;
  readonly stats: Readonly<FuseStats>;
  command(args: string[]): string;
}

declare module '../../core/events' {
  interface GameEvents {
    /** A line was lit (kind 'det' | 'slow' | 'thermite', length m). */
    'fuse.lit': { kind: string; length: number };
    /** A knot charge went off (LOCAL, REUSED). */
    'fuse.knot': { position: THREE.Vector3 };
    /** A ring charge fired (LOCAL centroid, REUSED; equivalent radius m, area m²). */
    'fuse.ring': { center: THREE.Vector3; radius: number; area: number };
    /** The last flame went out. */
    'fuse.done': { burntM: number };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    fuse: IFuse;
  }
}
