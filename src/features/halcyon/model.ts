import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * T7-N02 · HALCYON model (original design): a 430 m flat deck with a canted, tapering bow, a slim cream island on the
 * starboard side with a glowing bridge band, a slate hull with a ribbed keel and blue belly lights, six outrigger
 * pods on swept struts (each pod = two ducted lift fans fore / aft, aqua lips), flak mounts on the deck edges.
 * Ship-local frame: +Z = bow, +X = port (left), Y up, origin = centre of mass. Every geometry is non-indexed with
 * flat normals + vertex colours (one shared vc material). The hull is built per SECTION (five: stern, aft, island,
 * fore, bow) so the fall can split it; the intact ship draws one merged copy.
 */

export const DECK_Y = 8;
export const DECK_HW = 48;
export const DECK_Z0 = -212;
export const DECK_Z1 = 216;
/** Five sections (z ranges) for the split: stern, mid-aft, island, mid-fore, bow. */
export const SECTIONS: readonly (readonly [number, number])[] = [
  [-212, -110],
  [-110, -30],
  [-30, 40],
  [40, 115],
  [115, 216],
];
export const SECTION_NAMES = ['stern', 'mid-aft', 'island', 'mid-fore', 'bow'] as const;
/** Pods: 1 port bow, 2 starboard bow, 3 port mid, 4 starboard mid, 5 port stern, 6 starboard stern. */
export const PODS: readonly THREE.Vector3[] = [
  new THREE.Vector3(72, 9, 118),
  new THREE.Vector3(-72, 9, 118),
  new THREE.Vector3(76, 9, 4),
  new THREE.Vector3(-76, 9, 4),
  new THREE.Vector3(72, 9, -128),
  new THREE.Vector3(-72, 9, -128),
];
/** Which section each pod's strut belongs to. */
export const POD_SECTION = [4, 4, 2, 2, 0, 0];
export const POD_LEN = 54;
export const DUCT_R = 12;
/** Fan offsets in the pod frame (fore / aft duct). */
export const FAN_Z = [13.5, -13.5];
/** Flak mounts on the deck edges (ship frame, on the deck). */
export const FLAK: readonly THREE.Vector3[] = [
  new THREE.Vector3(44, DECK_Y, 140),
  new THREE.Vector3(-44, DECK_Y, 140),
  new THREE.Vector3(45, DECK_Y, -5),
  new THREE.Vector3(-26, DECK_Y, 50),
  new THREE.Vector3(44, DECK_Y, -165),
  new THREE.Vector3(-44, DECK_Y, -165),
];
/** Parked jets (x, z, yaw): two rows along the deck edges, noses angled in. */
export const JET_SPOTS: readonly [number, number, number][] = [
  [36, -40, -2.3],
  [36, -68, -2.3],
  [36, -96, -2.3],
  [36, -124, -2.3],
  [-34, -60, 2.3],
  [-34, -88, 2.3],
  [-34, -116, 2.3],
  [-34, -144, 2.3],
];
/** Helicopters on the aft pad corners. */
export const HELI_SPOTS: readonly [number, number, number][] = [
  [26, -190, 0.4],
  [-26, -190, -0.4],
];
/** Catapults (x of the track, z start, z end) on the bow, port and starboard. */
export const CATS: readonly [number, number, number][] = [
  [14, 60, 196],
  [-12, 60, 196],
];
/** The landing strip on the deck: x range, z range (touch down anywhere in it, the wire catches you). */
export const LAND = { x0: -24, x1: 28, z0: -205, z1: 150 };
/** Island block (for colliders / cams): x, z ranges and top. */
export const ISLAND = { x0: -42, x1: -30, z0: -28, z1: 28, top: 50 };

/** Deck half-width at z (canted, tapering bow; rounded stern corners). */
export function deckHalfW(z: number): number {
  if (z > 150) return DECK_HW - ((z - 150) / (DECK_Z1 - 150)) * (DECK_HW - 14);
  if (z < -200) return DECK_HW - ((-200 - z) / 12) * 10;
  return DECK_HW;
}

/** Hull half-width (top) at z. */
function hullW(z: number): number {
  if (z > 140) return Math.max(5, 34 - ((z - 140) / 65) * 29);
  if (z < -190) return 34 - ((-190 - z) / 22) * 12;
  return 34;
}

