import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { VC } from './config';
import { glowMaterial, starsMaterial, strataMaterial } from './Looks';
import { sdfAll, type Prim, type VoidShape } from './Shapes';

/**
 * T2-N16 · one void's shaft: the rim (every capsule's outline sampled every `wallStep` m, kept where it is on the
 * OUTSIDE of the union of every void, bisected where it dives inside) extruded down to `depth` m under the lowest rim
 * point as inward walls (strata material), plus a floor quad with the bottomless starfield. ONE group per void (2
 * draws), built relative to the void's anchor; the group sits at anchor − origin every frame (noOriginShift).
 */

// shared scratch (rebuilds run one at a time)
let L = new Float64Array(4 * 512); // loop points: x, z, nx, nz
let S = new Float64Array(9 * 1024); // segments: x0, z0, y0, x1, z1, y1, nx, nz, u0
const _sph = new THREE.Vector3();

let floorGeo: THREE.PlaneGeometry | null = null;
let discGeo: THREE.CircleGeometry | null = null;
let ringGeo: THREE.RingGeometry | null = null;

function sharedFloor(): THREE.PlaneGeometry {
  if (!floorGeo) floorGeo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
  return floorGeo;
}
export function sharedDisc(): THREE.CircleGeometry {
  if (!discGeo) discGeo = new THREE.CircleGeometry(1, 48).rotateX(Math.PI / 2);
  return discGeo;
}
export function sharedRing(): THREE.RingGeometry {
  if (!ringGeo) ringGeo = new THREE.RingGeometry(0.88, 1.42, 72).rotateX(Math.PI / 2);
  return ringGeo;
}

export class Shaft {
  readonly group = new THREE.Group();
  private walls: THREE.Mesh;
  private readonly floor: THREE.Mesh;
  private cap = 0;
  private geo: THREE.BufferGeometry;
  private pos = new Float32Array(0);
  private nor = new Float32Array(0);
  private wall = new Float32Array(0);
  /** Segments in the last build. */
  segs = 0;

  constructor(private readonly ctx: GameContext, readonly shape: VoidShape) {
    this.geo = new THREE.BufferGeometry();
    this.walls = new THREE.Mesh(this.geo, strataMaterial());
    this.walls.name = 'void.walls';
    this.walls.castShadow = this.walls.receiveShadow = false;
    this.floor = new THREE.Mesh(sharedFloor(), starsMaterial());
    this.floor.name = 'void.floor';
    this.floor.visible = false;
    this.group.add(this.walls, this.floor);
    this.group.name = `void.${shape.id}`;
    this.group.userData.owner = 'void';
    this.group.userData.noOriginShift = true;
    ctx.engine.scene.add(this.group);
  }

  /** Anchor − origin (every frame). */
  place(ox: number, oz: number): void {
    this.group.position.set(this.shape.x0 - ox, 0, this.shape.z0 - oz);
  }

