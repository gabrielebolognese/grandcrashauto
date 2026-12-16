import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { FeatureSave } from '../../core/Save';
import { C2 } from './config';
import type { PeopleApi, PeopleStats } from './types';

/**
 * C04 · Crowds 2.0, the feature side: the people density (saved, god menu + `people density`), `people` commands and
 * stats. The crowd itself lives in src/npc (NpcSystem: panic ring wave + contagion, CrowdManager: LOD3 sticks, block
 * buffers, GPU flee / film / cheer / wave).
 */
export class PeopleSystem implements FeatureSystem, PeopleApi {
  readonly name = 'crowds2';
  private save: FeatureSave<{ density: number }> | null = null;
  private applied = false;
  private st: PeopleStats = { static: 0, dynamic: 0, fleeing: 0, filming: 0, cheering: 0, gathering: 0, sites: 0 };
  private tmpO = new THREE.Vector3();
  private tmpD = new THREE.Vector3();

  constructor(private ctx: GameContext) {}

  init(): void {
    this.save = this.ctx.save.feature('crowds2', { density: 1 });
    this.apply();
  }

  /** The saved density reaches the NPC system once it exists (init order between systems and features). */
  private apply(): void {
    if (this.applied || !this.ctx.npcs?.setDensity || !this.save) return;
    this.applied = true;
    const d = this.save.data.density;
    if (Number.isFinite(d) && d !== 1) this.ctx.npcs.setDensity(d);
  }

  update(): void {
    if (!this.applied) this.apply();
  }

  uiUpdate(): void {
    if (!this.applied) this.apply();
  }

  get density(): number {
    return this.ctx.npcs?.userDensity ?? 1;
  }

  setDensity(v: number): number {
    const d = this.ctx.npcs?.setDensity?.(Math.max(C2.densityMin, Math.min(C2.densityMax, v))) ?? 1;
    this.save?.update((s) => {
      s.density = d;
    });
    return d;
  }

  stats(): PeopleStats {
    this.ctx.npcs?.peopleStats?.(this.st);
    return this.st;
  }

  panic(at: THREE.Vector3, radius = 12): void {
    this.ctx.npcs?.scare?.(at, radius);
  }

  /** The point under the crosshair (camera ray vs the physics world, else the ground plane 80 m ahead). LOCAL. */
  crosshair(out: THREE.Vector3): THREE.Vector3 {
    const cam = this.ctx.engine.camera;
    cam.getWorldPosition(this.tmpO);
    cam.getWorldDirection(this.tmpD);
    const hit = this.ctx.physics.raycast(this.tmpO, this.tmpD, 1500);
    if (hit) return out.copy(this.tmpO).addScaledVector(this.tmpD, hit.toi);
    out.copy(this.tmpO).addScaledVector(this.tmpD, 80);
    const gy = this.ctx.world.groundHeightAt?.(out.x, out.z);
    if (typeof gy === 'number' && Number.isFinite(gy)) out.y = gy;
    return out;
  }

  dispose(): void {
    this.applied = false;
  }
}
