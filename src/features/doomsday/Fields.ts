import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Tracers } from '../weapons/Tracers';
import type { DoomKind } from './types';

/** X06 · black hole / gravity / freeze / tornado fields (slices B–C: this is the slice-A shell). */
export class Fields {
  constructor(private ctx: GameContext) {}
  ready(_k: DoomKind): boolean {
    return false;
  }
  init(): void {}
  warmup(): void {}
  start(kind: DoomKind, _at: THREE.Vector3, _name: string, _src: string): string {
    return `error: the ${kind} arrives in the next update`;
  }
  fixedUpdate(_dt: number): void {}
  update(_dt: number): void {}
  render(_T: Tracers): void {}
  shift(_d: THREE.Vector3): void {}
  endAll(): void {}
  info(): { kind: DoomKind; phase: string; left: number; bodies: number }[] {
    return [];
  }
  log(): string[] {
    void this.ctx;
    return [];
  }
  dispose(): void {}
}
