/**
 * T7-N07 · LEVIATHAN: public types. Player mode 'wig' (Z00 PlayerModes: core's generic input block + touch move
 * stick), `ctx.features.leviathan` (LeviathanApi), events.
 */
import type * as THREE from 'three';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T7-N07: at the controls of the Leviathan ground-effect sea-skimmer (W/S throttle, A/D turn, Space climb,
     *  Ctrl dive / skip, Shift PAR blow). */
    wig: true;
  }
}

/** water = floating / taxiing · cushion = flying in ground effect · air = above one span · skip = bouncing off the
 *  sea · slide = on its belly over land · beached = stopped ashore · wreck = broken up. */
export type WigState = 'water' | 'cushion' | 'air' | 'skip' | 'slide' | 'beached' | 'wreck';
export type LevCamMode = 'chase' | 'cockpit' | 'wingtip' | 'side' | 'beach';
export const LEV_CAMS: readonly LevCamMode[] = ['chase', 'cockpit', 'wingtip', 'side', 'beach'];

export interface LeviathanApi {
  /** Become the Leviathan (ABSOLUTE point, default: the nearest sea around you). Report text. */
  become(at?: { ax: number; az: number; yaw?: number; speed?: number }): Promise<string>;
  /** AI: 'patrol' = one more patrol on the outer lanes, 'assault' = one comes ashore toward the camera, 'off'. */
  spawnAi(mode: 'patrol' | 'assault' | 'off'): string;
  /** Fire n sea-skimming missiles (1–6) at the lock / a target phrase. */
  salvo(n?: number, words?: string[]): string;
  /** Beach mode: aim at the nearest coast (or toward an ABSOLUTE point past it) and floor it. */
  beach(toward?: { ax: number; az: number; name?: string } | null): string;
  /** Force a skipping-stone series (player). */
  skip(): string;
  info(): Record<string, unknown>;
}

declare module '../../game/features' {
  interface FeatureMap {
    leviathan: LeviathanApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A Leviathan skipped off the sea (LOCAL point, bounce number 1..3). */
    'leviathan.skip': { position: THREE.Vector3; n: number; player: boolean };
    /** A Leviathan broke up (cartwheel / shot down / tower). */
    'leviathan.wreck': { position: THREE.Vector3; why: string; player: boolean };
    /** A Leviathan came ashore (slide start) / stopped (metres slid). */
    'leviathan.ashore': { position: THREE.Vector3; speed: number; player: boolean };
    'leviathan.beached': { position: THREE.Vector3; metres: number; player: boolean };
  }
}