const _c = new THREE.Color();

/** Colours (pastel coastal art-deco, steel). */
export const COL = {
  hull: 0x5d6b7e,
  hullDark: 0x47505e,
  deck: 0x3c4048,
  deckEdge: 0x2f3239,
  white: 0xe9e6dc,
  butter: 0xffe39a,
  coral: 0xff7a6b,
  cream: 0xfff4e0,
  island: 0xf1e6d2,
  glass: 0x26323f,
  strut: 0x8a93a0,
  pod: 0xefe6d6,
  podDark: 0x9aa3ae,
  aqua: 0x5cc8d6,
  fan: 0xd8dde3,
  hub: 0x3a3f46,
  flak: 0x707a86,
  barrel: 0x2c3036,
};

class Geo {
  readonly parts: THREE.BufferGeometry[] = [];

  /** Paint a geometry (non-indexed) and keep it. */
  add(g: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
    const ng = g.index ? g.toNonIndexed() : g;
    if (ng !== g) g.dispose();
    for (const a of Object.keys(ng.attributes)) if (a !== 'position') ng.deleteAttribute(a);
    ng.computeVertexNormals();
    const n = ng.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    _c.setHex(color);
    for (let i = 0; i < n; i++) {
      col[i * 3] = _c.r;
      col[i * 3 + 1] = _c.g;
      col[i * 3 + 2] = _c.b;
    }
    ng.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.parts.push(ng);
    return ng;
  }

  /** Axis box (centre, size). */
  box(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color: number, rotY = 0): void {
    const g = new THREE.BoxGeometry(sx, sy, sz);
    if (rotY) g.rotateY(rotY);
    g.translate(cx, cy, cz);
    this.add(g, color);
  }

