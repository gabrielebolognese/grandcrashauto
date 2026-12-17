import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * B10-b · The airboat model (vertex-coloured, flat): a flat aluminium hull with a raised bow, the driver's high seat,
 * a passenger bench, the engine block, the big caged fan at the back, twin rudders in the wash. Origin = the body
 * centre (hull bottom at y = −0.3), +Z = the bow. The propeller is its own geometry (it spins).
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

function colored(g: THREE.BufferGeometry, color: number, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  if (ng !== g) g.dispose();
  for (const k of Object.keys(ng.attributes)) if (k !== 'position' && k !== 'normal') ng.deleteAttribute(k);
  _m.compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rx, ry, rz)), _s.set(1, 1, 1));
  ng.applyMatrix4(_m);
  const n = ng.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  _c.setHex(color);
  for (let i = 0; i < n; i++) {
    col[i * 3] = _c.r;
    col[i * 3 + 1] = _c.g;
    col[i * 3 + 2] = _c.b;
  }
  ng.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return ng;
}

const box = (sx: number, sy: number, sz: number, color: number, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) =>
  colored(new THREE.BoxGeometry(sx, sy, sz), color, x, y, z, rx, ry, rz);
const cyl = (r: number, h: number, color: number, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0, seg = 10) =>
  colored(new THREE.CylinderGeometry(r, r, h, seg), color, x, y, z, rx, ry, rz);

/** Fan centre (body frame) and radius. */
export const FAN = { y: 1.55, z: -2.15, r: 1.35 };
/** The driver's seat top (body frame). */
export const SEAT = { y: 1.42, z: -0.55 };

export function airboatGeometry(hull: number): THREE.BufferGeometry {
  const ALU = 0xb8bec4;
  const DARK = 0x2a2a2a;
  const CAGE = 0x9aa0a6;
  const parts: THREE.BufferGeometry[] = [
    // hull: flat bottom, raised bow, gunwales
    box(2.4, 0.42, 4.6, hull, 0, -0.09, -0.3),
    box(2.3, 0.36, 1.25, hull, 0, 0.02, 2.45, -0.32),
    box(2.46, 0.1, 5.4, ALU, 0, 0.14, 0),
    box(2.2, 0.05, 4.2, 0x6a6458, 0, 0.13, -0.3),
    // passenger bench, the high driver's seat on its frame, the stick
    box(2.0, 0.42, 0.6, DARK, 0, 0.36, 1.0),
    box(0.12, 1.1, 0.12, ALU, -0.32, 0.72, -0.3),
    box(0.12, 1.1, 0.12, ALU, 0.32, 0.72, -0.3),
    box(0.12, 1.1, 0.12, ALU, -0.32, 0.72, -0.8),
    box(0.12, 1.1, 0.12, ALU, 0.32, 0.72, -0.8),
    box(0.78, 0.14, 0.66, DARK, 0, 1.33, -0.55),
    box(0.78, 0.7, 0.12, DARK, 0, 1.7, -0.86),
    box(0.06, 0.9, 0.06, DARK, 0.42, 1.0, -0.1, 0.25),
    // engine block + exhaust stubs
    box(0.95, 0.8, 1.0, 0x5a5e62, 0, 0.6, -1.65),
    box(0.7, 0.3, 0.8, hull, 0, 1.1, -1.65),
    cyl(0.07, 0.5, DARK, 0.55, 1.05, -1.5, 0, 0, 0.5, 6),
    cyl(0.07, 0.5, DARK, -0.55, 1.05, -1.5, 0, 0, -0.5, 6),
    // the fan cage: ring + spokes + struts down to the hull
    colored(new THREE.TorusGeometry(FAN.r + 0.08, 0.05, 5, 22), CAGE, 0, FAN.y, FAN.z - 0.18),
    colored(new THREE.TorusGeometry(FAN.r + 0.08, 0.05, 5, 22), CAGE, 0, FAN.y, FAN.z + 0.22),
    box(0.04, 2.8, 0.04, CAGE, 0, FAN.y, FAN.z - 0.2),
    box(2.8, 0.04, 0.04, CAGE, 0, FAN.y, FAN.z - 0.2),
    box(0.04, 2.8, 0.04, CAGE, 0, FAN.y, FAN.z - 0.2, 0, 0, Math.PI / 4),
    box(0.04, 2.8, 0.04, CAGE, 0, FAN.y, FAN.z - 0.2, 0, 0, -Math.PI / 4),
    box(0.1, 1.3, 0.1, ALU, 0.9, 0.75, FAN.z + 0.1, 0, 0, -0.35),
    box(0.1, 1.3, 0.1, ALU, -0.9, 0.75, FAN.z + 0.1, 0, 0, 0.35),
    // twin rudders in the wash
    box(0.05, 1.5, 0.55, hull, 0.55, FAN.y, FAN.z - 0.6),
    box(0.05, 1.5, 0.55, hull, -0.55, FAN.y, FAN.z - 0.6),
    // a little flag on a whip (it reads at speed)
    box(0.025, 1.6, 0.025, DARK, -0.9, 2.3, FAN.z - 0.25),
    box(0.02, 0.35, 0.55, 0xffb347, -0.9, 2.95, FAN.z - 0.55),
  ];
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  return g;
}

/** Two-bladed propeller + hub (spins about +Z), centred on the fan axis. */
export function propGeometry(): THREE.BufferGeometry {
  const parts = [
    box(2.5, 0.2, 0.05, 0x3a3226, 0, 0, 0, 0.25, 0, 0),
    box(0.22, 0.22, 0.3, 0x8a8e92, 0, 0, 0),
  ];
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  return g;
}

/** The spinning prop's blur disc (transparent, shown at speed). */
export function blurGeometry(): THREE.BufferGeometry {
  return new THREE.CircleGeometry(FAN.r, 24);
}
