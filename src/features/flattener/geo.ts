import * as THREE from 'three';
import { Geo } from '../colossus/geo';
import type { RollerSize } from './types';

/**
 * T6-N10 · Flattener / Tamper geometry (procedural, vertex colours, one material). Local frame: +Z forward, +X left,
 * origin on the ground under the front drum's contact line. Per size: `drum` (centred on its axle, axis X: it spins
 * about X), `front` (yoke, scraper bar), `rear` (pivot at the joint, the cab tower / tamper body, articulates about Y),
 * `win` (window panes for the emissive night pass, same frame as rear), and for the tamper a second drum (`rearDrum`
 * position). Built once per size, shared by every machine of that size.
 */

export const COL = {
  yellow: 0xffcf4a,
  yellowD: 0xe0a92a,
  black: 0x1d1d22,
  steel: 0x8b9099,
  steelD: 0x4b4f57,
  cream: 0xfff4e0,
  coral: 0xff7a6b,
  glass: 0x2b3a4a,
  brass: 0xd4a84a,
  red: 0xb8302a,
  rubber: 0x2a2a2e,
} as const;

export interface RollerDims {
  R: number;
  W: number;
  /** Joint (articulation pivot) z, rear drum / rear axle z (contact, negative), rear axle radius. */
  jointZ: number;
  rearZ: number;
  rearR: number;
  /** Stack tops (rear frame, before articulation) for smoke; whistle position; cab eye (rear frame). */
  stacks: THREE.Vector3[];
  whistle: THREE.Vector3;
  eye: THREE.Vector3;
  /** Body boxes (rear frame): centre + half extents (colliders). */
  boxes: { c: THREE.Vector3; h: THREE.Vector3 }[];
  /** Overall height / length for the camera. */
  height: number;
  length: number;
}

export const DIMS: Record<RollerSize, RollerDims> = {
  mega: {
    R: 11, W: 48, jointZ: -17, rearZ: -44, rearR: 5.2,
    stacks: [new THREE.Vector3(9, 50, -44), new THREE.Vector3(-9, 50, -44)],
    whistle: new THREE.Vector3(0, 45, -28),
    eye: new THREE.Vector3(0, 37, -24),
    boxes: [
      { c: new THREE.Vector3(0, 8, -33), h: new THREE.Vector3(15, 4.5, 16) },
      { c: new THREE.Vector3(0, 20, -31), h: new THREE.Vector3(12, 8, 10) },
      { c: new THREE.Vector3(0, 33, -27), h: new THREE.Vector3(8.5, 6, 7) },
    ],
    height: 52, length: 62,
  },
  tamper: {
    R: 1.05, W: 2.1, jointZ: -1.7, rearZ: -3.4, rearR: 1.05,
    stacks: [new THREE.Vector3(0.6, 3.45, -3.3)],
    whistle: new THREE.Vector3(-0.5, 3.25, -3.6),
    eye: new THREE.Vector3(0, 3.1, -2.6),
    boxes: [{ c: new THREE.Vector3(0, 2.0, -2.8), h: new THREE.Vector3(1.0, 0.5, 1.5) }],
    height: 4.1, length: 5.6,
  },
};

const _n = new THREE.Vector3();
const _c = new THREE.Color();

function quad(g: Geo, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, n: THREE.Vector3, color: number): void {
  _c.setHex(color);
  const P = g.pos, N = g.nrm, C = g.col;
  for (const v of [a, b, c, a, c, d]) {
    P.push(v.x, v.y, v.z);
    N.push(n.x, n.y, n.z);
    C.push(_c.r, _c.g, _c.b);
  }
}

/**
 * A drum about the X axis (centre at the origin): rim quads (segs × rings) painted butter yellow with black chevrons
 * marching round both shoulders, a polished steel band in the middle; end discs with a dark hub, spokes and bolts.
 */
