import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { libMaterial, sharedMaterial } from '../../core/materials';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { addUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { DESERT_SITES, basinStop, type SaltBasin } from '../../terrain/gen/desertSites';
import { hash2 } from '../../terrain/gen/noise';
import { CFG } from './config';
import { GeoKit } from './geo';

/**
 * B05-b · GHOST TOWNS (the S05 ghost-town style of the red desert, built by the desert module itself): on 75 % of the
 * salt basins the dead-straight salt highway runs straight down the main street of an abandoned boom town — two rows
 * of sun-bleached false-front buildings on boardwalks (saloon with a balcony, hotel, bank, assay office, general store,
 * sheriff, barber…), a wooden water tower, the livery barn, a white chapel with its steeple at the end of the street,
 * a wagon and two rusted car wrecks. Everything is wood and everything breaks:
 *  - each building is a D01 destructible (one cuboid collider): ram it, shoot it, blast it → its false front slams flat
 *    onto the street, planks fly along the hit, a dust cloud rolls out and a pile of boards stays;
 *  - the water tower topples toward the street and bursts (splash + dust);
 *  - `ghosttown wreck` runs the whole street down like dominoes, from one end to the chapel (slow-mo on the steeple);
 *  - at night the saloon's windows glow and flicker as if someone were still pouring drinks (nobody is).
 * Draw calls: ONE merged mesh for the whole town (a building that goes collapses its own vertex range) + the saloon
 * glow at night. Root frame: origin on the road's centre line at the town centre, +Z along the road (basin u), +X
 * across ((uz, −ux) in world terms … see `toLocal`). ABSOLUTE site from the basin (pure); the ground is sampled.
 */

const INFO = newInfo();
const _p = new THREE.Vector3();
const _h = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();

const NAMES = ['Bitterwell', 'Rattlebone', 'Saltlick Gulch', 'Lonesome Spur', 'Dustwater', 'Copperjaw', 'Last Nugget', 'Bleachbone', 'Silverhush', 'Coyote Bend', 'Brimstone Flat', 'Widowmaker'];
const WOOD = [0x9a8468, 0x8a7258, 0xb09a7a, 0x7a6450, 0xa88f70, 0x96826a];
const PAINT = [0x9a5a48, 0x6f8a86, 0xc8b48a, 0x8a8f9a, 0xa87a5a, 0x7a6a8a];
const DARK = 0x2a2420;
const TIN = [0x8a5236, 0x6e6a64, 0x7a4a34];
const PLANK = 0xb8a486;

/** Where a basin's ghost town stands (pure): on the road at ±0.45 a, on the far side from the stop; null = none. */
export function ghostTownOf(B: SaltBasin, seed: number): { ax: number; az: number; along: number; name: string } | null {
  if (hash2(seed, B.i, B.j, 5601) > CFG.ghost.chance) return null;
  const st = basinStop(B);
  const sAlong = (st.x - B.cx) * B.ux + (st.z - B.cz) * B.uz;
  const along = (sAlong >= 0 ? -1 : 1) * 0.45 * B.a;
  const name = NAMES[Math.floor(hash2(seed, B.i, B.j, 5602) * NAMES.length) % NAMES.length];
  return { ax: B.cx + B.ux * along, az: B.cz + B.uz * along, along, name };
}

interface Piece {
  name: string;
  kind: 'building' | 'tower' | 'prop';
  /** Root-local centre / half extents of its collider. */
  cx: number;
  cy: number;
  cz: number;
  hx: number;
  hy: number;
  hz: number;
  /** Side of the street (+1 / −1, 0 = on the axis) and its order along the street (wreck sequence). */
  side: number;
  /** Vertex range in the merged geometry. */
  v0: number;
  vn: number;
  /** The false front (for the fall): height, width, x of the facade plane. */
  front: { h: number; w: number; x: number } | null;
  color: number;
  look: 'wood' | 'metal';
  hp: number;
  col: RAPIER_T.Collider | null;
  handle: DestructibleHandle | null;
  dead: boolean;
  pending: boolean;
}

/** Deterministic 0..1 stream from the basin cell. */
function rng(i: number, j: number): () => number {
  let s = (Math.imul(i, 73856093) ^ Math.imul(j, 19349663) ^ 0x5bd1e995) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class GhostTown {
  readonly root = new THREE.Group();
  readonly key: string;
  readonly name: string;
  /** ABSOLUTE town centre (on the road), ground height there, the road direction. */
  readonly ax: number;
  readonly az: number;
  readonly y: number;
  readonly fx: number;
  readonly fz: number;
  readonly ok: boolean;
  private mesh: THREE.Mesh | null = null;
  private lamp: THREE.Mesh | null = null;
  private body: RAPIER_T.RigidBody | null = null;
  readonly pieces: Piece[] = [];
  private flick = 1;
  private flickT = 0;
  /** Wreck sequence: time, next index into `order`. */
  private wreckT = -1;
  private wreckI = 0;
  private order: Piece[] = [];
  damaged = false;
  /** Distance from the focus at the last scan (m). */
  dist = 0;
  wrecked = 0;

  constructor(
    private ctx: GameContext,
    readonly basin: SaltBasin,
    site: { ax: number; az: number; name: string },
    private onMoment: (text: string, abs: { x: number; z: number }, slow: boolean) => void,
  ) {
    this.key = `desert.ghost.${basin.id}`;
    this.name = site.name;
    this.ax = site.ax;
    this.az = site.az;
    this.fx = basin.ux;
    this.fz = basin.uz;
    this.y = sampleTerrain(site.ax, site.az, INFO);
    // only on the flat salt floor (a river, a crater or a biome border can bend it: then no town)
    this.ok = Math.abs(this.y - basin.floorY) < 0.6;
    this.root.name = 'desert.ghosttown';
    this.root.userData.owner = 'desert';
    if (!this.ok) return;
    const o = ctx.origin.offset;
    this.root.position.set(site.ax - o.x, this.y, site.az - o.z);
    this.root.rotation.y = Math.atan2(this.fx, this.fz); // local +Z along the road
    this.root.updateMatrixWorld(true);
    ctx.engine.scene.add(this.root);
    this.job = this.buildJob();
  }

  private job: Generator<void, void, void> | null = null;
  built = false;
  failed = false;

  /** One slice of the build (≈ one building); true when finished (built or failed). */
  step(): boolean {
    if (!this.job) return true;
    try {
      if (this.job.next().done) {
        this.job = null;
        this.built = true;
      }
    } catch (err) {
      reportError('[desert] ghost town', err);
      this.job = null;
      this.failed = true;
    }
    return !this.job;
  }

  /** Finish the build now (commands). */
  flush(): void {
    let n = 0;
    while (this.job && n++ < 500) this.step();
  }

  /** Root-local → LOCAL world. */
  toLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, y, z).applyQuaternion(this.root.quaternion).add(this.root.position);
  }

  /** Root-local direction → LOCAL world direction. */
  private dirLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, y, z).applyQuaternion(this.root.quaternion);
  }

  /** Ground under a root-local point, relative to the root (the floor is flat: ~0). */
  private dy(x: number, z: number): number {
    const p = this.toLocal(x, 0, z, _p);
    const o = this.ctx.origin.offset;
    const g = sampleTerrain(p.x + o.x, p.z + o.z, INFO) - this.y;
    return Math.max(-0.6, Math.min(0.6, g));
  }

  private *buildJob(): Generator<void, void, void> {
    const ctx = this.ctx;
    const B = this.basin;
    const R = rng(B.i, B.j);
    const pick = <T,>(a: readonly T[]) => a[Math.floor(R() * a.length) % a.length];
    const road = DESERT_SITES.basin.roadHalf; // 7 m: the highway is the main street
    const FACE = road + 4.4; // the facades' plane (boardwalk 3.6 m + a verge)
    const kits: { k: GeoKit; p: Omit<Piece, 'v0' | 'vn' | 'col' | 'handle' | 'dead' | 'pending'> }[] = [];
    const lampK = new GeoKit();

    // ── main street: two rows of false fronts ──
    const kinds = ['general', 'hotel', 'bank', 'store', 'assay', 'sheriff', 'barber', 'store', 'undertaker', 'feed', 'store', 'cafe'];
    let ki = 0;
    for (const s of [1, -1]) {
      let z = -128 + R() * 8;
      while (z < 112) {
        const w = 10 + R() * 7;
        const cz = z + w / 2;
        let kind = kinds[ki++ % kinds.length];
        if (s === 1 && Math.abs(cz) < 14) kind = 'saloon';
        const big = kind === 'saloon' || kind === 'hotel';
        const floors = kind === 'hotel' ? 3 : big ? 2 : 1;
        const h = floors * 3.6 + 0.6;
        const d = 12 + R() * 7;
        const Hf = h + (big ? 1.6 : 2 + R() * 1.6);
        const by = this.dy(s * (FACE + d / 2), cz);
        const wall = kind === 'bank' ? 0x8a4a38 : R() < 0.55 ? pick(WOOD) : pick(PAINT);
        const k = new GeoKit();
        const lean = (R() - 0.5) * 0.05; // a few lean a little (old timber)
        const bx = s * (FACE + d / 2);
        // body + tin roof sloping back from the false front
        k.box(bx, by + h / 2, cz, d, h, w, wall, lean);
        k.box(bx + s * 0.4, by + h + 0.35, cz, d + 0.6, 0.18, w + 0.5, pick(TIN), lean, 0, s * 0.07);
        // the false front: a tall facade plank wall with a cap (stepped on some)
        k.box(s * FACE, by + Hf / 2, cz, 0.3, Hf, w + 0.4, wall);
        k.box(s * (FACE - 0.05), by + Hf + 0.14, cz, 0.55, 0.28, w + 0.9, 0x5a4a3a);
        if (R() < 0.5) {
          k.box(s * FACE, by + Hf + 0.85, cz, 0.3, 1.3, w * 0.42, wall);
          k.box(s * (FACE - 0.05), by + Hf + 1.55, cz, 0.55, 0.22, w * 0.46, 0x5a4a3a);
        }
        // sign band above the porch roof
        k.box(s * (FACE - 0.2), by + Math.min(Hf - 1, h + 0.6), cz, 0.12, 0.95, w * 0.72, pick([0xe8dcc0, 0x3a3028, 0x9a3a2a, 0x2a4a5a]));
        // door + windows (some boarded with crossed planks)
        const fx = s * (FACE - 0.17);
        k.box(fx, by + 1.25, cz, 0.06, 2.5, kind === 'saloon' ? 2.2 : 1.3, DARK);
        if (kind === 'saloon') for (const u of [-0.55, 0.55]) k.box(s * (FACE - 0.3), by + 1.3, cz + u, 0.08, 1.1, 1, 0xa88f70, 0.3 * u); // batwings, half open
        for (const u of [-1, 1]) {
          const wz = cz + u * w * 0.3;
          k.box(fx, by + 1.8, wz, 0.06, 1.5, 1.4, DARK);
          if (R() < 0.45) {
            k.box(s * (FACE - 0.24), by + 1.8, wz, 0.07, 0.2, 1.9, PLANK, 0, 0.62);
            k.box(s * (FACE - 0.24), by + 1.8, wz, 0.07, 0.2, 1.9, PLANK, 0, -0.62);
          }
          // upper floors: windows (the saloon's glow at night)
          for (let f = 1; f < floors; f++) {
            k.box(fx, by + 1.8 + f * 3.6, wz, 0.06, 1.4, 1.2, DARK);
            if (kind === 'saloon') lampK.box(s * (FACE - 0.21), by + 1.8 + f * 3.6, wz, 0.04, 1.25, 1.05, 0xffa040);
          }
          if (kind === 'saloon') lampK.box(s * (FACE - 0.21), by + 1.8, wz, 0.04, 1.35, 1.25, 0xff9a38);
        }
        // balcony on the two-storey ones (railing + posts)
        if (floors > 1) {
          k.box(s * (FACE - 1.6), by + 3.7, cz, 3.2, 0.2, w, PLANK);
          k.box(s * (FACE - 3.1), by + 4.25, cz, 0.1, 0.9, w, 0x6a5a48);
        }
        // porch roof (sagging on some) on posts over the boardwalk, the boardwalk itself, a hitching rail
        const sag = R() < 0.3 ? (R() - 0.5) * 0.25 : 0;
        if (floors === 1) k.box(s * (FACE - 1.8), by + 3.15, cz, 3.6, 0.14, w, pick(TIN), 0, sag, -s * 0.12);
        for (const u of [-1, 1]) k.box(s * (FACE - 3.4), by + 1.6, cz + u * (w / 2 - 0.35), 0.18, 3.2, 0.18, 0x6a5a48);
        k.box(s * (FACE - 1.8), by + 0.2, cz, 3.6, 0.4, w, PLANK);
        if (R() < 0.5) {
          k.box(s * (road + 0.6), by + 0.9, cz, 0.12, 0.12, w * 0.6, 0x6a5a48);
          for (const u of [-1, 1]) k.box(s * (road + 0.6), by + 0.45, cz + u * w * 0.28, 0.14, 0.9, 0.14, 0x6a5a48);
        }
        kits.push({
          k,
          p: { name: `${kind}`, kind: 'building', cx: bx - s * 0.6, cy: by + h / 2, cz, hx: d / 2 + 0.75, hy: h / 2, hz: w / 2 + 0.2, side: s, front: { h: Hf, w: w + 0.4, x: s * FACE }, color: wall, look: 'wood', hp: big ? CFG.ghost.hp * 1.6 : CFG.ghost.hp },
        });
        z += w + 1.5 + R() * 7;
        yield;
      }
    }

    // ── the water tower (behind the left row, towering over it: it topples onto the roofs and into the street) ──
    {
      const k = new GeoKit();
      const x = -(FACE + 26);
      const z = -46;
      const by = this.dy(x, z);
      for (const [lx, lz] of [
        [-2.6, -2.6],
        [2.6, -2.6],
        [-2.6, 2.6],
        [2.6, 2.6],
      ]) k.beam(x + lx * 1.25, by, z + lz * 1.25, x + lx, by + 13, z + lz, 0.35, 0x6a5440);
      k.beam(x - 3.2, by + 5, z - 3.2, x + 3.2, by + 9, z + 3.2, 0.18, 0x6a5440);
      k.beam(x + 3.2, by + 5, z - 3.2, x - 3.2, by + 9, z + 3.2, 0.18, 0x6a5440);
      k.cyl(x, by + 13, z, 4.4, 4.4, 6.5, 0x8a7258, 12);
      for (const yy of [14.2, 16.6, 18.8]) k.cyl(x, by + yy, z, 4.5, 4.5, 0.18, 0x3a3430, 12);
      k.cyl(x, by + 19.5, z, 0, 4.9, 2.6, 0x7a4a34, 12);
      yield;
      kits.push({ k, p: { name: 'water tower', kind: 'tower', cx: x, cy: by + 9.5, cz: z, hx: 4.4, hy: 9.5, hz: 4.4, side: -1, front: null, color: 0x8a7258, look: 'wood', hp: CFG.ghost.hp * 0.8 } });
    }

    // ── the livery barn (right side, the near end) ──
    {
      const k = new GeoKit();
      const x = FACE + 14;
      const z = -160;
      const by = this.dy(x, z);
      k.box(x, by + 4, z, 22, 8, 16, 0x8a3a2a);
      k.box(x, by + 9.4, z - 4.4, 22.6, 0.3, 9.6, 0x5a4a3a, 0, 0.75);
      k.box(x, by + 9.4, z + 4.4, 22.6, 0.3, 9.6, 0x5a4a3a, 0, -0.75);
      k.box(x - 11.05, by + 3, z, 0.1, 6, 6, DARK);
      k.box(x - 11.1, by + 3, z, 0.08, 0.25, 7.6, 0xe8dcc0, 0, 0.66);
      k.box(x - 11.1, by + 3, z, 0.08, 0.25, 7.6, 0xe8dcc0, 0, -0.66);
      kits.push({ k, p: { name: 'livery barn', kind: 'building', cx: x, cy: by + 5, cz: z, hx: 11, hy: 5, hz: 8, side: 1, front: null, color: 0x8a3a2a, look: 'wood', hp: CFG.ghost.hp * 1.8 } });
    }

    // ── the chapel at the far end (left side), white boards and a steeple ──
    {
      const k = new GeoKit();
      const x = -(FACE + 9);
      const z = 150;
      const by = this.dy(x, z);
      k.box(x, by + 3.5, z, 16, 7, 10, 0xe8e0d0);
      k.box(x, by + 8.2, z - 2.6, 16.4, 0.25, 6, 0x5a5048, 0, 0.9);
      k.box(x, by + 8.2, z + 2.6, 16.4, 0.25, 6, 0x5a5048, 0, -0.9);
      k.box(x + 8.4, by + 7, z, 3.6, 14, 3.6, 0xe8e0d0);
      k.box(x + 10.22, by + 1.4, z, 0.06, 2.8, 1.6, DARK);
      k.box(x + 10.22, by + 11.5, z, 0.06, 1.6, 1.1, DARK);
      k.cyl(x + 8.4, by + 14, z, 0, 2.8, 7, 0x5a5048, 4);
      k.box(x + 8.4, by + 22.2, z, 0.18, 2.4, 0.18, 0x3a3430);
      k.box(x + 8.4, by + 22.6, z, 0.18, 0.18, 1.3, 0x3a3430);
      kits.push({ k, p: { name: 'chapel', kind: 'building', cx: x + 2, cy: by + 7, cz: z, hx: 10, hy: 7, hz: 5.5, side: -1, front: null, color: 0xe8e0d0, look: 'wood', hp: CFG.ghost.hp * 2 } });
    }

    // ── junk on the street: a wagon, two rusted car wrecks ──
    {
      const k = new GeoKit();
      const x = road + 2.2;
      const z = 30;
      const by = this.dy(x, z);
      k.box(x, by + 1.1, z, 1.9, 0.6, 4.2, 0x7a6450, 0, 0, 0.08);
      for (const [u, v] of [
        [-1, -1.4],
        [1, -1.4],
        [-1, 1.4],
        [1, 1.4],
      ]) k.tube(x + u * 1.05, by + 0.75, z + v, 0.72, 0.12, 0x5a4a3a, 0, 10);
      k.box(x, by + 1.45, z + 2.6, 0.1, 0.1, 2.2, 0x5a4a3a, 0, 0.2);
      kits.push({ k, p: { name: 'wagon', kind: 'prop', cx: x, cy: by + 1, cz: z, hx: 1.2, hy: 1, hz: 2.3, side: 1, front: null, color: 0x7a6450, look: 'wood', hp: 60 } });
    }
    for (const [x, z, yaw] of [
      [-(road + 2.6), -88, 0.5],
      [road + 3.4, 84, 2.3],
    ]) {
      const k = new GeoKit();
      const by = this.dy(x, z);
      k.box(x, by + 0.55, z, 1.8, 0.7, 4.4, 0x7a4a30, yaw, 0, 0.12);
      k.box(x, by + 1.2, z - 0.2, 1.5, 0.6, 2, 0x6a3a26, yaw, 0, 0.12);
      k.box(x, by + 0.2, z, 1.9, 0.4, 4.5, 0x3a3028, yaw);
      kits.push({ k, p: { name: 'car wreck', kind: 'prop', cx: x, cy: by + 0.7, cz: z, hx: 1.2, hy: 0.8, hz: 2.4, side: Math.sign(x), front: null, color: 0x7a4a30, look: 'metal', hp: 90 } });
    }

    yield;
    // ── merge: one mesh, vertex ranges per piece ──
    const geos: THREE.BufferGeometry[] = [];
    let v = 0;
    for (const { k, p } of kits) {
      const g = k.build();
      const n = g.getAttribute('position').count;
      geos.push(g);
      this.pieces.push({ ...p, v0: v, vn: n, col: null, handle: null, dead: false, pending: false });
      v += n;
    }
    const pos = new Float32Array(v * 3);
    const nor = new Float32Array(v * 3);
    const col = new Float32Array(v * 3);
    let o = 0;
    for (const g of geos) {
      const P = g.getAttribute('position').array as Float32Array;
      pos.set(P, o);
      nor.set(g.getAttribute('normal').array as Float32Array, o);
      col.set(g.getAttribute('color').array as Float32Array, o);
      o += P.length;
      g.dispose();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, libMaterial('vc.flat', ctx));
    mesh.name = 'desert.ghosttown';
    mesh.castShadow = ctx.quality.level !== 'low';
    mesh.receiveShadow = true;
    this.root.add(mesh);
    this.mesh = mesh;
    if (!lampK.empty) {
      const lamp = new THREE.Mesh(lampK.build(), ghostLampMaterial());
      lamp.name = 'desert.ghosttown.glow';
      lamp.visible = false;
      this.root.add(lamp);
      this.lamp = lamp;
    }

    yield;
    // ── physics + D01 ──
    const r = this.root.position;
    const rq = this.root.quaternion;
    this.body = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(r.x, r.y, r.z).setRotation({ x: rq.x, y: rq.y, z: rq.z, w: rq.w }));
    const yaw = Math.atan2(this.fx, this.fz);
    for (const p of this.pieces) {
      const c = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(p.hx, p.hy, p.hz).setTranslation(p.cx, p.cy, p.cz).setCollisionGroups(groups(G.WORLD, G.PLAYER | G.NPC | G.DEBRIS | G.PROP | G.PARKED | G.PLANE)),
        this.body,
      );
      ctx.physics.tag(c, { kind: p.kind === 'prop' ? 'prop' : 'building', material: p.look });
      p.col = c;
      const D = ctx.damage;
      if (D) {
        p.handle = D.register({
          kind: p.kind === 'prop' ? 'prop' : 'building',
          material: p.look,
          center: this.toLocal(p.cx, p.cy, p.cz, _p),
          half: _h.set(p.hx, p.hy, p.hz),
          yaw,
          hp: p.hp,
          height: p.hy * 2,
          colliders: [c.handle],
          onHit: () => {},
          onDestroyed: (_hd, hit) => {
            p.pending = true;
            if (hit) this.lastDir.copy(hit.dir);
            else this.lastDir.set(0, 0, 0);
          },
        });
      }
    }
    // the wreck order: down the street from the barn end to the chapel
    this.order = this.pieces.slice().sort((a, b) => a.cz - b.cz);
  }

  private readonly lastDir = new THREE.Vector3();

  /** Bring the whole street down like dominoes (one piece every `step` s), slow-mo on the chapel. */
  wreck(): string {
    this.flush();
    if (!this.mesh) return 'error: this ghost town could not be built here';
    if (this.wreckT >= 0) return `🏚️ ${this.name} is already coming down`;
    this.wreckT = 0;
    this.wreckI = 0;
    return `🏚️ ${this.name} comes down: the barn first, then the false fronts one after another down main street, the water tower, the chapel last (slow-mo)`;
  }

  update(dt: number): void {
    // deferred D01 deaths (never inside its callback)
    for (const p of this.pieces) {
      if (p.pending && !p.dead) {
        p.pending = false;
        this.blow(p, this.lastDir);
      }
    }
    if (this.wreckT >= 0) {
      this.wreckT += dt;
      const step = CFG.ghost.wreckStep;
      while (this.wreckI < this.order.length && this.wreckT >= this.wreckI * step) {
        const p = this.order[this.wreckI++];
        if (p.dead) continue;
        if (this.wreckI === this.order.length || p.name === 'chapel') {
          const c = this.toLocal(p.cx, p.cy, p.cz, _w);
          const o = this.ctx.origin.offset;
          this.onMoment(`⛪ The ${this.name} chapel goes last`, { x: c.x + o.x, z: c.z + o.z }, true);
        }
        if (p.handle && !p.handle.dead) p.handle.kill();
        else this.blow(p, _v.set(0, 0, 0));
      }
      if (this.wreckI >= this.order.length) this.wreckT = -1;
    }
    // the saloon's ghost light: on at night, a lamp flame flicker, gone with the saloon
    const lamp = this.lamp;
    if (lamp) {
      const night = GLOBAL_UNIFORMS.uNight.value;
      lamp.visible = night > 0.25;
      if (lamp.visible) {
        this.flickT -= dt;
        if (this.flickT <= 0) {
          this.flick = Math.random() < 0.08 ? 0.25 + Math.random() * 0.3 : 0.8 + Math.random() * 0.2;
          this.flickT = 0.05 + Math.random() * 0.25;
        }
        (lamp.material as THREE.MeshStandardMaterial).emissiveIntensity = 1.4 * night * this.flick;
      }
    }
  }

  private blow(p: Piece, dir: THREE.Vector3): void {
    const ctx = this.ctx;
    p.dead = true;
    this.damaged = true;
    this.wrecked++;
    // collapse its vertices to a point under the ground (one draw stays one draw)
    const mesh = this.mesh;
    if (mesh) {
      const P = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
      const A = P.array as Float32Array;
      for (let i = p.v0; i < p.v0 + p.vn; i++) {
        A[i * 3] = p.cx;
        A[i * 3 + 1] = -3;
        A[i * 3 + 2] = p.cz;
      }
      addUpdateRange(P, p.v0 * 3, p.vn * 3);
    }
    if (p.name === 'saloon' && this.lamp) {
      this.lamp.removeFromParent();
      this.lamp.geometry.dispose();
      this.lamp = null;
    }
    if (p.col && ctx.physics.world.getCollider(p.col.handle)) ctx.physics.world.removeCollider(p.col, false);
    p.col = null;
    try {
      const D = ctx.damage;
      const c = this.toLocal(p.cx, p.cy, p.cz, _p);
      const yaw = Math.atan2(this.fx, this.fz);
      // the push: along the hit (a rammed building spills its planks the way the car went), else outward + up
      const hasDir = dir.lengthSq() > 0.01;
      if (D) {
        if (p.front) {
          // the false front slams flat onto the street (it tips toward the road)
          const f = p.front;
          this.toLocal(f.x - Math.sign(f.x) * 0.4, f.h * 0.5, p.cz, _h);
          _q.setFromEuler(_e.set(0, yaw, 0));
          this.dirLocal(-Math.sign(f.x) * 3.5, 1.5, 0, _v);
          if (hasDir) _v.addScaledVector(dir, 4);
          this.dirLocal(0, 0, Math.sign(f.x) * 1.4, _w); // about +Z for the right row: +Y tips toward −X (the road)
          D.debris.spawn({ position: _h.clone(), quaternion: _q, half: new THREE.Vector3(0.15, f.h * 0.5, f.w * 0.5), shape: 'slab', look: 'wood', color: p.color, velocity: _v, angular: _w, life: 40, collide: 'full', settle: 'rubble' });
        }
        if (p.kind === 'tower') {
          // the tank topples toward the street and bursts
          this.toLocal(p.cx, p.cy + 7, p.cz, _h);
          _q.setFromEuler(_e.set(0, yaw, 0));
          this.dirLocal(2.5, 0, 0, _v);
          if (hasDir) _v.addScaledVector(dir, 3);
          this.dirLocal(0, 0, -0.9, _w);
          D.debris.spawn({ position: _h.clone(), quaternion: _q, half: new THREE.Vector3(4.2, 3.3, 4.2), shape: 'cylinder', look: 'wood', color: 0x8a7258, velocity: _v, angular: _w, life: 30, collide: 'full', settle: 'rubble' });
          ctx.fx.splash?.({ position: this.toLocal(p.cx + 5, 2, p.cz, new THREE.Vector3()), velocity: new THREE.Vector3(0, 6, 0), size: 6 });
        }
        _v.set(0, 5, 0);
        if (hasDir) _v.addScaledVector(dir, 9);
        const big = p.kind !== 'prop';
        D.debris.burst(c, { count: big ? 20 : 8, size: big ? 1.1 : 0.6, look: p.look, color: p.look === 'wood' ? PLANK : p.color, velocity: _v, speed: big ? 11 : 6 });
        if (big) D.rubble.addPile({ center: this.toLocal(p.cx, 0, p.cz, _h), halfX: p.hx * 0.85, halfZ: p.hz * 0.85, height: Math.min(2.2, p.hy * 0.4), yaw, look: 'wood', color: p.color, smoke: p.kind === 'tower' ? 0 : 0.5 });
      }
      ctx.fx.dust(c, p.kind === 'prop' ? 1.2 : p.hy > 5 ? 3.2 : 2.4, 0xd8c4a0);
    } catch (err) {
      reportError('[desert] ghost town blow', err);
    }
  }

  /** The aim point of a piece (LOCAL), the saloon by default. */
  aimAt(name = 'saloon', out = new THREE.Vector3()): THREE.Vector3 | null {
    const p = this.pieces.find((q) => q.name === name && !q.dead) ?? this.pieces.find((q) => !q.dead);
    return p ? this.toLocal(p.cx, p.cy, p.cz, out) : null;
  }

  status(): string {
    const left = this.pieces.filter((p) => !p.dead && p.kind !== 'prop').length;
    const all = this.pieces.filter((p) => p.kind !== 'prop').length;
    return `${left}/${all} buildings standing`;
  }

  dispose(): void {
    const ctx = this.ctx;
    if (this.job) {
      this.job.return();
      this.job = null;
    }
    for (const p of this.pieces) {
      p.handle?.unregister();
      p.handle = null;
    }
    this.pieces.length = 0;
    this.order.length = 0;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    if (this.lamp) {
      this.lamp.removeFromParent();
      this.lamp.geometry.dispose();
      this.lamp = null;
    }
    if (this.body && ctx.physics.world.getRigidBody(this.body.handle)) ctx.physics.world.removeRigidBody(this.body);
    this.body = null;
    this.root.removeFromParent();
  }
}

/** The ghost light: emissive × vertex colour (same program as the stop's neon: no compile), its own intensity. */
export function ghostLampMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('desert.ghostLamp', () => {
    const nm = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.4, metalness: 0, emissive: 0xffffff, emissiveIntensity: 1.6 });
    nm.name = 'desert.ghostLamp';
    nm.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance *= vColor.rgb;');
    };
    nm.customProgramCacheKey = () => 'desert-neon-v1';
    return nm;
  });
}
