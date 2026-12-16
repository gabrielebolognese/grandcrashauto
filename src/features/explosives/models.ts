import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * X04 models: small merged vertex-coloured geometries (position + normal + color, no uv), surface-up (+Y = the
 * surface normal it sits on). One InstancedMesh per kind in Charges, the same geometry in X01's in-flight model pool.
 * LED positions (local, unscaled) say where each kind's blinking light sits.
 */

const at = (x: number, y: number, z: number) => new THREE.Matrix4().makeTranslation(x, y, z);

function paint(geo: THREE.BufferGeometry, col: number | ((x: number, y: number, z: number) => number), m?: THREE.Matrix4): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo;
  if (g !== geo) geo.dispose();
  if (m) g.applyMatrix4(m);
  if (g.getAttribute('uv')) g.deleteAttribute('uv');
  const pos = g.getAttribute('position');
  const arr = new Float32Array(pos.count * 3);
  const c = new THREE.Color();
  // per triangle (centroid) so stripes stay crisp
  for (let t = 0; t < pos.count; t += 3) {
    const cx = (pos.getX(t) + pos.getX(t + 1) + pos.getX(t + 2)) / 3;
    const cy = (pos.getY(t) + pos.getY(t + 1) + pos.getY(t + 2)) / 3;
    const cz = (pos.getZ(t) + pos.getZ(t + 1) + pos.getZ(t + 2)) / 3;
    c.setHex(typeof col === 'number' ? col : col(cx, cy, cz));
    for (let k = 0; k < 3; k++) c.toArray(arr, (t + k) * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  return g;
}

/** Sticky bomb: a dark magnetic puck with a coral ring and a black grip. */
function stickyGeo(): THREE.BufferGeometry {
  return merge([
    paint(new THREE.CylinderGeometry(0.13, 0.15, 0.06, 16), 0x34373e, at(0, 0.03, 0)),
    paint(new THREE.CylinderGeometry(0.135, 0.135, 0.022, 16), 0xff7a6b, at(0, 0.064, 0)),
    paint(new THREE.CylinderGeometry(0.07, 0.08, 0.05, 10), 0x1d1f24, at(0, 0.095, 0)),
  ]);
}

/** C4: a cream putty brick, two black tape bands, a detonator box with an antenna and red / blue wires. */
function c4Geo(): THREE.BufferGeometry {
  return merge([
    paint(new THREE.BoxGeometry(0.36, 0.1, 0.22), 0xe2d6b0, at(0, 0.05, 0)),
    paint(new THREE.BoxGeometry(0.045, 0.106, 0.226), 0x222327, at(-0.1, 0.05, 0)),
    paint(new THREE.BoxGeometry(0.045, 0.106, 0.226), 0x222327, at(0.1, 0.05, 0)),
    paint(new THREE.BoxGeometry(0.1, 0.045, 0.08), 0x3a3f47, at(0.02, 0.122, -0.02)),
    paint(new THREE.CylinderGeometry(0.006, 0.006, 0.16, 5), 0x9aa0a8, at(0.06, 0.2, -0.05)),
    paint(new THREE.BoxGeometry(0.16, 0.012, 0.012), 0xe8412f, at(-0.06, 0.108, 0.05)),
    paint(new THREE.BoxGeometry(0.16, 0.012, 0.012), 0x2f6fe8, at(-0.06, 0.108, 0.07)),
  ]);
}

/** Timed bomb: three red sticks taped together with a round clock on top. */
function timedGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (let k = -1; k <= 1; k++) parts.push(paint(new THREE.CylinderGeometry(0.05, 0.05, 0.38, 10).rotateZ(Math.PI / 2), 0xd8432e, at(0, 0.05, k * 0.1)));
  parts.push(paint(new THREE.BoxGeometry(0.05, 0.11, 0.31), 0x222327, at(-0.11, 0.055, 0)));
  parts.push(paint(new THREE.BoxGeometry(0.05, 0.11, 0.31), 0x222327, at(0.11, 0.055, 0)));
  parts.push(paint(new THREE.CylinderGeometry(0.1, 0.1, 0.04, 16), 0x2b2d33, at(0, 0.12, 0)));
  parts.push(paint(new THREE.CylinderGeometry(0.085, 0.085, 0.012, 16), 0xfff4e0, at(0, 0.145, 0)));
  parts.push(paint(new THREE.BoxGeometry(0.012, 0.008, 0.07), 0x1d1f24, at(0, 0.153, 0.03)));
  parts.push(paint(new THREE.BoxGeometry(0.05, 0.008, 0.012), 0x1d1f24, at(0.022, 0.153, 0)));
  return merge(parts);
}

