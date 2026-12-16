import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { Batch, Kit } from '../biome-violet/structures/kit';

/**
 * B04 · build plan of one resort: every geometry (Kit output, vertices relative to the resort's anchor = LOCAL at build
 * time) and every instance, collected while the build job runs, then turned into ONE BatchedMesh (`finish`). Instance
 * ids in the batch = plan order (BatchedMesh ids are sequential while nothing is deleted).
 */
export class Plan {
  readonly geos: THREE.BufferGeometry[] = [];
  readonly inst: number[] = []; // geometry index per instance
  /** Instances whose rest matrix is not the identity (moving parts: gondolas). */
  readonly mats = new Map<number, THREE.Matrix4>();
  tris = 0;
  readonly kit = new Kit(4021);

  /** Close the kit's current geometry (if it has triangles) → geometry index (−1 = empty). */
  take(): number {
    if (this.kit.tris === 0) {
      this.kit.reset();
      return -1;
    }
    this.tris += this.kit.tris;
    const g = this.kit.geometry();
    this.kit.reset();
    this.geos.push(g);
    return this.geos.length - 1;
  }

  /** One instance of geometry `g` (rest = identity relative to the anchor, or `m`) → its id. */
  add(g: number, m?: THREE.Matrix4): number {
    if (g < 0) return -1;
    this.inst.push(g);
    const id = this.inst.length - 1;
    if (m) this.mats.set(id, m.clone());
    return id;
  }

  /** The kit's geometry as one new instance → its id (−1 when empty). */
  piece(): number {
    return this.add(this.take());
  }

  /** Build the batch (disposes the plan's geometries: the batch copies them). */
  finish(ctx: GameContext, name: string, anchor: THREE.Vector3): Batch {
    const b = new Batch(ctx, name, this.geos, this.inst.length + 4, anchor);
    b.mesh.userData.owner = 'alpine';
    const m = new THREE.Matrix4();
    for (let i = 0; i < this.inst.length; i++) {
      const r = this.mats.get(i);
      if (r) m.copy(r);
      else m.makeTranslation(anchor.x, anchor.y, anchor.z);
      b.add(this.inst[i], m);
    }
    this.geos.length = 0;
    return b;
  }
}

/** Colour helpers (sRGB hex). */
export const COL = {
  stone: 0x9a948a,
  stoneDark: 0x7e786f,
  wood: [0x8b5a3c, 0x7a4c30, 0x9a6844, 0x6f4a34],
  woodDark: 0x5c3a26,
  roof: [0x6b3a2e, 0x5a3a30, 0x7a4636, 0x4f4a48],
  shutter: [0x3f6a46, 0xa8402e, 0x3a5a8a, 0x2e5040],
  window: 0xffd59a,
  stucco: 0xefe6d6,
  flower: 0xd8452e,
  snow: 0xf4f7fb,
  steel: 0x8a8f98,
  steelDark: 0x5c6068,
  concrete: 0xc8c4bc,
  red: 0xd8402c,
  track: 0xe6edf4,
  groove: 0x93a6bc,
  lamp: 0xffe6b0,
} as const;

/**
 * A gable roof in the kit's current frame: ridge along local Z over [−hd, hd], walls ±hw at height y0, `pitch` deg,
 * `over` m overhang on every side, slab `t` thick. Gable triangles fill the wall top → ridge at z = ±(hd − 0.05).
 * `snow`: a white layer on the slabs.
 */
export function gable(k: Kit, hw: number, hd: number, y0: number, pitch: number, over: number, t: number, roof: number, under: number, wall: number, snow: boolean): void {
  const tn = Math.tan((pitch * Math.PI) / 180);
  const yr = y0 + tn * hw;
  const ox = hw + over;
  const oz = hd + over;
  const ye = yr - tn * ox;
  const gz = hd - 0.05;
  k.tri(-hw, y0, gz, hw, y0, gz, 0, yr, gz, wall);
  k.tri(hw, y0, -gz, -hw, y0, -gz, 0, yr, -gz, wall);
  for (let sx = -1; sx <= 1; sx += 2) {
    slab(k, sx, ox, oz, yr, ye, t, roof, under);
    if (snow) slab(k, sx, ox - 0.15, oz - 0.1, yr + t + 0.02, ye + t + 0.02, 0.22, COL.snow, COL.snow);
  }
}

function slab(k: Kit, sx: number, ox: number, oz: number, yr: number, ye: number, t: number, top: number, under: number): void {
  const x = sx * ox;
  if (sx > 0) {
    k.quad(0, yr + t, -oz, 0, yr + t, oz, x, ye + t, oz, x, ye + t, -oz, top);
    k.quad(0, yr, oz, 0, yr, -oz, x, ye, -oz, x, ye, oz, under);
    k.quad(x, ye + t, -oz, x, ye + t, oz, x, ye, oz, x, ye, -oz, top);
    k.quad(0, yr + t, oz, 0, yr, oz, x, ye, oz, x, ye + t, oz, top);
    k.quad(0, yr, -oz, 0, yr + t, -oz, x, ye + t, -oz, x, ye, -oz, top);
  } else {
    k.quad(0, yr + t, oz, 0, yr + t, -oz, x, ye + t, -oz, x, ye + t, oz, top);
    k.quad(0, yr, -oz, 0, yr, oz, x, ye, oz, x, ye, -oz, under);
    k.quad(x, ye + t, oz, x, ye + t, -oz, x, ye, -oz, x, ye, oz, top);
    k.quad(0, yr, oz, 0, yr + t, oz, x, ye + t, oz, x, ye, oz, top);
    k.quad(0, yr + t, -oz, 0, yr, -oz, x, ye, -oz, x, ye + t, -oz, top);
  }
}

/** Ridge height of `gable` (for colliders / D03 boxes). */
export const ridgeOf = (hw: number, y0: number, pitch: number): number => y0 + Math.tan((pitch * Math.PI) / 180) * hw;