function drum(g: Geo, R: number, W: number, segs: number, rings: number, chevrons: boolean): void {
  const a0 = new THREE.Vector3(), a1 = new THREE.Vector3(), b0 = new THREE.Vector3(), b1 = new THREE.Vector3();
  for (let i = 0; i < segs; i++) {
    const t0 = (i / segs) * Math.PI * 2, t1 = ((i + 1) / segs) * Math.PI * 2;
    const tm = (t0 + t1) / 2;
    _n.set(0, Math.sin(tm), Math.cos(tm));
    for (let k = 0; k < rings; k++) {
      const x0 = -W / 2 + (k / rings) * W, x1 = -W / 2 + ((k + 1) / rings) * W;
      const xm = (x0 + x1) / 2;
      let col: number = COL.yellow;
      const edge = Math.abs(xm) / (W / 2);
      if (chevrons && edge > 0.55) {
        // V chevrons pointing toward the travel direction, mirrored on both shoulders
        const f = (((i / segs) * 16 + Math.abs(xm) / (W * 0.08)) % 1 + 1) % 1;
        if (f < 0.42) col = COL.black;
      } else if (edge < 0.22) col = 0xc9ccd1; // the polished ironing band
      if (edge > 0.96) col = COL.yellowD;
      a0.set(x0, Math.sin(t0) * R, Math.cos(t0) * R);
      a1.set(x1, Math.sin(t0) * R, Math.cos(t0) * R);
      b0.set(x0, Math.sin(t1) * R, Math.cos(t1) * R);
      b1.set(x1, Math.sin(t1) * R, Math.cos(t1) * R);
      quad(g, a0, a1, b1, b0, _n, col);
    }
  }
  // end discs (fans) + hub + spokes
  for (const s of [-1, 1]) {
    const x = (s * W) / 2;
    _n.set(s, 0, 0);
    const c0 = new THREE.Vector3(x, 0, 0);
    for (let i = 0; i < segs; i++) {
      const t0 = (i / segs) * Math.PI * 2, t1 = ((i + 1) / segs) * Math.PI * 2;
      a0.set(x, Math.sin(t0) * R, Math.cos(t0) * R);
      b0.set(x, Math.sin(t1) * R, Math.cos(t1) * R);
      const col = i % 4 < 2 ? COL.yellowD : COL.yellow;
      if (s > 0) quad(g, c0, b0, a0, a0, _n, col);
      else quad(g, c0, a0, b0, b0, _n, col);
    }
    const hubR = R * 0.22;
    g.box(x + s * R * 0.03, 0, 0, R * 0.04, hubR, hubR, COL.black, 0, 0, 0);
    g.box(x + s * R * 0.03, 0, 0, R * 0.04, hubR, hubR, COL.black, Math.PI / 4, 0, 0);
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      g.box(x + s * R * 0.02, Math.sin(a) * R * 0.58, Math.cos(a) * R * 0.58, R * 0.02, R * 0.06, R * 0.36, COL.steelD, a, 0, 0);
    }
    g.box(x + s * R * 0.07, 0, 0, R * 0.05, R * 0.08, R * 0.08, COL.brass);
  }
}

