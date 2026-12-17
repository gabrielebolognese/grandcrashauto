import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * P07 · the Marigold airship's geometry (local frame: nose +Z, left +X, origin = the envelope's centre). 120 m long,
 * Ø 26 m, eight gas cells of 15 m (cell 0 = the tail, 7 = the nose), each its own geometry so a burnt cell can vanish;
 * an intact merged hull (envelope + gondola + fins + engine pods: 1 draw call); the skeleton frame (9 rings + 12
 * girders, grouped per cell for the glow); four propeller blur discs. Vertex colours (sunflower yellow, a coral belt,
 * cream gondola with a dark window band, coral fins).
 */

export const SHIP = {
  length: 120,
  radius: 13,
  zNose: 60,
  zTail: -60,
  /** Widest station (z), front / rear half-lengths. */
  zMax: 10,
  cells: 8,
  cellLen: 15,
  gondola: { z0: 6, z1: 28, y: -14.6, hw: 2.7, hh: 1.9 },
  pods: [new THREE.Vector3(5.6, -13.6, 10), new THREE.Vector3(-5.6, -13.6, 10), new THREE.Vector3(5.6, -13.6, 24), new THREE.Vector3(-5.6, -13.6, 24)],
  propR: 1.7,
} as const;

/** Envelope radius at station z. */
export function envR(z: number): number {
  const L = z >= SHIP.zMax ? SHIP.zNose - SHIP.zMax : SHIP.zMax - SHIP.zTail;
  const u = (z - SHIP.zMax) / L;
  return SHIP.radius * Math.sqrt(Math.max(0, 1 - u * u));
}

/** z range of gas cell i (0 = tail). */
export function cellZ(i: number): [number, number] {
  return [SHIP.zTail + i * SHIP.cellLen, SHIP.zTail + (i + 1) * SHIP.cellLen];
}

const YELLOW = new THREE.Color(0xffc531);
const YELLOW_DK = new THREE.Color(0xf0ad1e);
const CORAL = new THREE.Color(0xff7a6b);
const CREAM = new THREE.Color(0xfff4e0);
const GLASS = new THREE.Color(0x26405a);
const METAL = new THREE.Color(0x7d8088);
const WHITE = new THREE.Color(0xfbfbfa);
const DARK = new THREE.Color(0x2a2c31);

