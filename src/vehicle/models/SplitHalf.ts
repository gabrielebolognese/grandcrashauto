import * as THREE from 'three';
import type { CarBuild } from '../CarBuild';
import type { CarDimensions, CarVisual, WheelVisual } from '../../game/contracts';
import type { GlassUniforms, SplitUniforms } from './materials';

/**
 * V05 · the rear half of a split hero car (CarVisualImpl.splitClone): meshes sharing the car's geometries with their
 * own materials, clipped to the far side of the cut. Static (no lights, no dents of its own); the vehicle Debris
 * system moves `root`. dispose() frees only the materials it owns (the geometries and the trim atlas belong to the car).
 */
export class SplitHalf implements CarVisual {
  readonly parts: Record<string, THREE.Object3D> = {};
  private disposed = false;

  constructor(
    readonly root: THREE.Group,
    readonly dims: CarDimensions,
    readonly wheels: WheelVisual[],
    private SU: SplitUniforms,
    private uChar: { value: number },
    private glassU: GlassUniforms,
    private mats: THREE.Material[],
  ) {}

  applyBuild(_build: CarBuild): void {}
  setLights(_s: { brake: boolean; reverse: boolean; headlights: boolean; underglow: boolean }): void {}
  dent(_p: THREE.Vector3, _d: THREE.Vector3, _s: number): void {}

  setGlassDamage(level: 0 | 1 | 2): void {
    this.glassU.uCrack.value = level === 1 ? 1 : 0;
    const g = this.root.getObjectByName('glass');
    if (g) g.visible = level < 2;
  }

  setCharred(amount: number): void {
    this.uChar.value = Math.min(1, Math.max(0, amount));
  }

  detachPart(_name: string): THREE.Object3D | null {
    return null;
  }

  repair(): void {}

  setSplit(plane: THREE.Vector4, side: number): void {
    this.SU.uSplit.value.copy(plane);
    this.SU.uSplitSide.value = side;
    this.syncClip();
  }

  /** The clip frame follows the half (call every frame). */
  update(_dt: number): void {
    if (!this.disposed) this.syncClip();
  }

  private syncClip(): void {
    this.SU.uSplitM.value.compose(this.root.position, this.root.quaternion, this.root.scale).invert();
  }

  splitClone(): CarVisual | null {
    return null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.removeFromParent();
    for (const m of this.mats) m.dispose();
    this.mats.length = 0;
  }
}
