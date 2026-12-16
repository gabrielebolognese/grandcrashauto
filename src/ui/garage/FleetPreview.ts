import * as THREE from 'three';
import type { CarBuild } from '../../vehicle/CarBuild';
import type { CarDimensions, CarVisual } from '../../game/contracts';
import type { IFleet, VehicleDef } from '../../features/fleet/types';

/**
 * S04 · A V01 fleet vehicle on the garage turntable: `fleet.createPreview` (standalone instanced meshes in the fleet
 * material) dressed as a CarVisual so GarageScene frames, shadows and spins it like a hero car. Colour and size change
 * in place (no rebuild); dispose frees the preview geometry.
 */
export interface FleetPreviewVisual extends CarVisual {
  readonly defId: string;
  setColor(hex: string): void;
  setScale(s: number): void;
}

const _c = new THREE.Color();

export function createFleetPreview(fleet: IFleet, def: VehicleDef, color: string, scale: number): FleetPreviewVisual {
  const root = new THREE.Group();
  root.name = `garagePreview.${def.id}`;
  const obj = fleet.createPreview(def.id, color, 1);
  const scaler = new THREE.Group();
  scaler.add(obj);
  root.add(scaler);
  const dims: CarDimensions = {
    wheelPositions: [], wheelRadius: 0.35, wheelWidth: 0.25,
    halfExtents: new THREE.Vector3(), colliderOffset: new THREE.Vector3(), mass: def.mass,
  };
  const fit = (s: number) => {
    scaler.scale.setScalar(s);
    const b = def.body;
    dims.halfExtents.set((b.width / 2) * s, (b.height / 2) * s, (b.length / 2) * s);
    dims.colliderOffset.set(0, (b.height / 2) * s, 0);
    dims.wheelPositions.length = 0;
    for (const a of def.axles) {
      dims.wheelPositions.push(new THREE.Vector3(a.halfTrack * s, a.radius * s, a.z * s), new THREE.Vector3(-a.halfTrack * s, a.radius * s, a.z * s));
    }
    dims.wheelRadius = (def.axles[0]?.radius ?? 0.35) * s;
    dims.wheelWidth = (def.axles[0]?.width ?? 0.25) * s;
  };
  fit(scale);
  const body = obj.children[0] as THREE.InstancedMesh | undefined;
  const v: FleetPreviewVisual = {
    defId: def.id,
    root,
    dims,
    wheels: [],
    parts: {},
    applyBuild(_b: CarBuild) {},
    setLights() {},
    dent() {},
    setGlassDamage() {},
    setCharred() {},
    detachPart: () => null,
    repair() {},
    update() {},
    dispose() {
      obj.removeFromParent();
      (obj.userData.dispose as (() => void) | undefined)?.();
    },
    setColor(hex: string) {
      if (!body?.instanceColor) return;
      body.setColorAt(0, _c.set(hex));
      body.instanceColor.needsUpdate = true;
    },
    setScale(s: number) {
      fit(s);
    },
  };
  return v;
}