/** Mine: an olive disc with a raised pressure plate and three prongs. */
function mineGeo(): THREE.BufferGeometry {
  const parts = [
    paint(new THREE.CylinderGeometry(0.25, 0.29, 0.07, 18), 0x5b6b3a, at(0, 0.035, 0)),
    paint(new THREE.CylinderGeometry(0.255, 0.255, 0.014, 18), 0xffe39a, at(0, 0.074, 0)),
    paint(new THREE.CylinderGeometry(0.11, 0.12, 0.03, 14), 0x7a8458, at(0, 0.09, 0)),
  ];
  for (let k = 0; k < 3; k++) {
    const a = (k / 3) * Math.PI * 2;
    parts.push(paint(new THREE.CylinderGeometry(0.008, 0.01, 0.06, 5), 0x8c9097, at(Math.cos(a) * 0.05, 0.13, Math.sin(a) * 0.05)));
  }
  return merge(parts);
}

/** Explosive barrel (r 0.3, h 0.9, centred): coral-red drum, two rolling hoops, a yellow / black hazard band, dark lid. */
export function barrelGeo(r = 0.3, hh = 0.45): THREE.BufferGeometry {
  const stripe = (x: number, y: number, z: number) => {
    const a = Math.atan2(z, x) / (Math.PI * 2);
    return Math.floor((a * 10 + y * 6 + 10) % 2) === 0 ? 0xffd23a : 0x1d1f24;
  };
  return merge([
    paint(new THREE.CylinderGeometry(r, r, hh * 2, 20, 1, true), 0xe5462f),
    paint(new THREE.CylinderGeometry(r * 1.012, r * 1.012, hh * 0.42, 20, 1, true), stripe),
    paint(new THREE.CylinderGeometry(r * 1.035, r * 1.035, 0.035, 20, 1, true), 0xb2301f, at(0, hh * 0.5, 0)),
    paint(new THREE.CylinderGeometry(r * 1.035, r * 1.035, 0.035, 20, 1, true), 0xb2301f, at(0, -hh * 0.5, 0)),
    paint(new THREE.CylinderGeometry(r * 1.02, r * 0.97, 0.04, 20), 0x3a3d44, at(0, hh - 0.01, 0)),
    paint(new THREE.CylinderGeometry(r * 0.97, r * 1.02, 0.04, 20), 0x3a3d44, at(0, -hh + 0.01, 0)),
    paint(new THREE.CylinderGeometry(0.035, 0.035, 0.03, 8), 0xffd23a, at(r * 0.55, hh + 0.02, 0)),
  ]);
}

export interface ChargeModel {
  geo: THREE.BufferGeometry;
  /** LED position (local, unscaled). */
  led: THREE.Vector3;
}

/** Index = charge kind (0 sticky, 1 c4, 2 timed, 3 mine). */
export function chargeModels(): ChargeModel[] {
  return [
    { geo: stickyGeo(), led: new THREE.Vector3(0, 0.125, 0) },
    { geo: c4Geo(), led: new THREE.Vector3(0.0, 0.15, -0.02) },
    { geo: timedGeo(), led: new THREE.Vector3(0.05, 0.16, -0.05) },
    { geo: mineGeo(), led: new THREE.Vector3(0, 0.11, 0) },
  ];
}
