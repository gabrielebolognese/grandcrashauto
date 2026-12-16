import type * as THREE from 'three';
import type { PoliceMode } from './config';

/** R06 · Police & emergency: public API (`ctx.features.police`), events. */

export interface PoliceUnitInfo {
  kind: string;
  role: string;
  /** Distance to the player (m). */
  d: number;
}

export interface PoliceApi {
  /** 0..5 (integer level). */
  readonly heat: number;
  readonly mode: PoliceMode;
  setMode(m: PoliceMode): void;
  /** Set the heat (held for CONFIG.features.police.heat.holdS before it may decay). */
  setHeat(level: number): void;
  /** A roadblock `ahead` m on your route (default 300–600 by speed). Returns a report. */
  roadblock(ahead?: number): string;
  /** Fire truck + ambulance + cruiser to a LOCAL point (what: 'all' | 'fire' | 'ambulance'). */
  dispatch(at: THREE.Vector3, what?: 'all' | 'fire' | 'ambulance'): string;
  /** The news chopper (F03 may film from it): LOCAL camera position + what it looks at; null = none flying. */
  readonly newsCam: { position: THREE.Vector3; target: THREE.Vector3 } | null;
  units(): PoliceUnitInfo[];
}

declare module '../../game/features' {
  interface FeatureMap {
    police: PoliceApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** R06: the wanted level changed (0..5). */
    'police.heatChanged': { level: number; prev: number };
    /** R06: fire truck / ambulance / cruiser sent to a big crash (LOCAL position). */
    'police.emergencyDispatched': { position: THREE.Vector3 };
    /** R06: you drove through a roadblock (LOCAL position). */
    'police.roadblockSmashed': { position: THREE.Vector3 };
  }
}

declare module '../../game/contracts' {
  interface IFx {
    /** R06 (T5 hook in src/fx/Fx.ts): put out fx fires and burning fuel patches within radius of a LOCAL point. */
    extinguish?(center: THREE.Vector3, radius: number): number;
  }
}
