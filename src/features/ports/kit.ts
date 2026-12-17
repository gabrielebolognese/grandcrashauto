import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { InstancedPool } from '../../core/InstancedPool';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { patchChainMaterial } from '../chain/farMaterial';
import { PORTS } from './config';
import { carrierGeo, containerGeo, containerLowGeo, rtgGeo, unitBoxGeo } from './models';

/**
 * T5-N03 · the shared port kit (every loaded port draws into these): ONE material (vertex × instance colour, W04 far
 * squash + haze so a terminal reads to the horizon), the container pool (2 LOD bands), the live-box pool (dynamic
 * containers, ≤ 100), the crane kit (unit boxes, instance colour = paint), the beacon blinkers (unlit), the life pool
 * (straddle carriers + yard gantries).
 */
export class PortKit {
  readonly mat: THREE.MeshStandardMaterial;
  readonly glow: THREE.MeshBasicMaterial;
  readonly boxes: InstancedPool;
  readonly live: InstancedPool;
  readonly crane: InstancedPool;
  readonly beacons: InstancedPool;
  readonly carriers: InstancedPool;
  readonly rtgs: InstancedPool;
  readonly geos: THREE.BufferGeometry[] = [];
  readonly boxGeo: THREE.BufferGeometry;

  constructor(private ctx: GameContext) {
    this.mat = sharedMaterial('ports.mat', () => {
      const m = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.72, metalness: 0.12 });
      patchChainMaterial(m, 'ports-v1');
      return m;
    });
    this.glow = sharedMaterial('ports.glow', () => new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }));
    const phone = ctx.quality.isMobile;
    const box = containerGeo(), low = containerLowGeo(), unit = unitBoxGeo(), car = carrierGeo(), rtg = rtgGeo();
    this.boxGeo = box;
    this.geos.push(box, low, unit, car, rtg);
    const add = (p: InstancedPool): InstancedPool => {
      p.object.userData.owner = 'ports';
      p.object.traverse((o) => (o.frustumCulled = false));
      ctx.engine.scene.add(p.object);
      return p;
    };
    this.boxes = add(new InstancedPool({
      owner: 'ports', name: 'ports-boxes', geometry: box, material: this.mat, capacity: phone ? PORTS.capacity.phone : PORTS.capacity.desktop,
      lods: [{ geometry: low, distance: PORTS.lod0 }], maxDistance: PORTS.boxDraw, colors: true, castShadow: true, receiveShadow: true, ctx,
    }));
    this.live = add(new InstancedPool({ owner: 'ports', name: 'ports-live', geometry: box, material: this.mat, capacity: 112, colors: true, castShadow: true, receiveShadow: true, ctx }));
    this.crane = add(new InstancedPool({ owner: 'ports', name: 'ports-crane', geometry: unit, material: this.mat, capacity: 1400, colors: true, castShadow: true, receiveShadow: true, ctx }));
    this.beacons = add(new InstancedPool({ owner: 'ports', name: 'ports-beacons', geometry: unit, material: this.glow, capacity: 64, colors: true, ctx }));
    this.carriers = add(new InstancedPool({ owner: 'ports', name: 'ports-carriers', geometry: car, material: this.mat, capacity: 32, colors: true, castShadow: true, maxDistance: 1400, ctx }));
    this.rtgs = add(new InstancedPool({ owner: 'ports', name: 'ports-rtgs', geometry: rtg, material: this.mat, capacity: 16, colors: true, castShadow: true, maxDistance: 1800, ctx }));
    try {
      warmMaterials(ctx, [
        { material: this.mat, instanced: 'color', shadow: true, geometry: box },
        { material: this.mat, geometry: box },
        { material: this.glow, instanced: 'color', geometry: unit },
      ]);
    } catch {
      /* warm-up is best effort */
    }
  }

  dispose(): void {
    for (const p of [this.boxes, this.live, this.crane, this.beacons, this.carriers, this.rtgs]) {
      p.object.removeFromParent();
      p.dispose();
    }
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
  }
}