/** One gas cell: a lathe band between z0 and z1 (seg around, rings along). */
export function cellGeometry(i: number, seg: number, rings: number): THREE.BufferGeometry {
  const [z0, z1] = cellZ(i);
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const c = new THREE.Color();
  const nose = i === SHIP.cells - 1, tail = i === 0;
  for (let r = 0; r <= rings; r++) {
    // pull the very ends of the hull to a point
    const t = r / rings;
    const z = z0 + (z1 - z0) * t;
    const R = (tail && r === 0) || (nose && r === rings) ? 0.001 : envR(z);
    const e = 0.05;
    const dr = (envR(Math.min(SHIP.zNose, z + e)) - envR(Math.max(SHIP.zTail, z - e))) / (2 * e);
    const nz = -dr;
    const seam = r === 0 || r === rings;
    for (let s = 0; s <= seg; s++) {
      const a = (s / seg) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      pos.push(R * sa, R * ca, z);
      const nl = Math.sqrt(1 + nz * nz);
      nor.push(sa / nl, ca / nl, nz / nl);
      // coral belt along the sides (|cos a| small = the equator), darker panel seams at the cell ends
      if (Math.abs(ca) < 0.09) c.copy(CORAL);
      else c.copy(seam ? YELLOW_DK : YELLOW);
      col.push(c.r, c.g, c.b);
    }
  }
  const row = seg + 1;
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < seg; s++) {
      const a = r * row + s, b = a + 1, d = a + row, e2 = d + 1;
      idx.push(a, d, b, b, d, e2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  return g;
}

function paint(g: THREE.BufferGeometry, c: THREE.Color): THREE.BufferGeometry {
  const n = g.getAttribute('position').count;
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  if (g.index) g = g.toNonIndexed();
  g.deleteAttribute('uv');
  return g;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/** A cylinder from a to b (radius r, n sides), painted. */
function rod(a: THREE.Vector3, b: THREE.Vector3, r: number, n: number, c: THREE.Color): THREE.BufferGeometry {
  const len = a.distanceTo(b);
  const g = new THREE.CylinderGeometry(r, r, len, n, 1, false);
  _b.subVectors(b, a).normalize();
  _q.setFromUnitVectors(UP, _b);
  _m.compose(_a.addVectors(a, b).multiplyScalar(0.5), _q, new THREE.Vector3(1, 1, 1));
  g.applyMatrix4(_m);
  return paint(g, c);
}

/** Gondola, struts, engine pods + outriggers, the four tail fins (local frame). */
export function gondolaGeometry(): THREE.BufferGeometry {
  const G = SHIP.gondola;
  const parts: THREE.BufferGeometry[] = [];
  const len = G.z1 - G.z0;
  const cz = (G.z0 + G.z1) / 2;
  // car: a flattened capsule along z, cream, a dark window band, a coral keel stripe
  const car = new THREE.CapsuleGeometry(G.hw, len - 2 * G.hw, 6, 14);
  car.rotateX(Math.PI / 2);
  car.scale(1, G.hh / G.hw, 1);
  car.translate(0, G.y, cz);
  parts.push(paint(car, CREAM));
  const band = new THREE.CapsuleGeometry(G.hw * 1.02, len - 2 * G.hw - 1.5, 4, 14);
  band.rotateX(Math.PI / 2);
  band.scale(1, 0.32, 1);
  band.translate(0, G.y + 0.45, cz + 0.4);
  parts.push(paint(band, GLASS));
  const keel = new THREE.BoxGeometry(0.5, 0.35, len * 0.8);
  keel.translate(0, G.y - G.hh + 0.1, cz);
  parts.push(paint(keel, CORAL));
  // struts up to the envelope
  for (const sx of [1, -1]) {
    for (const z of [G.z0 + 3, G.z1 - 3]) {
      _a.set(sx * G.hw * 0.7, G.y + G.hh * 0.8, z);
      const top = new THREE.Vector3(sx * 3.2, -envR(z) * 0.97, z + 1.5);
      parts.push(rod(_a.clone(), top, 0.16, 5, METAL));
    }
  }
  // engine pods on outriggers (props at the front)
  for (const p of SHIP.pods) {
    const pod = new THREE.CylinderGeometry(0.75, 0.6, 3.4, 10);
    pod.rotateX(Math.PI / 2);
    pod.translate(p.x, p.y, p.z);
    parts.push(paint(pod, WHITE));
    const cone = new THREE.ConeGeometry(0.42, 0.9, 10);
    cone.rotateX(Math.PI / 2);
    cone.translate(p.x, p.y, p.z + 2.15);
    parts.push(paint(cone, CORAL));
    parts.push(rod(new THREE.Vector3(Math.sign(p.x) * G.hw * 0.9, G.y + 0.4, p.z), new THREE.Vector3(p.x, p.y, p.z), 0.18, 5, METAL));
  }
  // four tail fins (cruciform): trapezoids from the hull out, coral with white tips
  const fz0 = -57, fz1 = -41;
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    const rootR0 = envR(fz0) * 0.9, rootR1 = envR(fz1) * 0.95;
    const span = 8.5;
    const shape = new THREE.Shape();
    shape.moveTo(fz0, rootR0);
    shape.lineTo(fz1, rootR1);
    shape.lineTo(fz0 + 3.5, rootR0 + span);
    shape.lineTo(fz0 - 1.5, rootR0 + span);
    shape.lineTo(fz0, rootR0);
    const fin = new THREE.ExtrudeGeometry(shape, { depth: 0.45, bevelEnabled: false });
    // shape x → z, shape y → radial (up), depth → −x (a proper rotation: the winding stays outward)
    fin.rotateY(-Math.PI / 2);
    fin.translate(0.225, 0, 0);
    fin.applyMatrix4(new THREE.Matrix4().makeRotationZ(-a));
    const fg = paint(fin, CORAL);
    // white tips: recolour vertices far from the hull
    const P = fg.getAttribute('position');
    const C = fg.getAttribute('color');
    for (let i = 0; i < P.count; i++) {
      const rr = Math.abs(P.getX(i) * sa + P.getY(i) * ca);
      if (rr > rootR0 + span * 0.72) C.setXYZ(i, WHITE.r, WHITE.g, WHITE.b);
    }
    parts.push(fg);
  }
  // the nose cone mooring cap
  const cap = new THREE.SphereGeometry(0.9, 10, 8);
  cap.translate(0, 0, SHIP.zNose - 0.3);
  parts.push(paint(cap, DARK));
  for (const p of parts) if (!p.getAttribute('normal')) p.computeVertexNormals();
  return mergeGeometries(parts.map((p) => (p.index ? p.toNonIndexed() : p)), false)!;
}

const WOOD = new THREE.Color(0x7a4e2e);
const WOOD_DK = new THREE.Color(0x4a2e1c);
const BRASS = new THREE.Color(0xd9a441);
const GUNMETAL = new THREE.Color(0x3a3d44);

/**
 * P07-b · the gondola's inside for the cockpit view (only drawn while you look out of it; the hull's outward faces are
 * culled from in here): plank floor, cream walls under / over a band of windows with wooden mullions, the ceiling, a
 * brass-trimmed dash with dials, the helm wheel, an open door each side with the door gun on its pintle (left).
 * Local frame = the ship's (nose +Z). Vertex colours (the hull's material: no new program).
 */
export function cabinGeometry(): THREE.BufferGeometry {
  const G = SHIP.gondola;
  const parts: THREE.BufferGeometry[] = [];
  const box = (x: number, y: number, z: number, sx: number, sy: number, sz: number, c: THREE.Color) => {
    const b = new THREE.BoxGeometry(sx, sy, sz);
    b.translate(x, y, z);
    parts.push(paint(b, c));
  };
  const z0 = G.z0 + 2.2, z1 = G.z1 - 1.2;
  const yF = G.y - 1.15, yW0 = G.y - 0.3, yW1 = G.y + 1.0, yC = G.y + 1.4;
  const w = G.hw - 0.3;
  const doorZ0 = 14.2, doorZ1 = 16.6;
  // floor (planks: alternating tones), ceiling
  for (let k = 0, z = z0; z < z1; k++, z += 1.2) box(0, yF, z + 0.6, 2 * w, 0.12, 1.16, k % 2 ? WOOD : WOOD_DK);
  box(0, yC, (z0 + z1) / 2, 2 * w + 0.3, 0.14, z1 - z0, CREAM);
  for (const sx of [1, -1]) {
    // lower wall (open at the door), upper wall strip
    box(sx * w, (yF + yW0) / 2, (z0 + doorZ0) / 2, 0.1, yW0 - yF, doorZ0 - z0, CREAM);
    box(sx * w, (yF + yW0) / 2, (doorZ1 + z1) / 2, 0.1, yW0 - yF, z1 - doorZ1, CREAM);
    box(sx * w, (yW1 + yC) / 2, (z0 + z1) / 2, 0.1, yC - yW1, z1 - z0, CREAM);
    // window sill + mullions (wood), door posts (brass)
    box(sx * (w - 0.05), yW0, (z0 + z1) / 2, 0.22, 0.08, z1 - z0, WOOD);
    for (let z = z0 + 1.6; z < z1 - 0.5; z += 2.1) if (z < doorZ0 - 0.3 || z > doorZ1 + 0.3) box(sx * w, (yW0 + yW1) / 2, z, 0.12, yW1 - yW0, 0.12, WOOD);
    box(sx * w, (yF + yW1) / 2, doorZ0, 0.14, yW1 - yF, 0.14, BRASS);
    box(sx * w, (yF + yW1) / 2, doorZ1, 0.14, yW1 - yF, 0.14, BRASS);
  }
  // back wall, the nose frame (posts fanning round the bow windows)
  box(0, (yF + yC) / 2, z0, 2 * w, yC - yF, 0.1, CREAM);
  box(0, yW1 + 0.05, z1, 2 * w, 0.1, 0.12, WOOD);
  box(0, (yF + yW0) / 2, z1 - 0.2, 2 * w - 0.4, yW0 - yF, 0.1, CREAM);
  for (const x of [-1.6, -0.55, 0.55, 1.6]) box(x, (yW0 + yW1) / 2, z1 - 0.05 + -Math.abs(x) * 0.35, 0.1, yW1 - yW0, 0.1, WOOD);
  // the dash: dark wood, brass rail, six dials, the engine telegraph lever
  box(0, yW0 - 0.2, z1 - 0.75, 2.6, 0.55, 0.5, WOOD_DK);
  box(0, yW0 + 0.09, z1 - 0.98, 2.7, 0.05, 0.06, BRASS);
  for (let k = 0; k < 6; k++) {
    const d = new THREE.CylinderGeometry(0.11, 0.11, 0.04, 14);
    d.rotateX(Math.PI / 2 - 0.5);
    d.translate(-1.05 + k * 0.42, yW0 - 0.06, z1 - 1.01);
    parts.push(paint(d, k === 2 || k === 3 ? BRASS : CREAM));
  }
  parts.push(rod(new THREE.Vector3(0.95, yW0 - 0.1, z1 - 1.2), new THREE.Vector3(0.95, yW0 + 0.45, z1 - 1.35), 0.03, 6, BRASS));
  // the helm: a brass-rimmed wheel on a pedestal, eight spokes
  const hz = z1 - 1.6, hy = G.y + 0.15;
  parts.push(rod(new THREE.Vector3(0, yF, hz + 0.1), new THREE.Vector3(0, hy, hz + 0.1), 0.09, 8, WOOD_DK));
  const rim = new THREE.TorusGeometry(0.42, 0.035, 6, 24);
  rim.translate(0, hy, hz);
  parts.push(paint(rim, BRASS));
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    parts.push(rod(new THREE.Vector3(0, hy, hz), new THREE.Vector3(Math.cos(a) * 0.52, hy + Math.sin(a) * 0.52, hz), 0.02, 4, WOOD));
  }
  // the door gun (left door, +X): pintle post, a swivel, receiver, a long barrel with a cooling jacket, the drum
  const gx = w - 0.35, gy = yW0 + 0.15, gz = (doorZ0 + doorZ1) / 2;
  parts.push(rod(new THREE.Vector3(gx, yF, gz), new THREE.Vector3(gx, gy, gz), 0.05, 6, GUNMETAL));
  box(gx + 0.15, gy + 0.08, gz, 0.5, 0.16, 0.2, GUNMETAL);
  parts.push(rod(new THREE.Vector3(gx + 0.35, gy + 0.08, gz), new THREE.Vector3(gx + 1.15, gy + 0.08, gz), 0.07, 8, DARK));
  parts.push(rod(new THREE.Vector3(gx + 1.1, gy + 0.08, gz), new THREE.Vector3(gx + 1.45, gy + 0.08, gz), 0.025, 6, GUNMETAL));
  const drum = new THREE.CylinderGeometry(0.16, 0.16, 0.08, 12);
  drum.translate(gx + 0.15, gy + 0.24, gz);
  parts.push(paint(drum, BRASS));
  parts.push(rod(new THREE.Vector3(gx - 0.1, gy + 0.08, gz - 0.12), new THREE.Vector3(gx - 0.35, gy - 0.05, gz - 0.12), 0.025, 5, WOOD_DK));
  parts.push(rod(new THREE.Vector3(gx - 0.1, gy + 0.08, gz + 0.12), new THREE.Vector3(gx - 0.35, gy - 0.05, gz + 0.12), 0.025, 5, WOOD_DK));
  for (const p of parts) if (!p.getAttribute('normal')) p.computeVertexNormals();
  return mergeGeometries(parts.map((p) => (p.index ? p.toNonIndexed() : p)), false)!;
}

