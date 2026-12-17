import type * as THREE from 'three';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T6-N03: driving the Colossus BW-1 (generic block: move = crawl / turn, look = camera + boom slew, up / down = boom, boost = god gear). */
    colossus: true;
  }
  interface GameContext {
    /** T6-N03 Colossus bucket-wheel excavator (src/features/colossus). */
    colossus?: IColossus;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    colossus: IColossus;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** The wheel took a bite (LOCAL point; what: building | soil | vehicle). */
    'colossus.bite': { position: THREE.Vector3; what: 'building' | 'soil' | 'vehicle' };
    /** A car / truck went flat under a crawler (LOCAL). */
    'colossus.crush': { position: THREE.Vector3 };
    /** The wheel came off: a runaway wheel rolls (LOCAL). */
    'colossus.runaway': { position: THREE.Vector3 };
    /** The whole machine falls (LOCAL centre). */
    'colossus.collapse': { position: THREE.Vector3 };
  }
}

export type ColossusCam = 'chase' | 'cab' | 'wheel' | 'belt';

export interface ColossusStats {
  active: boolean;
  speed: number;
  boom: number;
  slew: number;
  wheel: boolean;
  eaten: number;
  belt: number;
  spoilH: number;
  trenchM: number;
  parts: Record<string, number>;
  collapsed: boolean;
  crushed: number;
  runaways: number;
}

export interface IColossus {
  readonly active: boolean;
  /** Spawn / move the machine (LOCAL position, yaw); null = ahead of what you control. Does not take control. */
  spawn(pose?: { position: THREE.Vector3; yaw: number } | null): boolean;
  wheel(on: boolean): void;
  /** Boom luff target in degrees. */
  boom(deg: number): void;
  spill(): void;
  dropWheel(): string;
  collapse(): string;
  readonly stats: ColossusStats;
  command(args: string[]): string;
}
