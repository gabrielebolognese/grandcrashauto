import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CarModelId } from '../../vehicle/CarBuild';
import { buildFallbackCar } from '../../world/props/carModels';
import { buildBoxTruck, buildBus, buildCarrier, buildFarBox, buildFarCarLow, buildSemi, buildTanker, buildVan, taxiSign } from './models';

/**
 * Traffic vehicle kinds (R04). Until V01/V03 land (`fleet.batch(defId)`), the cars use the hero models' instancing
 * geometry (`ctx.cars.instancingGeometry`, fallback: props' parked-car models) and the big vehicles use the
 * procedural fallbacks in models.ts. TODO(V01): map kinds to fleet defs and draw through `fleet.batch(defId)`.
 */
export type KindId = 'hatch' | 'coupe' | 'muscle' | 'suv' | 'taxi' | 'van' | 'bus' | 'box' | 'semi' | 'tanker' | 'carrier' | 'carrierEmpty';
export const KIND_IDS: readonly KindId[] = ['hatch', 'coupe', 'muscle', 'suv', 'taxi', 'van', 'bus', 'box', 'semi', 'tanker', 'carrier', 'carrierEmpty'];

export interface Kind {
  id: KindId;
  index: number;
  name: string;
  /** IDM class: heavy = trucks/buses (slower, longer headway). */
  heavy: boolean;
  /** Far silhouette: 0 = car, 1 = box. */
  far: 0 | 1;
  mass: number;
  palette: readonly number[];
  /** Filled by `prepareKinds`: geometry + dims (m). */
  geo: THREE.BufferGeometry | null;
  len: number;
  wid: number;
  hgt: number;
}

const CAR_PALETTE = [
  0xff7a6b, 0xffb38a, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0xfff4e0, 0x8fd0ec, 0x4a4d57, 0xf3f1ec, 0xc9ccd1,
  0x2e3a55, 0x1f2226, 0xb8302a, 0x3f6e9e, 0x6b8f5e,
];
const TRUCK_PALETTE = [0xf3f1ec, 0xb8302a, 0x3f6e9e, 0xffb38a, 0x2e3a55, 0xffe39a, 0x4f9a5a, 0x1f2226];
const BUS_PALETTE = [0xffb38a, 0x5cc8d6, 0xf3f1ec, 0xff7a6b];

const K = (id: KindId, name: string, heavy: boolean, far: 0 | 1, mass: number, palette: readonly number[]): Kind => ({
  id, index: KIND_IDS.indexOf(id), name, heavy, far, mass, palette, geo: null, len: 4.3, wid: 1.8, hgt: 1.4,
});

export const KINDS: Kind[] = [
  K('hatch', 'Hatchback', false, 0, 1150, CAR_PALETTE),
  K('coupe', 'Sedan', false, 0, 1350, CAR_PALETTE),
  K('muscle', 'Cruiser', false, 0, 1600, CAR_PALETTE),
  K('suv', 'SUV', false, 0, 1900, CAR_PALETTE),
  K('taxi', 'Taxi', false, 0, 1300, [0xffc928]),
  K('van', 'Van', false, 1, 2400, [0xf3f1ec, 0xf3f1ec, 0xc9ccd1, 0x5cc8d6, 0xffe39a, 0x3f6e9e]),
  K('bus', 'Bus', true, 1, 12000, BUS_PALETTE),
  K('box', 'Delivery truck', true, 1, 7500, TRUCK_PALETTE),
  K('semi', 'Semi', true, 1, 16000, TRUCK_PALETTE),
  K('tanker', 'Tanker', true, 1, 22000, [0xf3f1ec, 0xd7dce0, 0xff8f1f, 0xb8302a]),
  K('carrier', 'Car carrier', true, 1, 20000, [0x3f6e9e, 0xb8302a, 0xf3f1ec]),
  // what a car carrier looks like after it spilled its cars (never spawned by the mixes)
  K('carrierEmpty', 'Car carrier (empty)', true, 1, 15000, [0x3f6e9e, 0xb8302a, 0xf3f1ec]),
];
export const kindOf = (id: KindId): Kind => KINDS[KIND_IDS.indexOf(id)];

/** Mix weights by road type (sum need not be 1). */
export const MIX_CITY: Partial<Record<KindId, number>> = { hatch: 20, coupe: 16, muscle: 8, suv: 14, taxi: 12, van: 16, bus: 8, box: 6 };
export const MIX_HIGHWAY: Partial<Record<KindId, number>> = { hatch: 13, coupe: 19, muscle: 12, suv: 17, taxi: 2, van: 7, semi: 12, tanker: 4, carrier: 2, bus: 5 };

export function pickKind(mix: Partial<Record<KindId, number>>, u: number): Kind {
  let sum = 0;
  for (const id of KIND_IDS) sum += mix[id] ?? 0;
  let t = u * sum;
  for (const id of KIND_IDS) {
    const w = mix[id] ?? 0;
    if (t < w) return kindOf(id);
    t -= w;
  }
  return KINDS[0];
}