function buildMega(): { drum: THREE.BufferGeometry; front: THREE.BufferGeometry; rear: THREE.BufferGeometry; win: THREE.BufferGeometry } {
  const D = DIMS.mega;
  const R = D.R, W = D.W;
  // drum
  const gd = new Geo(11, 0);
  gd.rust = 0;
  drum(gd, R, W, 56, 24, true);
  // front: yoke arms from the hubs back to the joint, a top girder, the scraper bar behind the drum
  const gf = new Geo(12, 0);
  gf.rust = 0.03;
  const hx = W / 2 + 1.6;
  for (const s of [-1, 1]) {
    gf.beam(s * hx, R, 0, s * 14, R - 1, D.jointZ, 2.6, 4.2, COL.yellow);
    gf.box(s * hx, R, 0, 1.4, 2.6, 2.6, COL.black);
    gf.beam(s * hx, R + 3, 0, s * hx, R * 2 + 2.5, -3, 2, 2, COL.yellowD);
    // chevron plates on the arms
    for (let k = 0; k < 4; k++) gf.box(s * (hx + 0.2 - k * 1.9), R - 0.2 - k * 0.1, -3 - k * 3.3, 0.5, 1.6, 0.9, k & 1 ? COL.black : COL.yellow, 0, 0.35 * s, 0);
  }
  gf.beam(-hx, R * 2 + 2.5, -3, hx, R * 2 + 2.5, -3, 2.4, 2.4, COL.yellow);
  gf.box(0, R * 2 + 4.2, -3, 10, 1.2, 1.2, COL.black);
  // scraper bar (cleans the drum) and its bracket
  gf.box(0, 2.2, -R + 0.4, W / 2, 0.6, 0.6, COL.steelD, 0.5, 0, 0);
  for (const s of [-1, 1]) gf.beam(s * (W / 2 - 1), 2.2, -R + 0.4, s * 14, R - 2, D.jointZ, 1, 1, COL.steelD);
  // the joint: a turntable
  gf.box(0, R - 1, D.jointZ, 6, 1.6, 3, COL.black);
  // rear: chassis, rear tyres, stepped six-storey tower leaning forward, stacks, whistle, ladders, lamps
  const gr = new Geo(13, 0);
  gr.rust = 0.02;
  const jz = D.jointZ;
  gr.box(0, 8, -33, 15, 4.2, 16, COL.yellow);
  gr.box(0, 3.4, -33, 13, 0.5, 15, COL.black);
  for (let k = 0; k < 10; k++) gr.box(15.2, 8, -46 + k * 3.1, 0.2, 3.6, 0.75, COL.black, 0, 0, 0.55);
  for (let k = 0; k < 10; k++) gr.box(-15.2, 8, -46 + k * 3.1, 0.2, 3.6, 0.75, COL.black, 0, 0, -0.55);
  gr.box(0, 9, jz - 1.5, 6, 2.2, 2.5, COL.yellowD);
  for (const s of [-1, 1]) {
    // rear tyres
    for (let k = 0; k < 10; k++) {
      const a = (k / 10) * Math.PI;
      gr.box(s * 17.6, D.rearR, D.rearZ, 2.4, D.rearR * 0.98, D.rearR * 0.35, COL.rubber, a, 0, 0);
    }
    gr.box(s * 20.05, D.rearR, D.rearZ, 0.1, 2, 2, COL.yellow);
    gr.box(s * 16, D.rearR, D.rearZ, 1.2, 0.8, 0.8, COL.black);
    gr.box(s * 17.6, D.rearR * 2 + 0.6, D.rearZ, 2.8, 0.3, D.rearR * 1.1, COL.yellowD);
    // jacks (hydraulic legs folded along the chassis)
    gr.box(s * 15.9, 5.5, D.rearZ + 7, 0.9, 3, 0.9, COL.steel);
    gr.box(s * 15.9, 2.2, D.rearZ + 7, 1.8, 0.4, 1.8, COL.black);
  }
  // the tower: 6 storeys, each smaller and further forward (it leans into the drive)
  const win = new Geo(14, 0);
  win.rust = 0;
  for (let k = 0; k < 6; k++) {
    const y = 12.3 + k * 4;
    const hw = 12.5 - k * 0.9, hd = 9 - k * 0.5;
    const cz = -31 + k * 1.3;
    gr.box(0, y + 1.6, cz, hw, 1.6, hd, k === 5 ? COL.cream : k & 1 ? COL.cream : 0xfff0d2);
    gr.box(0, y + 3.6, cz, hw + 0.4, 0.4, hd + 0.4, k === 5 ? COL.coral : COL.yellowD);
    // window band: dark glass on the hull, lit panes in the night mesh
    gr.box(0, y + 1.8, cz + hd + 0.05, hw - 0.6, 1, 0.08, COL.glass);
    for (const s of [-1, 1]) gr.box(s * (hw + 0.05), y + 1.8, cz, 0.08, 1, hd - 0.8, COL.glass);
    for (let w = 0; w < 6; w++) {
      if ((w + k) % 3 === 1) continue;
      const wx = -hw + 1.6 + ((2 * hw - 3.2) * w) / 5;
      win.box(wx, y + 1.8, cz + hd + 0.14, 0.75, 0.8, 0.05, 0xffe7b0);
    }
  }
  // the cab on top: wraparound glass, a coral roof, the brass whistle and two lamps
  gr.box(0, 36.8, -26.5, 7.5, 2.2, 6, COL.glass);
  gr.box(0, 39.3, -26.5, 8.2, 0.35, 6.7, COL.coral);
  gr.box(0, 40.2, -28, 1, 0.6, 1, COL.brass);
  gr.box(0, 42.4, -28, 0.55, 1.8, 0.55, COL.brass);
  gr.box(0, 44.4, -28, 0.8, 0.35, 0.8, COL.brass);
  gr.box(0, 44.9, -28, 0.4, 0.25, 0.4, COL.brass);
  for (const s of [-1, 1]) {
    gr.box(s * 6.6, 39.9, -21.2, 0.6, 0.4, 0.4, COL.steel);
    win.box(s * 6.6, 39.9, -20.75, 0.45, 0.3, 0.05, 0xfff6d8);
  }
  win.box(0, 36.8, -20.43, 7.2, 1.9, 0.05, 0xbfe0ff);
  // ladders up the back, a railing
  for (let k = 0; k < 24; k++) gr.box(10.5, 12.6 + k * 1, -40, 0.7, 0.06, 0.06, COL.steelD);
  for (const s of [-1, 1]) gr.box(10.5 + s * 0.7, 24.5, -40, 0.06, 12, 0.06, COL.steelD);
  // smoke stacks (with red bands) and their brackets
  for (const p of D.stacks) {
    gr.box(p.x, 30, p.z, 1.3, 20, 1.3, COL.black);
    gr.box(p.x, 30, p.z, 1.3, 20, 1.3, COL.black, 0, Math.PI / 4, 0);
    gr.box(p.x, 45, p.z, 1.45, 1.1, 1.45, COL.red);
    gr.box(p.x, 49.4, p.z, 1.6, 0.6, 1.6, COL.steelD);
    gr.beam(p.x, 30, p.z, p.x * 0.5, 22, -38, 0.5, 0.5, COL.steelD);
  }
  return { drum: gd.toGeometry(), front: gf.toGeometry(), rear: gr.toGeometry(), win: win.toGeometry() };
}

