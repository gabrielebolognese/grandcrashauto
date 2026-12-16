import type * as THREE from 'three';

/**
 * Small public fx extras (T8): the pooled-light borrow API and the extinguish event.
 * `extinguish?` itself is declared by R06 in src/features/police/types.ts.
 */

declare module '../core/events' {
  interface GameEvents {
    /** fx.extinguish put something out: fires / burning patches / pending crater cook-offs (LOCAL centre). */
    'fx.extinguished': { position: THREE.Vector3; count: number; size: number };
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
    borrowLight?(x: number, y: number, z: number, intensity: number, r: number, g: number, b: number, distance: number): boolean;
  }
}

export {};
