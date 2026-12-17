import * as THREE from 'three';
import { Geo } from '../cranes/geo';
import { ovalAt, ovalLength, stationU, type PlantLayout } from './layout';

/**
 * T6-N09 · Gigafactory geometry. Everything in the site frame (u = X, v = Z, y up from the pad top). Statics merge
 * into ONE vertex-coloured mesh, the hall's wall glass into ONE glass mesh, lamps into ONE emissive mesh. The roof
 * panes, the six robot-arm link kinds, the line hangers and the breakable boxes (booths, presses, lifts) are instanced.
 */

export const C = {
  pad: 0xc9c1b4,
  asphalt: 0x4a4d57,
  floor: 0xd9d2c5,
  cream: 0xfff4e0,
  steel: 0x5b6068,
  dark: 0x2c2e33,
  grey: 0x9aa0a8,
  white: 0xeeeae2,
  coral: 0xff7a6b,
  peach: 0xffb38a,
  mint: 0x9ee0c8,
  aqua: 0x5cc8d6,
  lilac: 0xb8a6e8,
  butter: 0xffe39a,
  yellow: 0xffc93c,
  black: 0x202124,
  orange: 0xff8a2a,
  orange2: 0xe0701c,
  deck: 0xe6ddcf,
  track: 0x3d4049,
  red: 0xd9473a,
};

const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _o = { u: 0, v: 0, yaw: 0 };

function rotY(a: number): THREE.Quaternion {
  return _q.setFromEuler(_e.set(0, a, 0));
}

export interface PlantGeo {
  solid: THREE.BufferGeometry;
  glass: THREE.BufferGeometry;
  glow: THREE.BufferGeometry;
}

