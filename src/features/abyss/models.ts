import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { libMaterial, sharedStandard } from '../../core/materials';
import type { SubKind } from './types';

/**
 * T7-N04 · the two original submarines, built in code (bow +Z, port +X, Y up, origin = the hull axis at mid-length =
 * centre of mass and buoyancy). One merged vertex-coloured hull mesh (hull + sail + planes + X-tail + pump-jet shroud
 * + masts), one emissive mesh (nav lights, the shroud's glow ring), Kraken: 16 silo hatch lids in ONE InstancedMesh
 * (child of the root, matrices in root space, hinged on their outboard edge) = ≤ 3 draws per boat.
 *  - Marlin-class hunter-killer: 110 m × 10 m, a slim swept sail with dive planes, six bow tubes, a towed-array pod
 *    on the upper rudder.
 *  - Kraken-class missile boat: 170 m × 13 m, a long humped back of 16 vertical launch silos behind the sail.
 */

export interface SubDims {
  L: number;
  /** hull diameter */
  D: number;
  /** sail top above the axis */
  sailTop: number;
  /** sail centre z, length */
  sailZ: number;
  sailL: number;
  /** periscope head (root space) */
  scope: THREE.Vector3;
  /** bow tube muzzles (root space) */
  tubes: THREE.Vector3[];
  /** silo hatch centres (root space, on the hump top) */
  silos: THREE.Vector3[];
  /** stern tip (z) */
  sternZ: number;
  bowZ: number;
}

