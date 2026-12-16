import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { warmMaterials } from '../../../core/warm';
import { SHIP_TYPES, type ShipTypeId } from '../types';
import { buildWakeGeometry, buildShipGlowGeometry, createShipGlowMaterial, createShipMaterial, createWakeMaterial, makeShipUniforms } from './material';
import { buildShipTemplate, carGeometry, containerGeometry, type ShipTemplate } from './template';
import { ShipVisualImpl, type VisualOpts } from './visual';
import { leakWatch } from '../../../core/leakWatch';

/**
 * SH01 · ship factory (mirrors src/plane/models/PlaneFactory.ts): one template per type, built once (time-sliced at
 * init, or on first use), shared by every ship; `create()` is cheap (materials + meshes over shared geometry).
 * Shared: the far-impostor material (instanced), the cargo material (instanced + colours), container / car geometry.
 */
export class ShipFactory {
  private templates = new Map<ShipTypeId, ShipTemplate>();
  readonly cargoMat: THREE.MeshStandardMaterial;
  readonly impostorMat: THREE.MeshStandardMaterial;
  readonly boxGeo = containerGeometry();
  readonly carGeo = carGeometry();
  readonly wakeGeo = buildWakeGeometry();
  readonly wakeMat = createWakeMaterial();
  private warmed = false;

  constructor(private ctx: GameContext) {
    this.cargoMat = createShipMaterial(makeShipUniforms(0), 'ships.cargo');
    this.impostorMat = createShipMaterial(makeShipUniforms(5), 'ships.impostor');
  }

  has(type: ShipTypeId): boolean {
    return this.templates.has(type);
  }

  template(type: ShipTypeId): ShipTemplate {
    let t = this.templates.get(type);
    if (!t) {
      t = buildShipTemplate(type);
      this.templates.set(type, t);
    }
    return t;
  }

  create(type: ShipTypeId, opts: VisualOpts): ShipVisualImpl {
    const v = new ShipVisualImpl(this.template(type), { cargoMat: this.cargoMat, boxGeo: this.boxGeo, carGeo: this.carGeo }, opts);
    return leakWatch.track(v, `ships.${type}`); // Z08: released in dispose() / when buried (pooled ones stay in use)
  }

  /** Build every template in ctx.tasks slices (one type per slice), then warm the programs. */
  prebuild(onDone?: () => void): void {
    const left = SHIP_TYPES.filter((t) => !this.templates.has(t));
    this.ctx.tasks.enqueue('ships', () => {
      const t = left.shift();
      if (t) {
        try {
          this.template(t);
        } catch (err) {
          console.error(`[ships] template ${t} failed`, err);
        }
      }
      if (left.length) return false;
      onDone?.();
      return true;
    });
  }

  /** Every ship program compiles behind the loading bar (mesh, instanced impostor, instanced cargo, glows, wakes). */
  warm(): void {
    if (this.warmed) return;
    this.warmed = true;
    const sample = containerGeometry();
    const glowGeo = buildShipGlowGeometry([{ pos: new THREE.Vector3(), color: [1, 1, 1], kind: 0, size: 0.3, phase: 0, dir: new THREE.Vector3(0, 0, 1) }]);
    const wakeGeo = this.wakeGeo.clone();
    wakeGeo.setAttribute('iWake', new THREE.InstancedBufferAttribute(new Float32Array(4), 4));
    warmMaterials(this.ctx, [
      { material: createShipMaterial(makeShipUniforms(1), 'ships.warm'), geometry: sample, shadow: true },
      { material: this.impostorMat, instanced: true, geometry: sample },
      { material: this.cargoMat, instanced: 'color', geometry: sample, shadow: true },
      { material: createShipGlowMaterial().mat, geometry: glowGeo },
      { material: this.wakeMat, instanced: true, geometry: wakeGeo },
    ]);
  }

  /** Triangle counts per type and LOD (built templates only). */
  stats(): { type: ShipTypeId; tris: [number, number, number]; parts: number; boxes: number }[] {
    const out: { type: ShipTypeId; tris: [number, number, number]; parts: number; boxes: number }[] = [];
    for (const [type, t] of this.templates) out.push({ type, tris: t.tris, parts: t.parts.length, boxes: t.cargo.reduce((a, c) => a + c.count, 0) });
    return out;
  }

  dispose(): void {
    for (const t of this.templates.values()) {
      for (const g of t.geo) g.dispose();
      t.glowGeo?.dispose();
    }
    this.templates.clear();
    this.boxGeo.dispose();
    this.carGeo.dispose();
    this.wakeGeo.dispose();
    this.wakeMat.dispose();
    this.cargoMat.dispose();
    this.impostorMat.dispose();
  }
}
