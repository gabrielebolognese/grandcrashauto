import * as THREE from 'three';
import { CONFIG } from '../../config';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { newSeaInfo, seaSigned } from '../../terrain/gen/geo';
import { SEA_ICE } from '../../world/env/seaIce';

/**
 * B08 · ICE ROADS across the frozen sea: orange flags on poles every 50 m on both sides and low snowbanks along the
 * edges (R02 road data: `iceRoad { flags, every, snowbanks }`). Each research station with a runway has one running
 * along the coast offshore (trimmed to the sea), the ice quake shot lays one through its blast. 2 instanced draws
 * (vc.flat), ABSOLUTE lines, matrices written LOCAL at each rebuild (core shifts the meshes between rebuilds).
 */

export interface IceRoadLine {
  key: string;
  ax0: number;
  az0: number;
  ax1: number;
  az1: number;
}

const SEA = newSeaInfo();
const HALF = 9;

function flagGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const pole = new THREE.CylinderGeometry(0.035, 0.045, 2.2, 5).toNonIndexed();
  pole.translate(0, 1.1, 0);
  const flag = new THREE.BoxGeometry(0.55, 0.36, 0.02).toNonIndexed();
  flag.translate(0.29, 1.98, 0);
  parts.push(pole, flag);
  const cols = [new THREE.Color(0x2a2a2e), new THREE.Color(0xff6a1a)];
  let n = 0;
  for (const p of parts) n += p.getAttribute('position').count;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  let o = 0;
  parts.forEach((p, k) => {
    const pa = p.getAttribute('position');
    const na = p.getAttribute('normal');
    for (let i = 0; i < pa.count; i++, o++) {
      pos[o * 3] = pa.getX(i);
      pos[o * 3 + 1] = pa.getY(i);
      pos[o * 3 + 2] = pa.getZ(i);
      nor[o * 3] = na.getX(i);
      nor[o * 3 + 1] = na.getY(i);
      nor[o * 3 + 2] = na.getZ(i);
      col[o * 3] = cols[k].r;
      col[o * 3 + 1] = cols[k].g;
      col[o * 3 + 2] = cols[k].b;
    }
    p.dispose();
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

function bankGeometry(): THREE.BufferGeometry {
  // a soft snow ridge: a squashed icosahedron, white with a blue-grey underside
  const g = new THREE.IcosahedronGeometry(1, 0); // already non-indexed (PolyhedronGeometry)
  const pa = g.getAttribute('position');
  const col = new Float32Array(pa.count * 3);
  const top = new THREE.Color(0xf4f8fc);
  const low = new THREE.Color(0xc6d7ec);
  const c = new THREE.Color();
  for (let i = 0; i < pa.count; i++) {
    c.copy(low).lerp(top, Math.min(1, Math.max(0, pa.getY(i) * 0.8 + 0.5)));
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeVertexNormals();
  return g;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const FLAG_CAP = 420;
const BANK_CAP = 1400;

export class IceRoads {
  readonly flags: THREE.InstancedMesh;
  readonly banks: THREE.InstancedMesh;
  private lines: IceRoadLine[] = [];
  private shown = '';
  private fgeo: THREE.BufferGeometry;
  private bgeo: THREE.BufferGeometry;

  constructor(private ctx: GameContext) {
    const mat = libMaterial('vc.flat', ctx);
    this.fgeo = flagGeometry();
    this.bgeo = bankGeometry();
    this.flags = new THREE.InstancedMesh(this.fgeo, mat, FLAG_CAP);
    this.banks = new THREE.InstancedMesh(this.bgeo, mat, BANK_CAP);
    for (const im of [this.flags, this.banks]) {
      im.count = 0;
      im.userData.owner = 'arctic';
      im.frustumCulled = false;
      im.receiveShadow = true;
    }
    this.flags.name = 'arctic.iceRoad.flags';
    this.banks.name = 'arctic.iceRoad.banks';
    this.flags.castShadow = true;
  }

  get count(): number {
    return this.lines.length;
  }

  /** The road along the coast offshore of a station (ABSOLUTE site, unit sea direction), trimmed to the sea. */
  static forStation(key: string, ax: number, az: number, sx: number, sz: number, shore: number): IceRoadLine | null {
    const seed = CONFIG.game.seed;
    const off = shore + 420;
    const cx = ax + sx * off;
    const cz = az + sz * off;
    // along the coast: perpendicular to the sea direction, 1.6 km each way while it stays on the sea
    const ux = -sz;
    const uz = sx;
    const walk = (sgn: number): number => {
      let d = 0;
      for (let s = 50; s <= 1600; s += 50) {
        if (seaSigned(cx + ux * s * sgn, cz + uz * s * sgn, seed, SEA).c > -40) break;
        d = s;
      }
      return d;
    };
    const a = walk(-1);
    const b = walk(1);
    if (a + b < 400) return null;
    return { key, ax0: cx - ux * a, az0: cz - uz * a, ax1: cx + ux * b, az1: cz + uz * b };
  }

  /** Set the roads shown (ABSOLUTE lines); rebuilt only when the set changes or `force`. */
  set(lines: IceRoadLine[], force = false): void {
    let key = '';
    for (const L of lines) key += L.key + ';';
    if (!force && key === this.shown) return;
    this.shown = key;
    this.lines = lines.slice();
    this.write();
  }

  /** Rewrite every instance (LOCAL now, the meshes back at the origin). */
  write(): void {
    const o = this.ctx.origin.offset;
    const y = CONFIG.world.waterLevel + SEA_ICE.top;
    let nf = 0;
    let nb = 0;
    for (const L of this.lines) {
      const dx = L.ax1 - L.ax0;
      const dz = L.az1 - L.az0;
      const len = Math.sqrt(dx * dx + dz * dz);
      if (len < 1) continue;
      const ux = dx / len;
      const uz = dz / len;
      const nx = -uz;
      const nz = ux;
      const yaw = Math.atan2(ux, uz);
      for (let d = 0; d <= len && nf < FLAG_CAP - 1; d += 50) {
        for (const side of [-1, 1]) {
          _p.set(L.ax0 + ux * d + nx * HALF * side - o.x, y, L.az0 + uz * d + nz * HALF * side - o.z);
          _q.setFromEuler(_e.set(0, yaw + (side < 0 ? Math.PI : 0), 0));
          this.flags.setMatrixAt(nf++, _m.compose(_p, _q, _s.set(1, 1, 1)));
        }
      }
      for (let d = 6; d <= len && nb < BANK_CAP - 1; d += 12) {
        for (const side of [-1, 1]) {
          const w = 1 + ((d * 7.31 + side * 3.1) % 1) * 0.6;
          _p.set(L.ax0 + ux * d + nx * (HALF + 1.6) * side - o.x, y - 0.15, L.az0 + uz * d + nz * (HALF + 1.6) * side - o.z);
          _q.setFromEuler(_e.set(0, yaw, 0));
          this.banks.setMatrixAt(nb++, _m.compose(_p, _q, _s.set(1.3 * w, 0.55 * w, 6.5)));
        }
      }
    }
    for (const im of [this.flags, this.banks]) {
      im.position.set(0, 0, 0);
      im.updateMatrix();
      im.instanceMatrix.needsUpdate = true;
    }
    this.flags.count = nf;
    this.banks.count = nb;
  }

  /** Nearest point of a road to ABSOLUTE (ax, az): {x, z, ux, uz} along it, null when none. */
  nearest(ax: number, az: number): { x: number; z: number; ux: number; uz: number; d: number } | null {
    let best: { x: number; z: number; ux: number; uz: number; d: number } | null = null;
    for (const L of this.lines) {
      const dx = L.ax1 - L.ax0;
      const dz = L.az1 - L.az0;
      const len2 = dx * dx + dz * dz;
      if (len2 < 1) continue;
      const t = Math.max(0, Math.min(1, ((ax - L.ax0) * dx + (az - L.az0) * dz) / len2));
      const x = L.ax0 + dx * t;
      const z = L.az0 + dz * t;
      const d = Math.sqrt((ax - x) * (ax - x) + (az - z) * (az - z));
      if (!best || d < best.d) {
        const l = Math.sqrt(len2);
        best = { x, z, ux: dx / l, uz: dz / l, d };
      }
    }
    return best;
  }

  dispose(): void {
    for (const im of [this.flags, this.banks]) {
      im.removeFromParent();
      im.dispose();
    }
    this.fgeo.dispose();
    this.bgeo.dispose();
  }
}