  /** A box from a to b (width w, height h): struts, beams, barrels. */
  beam(a: THREE.Vector3, b: THREE.Vector3, w: number, h: number, color: number): void {
    const len = a.distanceTo(b);
    const g = new THREE.BoxGeometry(w, h, len);
    const m = new THREE.Matrix4().lookAt(b, a, new THREE.Vector3(0, 1, 0));
    m.setPosition((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
    g.applyMatrix4(m);
    this.add(g, color);
  }

  /**
   * A hexahedron along Z: from z0 to z1, top half-width wt0 → wt1 at y1, bottom half-width wb0 → wb1 at y0, centred
   * on x = cx. Six quads, flat shaded.
   */
  hex(z0: number, z1: number, wt0: number, wt1: number, wb0: number, wb1: number, y0: number, y1: number, color: number, cx = 0): void {
    const P = [
      [cx + wb0, y0, z0], [cx - wb0, y0, z0], [cx - wt0, y1, z0], [cx + wt0, y1, z0], // back (z0): 0..3
      [cx + wb1, y0, z1], [cx - wb1, y0, z1], [cx - wt1, y1, z1], [cx + wt1, y1, z1], // front (z1): 4..7
    ];
    // quads (counter-clockwise seen from outside)
    const Q = [
      [3, 2, 6, 7], // top
      [0, 4, 5, 1], // bottom
      [0, 3, 7, 4], // port (+x)
      [1, 5, 6, 2], // starboard (−x)
      [4, 7, 6, 5], // front
      [0, 1, 2, 3], // back
    ];
    const pos: number[] = [];
    for (const q of Q) {
      const a = P[q[0]], b = P[q[1]], c = P[q[2]], d = P[q[3]];
      pos.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    this.add(g, color);
  }

  cyl(cx: number, cy: number, cz: number, r: number, h: number, color: number, seg = 12, open = false): void {
    const g = new THREE.CylinderGeometry(r, r, h, seg, 1, open);
    g.translate(cx, cy, cz);
    this.add(g, color);
  }

  merged(): THREE.BufferGeometry {
    const g = mergeGeometries(this.parts, false) ?? new THREE.BoxGeometry(1, 1, 1);
    for (const p of this.parts) p.dispose();
    this.parts.length = 0;
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

/** Breakpoints of the hull / deck profile (z). */
const ZB = [-212, -200, -190, -170, -150, -110, -30, 40, 115, 130, 140, 150, 170, 190, 205, 216];

function slices(z0: number, z1: number): [number, number][] {
  const out: [number, number][] = [];
  const pts = [z0, ...ZB.filter((z) => z > z0 && z < z1), z1];
  for (let i = 0; i < pts.length - 1; i++) out.push([pts[i], pts[i + 1]]);
  return out;
}

/** The hull + deck + island + struts of section s (0 stern … 4 bow). */
function buildSection(G: Geo, s: number): void {
  const [z0, z1] = SECTIONS[s];
  for (const [a, b] of slices(z0, z1)) {
    // deck slab with a dark edge
    const da = deckHalfW(a), db = deckHalfW(b);
    G.hex(a, b, da, db, da - 1.5, db - 1.5, DECK_Y - 3, DECK_Y, COL.deck);
    G.hex(a, b, da + 0.4, db + 0.4, da + 0.4, db + 0.4, DECK_Y - 3.6, DECK_Y - 2.4, COL.deckEdge);
    // hull: wide top, narrower bottom (a flattened hexagonal section)
    const ha = hullW(a), hb = hullW(b);
    if (ha > 2 || hb > 2) {
      G.hex(a, b, ha, hb, ha * 0.62, hb * 0.62, -14, DECK_Y - 3, COL.hull);
      // keel (ribbed belly) along the middle
      const ka = a > -150 && a < 130 ? 14 : 8, kb = b > -150 && b < 130 ? 14 : 8;
      if (b > -196 && a < 196) G.hex(a, b, ka, kb, ka * 0.7, kb * 0.7, -22, -14, COL.hullDark);
      // sponson ledge under the deck edge
      G.hex(a, b, Math.min(da - 2, ha + 8), Math.min(db - 2, hb + 8), ha, hb, -1, DECK_Y - 3.2, COL.hullDark);
    }
    // deck markings: the landing centreline (dashes), edge stripes
    for (let z = Math.ceil(a / 18) * 18; z + 9 < b; z += 18) if (z > LAND.z0 && z < LAND.z1) G.box(2, DECK_Y + 0.03, z + 4.5, 1.2, 0.06, 9, COL.white);
    if (b - a > 2) {
      G.hex(a, b, 1, 1, 1, 1, DECK_Y, DECK_Y + 0.05, COL.butter, deckHalfW((a + b) / 2) - 3);
      G.hex(a, b, 1, 1, 1, 1, DECK_Y, DECK_Y + 0.05, COL.butter, -deckHalfW((a + b) / 2) + 3);
    }
  }
  // belly ribs
  for (let z = Math.ceil(z0 / 16) * 16; z < z1; z += 16) {
    if (z < -196 || z > 196) continue;
    const w = hullW(z) * 0.62;
    G.box(0, -14.4, z, w * 2 + 0.4, 0.9, 1.4, COL.hullDark);
  }
  // catapult tracks (bow)
  for (const [x, ca, cb] of CATS) {
    const a = Math.max(z0, ca), b = Math.min(z1, cb);
    if (b > a) G.box(x, DECK_Y + 0.04, (a + b) / 2, 0.9, 0.08, b - a, COL.butter);
  }
  // aft helipads: H in a square
  if (s === 0) {
    for (const [x, z] of HELI_SPOTS) {
      G.box(x, DECK_Y + 0.03, z, 22, 0.05, 0.8, COL.white);
      G.box(x, DECK_Y + 0.03, z, 0.8, 0.05, 22, COL.white);
      G.box(x - 4, DECK_Y + 0.05, z, 0.9, 0.06, 7, COL.butter);
      G.box(x + 4, DECK_Y + 0.05, z, 0.9, 0.06, 7, COL.butter);
      G.box(x, DECK_Y + 0.05, z, 8, 0.06, 0.9, COL.butter);
    }
  }
  // flak bases
  for (const f of FLAK) if (f.z >= z0 && f.z < z1) G.cyl(f.x, DECK_Y + 0.7, f.z, 3.2, 1.4, COL.flak, 10);
  // struts + strut-end fairings for the pods of this section
  for (let i = 0; i < 6; i++) {
    if (POD_SECTION[i] !== s) continue;
    const p = PODS[i];
    const sx = Math.sign(p.x);
    const inner = new THREE.Vector3(sx * 30, 0, p.z + 14);
    const outer = new THREE.Vector3(p.x - sx * 9, p.y - 1, p.z - 6);
    G.beam(inner, outer, 5, 3.2, COL.strut);
    G.beam(new THREE.Vector3(sx * 32, -8, p.z + 6), new THREE.Vector3(p.x - sx * 10, p.y - 3.5, p.z - 12), 3, 2.2, COL.strut);
    G.beam(new THREE.Vector3(sx * 40, DECK_Y - 1.5, p.z + 20), new THREE.Vector3(p.x - sx * 9, p.y + 1.5, p.z + 4), 2.4, 1.6, COL.strut);
  }
  // the island (section 2)
  if (s === 2) {
    const I = ISLAND;
    const cx = (I.x0 + I.x1) / 2;
    G.hex(I.z0, I.z1, 6, 6, 6, 6, DECK_Y, 30, COL.island, cx);
    G.hex(I.z0 + 4, I.z1, 6.1, 6.1, 6.1, 6.1, 27.5, 29.5, COL.coral, cx);
    G.hex(I.z0 + 8, I.z1 - 6, 4.2, 4.6, 4.6, 4.6, 30, 42, COL.island, cx);
    // the bridge band overhangs (glass + glow in the lights mesh)
    G.hex(I.z0 + 3, I.z1 - 2, 5.6, 6, 5.2, 5.6, 42, 46.5, COL.glass, cx);
    G.hex(I.z0 + 8, I.z1 - 8, 4.2, 4.2, 4.2, 4.2, 46.5, 50, COL.island, cx);
    G.cyl(cx, 58, 2, 0.7, 16, COL.podDark, 6);
    G.box(cx, 61, 2, 9, 0.7, 1.2, COL.podDark);
    G.box(cx, 64.5, 2, 1.2, 0.6, 6, COL.podDark);
    // funnel-less exhaust grilles + a coral fin on the aft end (the ship's signature)
    G.hex(I.z0 - 6, I.z0, 0.6, 0.6, 0.6, 0.6, DECK_Y, 36, COL.coral, cx);
  }
}

/** The glowing bits of section s (MeshBasic, toneMapped off): belly lights, deck edge lights, bridge band, strobes. */
function buildLights(G: Geo, s: number): void {
  const [z0, z1] = SECTIONS[s];
  for (let z = Math.ceil(z0 / 20) * 20; z < z1; z += 20) {
    if (z > -196 && z < 196) {
      G.box(9, -22.2, z, 1.4, 0.5, 1.4, 0x3d9bff);
      G.box(-9, -22.2, z, 1.4, 0.5, 1.4, 0x3d9bff);
    }
    const w = deckHalfW(z);
    G.box(w - 0.6, DECK_Y + 0.25, z, 0.7, 0.5, 0.7, 0x9fd8ff);
    G.box(-w + 0.6, DECK_Y + 0.25, z, 0.7, 0.5, 0.7, 0x9fd8ff);
  }
  // landing centreline lights
  for (let z = Math.ceil(z0 / 12) * 12; z < z1; z += 12) if (z > LAND.z0 && z < LAND.z1) G.box(-2.5, DECK_Y + 0.1, z, 0.5, 0.2, 0.5, 0xfff1c8);
  for (let i = 0; i < 6; i++) {
    if (POD_SECTION[i] !== s) continue;
    const p = PODS[i];
    const sx = Math.sign(p.x);
    G.box(p.x - sx * 9.5, p.y - 0.6, p.z - 6, 1.2, 1.2, 1.2, sx > 0 ? 0xff3030 : 0x30ff60);
  }
  if (s === 2) {
    const I = ISLAND;
    const cx = (I.x0 + I.x1) / 2;
    // the bridge band: a ring of warm windows
    G.hex(I.z0 + 3.4, I.z1 - 2.4, 6.05, 6.05, 5.65, 5.65, 43.4, 44.8, 0xffd9a0, cx);
    G.box(cx, 66.2, 2, 1.1, 1.1, 1.1, 0xffffff);
    G.box(cx - 6.2, 20, 0, 0.3, 9, 30, 0x7fd6ff);
  }
  if (s === 4) G.box(0, DECK_Y + 0.4, 214, 1.2, 0.8, 1.2, 0xffffff);
  if (s === 0) G.box(0, DECK_Y + 0.4, -211, 1.2, 0.8, 1.2, 0xffffff);
}

/** A pod (pod frame: centre between its two ducts): shroud rings, keel spine, fairings, stators, hubs. */
function buildPod(): THREE.BufferGeometry {
  const G = new Geo();
  for (const fz of FAN_Z) {
    G.cyl(0, 0, fz, DUCT_R + 0.6, 6, COL.pod, 20, true);
    G.cyl(0, 0, fz, DUCT_R - 0.2, 6, COL.podDark, 20, true);
    const lip = new THREE.TorusGeometry(DUCT_R + 0.2, 0.75, 5, 20);
    lip.rotateX(Math.PI / 2);
    lip.translate(0, 3.1, fz);
    G.add(lip, COL.aqua);
    G.box(0, -1.5, fz, DUCT_R * 2, 0.6, 1.1, COL.podDark);
    G.box(0, -1.5, fz, 1.1, 0.6, DUCT_R * 2, COL.podDark);
    G.cyl(0, -0.4, fz, 1.8, 3.6, COL.hub, 8);
  }
  // keel spine with nose / tail fairings
  G.hex(-POD_LEN / 2, POD_LEN / 2, 2.4, 2.4, 1.6, 1.6, -6, -2.6, COL.pod);
  G.hex(POD_LEN / 2, POD_LEN / 2 + 9, 2.4, 0.4, 1.6, 0.3, -6, -2.6, COL.aqua);
  G.hex(-POD_LEN / 2 - 6, -POD_LEN / 2, 0.4, 2.4, 0.3, 1.6, -6, -2.6, COL.pod);
  // side rails joining the two rings
  G.box(DUCT_R + 0.4, 0, 0, 1.6, 4, 6, COL.pod);
  G.box(-DUCT_R - 0.4, 0, 0, 1.6, 4, 6, COL.pod);
  return G.merged();
}

/** A fan rotor (fan frame, horizontal): seven pitched blades. */
function buildFan(): THREE.BufferGeometry {
  const G = new Geo();
  const n = 7;
  for (let k = 0; k < n; k++) {
    const g = new THREE.BoxGeometry(1.9, 0.22, DUCT_R - 2.4);
    g.rotateZ(0.32);
    g.translate(0, 0, (DUCT_R - 2.4) / 2 + 1.6);
    g.rotateY((k / n) * Math.PI * 2);
    G.add(g, COL.fan);
  }
  G.cyl(0, 0, 0, 1.7, 1.2, COL.hub, 8);
  return G.merged();
}

/** Flak turret head (pivot frame: yaw about Y, barrels along +Z). */
function buildFlak(): THREE.BufferGeometry {
  const G = new Geo();
  G.hex(-2.2, 2.2, 1.6, 1.2, 2, 2, 0, 2.2, COL.flak);
  G.box(0.55, 1.3, 4, 0.45, 0.45, 5.5, COL.barrel);
  G.box(-0.55, 1.3, 4, 0.45, 0.45, 5.5, COL.barrel);
  G.box(0, 2.3, -0.6, 1.4, 0.4, 1.6, COL.podDark);
  return G.merged();
}

/** A parked helicopter (simple deck model; the real ones launch through P05's spawnable). */
function buildHeli(): THREE.BufferGeometry {
  const G = new Geo();
  G.hex(-2.6, 3.2, 1.2, 0.8, 1.1, 0.9, 0.6, 2.9, 0x55606c);
  G.hex(3.2, 4.4, 0.8, 0.2, 0.9, 0.3, 0.8, 2.6, 0x2c3a47);
  G.hex(-9.5, -2.6, 0.25, 0.5, 0.25, 0.5, 1.6, 2.4, 0x55606c);
  G.box(0, 3.15, 0, 0.5, 0.4, 0.5, COL.hub);
  G.box(0, 3.4, 0, 13, 0.1, 0.5, 0x22262b);
  G.box(0, 3.4, 0, 0.5, 0.1, 13, 0x22262b);
  G.box(0.9, 0.2, 0.3, 0.15, 0.2, 5, COL.hub);
  G.box(-0.9, 0.2, 0.3, 0.15, 0.2, 5, COL.hub);
  G.box(-9.3, 2.6, 0, 0.1, 2.4, 0.4, COL.coral);
  return G.merged();
}

/** Deck crew figure (yellow vest, origin at the feet). */
function buildCrew(): THREE.BufferGeometry {
  const G = new Geo();
  G.box(0, 0.45, 0, 0.42, 0.9, 0.3, 0x30343a);
  G.box(0, 1.25, 0, 0.5, 0.72, 0.34, 0xffd23a);
  G.box(0, 1.8, 0, 0.26, 0.28, 0.26, 0xe0b48c);
  G.box(0.36, 1.2, 0, 0.14, 0.62, 0.14, 0xffd23a);
  G.box(-0.36, 1.2, 0, 0.14, 0.62, 0.14, 0xffd23a);
  return G.merged();
}

/** The far impostor: ~150 triangles of deck, hull, island and pods. */
function buildImpostor(): THREE.BufferGeometry {
  const G = new Geo();
  G.hex(-212, 150, DECK_HW, DECK_HW, DECK_HW - 2, DECK_HW - 2, DECK_Y - 3, DECK_Y, COL.deck);
  G.hex(150, 216, DECK_HW, 14, DECK_HW - 2, 12, DECK_Y - 3, DECK_Y, COL.deck);
  G.hex(-205, 140, 34, 34, 21, 21, -14, DECK_Y - 3, COL.hull);
  G.hex(140, 205, 34, 5, 21, 3, -14, DECK_Y - 3, COL.hull);
  G.hex(-150, 130, 14, 14, 10, 10, -22, -14, COL.hullDark);
  G.hex(ISLAND.z0, ISLAND.z1, 6, 5, 6, 6, DECK_Y, 50, COL.island, (ISLAND.x0 + ISLAND.x1) / 2);
  for (const p of PODS) {
    G.hex(p.z - POD_LEN / 2, p.z + POD_LEN / 2, DUCT_R + 0.6, DUCT_R + 0.6, DUCT_R, DUCT_R, p.y - 3, p.y + 3, COL.pod, p.x);
    const sx = Math.sign(p.x);
    G.beam(new THREE.Vector3(sx * 30, 0, p.z + 14), new THREE.Vector3(p.x - sx * 9, p.y - 1, p.z - 6), 5, 3.2, COL.strut);
  }
  return G.merged();
}

export interface HalcyonKit {
  intact: THREE.BufferGeometry;
  sections: THREE.BufferGeometry[];
  lights: THREE.BufferGeometry[];
  lightsIntact: THREE.BufferGeometry;
  pod: THREE.BufferGeometry;
  fan: THREE.BufferGeometry;
  flak: THREE.BufferGeometry;
  heli: THREE.BufferGeometry;
  crew: THREE.BufferGeometry;
  impostor: THREE.BufferGeometry;
}

/** Build every geometry once (≈ 25 ms; run through ctx.tasks / behind the loading bar). */
export function buildKit(): HalcyonKit {
  const sections: THREE.BufferGeometry[] = [];
  const lights: THREE.BufferGeometry[] = [];
  for (let s = 0; s < SECTIONS.length; s++) {
    const G = new Geo();
    buildSection(G, s);
    sections.push(G.merged());
    const L = new Geo();
    buildLights(L, s);
    lights.push(L.merged());
  }
  const intact = mergeGeometries(sections, false) ?? sections[0].clone();
  intact.computeBoundingSphere();
  const lightsIntact = mergeGeometries(lights, false) ?? lights[0].clone();
  lightsIntact.computeBoundingSphere();
  return { intact, sections, lights, lightsIntact, pod: buildPod(), fan: buildFan(), flak: buildFlak(), heli: buildHeli(), crew: buildCrew(), impostor: buildImpostor() };
}

/** Centre (ship frame) of section s: its z middle, a bit under the deck. */
export function sectionCentre(s: number, out: THREE.Vector3): THREE.Vector3 {
  const [a, b] = SECTIONS[s];
  return out.set(s === 2 ? -4 : 0, -4, (a + b) / 2);
}