export interface SubModel {
  kind: SubKind;
  root: THREE.Group;
  hull: THREE.Mesh;
  glow: THREE.Mesh;
  hatches: THREE.InstancedMesh | null;
  dims: SubDims;
  /** 0 closed … 1 open per silo (Silos write, setHatch applies) */
  hatchOpen: Float32Array;
  setHatches(): void;
  dispose(): void;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _e = new THREE.Euler();

/** Strip uvs, paint vertex colours (optionally by height: `below` under y0), make it mergeable. */
function paint(g: THREE.BufferGeometry, top: number, below = top, y0 = -1e9): THREE.BufferGeometry {
  const geo = g;
  geo.deleteAttribute('uv');
  const pos = geo.getAttribute('position');
  const col = new Float32Array(pos.count * 3);
  const a = new THREE.Color(top);
  const b = new THREE.Color(below);
  for (let i = 0; i < pos.count; i++) {
    const c = pos.getY(i) < y0 ? b : a;
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return geo;
}

function place(g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1): THREE.BufferGeometry {
  _q.setFromEuler(_e.set(rx, ry, rz));
  _m.compose(_p.set(x, y, z), _q, _s.set(sx, sy, sz));
  g.applyMatrix4(_m);
  return g;
}

/** Teardrop hull radius along the length: u 0 = stern tip … 1 = bow tip. */
function hullR(u: number, R: number, bowF: number, sternF: number, tipR: number): number {
  if (u > 1 - bowF) {
    const t = (u - (1 - bowF)) / bowF; // 0 → 1 toward the bow
    return R * Math.sqrt(Math.max(0, 1 - t * t * t));
  }
  if (u < sternF) {
    const t = 1 - u / sternF; // 1 at the stern tip
    return Math.max(tipR, R * (1 - t * t * 0.92));
  }
  return R;
}

export function buildSub(kind: SubKind): SubModel {
  const kraken = kind === 'kraken';
  const L = kraken ? 170 : 110;
  const D = kraken ? 13 : 10;
  const R = D / 2;
  const bowF = kraken ? 0.1 : 0.13;
  const sternF = kraken ? 0.3 : 0.36;
  const tipR = R * 0.16;
  const HULL = kraken ? 0x252c37 : 0x2c3138;
  const BOOT = kraken ? 0x4a2629 : 0x55282a;
  const DARK = 0x1c2026;
  const parts: THREE.BufferGeometry[] = [];

  // ── hull: lathe about Y, turned so the axis runs along Z (bow +Z) ──
  const N = 40;
  const prof: THREE.Vector2[] = [];
  prof.push(new THREE.Vector2(0.0001, -L / 2));
  for (let i = 0; i <= N; i++) {
    const u = i / N;
    prof.push(new THREE.Vector2(hullR(u, R, bowF, sternF, tipR), -L / 2 + u * L));
  }
  prof.push(new THREE.Vector2(0.0001, L / 2));
  const hull = new THREE.LatheGeometry(prof, 28);
  hull.rotateX(Math.PI / 2); // lathe y → z (bow +Z… rotateX(+90°) maps +y to +z)
  parts.push(paint(hull, HULL, BOOT, -R * 0.35));

  // ── sail ──
  const sailL = kraken ? 15 : 11;
  const sailH = kraken ? 7.5 : 7;
  const sailW = kraken ? 2.4 : 2.1;
  const sailZ = kraken ? L * 0.24 : L * 0.2;
  const sailTop = R + sailH;
  const sail = new THREE.CylinderGeometry(1, 1, sailH + 1.2, 18, 1);
  // an elongated, slightly swept fin: an ellipse in plan (scale x / z), leaning back 6°
  parts.push(paint(place(sail, 0, R + (sailH - 1.2) / 2, sailZ, -0.1, 0, 0, sailW / 2, 1, sailL / 2), HULL));
  const cap = new THREE.SphereGeometry(1, 16, 6, 0, Math.PI * 2, 0, Math.PI / 2);
  parts.push(paint(place(cap, 0, sailTop, sailZ - 0.6, -0.1, 0, 0, sailW / 2, 0.5, sailL / 2), HULL));
  // sail dive planes
  const fin = (w: number, c: number, t: number) => new THREE.BoxGeometry(w, t, c);
  parts.push(paint(place(fin(kraken ? 11 : 9, kraken ? 3.2 : 2.6, 0.35), 0, R + sailH * 0.62, sailZ + sailL * 0.05), DARK));
  // masts: periscope, snorkel, radar
  const mast = (r: number, h: number) => new THREE.CylinderGeometry(r, r, h, 8, 1);
  parts.push(paint(place(mast(0.22, 4.5), 0, sailTop + 2, sailZ + sailL * 0.25), DARK));
  parts.push(paint(place(mast(0.35, 3.2), 0, sailTop + 1.4, sailZ - sailL * 0.05), DARK));
  parts.push(paint(place(new THREE.BoxGeometry(0.9, 0.5, 0.6), 0, sailTop + 3.2, sailZ - sailL * 0.25), DARK));
  const scope = new THREE.Vector3(0, sailTop + 4.2, sailZ + sailL * 0.25);

  // ── X-tail: four fins at 45°, aft of the hull's taper ──
  const zt = -L / 2 + L * 0.07;
  const span = R * 1.55;
  for (let k = 0; k < 4; k++) {
    const a = Math.PI / 4 + (k * Math.PI) / 2;
    const g = fin(0.4, kraken ? 9 : 7, span);
    // a box tall along y (span), rotated about z to the diagonal, pushed out along it
    const off = span * 0.5 + R * 0.25;
    parts.push(paint(place(g, Math.cos(a) * off, Math.sin(a) * off, zt, 0, 0, a - Math.PI / 2), DARK));
  }
  // towed-array pod on the upper fin (Marlin) / a fairing (Kraken)
  parts.push(paint(place(new THREE.CapsuleGeometry(0.55, kraken ? 4 : 6, 3, 8), 0, R * 1.9, zt, Math.PI / 2, 0, 0), DARK));
  // ── pump-jet shroud ──
  const shroud = new THREE.CylinderGeometry(R * 0.55, R * 0.45, kraken ? 6 : 5, 22, 1, true);
  parts.push(paint(place(shroud, 0, 0, -L / 2 + 1.8, Math.PI / 2, 0, 0), DARK));
  // stern planes on the hull (horizontal, forward of the X-tail: a crisp silhouette from the side)
  parts.push(paint(place(fin(R * 3.2, kraken ? 5 : 4, 0.35), 0, 0, -L / 2 + L * 0.13), DARK));

  // ── Kraken: the silo hump (16 hatches, two rows of eight) ──
  const silos: THREE.Vector3[] = [];
  let humpTop = R;
  if (kraken) {
    const hL = L * 0.34;
    const hz0 = sailZ - sailL / 2 - 2 - hL;
    const hW = D * 0.62;
    const hH = 2.2;
    humpTop = R + hH;
    const hump = new THREE.BoxGeometry(hW, R + hH, hL, 1, 1, 1);
    parts.push(paint(place(hump, 0, (R + hH) / 2, hz0 + hL / 2), HULL));
    // rounded shoulders: a half cylinder on each side of the hump top
    for (const sx of [-1, 1]) {
      const sh = new THREE.CylinderGeometry(hH * 0.5, hH * 0.5, hL, 10, 1);
      parts.push(paint(place(sh, sx * (hW / 2), R + hH * 0.5, hz0 + hL / 2, Math.PI / 2, 0, 0), HULL));
    }
    // ramps fore and aft
    const ramp = new THREE.BoxGeometry(hW, hH, 8);
    parts.push(paint(place(ramp, 0, R + hH * 0.2, hz0 - 3, 0.35, 0, 0), HULL));
    for (let i = 0; i < 8; i++) {
      const z = hz0 + hL * ((i + 0.5) / 8);
      silos.push(new THREE.Vector3(hW * 0.24, humpTop + 0.05, z), new THREE.Vector3(-hW * 0.24, humpTop + 0.05, z));
    }
  }

  // ── bow tubes (muzzle points on the bow, 3 per side, slightly below the axis) ──
  const tubes: THREE.Vector3[] = [];
  const bz = L / 2 - L * bowF * 0.55;
  for (let i = 0; i < 6; i++) {
    const side = i % 2 ? -1 : 1;
    const row = Math.floor(i / 2);
    tubes.push(new THREE.Vector3(side * R * 0.42, -R * 0.15 - row * R * 0.18, bz));
  }

  const merged = mergeGeometries(parts.map((g) => (g.index ? g.toNonIndexed() : g)), false)!;
  for (const g of parts) g.dispose();
  merged.computeBoundingSphere();
  const hullMesh = new THREE.Mesh(merged, libMaterial('vc.glossy'));
  hullMesh.name = `abyss.${kind}.hull`;
  hullMesh.castShadow = true;
  hullMesh.receiveShadow = true;

  // ── glow: nav lights (port red +X, starboard green −X), a white mast light, the shroud's blue ring ──
  const gl: THREE.BufferGeometry[] = [];
  const bulb = (x: number, y: number, z: number, col: number, r = 0.32) => gl.push(paint(place(new THREE.IcosahedronGeometry(r, 1), x, y, z), col));
  bulb(sailW / 2 + 0.05, R + sailH * 0.8, sailZ + sailL * 0.2, 0xff3030);
  bulb(-sailW / 2 - 0.05, R + sailH * 0.8, sailZ + sailL * 0.2, 0x30ff60);
  bulb(0, sailTop + 0.8, sailZ - sailL * 0.3, 0xffffff, 0.4);
  const ring = new THREE.TorusGeometry(R * 0.5, 0.12, 4, 24);
  gl.push(paint(place(ring, 0, 0, -L / 2 + 0.6), 0x40c8ff));
  const glowGeo = mergeGeometries(gl.map((g) => (g.index ? g.toNonIndexed() : g)), false)!;
  for (const g of gl) g.dispose();
  const glow = new THREE.Mesh(glowGeo, libMaterial('emissive.neon'));
  glow.name = `abyss.${kind}.glow`;

  const root = new THREE.Group();
  root.name = `abyss.${kind}`;
  root.userData.owner = 'abyss';
  root.add(hullMesh, glow);

  // ── hatch lids ──
  let hatches: THREE.InstancedMesh | null = null;
  const hatchOpen = new Float32Array(silos.length);
  const lidW = D * 0.22;
  if (kraken) {
    const lid = new THREE.BoxGeometry(lidW, 0.35, lidW * 1.05);
    lid.translate(lidW / 2, 0.17, 0); // hinge on its −x edge (local origin)
    hatches = new THREE.InstancedMesh(lid, sharedStandard({ color: 0x3a4656, roughness: 0.45, metalness: 0.4 }), silos.length);
    hatches.name = `abyss.${kind}.hatches`;
    hatches.frustumCulled = false;
    hatches.castShadow = true;
    root.add(hatches);
  }
  const setHatches = (): void => {
    if (!hatches) return;
    for (let i = 0; i < silos.length; i++) {
      const s = silos[i];
      const side = s.x >= 0 ? 1 : -1;
      // the lid extends +x from its hinge: hinge on the outboard edge, turned to reach inboard (Ry), its free edge
      // lifted by `open` (Rz first: Euler XYZ = Rx·Ry·Rz)
      _p.set(s.x + side * lidW * 0.5, s.y, s.z);
      _q.setFromEuler(_e.set(0, side > 0 ? Math.PI : 0, hatchOpen[i] * 1.9));
      _m.compose(_p, _q, _s.set(1, 1, 1));
      hatches.setMatrixAt(i, _m);
    }
    hatches.instanceMatrix.needsUpdate = true;
  };
  setHatches();

  const dims: SubDims = { L, D, sailTop, sailZ, sailL, scope, tubes, silos, sternZ: -L / 2, bowZ: L / 2 };
  return {
    kind, root, hull: hullMesh, glow, hatches, dims, hatchOpen, setHatches,
    dispose: () => {
      merged.dispose();
      glowGeo.dispose();
      hatches?.geometry.dispose();
      hatches?.dispose();
    },
  };
}