/** Statics of one plant (site frame). `skirt` = how far the pad's sides reach down to the terrain. */
export function plantStatics(L: PlantLayout, skirt: number): PlantGeo {
  const g = new Geo();
  const gl = new Geo();
  const em = new Geo();
  const W = L.W, D = L.D;
  const H = L.hall;
  // ── the pad (+ skirt), asphalt aprons ──
  g.box(W, 0.5 + skirt, D, 0, -(0.5 + skirt) / 2, 0, C.pad);
  g.box(W, 0.02, 10, 0, 0.01, L.plate.v, C.asphalt); // entry road along the customer lane
  g.box(W * 0.9, 0.02, 9, 0, 0.012, H.v1 + 9, C.asphalt); // south service road
  g.box(10, 0.02, D * 0.8, H.u0 - 30, 0.011, 0, C.asphalt);
  for (let u = -W / 2 + 8; u < H.u0 - 22; u += 8) g.box(4, 0.025, 0.25, u, 0.03, L.plate.v, C.white); // dashes into the plate
  // ── the hall ──
  const hw = H.v1, hl = H.u1 - H.u0, hc = (H.u0 + H.u1) / 2;
  g.box(hl, 0.06, hw * 2, hc, 0.03, 0, C.floor);
  const wallH = 4;
  // north low wall (full), south low wall with door gaps
  g.box(hl, wallH, 0.5, hc, wallH / 2, H.v0, C.cream);
  let last = H.u0;
  const doors = [...L.doors].sort((a, b) => a.u - b.u);
  for (const d of doors) {
    const a = d.u - d.w / 2;
    if (a > last) g.box(a - last, wallH, 0.5, (a + last) / 2, wallH / 2, H.v1, C.cream);
    last = d.u + d.w / 2;
    // door frame + a coral header
    g.box(d.w + 1, 1.2, 0.7, d.u, 5.6, H.v1, C.coral);
  }
  if (H.u1 > last) g.box(H.u1 - last, wallH, 0.5, (H.u1 + last) / 2, wallH / 2, H.v1, C.cream);
  // west end: openings for line B (customer lane); east end: lift openings for both lines
  endWall(g, gl, H.u0, H.v0, H.v1, [L.lineV[1]], 9, H.h, wallH);
  endWall(g, gl, H.u1, H.v0, H.v1, [L.lineV[0], L.lineV[1]], 8, H.h, wallH);
  // the wall glass above the low walls (north / south), stripes of coral along the eaves
  gl.box(hl, H.h - wallH, 0.12, hc, wallH + (H.h - wallH) / 2, H.v0, C.aqua);
  gl.box(hl, H.h - wallH, 0.12, hc, wallH + (H.h - wallH) / 2, H.v1, C.aqua);
  g.box(hl + 1, 0.9, 0.7, hc, H.h + 0.45, H.v0, C.coral);
  g.box(hl + 1, 0.9, 0.7, hc, H.h + 0.45, H.v1, C.coral);
  // portal frames every station: columns + a roof truss across
  for (let u = H.u0; u <= H.u1 + 0.1; u += L.S) {
    for (const v of [H.v0, H.v1]) g.box(0.7, H.h, 0.7, u, H.h / 2, v, C.steel);
    g.box(0.5, 0.9, hw * 2, u, H.h - 0.45, 0, C.steel);
    g.box(0.25, 2.2, hw * 2 - 2, u, H.h - 1.6, 0, C.grey);
  }
  // roof purlins (the panes sit between them)
  for (let k = -3; k <= 3; k++) g.box(hl, 0.3, 0.3, hc, H.h + 0.05, (k * hw) / 3, C.steel);
  // roof light strips (emissive) under the trusses
  for (let u = H.u0 + L.S / 2; u < H.u1; u += L.S) for (const v of [-hw / 2, hw / 2]) em.box(1.6, 0.12, 0.5, u, H.h - 2.8, v, C.cream);
  // ── line A: overhead rail + hangers to the trusses; line B: slatted floor conveyor ──
  const [va, vb] = L.lineV;
  g.box(L.lineU1 - H.u0 + 6, 0.5, 0.4, (H.u0 + L.lineU1 + 6) / 2, L.railY, va, C.dark);
  for (let u = H.u0 + 10; u < L.lineU1 + 6; u += L.S) g.box(0.2, H.h - L.railY - 1, 0.2, u, (H.h + L.railY - 1) / 2, va, C.grey);
  g.box(L.lineU1 + 4 - (L.plate.u - 6), 0.07, 5, (L.lineU1 + 4 + L.plate.u - 6) / 2, 0.035, vb, C.dark);
  for (const s of [-1, 1]) g.box(L.lineU1 + 4 - (L.plate.u - 6), 0.075, 0.3, (L.lineU1 + 4 + L.plate.u - 6) / 2, 0.04, vb + s * 2.65, C.yellow);
  for (let u = L.plate.u - 4; u < L.lineU1 + 4; u += 2.5) g.box(0.12, 0.08, 4.6, u, 0.05, vb, C.steel);
  // station numbers: floor bands between stations, safety rails along line A
  for (let i = 0; i <= L.N; i++) {
    const u = L.lineU0 + i * L.S;
    g.box(0.35, 0.07, 26, u, 0.04, 0, C.butter);
  }
  for (let i = 0; i < L.N; i++) {
    const u = stationU(L, i);
    g.box(L.S - 3, 0.9, 0.12, u, 0.45, va - 11, C.yellow);
    g.box(L.S - 3, 0.9, 0.12, u, 0.45, vb + 11, C.yellow);
  }
  // ── entry plate: a glowing frame on the customer lane ──
  const P = L.plate;
  g.box(P.len + 1, 0.1, P.wid + 1, P.u, 0.05, P.v, C.dark);
  em.box(P.len, 0.06, 0.3, P.u, 0.12, P.v - P.wid / 2, C.mint);
  em.box(P.len, 0.06, 0.3, P.u, 0.12, P.v + P.wid / 2, C.mint);
  em.box(0.3, 0.06, P.wid, P.u - P.len / 2, 0.12, P.v, C.mint);
  em.box(0.3, 0.06, P.wid, P.u + P.len / 2, 0.12, P.v, C.mint);
  for (let k = -2; k <= 2; k++) em.box(0.6, 0.06, 0.6, P.u + k * 1.8, 0.11, P.v, C.aqua); // chevrons
  // the arch over the plate (the hook comes from here)
  for (const s of [-1, 1]) g.box(0.6, 7, 0.6, P.u, 3.5, P.v + s * (P.wid / 2 + 1.2), C.orange);
  g.box(0.8, 0.8, P.wid + 3.4, P.u, 7.2, P.v, C.orange);
  em.box(0.3, 0.3, P.wid + 2.6, P.u - 0.5, 6.7, P.v, C.butter);
  // ── control room: floor + roof frame, hung from the trusses (glass = instanced panes) ──
  const K = L.control;
  g.box(K.w, 0.4, K.d, K.u, K.y - 0.2, K.v, C.dark);
  g.box(K.w + 0.4, 0.3, K.d + 0.4, K.u, K.y + K.h + 0.15, K.v, C.steel);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.box(0.25, H.h - K.y, 0.25, K.u + (sx * K.w) / 2, (H.h + K.y) / 2, K.v + (sz * K.d) / 2, C.steel);
  em.box(K.w * 0.8, 0.25, 0.1, K.u, K.y + 0.9, K.v - K.d / 2 + 0.3, C.aqua); // the console screens
  // ── lift towers (the end of both lines) ──
  for (const v of L.lineV) {
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.box(0.5, L.lift.top + 5, 0.5, L.lift.u + sx * 4, (L.lift.top + 5) / 2, v + sz * 3.4, C.orange);
    g.box(9, 0.6, 7.4, L.lift.u, L.lift.top + 5, v, C.orange2);
    em.box(0.3, 0.3, 6.6, L.lift.u - 4, L.lift.top + 4.6, v, C.butter);
  }
  // ── the roof-track deck: block, asphalt top, oval markings, banked curves, parapets, exit plateau + ramp ──
  const Dk = L.deck;
  const dl = Dk.u1 - Dk.u0, dw = Dk.v1 - Dk.v0;
  g.box(dl, Dk.h, dw, (Dk.u0 + Dk.u1) / 2, Dk.h / 2, (Dk.v0 + Dk.v1) / 2, C.deck);
  g.box(dl + 0.4, 1.1, dw + 0.4, (Dk.u0 + Dk.u1) / 2, Dk.h * 0.62, (Dk.v0 + Dk.v1) / 2, C.coral);
  g.box(dl - 0.2, 0.06, dw - 0.2, (Dk.u0 + Dk.u1) / 2, Dk.h + 0.03, 0, C.track);
  const per = ovalLength(L);
  const n = Math.ceil(per / 3);
  for (let i = 0; i < n; i++) {
    if (i % 2) continue;
    ovalAt(L, (i * per) / n, _o);
    // centre dashes + both edges (white)
    const q = rotY(-_o.yaw);
    g.box(1.6, 0.03, 0.18, _o.u, Dk.h + 0.07, _o.v, C.white, q);
  }
  for (const side of [-1, 1]) {
    for (let i = 0; i < n; i++) {
      ovalAt(L, ((i + 0.5) * per) / n, _o);
      const nx = -Math.sin(_o.yaw), nz = Math.cos(_o.yaw);
      const q = rotY(-_o.yaw);
      g.box(per / n + 0.05, 0.03, 0.22, _o.u + nx * side * (Dk.tw / 2), Dk.h + 0.07, _o.v + nz * side * (Dk.tw / 2), C.white, q);
    }
  }
  // chequered start line on the first straight
  for (let a = 0; a < 6; a++) for (let b = 0; b < 2; b++) g.box(0.75, 0.035, Dk.tw / 6, Dk.cu - 2 + b * 0.75, Dk.h + 0.075, Dk.cv - Dk.r - Dk.tw / 2 + (a + 0.5) * (Dk.tw / 6), (a + b) % 2 ? C.white : C.black);
  // banked kerbs around the two curves (outer edge raised, coral / white)
  for (const end of [-1, 1]) {
    const cx = Dk.cu + end * (Dk.straight / 2);
    for (let k = 0; k < 10; k++) {
      const a = -Math.PI / 2 + ((k + 0.5) * Math.PI) / 10;
      const ang = end > 0 ? a : a + Math.PI;
      const rr = Dk.r + Dk.tw / 2 + 1.2;
      const x = cx + Math.cos(ang) * rr, z = Dk.cv + Math.sin(ang) * rr;
      _q.setFromEuler(_e.set(0.32, -(ang + Math.PI / 2), 0, 'YXZ'));
      g.box((Math.PI * rr) / 10 + 0.2, 0.5, 2.8, x, Dk.h + 0.25, z, k % 2 ? C.white : C.coral, _q);
    }
  }
  // parapets (gaps: the lift arrivals on the west edge, the exit on the south-east)
  const X = L.exit;
  parapet(g, Dk.u0, Dk.u1, Dk.v0, Dk.h, true, []);
  parapet(g, Dk.u0, X.u1 - X.plateau, Dk.v1, Dk.h, true, []);
  parapet(g, Dk.v0, Dk.v1, Dk.u1, Dk.h, false, []);
  parapet(g, Dk.v0, Dk.v1, Dk.u0, Dk.h, false, L.lineV.map((v) => ({ c: v, w: 8 })));
  g.box(X.plateau, Dk.h, X.v1 - X.v0, X.u1 - X.plateau / 2, Dk.h / 2, (X.v0 + X.v1) / 2, C.deck);
  g.box(X.plateau, 0.06, X.v1 - X.v0, X.u1 - X.plateau / 2, Dk.h + 0.03, (X.v0 + X.v1) / 2, C.track);
  {
    const rl = X.u1 - X.plateau - X.u0;
    const hyp = Math.sqrt(rl * rl + Dk.h * Dk.h);
    const ang = Math.atan2(Dk.h, rl);
    _q.setFromEuler(_e.set(0, 0, -ang, 'XYZ'));
    g.box(hyp, 0.5, X.v1 - X.v0, X.u0 + rl / 2, Dk.h / 2 - 0.25, (X.v0 + X.v1) / 2, C.track, _q);
    g.box(hyp, 1.0, 0.3, X.u0 + rl / 2, Dk.h / 2 + 0.4, X.v1, C.coral, _q);
    // support piers
    for (let k = 1; k < 4; k++) {
      const u = X.u0 + (rl * k) / 4;
      const hh = (Dk.h * k) / 4;
      g.box(1, hh, 1, u, hh / 2, X.v1 - 1, C.grey);
    }
  }
  // ── the press shop: shell (open to the south), floor ──
  const PS = L.pressShop;
  const pl = PS.u1 - PS.u0, pw = PS.v1 - PS.v0, pc = (PS.u0 + PS.u1) / 2;
  g.box(pl, 0.06, pw, pc, 0.03, (PS.v0 + PS.v1) / 2, C.floor);
  g.box(pl, PS.h, 0.6, pc, PS.h / 2, PS.v0, C.peach);
  g.box(0.6, PS.h, pw, PS.u0, PS.h / 2, (PS.v0 + PS.v1) / 2, C.peach);
  g.box(0.6, PS.h, pw, PS.u1, PS.h / 2, (PS.v0 + PS.v1) / 2, C.peach);
  g.box(pl + 1.2, 0.8, pw + 1, pc, PS.h + 0.4, (PS.v0 + PS.v1) / 2, C.white);
  g.box(pl + 1.4, 1.2, 0.8, pc, PS.h - 0.6, PS.v1, C.coral);
  for (let u = PS.u0 + 12; u < PS.u1 - 4; u += 14) g.box(0.6, PS.h, 0.6, u, PS.h / 2, PS.v1, C.steel);
  // stamped panel stacks next to each press
  for (const p of L.presses) for (let k = 0; k < 6; k++) g.box(2.6, 0.12, 1.6, p.u + 6, 0.1 + k * 0.14, p.v + 4, k % 2 ? C.grey : C.white);
  // ── silo plinth (the tower itself is its own group) ──
  if (L.silo) {
    const s = L.silo;
    g.cyl(s.r + 2, 1.2, s.u, 0.6, s.v, C.grey, 24);
    g.box(7, 4.5, 3, s.u, 2.25, s.v - s.r - 1, C.coral); // the delivery door
    em.box(5, 0.3, 0.2, s.u, 4.3, s.v - s.r - 2.55, C.butter);
  }
  // ── delivery yard: car-carrier trucks (the cars on them are fleet instances) ──
  for (const t of L.yard.trucks) {
    g.box(2.6, 3.0, 3.2, t.u, 1.9, t.v - 9, C.coral);
    g.box(2.5, 0.5, 15, t.u, 1.0, t.v + 1.5, C.steel);
    g.box(2.5, 0.25, 13, t.u, 3.3, t.v + 2, C.grey);
    for (const s of [-1, 1]) g.box(0.15, 2.6, 13, t.u + s * 1.25, 2.4, t.v + 2, C.grey);
    for (const z of [-9.5, -1, 3, 7]) for (const s of [-1, 1]) g.cyl(0.5, 0.4, t.u + s * 1.2, 0.5, t.v + z, C.black, 10, 'x');
  }
  // light masts around the site
  for (const [u, v] of [[-W / 2 + 10, -D / 2 + 10], [W / 2 - 10, -D / 2 + 10], [-W / 2 + 10, D / 2 - 10], [W / 2 - 10, D / 2 - 10]]) {
    g.box(0.5, 16, 0.5, u, 8, v, C.grey);
    em.box(2.2, 0.4, 1.2, u, 16, v, C.cream);
  }
  return { solid: g.build(), glass: gl.build(), glow: em.build() };
}