/** Make an external geometry match our layout (position, normal, vec3 colour, paintMask), non-indexed. */
function sanitize(src: THREE.BufferGeometry): THREE.BufferGeometry {
  let g = src.index ? src.toNonIndexed() : src.clone();
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  const n = g.getAttribute('position').count;
  const c = g.getAttribute('color') as THREE.BufferAttribute | undefined;
  if (!c || c.itemSize !== 3) {
    const a = new Float32Array(n * 3).fill(1);
    if (c) for (let i = 0; i < n; i++) a.set([c.getX(i), c.getY(i), c.getZ(i)], i * 3);
    g.setAttribute('color', new THREE.Float32BufferAttribute(a, 3));
  }
  if (!g.getAttribute('paintMask')) g.setAttribute('paintMask', new THREE.Float32BufferAttribute(new Float32Array(n).fill(1), 1));
  for (const name of Object.keys(g.attributes)) if (!['position', 'normal', 'color', 'paintMask'].includes(name)) g.deleteAttribute(name);
  // BatchedMesh needs exactly matching attribute types: force Float32 everywhere
  for (const name of ['position', 'normal', 'color', 'paintMask']) {
    const a = g.getAttribute(name) as THREE.BufferAttribute;
    if (!(a.array instanceof Float32Array) || a.normalized) {
      const f = new Float32Array(a.count * a.itemSize);
      for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) f[i * a.itemSize + k] = a.getComponent(i, k);
      g.setAttribute(name, new THREE.Float32BufferAttribute(f, a.itemSize));
    }
  }
  g = g.index ? g.toNonIndexed() : g;
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

function merge(a: THREE.BufferGeometry, b: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'color', 'paintMask']) {
    const x = a.getAttribute(name) as THREE.BufferAttribute, y = b.getAttribute(name) as THREE.BufferAttribute;
    const arr = new Float32Array(x.array.length + y.array.length);
    arr.set(x.array as Float32Array, 0);
    arr.set(y.array as Float32Array, x.array.length);
    out.setAttribute(name, new THREE.Float32BufferAttribute(arr, x.itemSize));
  }
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

let farCar: THREE.BufferGeometry | null = null;
let farBox: THREE.BufferGeometry | null = null;
export const FAR_REF = { car: { len: 4.36, wid: 1.86, hgt: 1.4 } };

export function farGeometries(): [THREE.BufferGeometry, THREE.BufferGeometry] {
  if (!farCar) farCar = sanitize(buildFarCarLow());
  if (!farBox) farBox = sanitize(buildFarBox());
  return [farCar, farBox];
}

/** Build (once) every kind's near geometry + dims. Cars come from the car-models module when it can. */
export function prepareKinds(ctx: GameContext): void {
  for (const k of KINDS) {
    if (k.geo) continue;
    let g: THREE.BufferGeometry | null = null;
    try {
      const model: CarModelId | null = k.id === 'hatch' || k.id === 'coupe' || k.id === 'muscle' || k.id === 'suv' ? k.id : k.id === 'taxi' ? 'coupe' : null;
      if (model) {
        let src: THREE.BufferGeometry | null = null;
        try {
          src = ctx.cars?.instancingGeometry?.(model) ?? null;
        } catch {
          src = null;
        }
        g = sanitize(src && src.getAttribute('position') ? src : buildFallbackCar(model));
        if (k.id === 'taxi') {
          const bb = g.boundingBox!;
          g = merge(g, sanitize(taxiSign(bb.max.y - 0.02, -0.25)));
        }
      } else if (k.id === 'van') g = sanitize(buildVan());
      else if (k.id === 'bus') g = sanitize(buildBus());
      else if (k.id === 'box') g = sanitize(buildBoxTruck());
      else if (k.id === 'semi') g = sanitize(buildSemi());
      else if (k.id === 'tanker') g = sanitize(buildTanker());
      else if (k.id === 'carrier') g = sanitize(buildCarrier(buildFarCarLow()));
      else if (k.id === 'carrierEmpty') g = sanitize(buildCarrier(null));
    } catch (err) {
      console.error('[traffic] kind geometry failed', k.id, err);
      g = sanitize(buildFarCarLow());
    }
    if (!g) continue;
    k.geo = g;
    const bb = g.boundingBox!;
    k.len = bb.max.z - bb.min.z;
    k.wid = Math.min(2.6, bb.max.x - bb.min.x);
    k.hgt = bb.max.y - Math.max(0, bb.min.y);
  }
}

export function disposeKinds(): void {
  for (const k of KINDS) {
    k.geo?.dispose();
    k.geo = null;
  }
  farCar?.dispose();
  farBox?.dispose();
  farCar = farBox = null;
}
