import * as THREE from 'three';

/**
 * T6-N15 · Tiny procedural geometry kit for the Junkworks parts: three channels (body = vc.flat, glass, glow =
 * emissive.neon), non-indexed triangles with flat normals and vertex colours, built in part-local metres. Primitives
 * are unit three geometries made once and transformed per use (build time only, never per frame).
 */

export type Channel = 0 | 1 | 2; // body, glass, glow
export const CH_BODY = 0, CH_GLASS = 1, CH_GLOW = 2;

export interface PartMesh {
  /** Per channel: positions / normals / colours (non-indexed, xyz). Empty arrays = nothing in that channel. */
  pos: Float32Array[];
  nrm: Float32Array[];
  col: Float32Array[];
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _n = new THREE.Vector3();
const _col = new THREE.Color();

let prims: Record<string, Float32Array> | null = null;
function prim(name: string): Float32Array {
  if (!prims) {
    const flat = (g: THREE.BufferGeometry) => {
      const ng = g.index ? g.toNonIndexed() : g;
      const a = (ng.getAttribute('position').array as Float32Array).slice();
      g.dispose();
      if (ng !== g) ng.dispose();
      return a;
    };
    prims = {
      box: flat(new THREE.BoxGeometry(2, 2, 2)),
      // cylinders along X (axle), unit radius, half length 1
      cyl8: flat(new THREE.CylinderGeometry(1, 1, 2, 8, 1).rotateZ(Math.PI / 2)),
      cyl12: flat(new THREE.CylinderGeometry(1, 1, 2, 12, 1).rotateZ(Math.PI / 2)),
      cyl16: flat(new THREE.CylinderGeometry(1, 1, 2, 16, 1).rotateZ(Math.PI / 2)),
      // cone along +Z (tip at +1), base radius 1 at −1
      cone: flat(new THREE.ConeGeometry(1, 2, 10, 1).rotateX(Math.PI / 2)),
      ball: flat(new THREE.IcosahedronGeometry(1, 1)),
      ring: flat(new THREE.TorusGeometry(1, 0.22, 5, 14).rotateY(Math.PI / 2)),
    };
  }
  return prims[name];
}

export class JGeo {
  private pos: number[][] = [[], [], []];
  private col: number[][] = [[], [], []];
  /** Colour jitter (0 = none). */
  jitter = 0.05;
  private seed = 1;

  constructor(seed = 1) {
    this.seed = seed;
  }

  private rnd(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  private emit(ch: Channel, src: Float32Array, m: THREE.Matrix4, color: number): void {
    const P = this.pos[ch], C = this.col[ch];
    _col.setHex(color);
    if (this.jitter > 0 && ch === CH_BODY) _col.multiplyScalar(1 + (this.rnd() - 0.5) * 2 * this.jitter);
    for (let i = 0; i < src.length; i += 3) {
      _p.set(src[i], src[i + 1], src[i + 2]).applyMatrix4(m);
      P.push(_p.x, _p.y, _p.z);
      C.push(_col.r, _col.g, _col.b);
    }
  }

  private mat(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, rx: number, ry: number, rz: number): THREE.Matrix4 {
    _q.setFromEuler(_e.set(rx, ry, rz));
    return _m.compose(_p.set(cx, cy, cz), _q, _s.set(sx, sy, sz));
  }

  /** Box centred at c with half sizes h (optional euler rotation). */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, color: number, ch: Channel = CH_BODY, rx = 0, ry = 0, rz = 0): void {
    this.emit(ch, prim('box'), this.mat(cx, cy, cz, hx, hy, hz, rx, ry, rz), color);
  }

  /** Cylinder along X (radius r, half length h), rotate with rx/ry/rz (ry = π/2 → along Z, rz = π/2 → along Y). */
  cyl(cx: number, cy: number, cz: number, r: number, h: number, color: number, segs: 8 | 12 | 16 = 12, ch: Channel = CH_BODY, rx = 0, ry = 0, rz = 0): void {
    this.emit(ch, prim(`cyl${segs}`), this.mat(cx, cy, cz, h, r, r, rx, ry, rz), color);
  }

  /** Cone along +Z: base radius r at cz − h, tip at cz + h. */
  cone(cx: number, cy: number, cz: number, r: number, h: number, color: number, ch: Channel = CH_BODY, rx = 0, ry = 0, rz = 0): void {
    this.emit(ch, prim('cone'), this.mat(cx, cy, cz, r, r, h, rx, ry, rz), color);
  }

  ball(cx: number, cy: number, cz: number, r: number, color: number, ch: Channel = CH_BODY, sy = 1): void {
    this.emit(ch, prim('ball'), this.mat(cx, cy, cz, r, r * sy, r, 0, 0, 0), color);
  }

  /** Torus about the X axis (radius r, tube ≈ 0.22 r × k). */
  ring(cx: number, cy: number, cz: number, r: number, color: number, ch: Channel = CH_BODY, rx = 0, ry = 0, rz = 0): void {
    this.emit(ch, prim('ring'), this.mat(cx, cy, cz, r, r, r, rx, ry, rz), color);
  }

  /** A square member from a to b. */
  beam(ax: number, ay: number, az: number, bx: number, by: number, bz: number, t: number, color: number): void {
    _a.set(bx - ax, by - ay, bz - az);
    const len = _a.length();
    if (len < 1e-4) return;
    _a.multiplyScalar(1 / len);
    _q.setFromUnitVectors(_b.set(0, 0, 1), _a);
    _m.compose(_p.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), _q, _s.set(t / 2, t / 2, len / 2));
    this.emit(CH_BODY, prim('box'), _m, color);
  }

  finish(): PartMesh {
    const out: PartMesh = { pos: [], nrm: [], col: [] };
    for (let ch = 0; ch < 3; ch++) {
      const P = new Float32Array(this.pos[ch]);
      const N = new Float32Array(P.length);
      for (let i = 0; i + 8 < P.length; i += 9) {
        _a.set(P[i], P[i + 1], P[i + 2]);
        _b.set(P[i + 3], P[i + 4], P[i + 5]).sub(_a);
        _c.set(P[i + 6], P[i + 7], P[i + 8]).sub(_a);
        _n.crossVectors(_b, _c).normalize();
        for (let k = 0; k < 3; k++) {
          N[i + k * 3] = _n.x;
          N[i + k * 3 + 1] = _n.y;
          N[i + k * 3 + 2] = _n.z;
        }
      }
      out.pos.push(P);
      out.nrm.push(N);
      out.col.push(new Float32Array(this.col[ch]));
    }
    return out;
  }
}

/** A BufferGeometry of one channel of a part mesh (detached parts, studio ghosts). null when the channel is empty. */
export function channelGeometry(m: PartMesh, ch: Channel): THREE.BufferGeometry | null {
  if (!m.pos[ch].length) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(m.pos[ch], 3));
  g.setAttribute('normal', new THREE.BufferAttribute(m.nrm[ch], 3));
  g.setAttribute('color', new THREE.BufferAttribute(m.col[ch], 3));
  g.computeBoundingSphere();
  return g;
}