/** An end wall across v (at u) with door gaps at the given v centres. */
function endWall(g: Geo, gl: Geo, u: number, v0: number, v1: number, gaps: number[], gw: number, h: number, wallH: number): void {
  const sorted = [...gaps].sort((a, b) => a - b);
  let last = v0;
  for (const c of sorted) {
    const a = c - gw / 2;
    if (a > last) g.box(0.5, wallH, a - last, u, wallH / 2, (a + last) / 2, 0xfff4e0);
    last = c + gw / 2;
    g.box(0.7, 1.0, gw + 1, u, 6.8, c, 0xff7a6b);
  }
  if (v1 > last) g.box(0.5, wallH, v1 - last, u, wallH / 2, (v1 + last) / 2, 0xfff4e0);
  gl.box(0.12, h - 7.3, v1 - v0, u, 7.3 + (h - 7.3) / 2, (v0 + v1) / 2, 0x5cc8d6);
}

/** A 1 m concrete parapet along u (alongU) or v at `at`, from a to b at height y, with gaps. */
function parapet(g: Geo, a: number, b: number, at: number, y: number, alongU: boolean, gaps: { c: number; w: number }[]): void {
  let last = a;
  const pts = [...gaps].sort((x, z) => x.c - z.c);
  const seg = (s0: number, s1: number) => {
    if (s1 - s0 < 0.2) return;
    if (alongU) g.box(s1 - s0, 1, 0.5, (s0 + s1) / 2, y + 0.5, at, 0xfff4e0);
    else g.box(0.5, 1, s1 - s0, at, y + 0.5, (s0 + s1) / 2, 0xfff4e0);
  };
  for (const p of pts) {
    seg(last, p.c - p.w / 2);
    last = p.c + p.w / 2;
  }
  seg(last, b);
}

