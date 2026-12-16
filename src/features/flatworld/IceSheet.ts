import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

/** What the ice sheet needs from its host (FlatWorld). */
export interface IceHost {
  readonly active: boolean;
  readonly kind: string | null;
}

/**
 * G07 slice C · the ice sheet breakup (cracks, holes, floating plates). Slice A: the flat answers only (solid ice
 * everywhere: height 0, no water).
 */
export class IceSheet {
  constructor(
    private ctx: GameContext,
    private host: IceHost,
  ) {}

  /** Surface height (LOCAL): 0 on the ice. */
  heightAt(_x: number, _z: number): number {
    return 0;
  }

  /** Open water level under broken ice (LOCAL), else null. */
  waterAt(_x: number, _z: number): number | null {
    return null;
  }

  onBlast(_pos: THREE.Vector3, _radius: number): void {
    /* slice C */
  }

  onImpact(_pos: THREE.Vector3, _force: number): void {
    /* slice C */
  }

  update(_dt: number): void {
    /* slice C */
  }

  reset(): void {
    /* slice C */
  }

  json(): Record<string, unknown> {
    return { cracks: 0, holes: 0, plates: 0, kind: this.host.kind, on: !!this.ctx };
  }

  dispose(): void {
    /* slice C */
  }
}
