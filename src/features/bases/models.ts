import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * S09 · unit geometries of the base kit (one InstancedPool each, instance colours, the shared 'ic.flat' material):
 *  - box: 1 × 1 × 1 centred
 *  - prism: earth berm / bunker cover, a trapezoid (bottom 1 wide, top 0.34) along z, y ∈ [−0.5, 0.5]
 *  - arch: one slice of a barrel roof shell, x ∈ [−1, 1], y ∈ [0, 1] (springs at y 0), z ∈ [−0.5, 0.5]
 *  - half: a solid D (half disc prism, same outline as the arch): the hangar's back gable
 *  - dish: a radar dish (shallow paraboloid, both faces) of radius 1 facing +z, rim at z 0
 *  - cyl: radius 1, height 1, centred
 */

function nonIndexed(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const n = g.index ? g.toNonIndexed() : g;
  if (n !== g) g.dispose();
  n.deleteAttribute('uv');
  n.computeVertexNormals();
  return n;
}

export function boxGeo(): THREE.BufferGeometry {
  return nonIndexed(new THREE.BoxGeometry(1, 1, 1));
}

export function cylGeo(): THREE.BufferGeometry {
  return nonIndexed(new THREE.CylinderGeometry(1, 1, 1, 12, 1));
}

/** Push a quad (a b c d counter-clockwise seen from outside). */
function quad(out: number[], a: number[], b: number[], c: number[], d: number[]): void {
  out.push(...a, ...b, ...c, ...a, ...c, ...d);
}

export function prismGeo(): THREE.BufferGeometry {
  const t = 0.17;
  const P: number[] = [];
  const v = (x: number, y: number, z: number) => [x, y, z];
  const bl0 = v(-0.5, -0.5, -0.5), br0 = v(0.5, -0.5, -0.5), tr0 = v(t, 0.5, -0.5), tl0 = v(-t, 0.5, -0.5);
  const bl1 = v(-0.5, -0.5, 0.5), br1 = v(0.5, -0.5, 0.5), tr1 = v(t, 0.5, 0.5), tl1 = v(-t, 0.5, 0.5);
  quad(P, tl1, tr1, tr0, tl0); // top
  quad(P, br1, br0, tr0, tr1); // right slope
  quad(P, bl0, bl1, tl1, tl0); // left slope
  quad(P, bl1, br1, tr1, tl1); // front (z+)
  quad(P, br0, bl0, tl0, tr0); // back (z−)
  quad(P, bl0, br0, br1, bl1); // bottom
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.computeVertexNormals();
  return g;
}

const ARCH_SEG = 12;
const ARCH_T = 0.07;