// ─────────────────────────────── robot arm links ───────────────────────────────
/** Link kinds: 0 pedestal, 1 turret, 2 upper arm, 3 forearm, 4 wrist, 5 tool. Arm segment lengths (m). */
export const ARM = { pedestalH: 1.2, shoulderY: 2.0, L1: 3.4, L2: 3.0, wrist: 0.6, tool: 0.9 };

/**
 * Six geometries; every link's origin is its joint, pointing along +Z (the instance matrix pitches / yaws it).
 * Vertex colours (orange body, dark joints) × the instance colour (white = healthy, dark = broken).
 */
export function armLinkGeos(): THREE.BufferGeometry[] {
  const A = ARM;
  const ped = new Geo()
    .cyl(0.75, A.pedestalH, 0, A.pedestalH / 2, 0, C.dark, 12)
    .box(1.8, 0.15, 1.8, 0, 0.075, 0, C.yellow)
    .build();
  const tur = new Geo()
    .cyl(0.62, 0.5, 0, 0.25, 0, C.orange2, 12)
    .box(1.1, 0.55, 1.2, 0, 0.75, 0.1, C.orange)
    .cyl(0.42, 1.25, 0, A.shoulderY - A.pedestalH, 0, C.dark, 10, 'x')
    .build();
  const up = new Geo()
    .box(0.55, 0.62, A.L1, 0, 0, A.L1 / 2, C.orange)
    .box(0.6, 0.2, A.L1 * 0.7, 0, 0.36, A.L1 * 0.45, C.orange2)
    .cyl(0.36, 0.9, 0, 0, A.L1, C.dark, 10, 'x')
    .build();
  const fore = new Geo()
    .box(0.42, 0.45, A.L2, 0, 0, A.L2 / 2, C.orange)
    .cyl(0.12, A.L2 * 0.8, 0.28, 0.1, A.L2 * 0.45, C.dark, 6, 'z') // cable loom
    .cyl(0.26, 0.6, 0, 0, A.L2, C.dark, 10, 'x')
    .build();
  const wr = new Geo()
    .box(0.3, 0.3, A.wrist, 0, 0, A.wrist / 2, C.orange2)
    .cyl(0.2, 0.2, 0, 0, A.wrist, C.dark, 8, 'z')
    .build();
  const tool = new Geo()
    .box(0.36, 0.26, 0.35, 0, 0, 0.18, C.steel)
    .cyl(0.06, A.tool * 0.7, 0, 0.05, A.tool * 0.6, C.grey, 6, 'z') // weld gun electrode
    .box(0.08, 0.32, 0.3, 0.16, -0.05, A.tool * 0.75, C.dark) // gripper jaws
    .box(0.08, 0.32, 0.3, -0.16, -0.05, A.tool * 0.75, C.dark)
    .build();
  return [ped, tur, up, fore, wr, tool];
}