  /** Rebuild the walls for the live radii. */
  build(all: readonly VoidShape[]): void {
    const v = this.shape;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const ox = o.x, oz = o.z;
    const ground = (x: number, z: number): number => {
      try {
        const g = ctx.world.groundHeightAt(x - ox, z - oz);
        return Number.isFinite(g) ? g : 0;
      } catch {
        return 0;
      }
    };
    const step = Math.max(0.75, VC.wallStep);
    let n = 0;
    let rimMin = Infinity, rimMax = -Infinity;
    let uBase = 0;
    for (const p of v.prims) {
      if (p.cur < 0.3) continue;
      const m = loop(p, step);
      let prevKeep = sdfAll(all, L[0], L[1]) > -0.05;
      let px = L[0], pz = L[1];
      let u = uBase;
      for (let i = 1; i <= m; i++) {
        const x = L[i * 4], z = L[i * 4 + 1];
        const keep = sdfAll(all, x, z) > -0.05;
        const seg = Math.sqrt((x - px) * (x - px) + (z - pz) * (z - pz));
        if (prevKeep || keep) {
          let x0 = px, z0 = pz, x1 = x, z1 = z;
          if (prevKeep !== keep) {
            // bisect the crossing into the union
            let lo = 0, hi = 1;
            for (let k = 0; k < 6; k++) {
              const t = (lo + hi) * 0.5;
              const k2 = sdfAll(all, px + (x - px) * t, pz + (z - pz) * t) > -0.05;
              if (k2 === prevKeep) lo = t;
              else hi = t;
            }
            const t = prevKeep ? lo : hi;
            if (prevKeep) (x1 = px + (x - px) * t), (z1 = pz + (z - pz) * t);
            else (x0 = px + (x - px) * t), (z0 = pz + (z - pz) * t);
          }
          if (n + 1 > S.length / 9) {
            const g = new Float64Array(S.length * 2);
            g.set(S);
            S = g;
          }
          const nx = L[(i - 1) * 4 + 2], nz = L[(i - 1) * 4 + 3];
          // the wall sits 0.15 m inside the rim, under the ground's crumbling edge
          const ax = x0 + nx * 0.15, az = z0 + nz * 0.15, bx = x1 + nx * 0.15, bz = z1 + nz * 0.15;
          const y0 = ground(x0, z0), y1 = ground(x1, z1);
          const q = n * 9;
          S[q] = ax;
          S[q + 1] = az;
          S[q + 2] = y0;
          S[q + 3] = bx;
          S[q + 4] = bz;
          S[q + 5] = y1;
          S[q + 6] = nx;
          S[q + 7] = nz;
          S[q + 8] = u;
          if (y0 < rimMin) rimMin = y0;
          if (y1 < rimMin) rimMin = y1;
          if (y0 > rimMax) rimMax = y0;
          if (y1 > rimMax) rimMax = y1;
          n++;
        }
        u += seg;
        px = x;
        pz = z;
        prevKeep = keep;
      }
      uBase = u + 17;
    }
    this.segs = n;
    if (!n) {
      this.walls.visible = false;
      this.floor.visible = false;
      return;
    }
    v.rimMin = rimMin;
    v.rimMax = rimMax;
    const floorY = rimMin - VC.depth;
    if (n > this.cap) this.grow(Math.max(n, this.cap * 2, 64));
    const P = this.pos, N = this.nor, W = this.wall;
    const x0 = v.x0, z0 = v.z0;
    for (let i = 0; i < n; i++) {
      const q = i * 9;
      const ax = S[q] - x0, az = S[q + 1] - z0, ay = S[q + 2] + 0.03;
      const bx = S[q + 3] - x0, bz = S[q + 4] - z0, by = S[q + 5] + 0.03;
      const nx = S[q + 6], nz = S[q + 7], u0 = S[q + 8];
      const u1 = u0 + Math.sqrt((bx - ax) * (bx - ax) + (bz - az) * (bz - az));
      const o = i * 12, w = i * 8;
      // top a, top b, bottom b, bottom a
      P[o] = ax; P[o + 1] = ay; P[o + 2] = az;
      P[o + 3] = bx; P[o + 4] = by; P[o + 5] = bz;
      P[o + 6] = bx; P[o + 7] = floorY; P[o + 8] = bz;
      P[o + 9] = ax; P[o + 10] = floorY; P[o + 11] = az;
      for (let k = 0; k < 4; k++) {
        N[o + k * 3] = nx;
        N[o + k * 3 + 1] = 0;
        N[o + k * 3 + 2] = nz;
      }
      W[w] = u0; W[w + 1] = 0;
      W[w + 2] = u1; W[w + 3] = 0;
      W[w + 4] = u1; W[w + 5] = by - floorY;
      W[w + 6] = u0; W[w + 7] = ay - floorY;
    }
    const g = this.geo;
    for (const name of ['position', 'normal', 'aWall']) {
      (g.getAttribute(name) as THREE.BufferAttribute).needsUpdate = true;
    }
    g.setDrawRange(0, n * 6);
    const hw = (v.maxX - v.minX) * 0.5 + 4, hd = (v.maxZ - v.minZ) * 0.5 + 4;
    _sph.set(v.cx - x0, (rimMax + floorY) * 0.5, v.cz - z0);
    if (!g.boundingSphere) g.boundingSphere = new THREE.Sphere();
    g.boundingSphere.set(_sph, Math.sqrt(hw * hw + hd * hd + (rimMax - floorY) * (rimMax - floorY) * 0.25));
    this.walls.visible = true;
    this.floor.visible = true;
    this.floor.position.set(v.cx - x0, floorY, v.cz - z0);
    this.floor.scale.set(hw * 2 + 60, 1, hd * 2 + 60);
  }

