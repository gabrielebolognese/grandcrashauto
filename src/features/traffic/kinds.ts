import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CarModelId } from '../../vehicle/CarBuild';
import { buildFallbackCar } from '../../world/props/carModels';
import { buildBoxTruck, buildBus, buildCarrier, buildFarBox, buildFarCarLow, buildLimo, buildPartyBus, buildSemi, buildTanker, buildVan, taxiSign } from './models';
import { len3 } from '../../core/math';

/**
 * Traffic vehicle kinds (R04). Until V01/V03 land (`fleet.batch(defId)`), the cars use the hero models' instancing
 * geometry (`ctx.cars.instancingGeometry`, fallback: props' parked-car models) and the big vehicles use the
 * procedural fallbacks in models.ts. TODO(V01): map kinds to fleet defs and draw through `fleet.batch(defId)`.
 */
export type KindId = 'hatch' | 'coupe' | 'muscle' | 'suv' | 'taxi' | 'van' | 'bus' | 'box' | 'semi' | 'tanker' | 'carrier' | 'carrierEmpty' | 'limo' | 'partybus';
export const KIND_IDS: readonly KindId[] = ['hatch', 'coupe', 'muscle', 'suv', 'taxi', 'van', 'bus', 'box', 'semi', 'tanker', 'carrier', 'carrierEmpty', 'limo', 'partybus'];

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
  // T5-N04: the Jackpot Strip's limousines and party buses (only its boulevard mix spawns them)
  K('limo', 'Limousine', false, 0, 2900, [0x15171a, 0xf3f1ec, 0x15171a, 0xf6c7d9, 0xc9ccd1]),
  K('partybus', 'Party bus', true, 1, 13000, [0xb8a6e8, 0xff4fa3, 0x15171a, 0x5cc8d6]),
];
export const kindOf = (id: KindId): Kind => KINDS[KIND_IDS.indexOf(id)];

/**
 * R04 crush (TrafficApi.crush, like V05's FleetVehicle.crush): model space above `sill` (m over the ground) is drawn
 * at `k` of its height and `bulge` wider / longer; the physical box shrinks to match. Read by the traffic shader and
 * TrafficPhysics (keep them one source).
 */
export const CRUSH = { sill: 0.3, k: 0.35, bulge: 1.06 } as const;

/** Mix weights by road type (sum need not be 1). */
export const MIX_CITY: Partial<Record<KindId, number>> = { hatch: 20, coupe: 16, muscle: 8, suv: 14, taxi: 12, van: 16, bus: 8, box: 6 };
export const MIX_HIGHWAY: Partial<Record<KindId, number>> = { hatch: 13, coupe: 19, muscle: 12, suv: 17, taxi: 2, van: 7, semi: 12, tanker: 4, carrier: 2, bus: 5 };
/** T5-N03-b: a megaport access road: container trucks (semis + box trucks), a few vans and staff cars. */
export const MIX_PORT: Partial<Record<KindId, number>> = { semi: 55, box: 20, van: 10, hatch: 8, suv: 7 };
/** T5-N04: the Jackpot Strip boulevard: city traffic + 30 % limousines and party buses. */
/** T5-N09: a switchback pass: tankers, trucks and buses crawling over the col among the cars. */
export const MIX_PASS: Partial<Record<KindId, number>> = { hatch: 18, coupe: 12, suv: 18, van: 10, bus: 10, box: 8, semi: 10, tanker: 14 };
export const MIX_STRIP: Partial<Record<KindId, number>> = { hatch: 12, coupe: 14, muscle: 9, suv: 10, taxi: 14, van: 4, bus: 3, limo: 22, partybus: 10 };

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
  addEdges(g);
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

/** R04 neon: crease angle (cos) above which an edge between two faces glows. */
const CREASE_COS = Math.cos((32 * Math.PI) / 180);
const paintCat = (m: number) => (m > 0.75 ? 3 : m > 0.375 ? 2 : m > 0.125 ? 1 : 0);

