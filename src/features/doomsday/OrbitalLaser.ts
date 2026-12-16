import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Tracers } from '../weapons/Tracers';

/** X06 · the orbital laser (slice B: this is the slice-A shell). */
export class OrbitalLaser {
  readonly ready = false;
  constructor(private ctx: GameContext) {}
  init(): void {}
  warmup(): void {}
  fromWeapon(_at: THREE.Vector3): string {
    return 'error: the orbital laser arrives in the next update';
  }
  sweep(_at: THREE.Vector3, _heading: number, _name: string): string {
    return this.fromWeapon(_at);
  }
  path(_points: readonly { ax: number; az: number }[], _name: string): string {
    return 'error: the orbital laser arrives in the next update';
  }
  update(_dt: number, _realDt: number): void {}
  render(_T: Tracers): void {}
  shift(_d: THREE.Vector3): void {}
  stop(): void {}
  clearTrench(): void {}
  info(): { firing: boolean; left: number } {
    return { firing: false, left: 0 };
  }
  log(): string | null {
    void this.ctx;
    return null;
  }
  dispose(): void {}
}