/** The intact hull: all eight cells + the gondola set (one draw call). */
export function intactGeometry(seg: number, rings: number, gondola: THREE.BufferGeometry): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < SHIP.cells; i++) parts.push(cellGeometry(i, seg, rings).toNonIndexed());
  parts.push(gondola);
  return mergeGeometries(parts, false)!;
}

/**
 * The skeleton (hidden until something burns): rings at the cell ends + 12 girders, ordered by cell; `ranges[i]` =
 * [first vertex, count] of cell i's girders + its aft ring, so a cell's glow recolours one contiguous range.
 */
export function frameGeometry(): { geo: THREE.BufferGeometry; ranges: [number, number][] } {
  const parts: THREE.BufferGeometry[] = [];
  const ranges: [number, number][] = [];
  let at = 0;
  const NG = 12;
  for (let i = 0; i < SHIP.cells; i++) {
    const [z0, z1] = cellZ(i);
    const cell: THREE.BufferGeometry[] = [];
    const r0 = Math.max(0.3, envR(z0) * 0.96);
    if (i > 0) {
      const ring = new THREE.TorusGeometry(r0, 0.28, 4, 28);
      ring.translate(0, 0, z0);
      cell.push(paint(ring, METAL));
    }
    for (let k = 0; k < NG; k++) {
      const a = (k / NG) * Math.PI * 2;
      const steps = 3;
      for (let s = 0; s < steps; s++) {
        const za = z0 + ((z1 - z0) * s) / steps, zb = z0 + ((z1 - z0) * (s + 1)) / steps;
        const ra = Math.max(0.2, envR(za) * 0.96), rb = Math.max(0.2, envR(zb) * 0.96);
        cell.push(rod(new THREE.Vector3(ra * Math.sin(a), ra * Math.cos(a), za), new THREE.Vector3(rb * Math.sin(a), rb * Math.cos(a), zb), 0.22, 3, METAL));
      }
    }
    let n = 0;
    for (const c of cell) n += c.getAttribute('position').count;
    ranges.push([at, n]);
    at += n;
    parts.push(...cell);
  }
  return { geo: mergeGeometries(parts, false)!, ranges };
}

/** Four propeller blur discs (one geometry). */
export function discGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (const p of SHIP.pods) {
    const d = new THREE.CircleGeometry(SHIP.propR, 20);
    d.translate(p.x, p.y, p.z + 2.0);
    d.deleteAttribute('uv');
    parts.push(d);
  }
  return mergeGeometries(parts, false)!;
}