/** Line A carrier: a trolley on the rail with a C-hanger down to the body (origin at the body's roof centre). */
export function hangerGeo(drop: number): THREE.BufferGeometry {
  return new Geo()
    .box(1.2, 0.5, 1.0, 0, drop, 0, C.orange)
    .box(0.18, drop, 0.18, 0, drop / 2, -0.9, C.grey)
    .box(0.18, drop, 0.18, 0, drop / 2, 0.9, C.grey)
    .box(2.2, 0.16, 0.2, 0, 0.1, -0.9, C.dark)
    .box(2.2, 0.16, 0.2, 0, 0.1, 0.9, C.dark)
    .build();
}

/** Unit pane (1 × 1 in u / v, 0.08 thick), origin at its centre. */
export function paneGeo(): THREE.BufferGeometry {
  return new THREE.BoxGeometry(1, 0.08, 1);
}

/** The silo: glass tube (own mesh, hidden when it bursts) + steel frame (core, rings, shelves, mullions). Origin at the base centre. */
export function siloGeos(r: number, h: number, levels: number): { glass: THREE.BufferGeometry; frame: THREE.BufferGeometry } {
  const gl = new THREE.CylinderGeometry(r, r, h, 28, 1, true);
  gl.translate(0, h / 2 + 1.2, 0);
  const f = new Geo();
  f.cyl(1.6, h + 4, 0, (h + 4) / 2 + 1.2, 0, C.grey, 12);
  for (let k = 0; k <= levels; k++) {
    const y = 1.2 + 1.4 + k * ((h - 3) / levels);
    // shelf ring (cars stand on it)
    f.add(new THREE.RingGeometry(2.2, r - 0.6, 24, 1).rotateX(-Math.PI / 2).translate(0, y, 0), k % 4 ? 0x8a8f96 : C.coral);
  }
  for (let k = 0; k < 14; k++) {
    const a = (k / 14) * Math.PI * 2;
    f.box(0.35, h, 0.35, Math.cos(a) * r, h / 2 + 1.2, Math.sin(a) * r, C.white);
  }
  f.cyl(r + 0.4, 1.6, 0, h + 2, 0, C.coral, 28);
  f.add(new THREE.ConeGeometry(r + 0.6, 4, 28, 1).translate(0, h + 4.8, 0), C.white);
  return { glass: gl, frame: f.build() };
}