export function archGeo(): THREE.BufferGeometry {
  const P: number[] = [];
  const pt = (a: number, r: number, z: number) => [Math.cos(a) * r, Math.sin(a) * (r === 1 ? 1 : 1 - ARCH_T), z];
  for (let k = 0; k < ARCH_SEG; k++) {
    const a0 = (k / ARCH_SEG) * Math.PI, a1 = ((k + 1) / ARCH_SEG) * Math.PI;
    const ri = 1 - ARCH_T;
    // outer (seen from above / outside): a goes 0 → π = right → left
    quad(P, pt(a0, 1, 0.5), pt(a0, 1, -0.5), pt(a1, 1, -0.5), pt(a1, 1, 0.5));
    // inner (seen from below)
    quad(P, pt(a1, ri, 0.5), pt(a1, ri, -0.5), pt(a0, ri, -0.5), pt(a0, ri, 0.5));
    // slice faces
    quad(P, pt(a0, ri, 0.5), pt(a0, 1, 0.5), pt(a1, 1, 0.5), pt(a1, ri, 0.5));
    quad(P, pt(a1, ri, -0.5), pt(a1, 1, -0.5), pt(a0, 1, -0.5), pt(a0, ri, -0.5));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.computeVertexNormals();
  return g;
}

export function halfGeo(): THREE.BufferGeometry {
  const P: number[] = [];
  const pt = (a: number, z: number) => [Math.cos(a), Math.sin(a), z];
  for (let k = 0; k < ARCH_SEG; k++) {
    const a0 = (k / ARCH_SEG) * Math.PI, a1 = ((k + 1) / ARCH_SEG) * Math.PI;
    quad(P, pt(a0, 0.5), pt(a0, -0.5), pt(a1, -0.5), pt(a1, 0.5));
    // caps (fans from the centre of the base line)
    P.push(0, 0, 0.5, ...pt(a0, 0.5), ...pt(a1, 0.5));
    P.push(0, 0, -0.5, ...pt(a1, -0.5), ...pt(a0, -0.5));
  }
  quad(P, [-1, 0, 0.5], [-1, 0, -0.5], [1, 0, -0.5], [1, 0, 0.5]); // floor
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.computeVertexNormals();
  return g;
}

export function dishGeo(): THREE.BufferGeometry {
  // closed lathe profile: the concave front from the centre to the rim, then back along the convex rear
  const pts: THREE.Vector2[] = [];
  const N = 7, depth = 0.28, back = 0.06;
  for (let i = 0; i <= N; i++) {
    const r = Math.max(0.001, i / N);
    pts.push(new THREE.Vector2(r, -depth * (1 - r * r)));
  }
  for (let i = N; i >= 0; i--) {
    const r = Math.max(0.001, i / N);
    pts.push(new THREE.Vector2(r * 0.98, -depth * (1 - r * r) - back));
  }
  pts.reverse(); // rear outward, then the concave front inward: three's lathe faces then point away from the shell
  const lathe = new THREE.LatheGeometry(pts, 14);
  lathe.rotateX(Math.PI / 2); // lathe axis y → z (front toward +z)
  return nonIndexed(lathe);
}

// ─────────────────────────────── S09-b fence + far silhouette (vertex colours) ───────────────────────────────
const _col = new THREE.Color();

/** A box (centre, size, optional rotation about x) with a flat vertex colour, non-indexed, no uv. */
function vcBox(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color: number, rx = 0, ry = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(sx, sy, sz).toNonIndexed();
  g.deleteAttribute('uv');
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  g.translate(cx, cy, cz);
  return paint(g, color);
}

function paint(g: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
  const n = g.getAttribute('position').count;
  const c = new Float32Array(n * 3);
  _col.setHex(color);
  for (let i = 0; i < n; i++) {
    c[i * 3] = _col.r;
    c[i * 3 + 1] = _col.g;
    c[i * 3 + 2] = _col.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

/** A double-sided vertical quad in the x-y plane from (x0, y0) to (x1, y1) at z 0. */
function vcSheet(x0: number, y0: number, x1: number, y1: number, color: number): THREE.BufferGeometry {
  const P = [x0, y0, 0, x1, y0, 0, x1, y1, 0, x0, y0, 0, x1, y1, 0, x0, y1, 0, x1, y0, 0, x0, y0, 0, x0, y1, 0, x1, y0, 0, x0, y1, 0, x1, y1, 0];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.computeVertexNormals();
  return paint(g, color);
}

function mergeAll(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  return g;
}

/** Fence panel span (m): one panel = a post at x 0 + the bay x ∈ [0, FENCE_SPAN] (scaled to the real length). */
export const FENCE_SPAN = 5;
const POST = 0x6f7570, SCREEN = 0x3f4c36, WIRE = 0x2b2d2a;

/** Near panel: steel post, top rail, green privacy screen on the chain link, 3 barbed-wire strands on a canted arm. */
export function fencePanelGeo(): THREE.BufferGeometry {
  const S = FENCE_SPAN;
  return mergeAll([
    vcBox(0, 1.45, 0, 0.11, 2.9, 0.11, POST),
    vcBox(0, 2.75, -0.2, 0.06, 0.6, 0.06, POST, -0.7),
    vcBox(S / 2, 2.38, 0, S, 0.06, 0.06, POST),
    vcBox(S / 2, 0.1, 0, S, 0.05, 0.05, POST),
    vcSheet(0, 0.12, S, 2.34, SCREEN),
    vcBox(S / 2, 2.58, -0.08, S, 0.03, 0.03, WIRE),
    vcBox(S / 2, 2.76, -0.22, S, 0.03, 0.03, WIRE),
    vcBox(S / 2, 2.94, -0.36, S, 0.03, 0.03, WIRE),
  ]);
}

/** Far panel (> ~220 m): the post + the screen. */
export function fencePanelFarGeo(): THREE.BufferGeometry {
  return mergeAll([vcSheet(-0.06, 0, 0.06, 2.9, POST), vcSheet(0, 0.1, FENCE_SPAN, 2.4, SCREEN)]);
}

/** The gate boom (a unit 1 m long red / white striped bar along +x, pivot at x 0). */
export function boomGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 8; i++) parts.push(vcBox((i + 0.5) / 8, 0, 0, 1 / 8, 1, 1, i % 2 ? 0xf2efe6 : 0xc8473b));
  return mergeAll(parts);
}

/** Far silhouette pieces, site frame (metres, y 0 = pad), vertex colours: what reads from 12–20 km. */
export interface FarPart {
  kind: 'box' | 'arch';
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  yaw: number;
  color: number;
}

/** One merged mesh of every far part (arch = a hangar's barrel roof: x ∈ [−sx, sx], y ∈ [0, sy], length sz). */
export function farSilhouetteGeo(parts: FarPart[]): THREE.BufferGeometry {
  const out: THREE.BufferGeometry[] = [];
  for (const p of parts) {
    let g: THREE.BufferGeometry;
    if (p.kind === 'arch') {
      g = archGeo();
      g.scale(p.sx, p.sy, p.sz);
      g.translate(0, p.y, 0);
    } else {
      g = new THREE.BoxGeometry(p.sx, p.sy, p.sz).toNonIndexed();
      g.deleteAttribute('uv');
      g.deleteAttribute('normal');
      g.translate(0, p.y, 0);
    }
    if (p.yaw) g.rotateY(p.yaw);
    g.translate(p.x, 0, p.z);
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    out.push(paint(g, p.color));
  }
  const g = mergeAll(out);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}
