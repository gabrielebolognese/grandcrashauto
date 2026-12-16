import type * as THREE from 'three';

/**
 * F05 · Lightning strikes: events (module augmentation of GameEvents, src/core/events.ts stays untouched).
 * The `strike` / `strikeWarning` events are E03's (src/features/stormstrike/StormStrike.ts).
 */
declare module '../../core/events' {
  interface GameEvents {
    /**
     * A lightning side flash / ball-lightning zap. NpcSystem (T4 hook) lists up to `max` people within `radius`
     * of `position` (pelvis x, y, z, yaw, scale per person into `out`, 5 floats each) and sets `count`; when
     * `knock` is true it then knocks them flying (radius, force like an explosion). TODO(C03): `npcs.zap`.
     */
    'lightning.zap': { position: THREE.Vector3; radius: number; force: number; knock: boolean; max: number; out: Float32Array | null; count: number };
    /**
     * Sounds through Audio (T4 hook): the struck car's alarm, the ball-lightning pop (radius = blast radius), an
     * electric crackle (zap: radius = loudness 0..1). F11 may take them over.
     */
    'lightning.sfx': { kind: 'alarm' | 'pop' | 'zap'; position: THREE.Vector3; radius: number };
    /** Ball lightning spawned / detonated (F11 sound, F06 combos, Y13 stats). */
    'lightning.ball': { position: THREE.Vector3; phase: 'spawn' | 'detonate' };
  }
}

export {};
