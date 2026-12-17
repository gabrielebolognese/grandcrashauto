import type * as THREE from 'three';
import type { PlumeInfo, PlumeKind, PlumeOpts } from './FarPlumes';
import type { PaintLayer } from './paint/PaintLayer';
import type { DebrisOpts } from './GpuDebris';
import type { RibbonApi } from './Ribbons';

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
    /**
     * Z06 · GPU mesh fragments (LOCAL position): glass shards / concrete chunks / planks / metal panels / shell casings
     * that tumble, bounce twice and settle entirely on the GPU (glass glints on the ground for 60 s). Returns how many
     * were written (ring buffers: the oldest are overwritten). D01 uses it past its body cap, F01 for every blast.
     */
    debris?(o: DebrisOpts): number;
    /** Z06 · a blast relaunches RESTING fragments within `radius` (LOCAL centre), up to `strength` m/s. Blasts call it. */
    rearmDebris?(center: THREE.Vector3, radius: number, strength: number): void;
    /** Z06 · shared ribbon trails, ONE draw call: `open({ width, color, life, kind })` → id (-1 = none free),
     *  `push(id, x, y, z)` every frame (LOCAL), `close(id)` (it fades out by itself). */
    readonly ribbon?: RibbonApi;
    borrowLight?(x: number, y: number, z: number, intensity: number, r: number, g: number, b: number, distance: number): boolean;
  }
}

export {};
