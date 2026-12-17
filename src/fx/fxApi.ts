import type * as THREE from 'three';
import type { PlumeInfo, PlumeKind, PlumeOpts } from './FarPlumes';
import type { PaintLayer } from './paint/PaintLayer';

/**
 * Small public fx extras (T8): the pooled-light borrow API and the extinguish event.
 * `extinguish?` itself is declared by R06 in src/features/police/types.ts.
 */

declare module '../core/events' {
  interface GameEvents {
    /** fx.extinguish put something out: fires / burning patches / pending crater cook-offs (LOCAL centre). */
    'fx.extinguished': { position: THREE.Vector3; count: number; size: number };
    /** F10: a far plume appeared (ABSOLUTE x / z; merges into an existing one do not emit). U02 can draw a smoke icon. */
    plumeAdded: { id: number; x: number; z: number; kind: PlumeKind };
  }
}

declare module '../game/contracts' {
  interface IFx {
    /**
     * Borrow one pooled fx point light for THIS frame (LOCAL position; call every frame while wanted, stop calling to
     * let it go). Ranks below every fx light (explosions, fires): you only get a slot the fx left free, and at most
     * `CONFIG.fx.lightBorrow` borrowers win per frame (strongest first). Returns true when a borrower held a slot last
     * frame (a cheap hint, not per-caller). Never adds a light: the pool is fixed at init.
     */
    /**
     * F10 · a far plume (smoke column / mushroom / dust / fire glow / steam) that marks the horizon for minutes (LOCAL
     * base position, y = the ground). Merges with a same-kind plume within 150 m (the bigger one grows). Survives reset.
     * Returns its id (0 = refused).
     */
    plume?(o: PlumeOpts): number;
    /** F10 · remove every far plume (returns how many). */
    clearPlumes?(): number;
    /** F10 · the live far plumes (ABSOLUTE x / z; a fresh array: not for per-frame use). */
    readonly plumes?: readonly PlumeInfo[];
    /** T8-N05 · the paint layer (splats on the world, the player's car, people). Null until fx init. */
    readonly paint?: PaintLayer | null;
    /** T8-N05 · a coloured powder cloud (LOCAL, sRGB hex); fall > 0 = fallout drifting down at that speed (m/s). */
    powder?(pos: THREE.Vector3, radius: number, color: number, count?: number, life?: number, fall?: number): void;
    /** T8-N04 · soil + gravel pouring off a lifted slab (LOCAL point, its velocity, chip count, chip size m, sRGB hex). */
    dirtFall?(pos: THREE.Vector3, vel: THREE.Vector3, n: number, size: number, color: number): void;
    borrowLight?(x: number, y: number, z: number, intensity: number, r: number, g: number, b: number, distance: number): boolean;
  }
}

export {};