/**
 * R04 neon cars: per-vertex `aEdge` = the barycentric corner (xyz) + a per-triangle mask (w, bit k = the edge opposite
 * corner k is a FEATURE edge: an open boundary, a crease sharper than 32° or a paint / glass / lamp boundary). The
 * traffic shader lights masked edges only on neon cars: glowing outlines of the body, windows and wheels, never the
 * diagonals of the triangulation. Vertices are welded by position (1 mm) to find the neighbour across each edge.
 */
function addEdges(g: THREE.BufferGeometry): void {
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const pm = g.getAttribute('paintMask') as THREE.BufferAttribute | undefined;
  const n = pos.count;
  const tris = Math.floor(n / 3);
  const P = pos.array as Float32Array;
  const ids = new Int32Array(n);
  const uq: number[] = [];
  const buckets = new Map<number, number[]>();
  let nu = 0;
  for (let v = 0; v < n; v++) {
    const xi = Math.round(P[3 * v] * 1000), yi = Math.round(P[3 * v + 1] * 1000), zi = Math.round(P[3 * v + 2] * 1000);
    const h = (xi * 73856093) ^ (yi * 19349663) ^ (zi * 83492791);
    const bk = buckets.get(h);
    let id = -1;
    if (bk) {
      for (const u of bk) {
        if (uq[3 * u] === xi && uq[3 * u + 1] === yi && uq[3 * u + 2] === zi) {
          id = u;
          break;
        }
      }
    }
    if (id < 0) {
      id = nu++;
      uq.push(xi, yi, zi);
      if (bk) bk.push(id);
      else buckets.set(h, [id]);
    }
    ids[v] = id;
  }
  const nor = new Float32Array(tris * 3);
  const cat = new Int8Array(tris);
  for (let t = 0; t < tris; t++) {
    const a = 9 * t;
    const ux = P[a + 3] - P[a], uy = P[a + 4] - P[a + 1], uz = P[a + 5] - P[a + 2];
    const vx = P[a + 6] - P[a], vy = P[a + 7] - P[a + 1], vz = P[a + 8] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = len3(nx, ny, nz) || 1;
    nor[3 * t] = nx / l;
    nor[3 * t + 1] = ny / l;
    nor[3 * t + 2] = nz / l;
    cat[t] = pm ? paintCat(pm.getX(3 * t)) : 0;
  }
  // neighbour across each edge (manifold pairs; a third face on one edge stays unlinked = glows)
  const first = new Map<number, number>();
  const other = new Int32Array(tris * 3).fill(-1);
  for (let t = 0; t < tris; t++) {
    for (let k = 0; k < 3; k++) {
      const a = ids[3 * t + ((k + 1) % 3)], c = ids[3 * t + ((k + 2) % 3)];
      if (a === c) continue;
      const key = a < c ? a * nu + c : c * nu + a;
      const f = first.get(key);
      if (f === undefined) first.set(key, 3 * t + k);
      else if (f >= 0) {
        other[3 * t + k] = (f / 3) | 0;
        other[f] = t;
        first.set(key, -1);
      }
    }
  }
  const out = new Float32Array(n * 4);
  for (let t = 0; t < tris; t++) {
    let mask = 0;
    for (let k = 0; k < 3; k++) {
      const o = other[3 * t + k];
      const feature = o < 0 || nor[3 * t] * nor[3 * o] + nor[3 * t + 1] * nor[3 * o + 1] + nor[3 * t + 2] * nor[3 * o + 2] < CREASE_COS || cat[t] !== cat[o];
      if (feature) mask |= 1 << k;
    }
    for (let k = 0; k < 3; k++) {
      const v = 3 * t + k;
      out[4 * v + k] = 1;
      out[4 * v + 3] = mask;
    }
  }
  g.setAttribute('aEdge', new THREE.Float32BufferAttribute(out, 4));
}

function merge(a: THREE.BufferGeometry, b: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'color', 'paintMask', 'aEdge']) {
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
      else if (k.id === 'limo') g = sanitize(buildLimo());
      else if (k.id === 'partybus') g = sanitize(buildPartyBus());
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
