import type * as THREE from 'three';

/**
 * F01 · Cinematic explosion kit: public types. `ctx.fx.blast(o)` is the one call for a film-grade explosion
 * (owner: T8, src/fx/blast). Contract with D01 (src/features/damage):
 *  - damage !== false (default): blast calls `ctx.damage.apply({ kind: 'explosion', … })` FIRST, then emits `blast`
 *    and the legacy `explosion` event (D01's dedupe ring skips that one, so it hits exactly once).
 *  - damage === false: the caller already applied (D01's own chains / secondaries / damage blast). blast still emits
 *    `blast` + the legacy `explosion` (props, NPCs, towers, traffic, audio react); D01's ring skips it.
 *  - legacy === false (with damage:false) = a purely visual blast: nothing reacts, nothing is damaged.
 * Coordinates are LOCAL (scene).
 */

export type BlastTier = 'small' | 'medium' | 'huge' | 'nuke';
export type BlastStyle = 'default' | 'neon' | 'candy' | 'voxel' | 'ash' | 'crystal' | 'storm';
export const BLAST_TIERS: readonly BlastTier[] = ['small', 'medium', 'huge', 'nuke'];
export const BLAST_STYLES: readonly BlastStyle[] = ['default', 'neon', 'candy', 'voxel', 'ash', 'crystal', 'storm'];

export interface BlastOpts {
  /** LOCAL position (scene coordinates). */
  position: THREE.Vector3;
  /** Source velocity (m/s): the fireball keeps 90 % of it with drag, so moving blasts streak. */
  velocity?: THREE.Vector3;
  /** Size class. Default: from `radius` (or `fireball`), else 'medium'. */
  tier?: BlastTier;
  /** Damage reach in m (what D01 hits, what gets pushed / knocked over). Default: fireball × the tier factor. */
  radius?: number;
  /** Visual fireball radius R in m. Default: radius / tier factor (3 small, 2.5 medium and up). */
  fireball?: number;
  /** Look: 'auto' (default) = the biome's `explosionStyle` (W03), else the session style (`blast style`). */
  style?: BlastStyle | 'auto';
  /** Call ctx.damage.apply first (D01). Default true. D01's own blasts pass false (it applied already). */
  damage?: boolean;
  /** Emit the legacy `explosion` event (props, NPCs, towers, traffic react). Default true. */
  legacy?: boolean;
  /** D01 apply fields (when damage is on). impulse = Δv m/s at the centre (car 13, tanker 30, nuke 80); default by tier. */
  impulse?: number;
  /** Explicit damage points (D01 `damage`). */
  dp?: number;
  sourceRef?: unknown;
  collider?: number;
  dir?: THREE.Vector3;
  normal?: THREE.Vector3;
  /** Ground shock ring (F02, when present). Default: tier ≥ medium. */
  shock?: boolean;
  /** Delayed camera shake + FOV kick that arrive with the boom (d / 343 s). Default true. */
  camera?: boolean;
  /** Tiered boom through Audio (distance-delayed). Default true. */
  sound?: boolean;
  /** Physical hot chunks from D01's debris pool. Default true. */
  chunks?: boolean;
  /** Lingering crater fires (slicks on water). Default true. */
  fires?: boolean;
  /** T6 hook (FR-0033): a huge blast's own small cook-off blasts 1–4 s later. Default true; the pile-up finale
   *  passes false (it has to stay the scene's last explosion). */
  cookoffs?: boolean;
  /** 'weapons.rocket' | 'damage.secondary' | 'agent' | 'spawn' | … */
  source?: string;
}

/** What blast() did (a fresh object per call: keep it if you like). */
export interface BlastHandle {
  readonly id: number;
  readonly tier: BlastTier;
  /** Damage reach (m). */
  readonly radius: number;
  /** Fireball radius (m). */
  readonly fireball: number;
  readonly style: BlastStyle;
  /** Destructibles D01 reached (0 when damage was off or D01 is absent). */
  readonly reached: number;
}

declare module '../../core/events' {
  interface GameEvents {
    /** F01: a tiered blast. Emitted BEFORE its legacy `explosion` (camera and audio use this one and skip that). */
    blast: {
      position: THREE.Vector3; tier: BlastTier; radius: number; fireball: number; style: BlastStyle; source: string;
      /** The blast wants its boom (Audio) / its arrival shake (fx queues it, then calls cameraRig.blastShake). */
      sound: boolean; camera: boolean; id: number;
    };
  }
}

declare module '../../game/contracts' {
  interface IFx {
    /** F01 · tiered cinematic explosion (see src/fx/blast/types.ts for the D01 contract). */
    blast?(o: BlastOpts): BlastHandle;
  }
  interface ICameraRig {
    /** F01: shake + FOV kick NOW (fx.blast queues it so it lands with the boom, d / 343 s after the flash). */
    blastShake?(trauma: number, duration: number, fovKick: number): void;
  }
  interface IPlayerVehicle {
    /**
     * F01 (T8 hook in src/vehicle/PlayerVehicle.ts): a big blast's pressure wave reached the car (fx.blast queues it
     * d / 343 s after the flash: huge ≤ 250 m, nuke ≤ 1.5 km). strength 0..1 (≥ 0.8 bursts the glass).
     */
    blastWave?(strength: number): void;
  }
}