  private grow(cap: number): void {
    this.cap = cap;
    this.pos = new Float32Array(cap * 12);
    this.nor = new Float32Array(cap * 12);
    this.wall = new Float32Array(cap * 8);
    const idx = new Uint32Array(cap * 6);
    for (let i = 0; i < cap; i++) {
      const b = i * 4, o = i * 6;
      idx[o] = b;
      idx[o + 1] = b + 1;
      idx[o + 2] = b + 2;
      idx[o + 3] = b;
      idx[o + 4] = b + 2;
      idx[o + 5] = b + 3;
    }
    const old = this.geo;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('normal', new THREE.BufferAttribute(this.nor, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aWall', new THREE.BufferAttribute(this.wall, 2).setUsage(THREE.DynamicDrawUsage));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    this.geo = g;
    this.walls.geometry = g;
    old.dispose();
  }

  dispose(): void {
    this.group.removeFromParent();
    this.geo.dispose();
  }
}

/**
 * The closed outline of one capsule (ABSOLUTE) into L: points + INWARD normals, every ~step m. Returns the index of
 * the last point (= the first again).
 */
function loop(p: Prim, step: number): number {
  const r = p.cur;
  const dx = p.bx - p.ax, dz = p.bz - p.az;
  const len = Math.sqrt(dx * dx + dz * dz);
  let n = 0;
  const put = (x: number, z: number, nx: number, nz: number) => {
    if ((n + 1) * 4 > L.length) {
      const g = new Float64Array(L.length * 2);
      g.set(L);
      L = g;
    }
    const o = n * 4;
    L[o] = x;
    L[o + 1] = z;
    L[o + 2] = nx;
    L[o + 3] = nz;
    n++;
  };
  const arcN = Math.max(6, Math.ceil((Math.PI * r) / step));
  if (len < 0.01) {
    const m = arcN * 2;
    for (let i = 0; i <= m; i++) {
      const a = (i / m) * Math.PI * 2;
      const c = Math.cos(a), s = Math.sin(a);
      put(p.ax + c * r, p.az + s * r, -c, -s);
    }
    return n - 1;
  }
  const ux = dx / len, uz = dz / len;
  const lx = -uz, lz = ux; // left normal
  const sideN = Math.max(1, Math.ceil(len / step));
  // side 1: a + l·r → b + l·r
  for (let i = 0; i < sideN; i++) {
    const t = i / sideN;
    put(p.ax + dx * t + lx * r, p.az + dz * t + lz * r, -lx, -lz);
  }
  // arc around b: from +l through +u to −l
  for (let i = 0; i < arcN; i++) {
    const a = (i / arcN) * Math.PI;
    const c = Math.cos(a), s = Math.sin(a);
    const ox = lx * c + ux * s, oz = lz * c + uz * s;
    put(p.bx + ox * r, p.bz + oz * r, -ox, -oz);
  }
  // side 2: b − l·r → a − l·r
  for (let i = 0; i < sideN; i++) {
    const t = i / sideN;
    put(p.bx - dx * t - lx * r, p.bz - dz * t - lz * r, lx, lz);
  }
  // arc around a: from −l through −u to +l
  for (let i = 0; i < arcN; i++) {
    const a = (i / arcN) * Math.PI;
    const c = Math.cos(a), s = Math.sin(a);
    const ox = -lx * c - ux * s, oz = -lz * c - uz * s;
    put(p.ax + ox * r, p.az + oz * r, -ox, -oz);
  }
  put(L[0], L[1], L[2], L[3]);
  return n - 1;
}

/** The sky mouth: a starfield disc facing down with a violet lip (2 draws), ABSOLUTE pose set every frame. */
export class Mouth {
  readonly group = new THREE.Group();
  constructor(ctx: GameContext) {
    const disc = new THREE.Mesh(sharedDisc(), starsMaterial());
    const ring = new THREE.Mesh(sharedRing(), glowMaterial());
    ring.renderOrder = 2;
    this.group.add(disc, ring);
    this.group.name = 'void.mouth';
    this.group.userData.owner = 'void';
    this.group.userData.noOriginShift = true;
    this.group.visible = false;
    ctx.engine.scene.add(this.group);
  }
  dispose(): void {
    this.group.removeFromParent();
  }
}
