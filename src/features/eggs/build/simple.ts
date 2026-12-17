import * as THREE from 'three';
import { Egg } from '../egg';
import { farGeometry } from '../far';

/** O03 · Stand-in near model (the far silhouette, no physics) for kinds whose builder has not landed yet. */
export class SimpleEgg extends Egg {
  *build(): Generator<void, void, void> {
    this.makeBatch([{ matte: farGeometry(this.site.kind) }]);
    yield;
  }
  reset(): void {
    this.wrecked = false;
  }
  hit(): string {
    return `${this.name}: nothing to hit yet`;
  }
  aim(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, 60, 0);
  }
}