function buildTamper(): { drum: THREE.BufferGeometry; front: THREE.BufferGeometry; rear: THREE.BufferGeometry; win: THREE.BufferGeometry } {
  const D = DIMS.tamper;
  const R = D.R, W = D.W;
  const gd = new Geo(21, 0);
  gd.rust = 0;
  drum(gd, R, W, 28, 6, true);
  const gf = new Geo(22, 0);
  gf.rust = 0;
  const hx = W / 2 + 0.12;
  for (const s of [-1, 1]) {
    gf.beam(s * hx, R, 0, s * 0.6, R + 0.1, D.jointZ, 0.16, 0.5, COL.yellow);
    gf.box(s * hx, R, 0, 0.1, 0.22, 0.22, COL.black);
  }
  gf.box(0, 2 * R + 0.14, -0.1, hx, 0.07, 0.75, COL.yellow, 0.12, 0, 0);
  gf.box(0, 2 * R + 0.1, 0.62, hx - 0.1, 0.05, 0.08, COL.black);
  for (const s of [-1, 1]) gf.beam(s * hx, R + 0.2, 0, s * hx, 2 * R + 0.1, -0.2, 0.1, 0.1, COL.yellow);
  const gr = new Geo(23, 0);
  gr.rust = 0;
  // body over the rear drum, engine hood, seat, ROPS frame + canopy, a flashing beacon base
  const rz = D.rearZ;
  gr.box(0, R + 0.95, rz + 0.6, 1.0, 0.45, 1.5, COL.yellow);
  gr.box(0, R + 1.6, rz - 0.3, 0.85, 0.2, 0.6, COL.yellowD);
  for (let k = 0; k < 4; k++) for (const s of [-1, 1]) gr.box(s * 1.01, R + 1.0, rz - 0.4 + k * 0.28, 0.02, 0.25, 0.06, COL.black);
  gr.box(0, R + 1.65, rz + 1.0, 0.35, 0.2, 0.3, COL.black);
  gr.box(0, R + 2.0, rz + 0.75, 0.35, 0.3, 0.06, COL.black);
  for (const s of [-1, 1]) for (const z of [rz + 0.45, rz + 1.45]) gr.box(s * 0.85, R + 2.2, z, 0.05, 0.75, 0.05, COL.black);
  gr.box(0, R + 2.98, rz + 0.95, 1.0, 0.06, 0.8, COL.coral);
  gr.box(0, R + 0.7, D.jointZ, 0.35, 0.3, 0.25, COL.black);
  for (const s of [-1, 1]) {
    gr.box(s * (W / 2 + 0.1), R, rz, 0.1, 0.22, 0.22, COL.black);
    gr.box(s * (W / 2 + 0.05), R + 0.4, rz + 0.3, 0.06, 0.12, 0.9, COL.yellow);
  }
  // a little stack and the brass whistle
  const s0 = D.stacks[0];
  gr.box(s0.x, s0.y - 0.4, s0.z, 0.07, 0.4, 0.07, COL.black);
  gr.box(s0.x, s0.y - 0.05, s0.z, 0.09, 0.05, 0.09, COL.red);
  gr.box(D.whistle.x, D.whistle.y - 0.12, D.whistle.z, 0.06, 0.14, 0.06, COL.brass);
  // the rear drum (part of the body mesh: it does not need to spin visibly in the rear view)
  const v0 = gr.verts;
  drum(gr, R, W, 20, 4, false);
  translateFrom(gr, v0, 0, R, D.rearZ);
  const win = new Geo(24, 0);
  win.rust = 0;
  win.box(0, R + 3.08, D.rearZ + 0.95, 0.12, 0.05, 0.12, 0xffa020);
  return { drum: gd.toGeometry(), front: gf.toGeometry(), rear: gr.toGeometry(), win: win.toGeometry() };
}

/** Move every vertex written since vertex v0 (the rear drum is built at the origin). */
function translateFrom(g: Geo, v0: number, x: number, y: number, z: number): void {
  const P = g.pos;
  for (let i = v0 * 3; i < P.length; i += 3) {
    P[i] += x;
    P[i + 1] += y;
    P[i + 2] += z;
  }
}

export interface RollerGeo {
  drum: THREE.BufferGeometry;
  front: THREE.BufferGeometry;
  rear: THREE.BufferGeometry;
  win: THREE.BufferGeometry;
}

const cache: Partial<Record<RollerSize, RollerGeo>> = {};

export function rollerGeo(size: RollerSize): RollerGeo {
  let g = cache[size];
  if (!g) g = cache[size] = size === 'mega' ? buildMega() : buildTamper();
  return g;
}

export function disposeRollerGeo(): void {
  for (const k of Object.keys(cache) as RollerSize[]) {
    const g = cache[k];
    if (!g) continue;
    g.drum.dispose();
    g.front.dispose();
    g.rear.dispose();
    g.win.dispose();
    delete cache[k];
  }
}
