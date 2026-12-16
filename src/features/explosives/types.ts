import type * as THREE from 'three';

/** X04 charge kinds (X01 weapon ids). Barrels are spawnables, not charges. */
export type ExplosiveKind = 'stickyBomb' | 'c4' | 'timedBomb' | 'mine';
export const EXPLOSIVE_KINDS: readonly ExplosiveKind[] = ['stickyBomb', 'c4', 'timedBomb', 'mine'];

/** ctx.features.explosives (X04). Positions LOCAL. */
export interface IExplosives {
  /** Place a charge at a point (normal = out of the surface; it sticks to whatever collider is there). */
  place(kind: ExplosiveKind, at: THREE.Vector3, normal?: THREE.Vector3): boolean;
  /** Set charges off (in placement order, rippled). No kind = every charge. Returns how many go. */
  detonate(kind?: ExplosiveKind | 'all'): number;
  /** Live charges (of a kind). */
  count(kind?: ExplosiveKind): number;
  /** Remove every charge (no blast). */
  clear(): void;
  /** V08 rear mine dropper: a mine dropped at `at` (LOCAL) with an optional velocity (it falls and settles). */
  dropMine(at: THREE.Vector3, velocity?: THREE.Vector3): boolean;
  /** Spawn explosive barrels ('one' | 'stack' 8 | 'pyramid' 30) with their base at `at`. Returns how many. */
  barrels(kind: 'one' | 'stack' | 'pyramid', at: THREE.Vector3, yaw?: number): number;
}

declare module '../../game/features' {
  interface FeatureMap {
    explosives: IExplosives;
  }
}

// ── events (module augmentation) ──
declare module '../../core/events' {
  interface GameEvents {
    /** A charge was placed / stuck somewhere (count = live charges of that kind now). position REUSED. */
    'explosives.chargePlaced': { kind: ExplosiveKind; position: THREE.Vector3; count: number };
    /** A mine armed (click). */
    'explosives.chargeArmed': { kind: ExplosiveKind; position: THREE.Vector3 };
    /** A timed bomb / detonator beep (F11 may play it; X04 has its own synth: CONFIG.features.explosives.sound). */
    'explosives.chargeBeep': { position: THREE.Vector3; rate: number };
    /** Charges were set off (count = how many go in this ripple). */
    'explosives.detonate': { count: number; kind: ExplosiveKind | 'all' };
    /** A barrel went off (rocket = it flew first). */
    'explosives.barrel': { position: THREE.Vector3; rocket: boolean };
  }
}
