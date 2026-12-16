import { prng } from '../../../../plane/models/builder';
import * as THREE from 'three';
import { EM, GLASS, MATTE, WIN, rgb, rrect, v3, type Pt, type RGB, type ShipKit } from '../kit';
import { P, lifeboat, mast, radar, type ShipDesign } from '../design';

/**
 * SH04 · Colossus Aurelia mega-liner (450 × 66 × 11 m, air draft 96 m): a 4-deck podium, two 16-deck white towers
 * with a tree-lined canyon promenade between them (20 deck rows), a glass dome theatre on the bow terrace, a waterpark
 * with three spiral slides on the stern terrace, 4 funnels on the tower roofs, 40 lifeboats in the podium recess.
 * Parts: 8 hull sections (stern, s1–s6, bow) + towerL1–3 / towerR1–3 (podium halves ride with their tower) + dome,
 * waterpark, 4 funnels, boats.
 */

/** Hull section cuts (z, design space): stern | s1 … s6 | bow. Tower segments split at the same cuts. */
const L = 450;
const B = 66;
const U = [0, 0.12, 0.25, 0.37, 0.5, 0.62, 0.75, 0.88, 1];
const HULLS = ['stern', 's1', 's2', 's3', 's4', 's5', 's6', 'bow'];
const zU = (u: number) => -L / 2 + u * L;
/** tower segment cuts: [-∞, s2|s3 joint, s4|s5 joint, ∞] */
const CUT_A = zU(0.37);
const CUT_B = zU(0.62);

/** Deck levels (design y): the main deck, 4 podium decks, 16 tower decks. */
export const MEGA = {
  deck: 22,
  H: 2.8,
  podiumTop: 22 + 4 * 2.8,
  towerTop: 22 + 20 * 2.8,
  /** tower x range (each side) and z range */
  tx0: 8,
  tx1: 30,
  tz0: -150,
  tz1: 150,
};

const seg3 = (z: number) => (z < CUT_A ? 1 : z < CUT_B ? 2 : 3);

/** Rectangle plan x0..x1, z0..z1 (x0 < x1). */
const rect = (x0: number, x1: number, z0: number, z1: number): Pt[] => [[x1, z0], [x1, z1], [x0, z1], [x0, z0]];

/** A block split at the tower cuts into towerS1..3 (S = 'L' port / 'R' starboard). */
function towerBlock(k: ShipKit, side: 'L' | 'R', x0: number, x1: number, z0: number, z1: number, y0: number, y1: number, o: Parameters<ShipKit['prism']>[3]): void {
  const cuts = [z0, ...[CUT_A, CUT_B].filter((c) => c > z0 + 0.5 && c < z1 - 0.5), z1];
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i];
    const b = cuts[i + 1];
    k.part(`tower${side}${seg3((a + b) / 2)}`);
    k.prism(rect(x0, x1, a, b), y0, y1, { ...o, sOff: (o.sOff ?? 0) + i * 700 });
  }
}

function tree(k: ShipKit, x: number, y: number, z: number, h: number, leaf: RGB): void {
  const seg = k.lod === 0 ? 6 : 4;
  k.cyl(x, y, z, x, y + h * 0.45, z, 0.25, 0.18, 4, rgb(0x7a5a3c), { caps: false, mat: MATTE });
  k.latheY(x, y + h * 0.35, z, [[0.05, 0], [h * 0.32, h * 0.18], [h * 0.36, h * 0.38], [h * 0.26, h * 0.56], [0.05, h * 0.66]], seg, leaf, { mat: MATTE });
}

function slide(k: ShipKit, sx: number, sz: number, y0: number, top: number, r: number, turns: number, c1: RGB, c2: RGB, phase: number): void {
  const white = P.white;
  k.cyl(sx, y0, sz, sx, top + 1.5, sz, 1.2, 1.0, k.lod === 0 ? 10 : 6, white);
  if (!k.at(1)) return;
  const n = k.lod === 0 ? 72 : 26;
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const a = phase + t * turns * Math.PI * 2;
    pts.push(new THREE.Vector3(sx + Math.cos(a) * r, top - t * (top - y0 - 1.2), sz + Math.sin(a) * r));
  }
  const g = k.g;
  g.mat = { r: 0.25, m: 0.05 };
  g.variant = 0;
  g.sway = 0;
  const h = Math.ceil(n / 2);
  g.color = c1;
  g.tube(pts.slice(0, h + 1), 0.8, k.lod === 0 ? 8 : 5);
  g.color = c2;
  g.tube(pts.slice(h), 0.8, k.lod === 0 ? 8 : 5);
  k.box(sx, top + 1.5, sz, 2.4, 0.15, 2.4, white);
}

export const MEGALINER: ShipDesign = {
  type: 'megaliner',
  seed: 4501,
  com: [26, -6],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 4, fuelKg: 6_000_000 },
    { name: 's1', kind: 'hull', compartments: 4, oilKg: 300000 },
    { name: 's2', kind: 'hull', compartments: 4 },
    { name: 's3', kind: 'hull', compartments: 4 },
    { name: 's4', kind: 'hull', compartments: 4 },
    { name: 's5', kind: 'hull', compartments: 4 },
    { name: 's6', kind: 'hull', compartments: 4 },
    { name: 'bow', kind: 'hull', compartments: 3 },
    { name: 'towerL1', kind: 'super' },
    { name: 'towerL2', kind: 'super' },
    { name: 'towerL3', kind: 'super' },
    { name: 'towerR1', kind: 'super' },
    { name: 'towerR2', kind: 'super' },
    { name: 'towerR3', kind: 'super' },
    { name: 'dome', kind: 'misc', massW: 0.2 },
    { name: 'waterpark', kind: 'misc', massW: 0.15 },
    { name: 'funnel1', kind: 'funnel', massW: 0.3 },
    { name: 'funnel2', kind: 'funnel', massW: 0.3 },
    { name: 'funnel3', kind: 'funnel', massW: 0.3 },
    { name: 'funnel4', kind: 'funnel', massW: 0.3 },
    { name: 'boats', kind: 'misc', massW: 0.03 },
  ],
  build(k: ShipKit) {
    const white = rgb(0xf7f7f4);
    const pearl = rgb(0xeef1f2);
    const gold = rgb(0xe8c25a);
    const navy = rgb(0x18326b);
    const teal = rgb(0x1f8a95);
    k.hull(
      {
        L, B, T: 11,
        sheer: [[0, 22], [0.5, 22], [0.86, 23], [0.96, 24.5], [1, 25.5]],
        keel: [[0, 4.5], [0.07, 0.8], [0.14, 0], [0.88, 0], [0.97, 2.6], [1, 12]],
        deckHB: [[0, 0.9], [0.1, 0.99], [0.18, 1], [0.74, 1], [0.86, 0.82], [0.95, 0.42], [1, 0.03]],
        wlHB: [[0, 0.78], [0.14, 0.98], [0.72, 0.98], [0.86, 0.62], [0.96, 0.2], [1, 0]],
        botHB: [[0, 0.42], [0.2, 0.86], [0.72, 0.86], [0.9, 0.3], [1, 0]],
        bilge: [[0, 4.2], [0.5, 4.8], [1, 3.2]],
        flare: 1.6,
        camber: 0.5,
        boot: [0.8, 1.4],
        bulb: { z: 218, y: 5.5, r: 4.6, len: 16 },
        colors: { top: white, boot: navy, bottom: rgb(0x8a2c28), deck: rgb(0x9db4c0) },
        stations: [56, 24, 12],
      },
      HULLS.map((name, i) => ({ name, u0: U[i], u1: U[i + 1] })),
    );
    const { deck: y0, H, podiumTop: yP, towerTop: yT, tx0, tx1, tz0, tz1 } = MEGA;
    const hb = B / 2;
    const roof = rgb(0xd7dde0);
    // hull porthole strips along the parallel midbody
    if (k.at(1)) {
      for (const s of [1, -1]) {
        for (let i = 1; i < 7; i++) {
          k.part(HULLS[i]);
          const z0 = Math.max(-170, zU(U[i]));
          const z1 = Math.min(150, zU(U[i + 1]));
          if (z1 > z0 + 4) k.tier(0.04, z0, z1, 13, 19.5, { color: white, style: WIN.porthole, dx: s * (k.deckHalf((z0 + z1) / 2) - 0.15), top: false });
        }
      }
    }
    // ── the podium: 2 boat decks (inset: the lifeboats hang in the recess) + 2 full-beam balcony decks, split in halves ──
    const bal = { color: white, sideStyle: WIN.balcony, frontStyle: WIN.cabin, topColor: P.teak, topMat: MATTE };
    const yA = y0 + 2 * H;
    for (const [side, s] of [['L', 1], ['R', -1]] as const) {
      const xs = (a: number, b: number): [number, number] => (s > 0 ? [a, b] : [-b, -a]);
      const [a0, a1] = xs(0, hb - 4);
      towerBlock(k, side, a0, a1, -196, 192, y0, yA, { color: white, style: WIN.cabin, topColor: roof });
      const [b0, b1] = xs(0, hb - 0.5);
      towerBlock(k, side, b0, b1, -200, 196, yA, yP, { ...bal, topColor: rgb(0x9fb7a4) });
      k.part(`tower${side}2`);
      k.solid(`tower${side}2`, s * hb * 0.5, (y0 + yP) / 2, 0, hb * 0.5, (yP - y0) / 2, 198);
      // ── the tower: 16 balcony decks, outer face + canyon face both balconied ──
      const [c0, c1] = xs(tx0, tx1);
      towerBlock(k, side, c0, c1, tz0, tz1, yP, yT, { color: white, style: WIN.balcony, frontStyle: WIN.cabin, topColor: roof });
      for (const n of [1, 2, 3]) {
        const za = n === 1 ? tz0 : n === 2 ? CUT_A : CUT_B;
        const zb = n === 1 ? CUT_A : n === 2 ? CUT_B : tz1;
        k.solid(`tower${side}${n}`, s * (tx0 + tx1) / 2, (yP + yT) / 2, (za + zb) / 2, (tx1 - tx0) / 2, (yT - yP) / 2, (zb - za) / 2);
      }
      // stepped crowns at the bow end of each tower (the ship's "skyline")
      k.part(`tower${side}3`);
      const [d0, d1] = xs(tx0 + 3, tx1 - 3);
      k.prism(rect(d0, d1, 60, 140), yT, yT + 2 * H, { color: pearl, style: WIN.band, topColor: roof });
      k.part(`tower${side}1`);
      k.prism(rect(d0, d1, -140, -70), yT, yT + H, { color: pearl, style: WIN.band, topColor: roof });
      // balcony slabs (every deck row, both long faces) + gold sky-bridge bands
      if (k.at(0)) {
        const rail = rgb(0xcfe0e8);
        for (let d = 0; d < 16; d++) {
          const y = yP + d * H;
          for (const n of [1, 2, 3]) {
            const za = n === 1 ? tz0 : n === 2 ? CUT_A : CUT_B;
            const zb = n === 1 ? CUT_A : n === 2 ? CUT_B : tz1;
            k.part(`tower${side}${n}`);
            for (const x of [s * (tx1 + 0.6), s * (tx0 - 0.6)]) {
              k.box(x, y + 0.06, (za + zb) / 2, 0.6, 0.07, (zb - za) / 2 - 0.5, white);
              const xr = x + Math.sign(x - s * (tx0 + tx1) / 2) * 0.55;
              k.rail([[xr, za + 0.5], [xr, zb - 0.5]], y + 0.13, 1.0, rail, { mat: GLASS });
            }
          }
        }
        for (const n of [1, 2, 3]) {
          k.part(`tower${side}${n}`);
          const zc = n === 1 ? -104 : n === 2 ? -2 : 100;
          k.box(s * (tx1 + 0.05), yP + 8.5 * H, zc, 0.15, 0.5, 30, gold);
        }
      }
    }
    // ── canyon promenade (podium roof between the towers): trees, lawn, a gold sky bridge, the deck crowd ──
    const yC = yP;
    k.part('towerL2');
    k.plate(-tx0 + 0.4, tx0 - 0.4, tz0, tz1, yC + 0.05, rgb(0x7fb35f), { mat: MATTE });
    k.plate(-1.6, 1.6, tz0, tz1, yC + 0.08, rgb(0xe9dcc0), { mat: MATTE });
    if (k.at(1)) {
      const rnd = prng(4502);
      const leaves = [rgb(0x4f9a5a), rgb(0x5aa55e), rgb(0x3f8a52), rgb(0x6cb36a)];
      for (let z = tz0 + 6; z < tz1 - 4; z += k.lod === 0 ? 11 : 22) {
        for (const s of [1, -1]) {
          k.part(`tower${s > 0 ? 'L' : 'R'}${seg3(z)}`);
          tree(k, s * (4.2 + rnd() * 1.2), yC, z + (rnd() - 0.5) * 3, 6.5 + rnd() * 3, leaves[(rnd() * 4) | 0]);
        }
      }
      // sky bridges between the towers (glass tubes with a gold frame)
      for (const [zb, yb] of [[-60, yP + 9 * H], [40, yP + 13 * H]] as const) {
        k.part(`towerL${seg3(zb)}`);
        k.box(0, yb, zb, tx0, 1.3, 3, rgb(0x8fb3c4), { mat: GLASS, em: EM.warm });
        k.box(0, yb - 1.4, zb, tx0, 0.2, 3.3, gold);
      }
    }
    for (let i = 0; i < 48; i++) {
      const z = tz0 + 8 + ((tz1 - tz0 - 16) * (i + 0.5)) / 48;
      const side = i % 2 ? 1 : -1;
      k.party.push({ x: side * (1.8 + ((i * 7) % 5) * 0.4), y: yC + 0.1, z, yaw: side > 0 ? -Math.PI / 2 : Math.PI / 2 });
    }
    // ── the bow terrace: the glass dome theatre ──
    k.part('dome');
    const segD = k.lod === 0 ? 28 : k.lod === 1 ? 14 : 8;
    const dz = 168;
    k.prism(rrect(24, 150, 192, 20, 2, k.lod === 0 ? 5 : 1), yP, yP + 3, { color: white, style: WIN.band, topColor: P.teak, topMat: MATTE });
    const dr = 17;
    const prof: Pt[] = [];
    const nd = k.lod === 0 ? 8 : 4;
    for (let i = 0; i <= nd; i++) {
      const a = (i / nd) * (Math.PI / 2);
      prof.push([Math.max(0.05, Math.cos(a) * dr), Math.sin(a) * dr * 0.72]);
    }
    k.latheY(0, yP + 3, dz, prof, segD, rgb(0x9cc7d8), { mat: GLASS, em: EM.warm });
    if (k.at(0)) {
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        k.cyl(Math.cos(a) * dr, yP + 3, dz + Math.sin(a) * dr, 0, yP + 3 + dr * 0.72, dz, 0.18, 0.12, 4, gold, { caps: false });
      }
    }
    k.cyl(0, yP + 3 + dr * 0.72, dz, 0, yP + 3 + dr * 0.72 + 6, dz, 0.4, 0.05, 6, gold);
    k.solid('dome', 0, yP + 7, dz, dr, 7, dr);
    // ── the stern terrace: the waterpark (3 spiral slides, a lazy river, two pools) ──
    k.part('waterpark');
    const wz0 = -200;
    const wz1 = tz0;
    k.plate(-24, -4, wz0 + 6, wz0 + 30, yP + 0.07, P.pool, { em: EM.pool, mat: { r: 0.05, m: 0.1 } });
    k.plate(4, 24, wz0 + 6, wz0 + 30, yP + 0.07, P.pool, { em: EM.pool, mat: { r: 0.05, m: 0.1 } });
    k.plate(-28, 28, wz1 - 12, wz1 - 6, yP + 0.07, teal, { em: EM.pool, mat: { r: 0.05, m: 0.1 } });
    k.box(0, yP + 0.03, (wz0 + wz1) / 2, 30, 0.05, (wz1 - wz0) / 2 - 1, rgb(0xf2e6cf), { mat: MATTE });
    slide(k, -14, wz0 + 40, yP, yP + 34, 6, 3.2, rgb(0xff7a6b), rgb(0xffd35a), 0);
    slide(k, 0, wz0 + 22, yP, yP + 26, 5.2, 2.6, rgb(0x5cc8d6), rgb(0xb8a6e8), 1.3);
    slide(k, 14, wz0 + 40, yP, yP + 30, 5.6, 2.9, rgb(0x9ee0c8), rgb(0xff7a6b), 2.6);
    k.solid('waterpark', 0, yP + 15, wz0 + 34, 22, 15, 12);
    if (k.at(0)) {
      const rnd = prng(4503);
      for (let i = 0; i < 40; i++) {
        const x = (rnd() - 0.5) * 54;
        const z = wz0 + 34 + rnd() * 10;
        if (Math.abs(x) < 3) continue;
        k.box(x, yP + 0.25, z, 0.4, 0.15, 0.95, rgb(0xf2e6cf), { mat: MATTE });
      }
      for (let i = 0; i < 8; i++) k.cyl(-26 + i * 7.4, yP, wz1 - 16, -26 + i * 7.4, yP + 3, wz1 - 16, 0.08, 0.08, 4, white, { caps: false });
    }
    for (let i = 0; i < 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      const ring = i % 2 ? 1 : 0;
      const cx = ring ? 14 : -14;
      k.party.push({ x: cx + Math.cos(a) * 11, y: yP + 0.1, z: wz0 + 18 + Math.sin(a) * 13, yaw: a + Math.PI });
    }
    // ── 4 funnels on the tower roofs (white, a gold band, a black top), raked aft ──
    const fTop = 107;
    let fi = 1;
    for (const s of [1, -1]) {
      for (const fz of [-118, -84]) {
        k.part(`funnel${fi++}`);
        const fx = s * (tx0 + tx1) / 2;
        const fseg = k.lod === 0 ? 5 : 1;
        const plan = rrect(5, fz - 10, fz + 10, 4, 5, fseg).map(([x, z]) => [x + fx, z] as Pt);
        k.prism(plan, yT, fTop, { color: white, topColor: P.black, shiftZ: -5, taper: 0.92 });
        if (k.at(1)) {
          const kz = (y: number) => -5 * ((y - yT) / (fTop - yT));
          const band = (ya: number, yb: number, c: RGB) =>
            k.prism(plan.map(([x, z]) => [x + (x - fx) * 0.006, z + kz(ya)] as Pt), ya, yb, { color: c, top: false, shiftZ: kz(yb) - kz(ya), taper: 0.995 });
          band(fTop - 9, fTop - 6, gold);
          band(fTop - 3, fTop + 0.02, P.black);
        }
        k.funnels.push(v3(fx, fTop, fz - 4));
        k.solid(`funnel${fi - 1}`, fx, (yT + fTop) / 2, fz - 2.5, 5, (fTop - yT) / 2, 10);
      }
    }
    // ── bridge across the bow end of the towers, wings out over the sides ──
    k.part('towerL3');
    k.prism(rect(-tx1, tx1, tz1 - 4, tz1 + 3), yT - 3 * H, yT, { color: white, style: WIN.bridge, frontStyle: WIN.bridge, topColor: roof });
    k.prism(rect(-hb - 2, hb + 2, tz1 - 1, tz1 + 3), yT - 2 * H, yT - H, { color: white, style: WIN.bridge, frontStyle: WIN.bridge, topColor: roof });
    mast(k, 0, yT, tz1 - 1, yT + 20, 0.6, white);
    if (k.at(1)) k.box(0, yT + 12, tz1 - 1, 6, 0.25, 0.35, white);
    radar(k, 0, yT + 5, tz1, 8, 1);
    radar(k, 0, yT + 9, tz1 - 2, 6, 2);
    // ── 40 lifeboats (20 a side) in the boat-deck recess ──
    for (const s of [1, -1]) {
      for (let i = 0; i < 20; i++) {
        const z = -172 + i * 18;
        k.part('boats');
        if (k.lod === 2) {
          if (i === 0) k.box(s * (hb - 2), y0 + 3.4, -1, 1.6, 1.4, 172, P.orange);
          continue;
        }
        lifeboat(k, s * (hb - 2), y0 + 3.4, z, 12, 1.75, P.orange, P.white);
        if (k.at(0)) {
          k.part(`tower${s > 0 ? 'L' : 'R'}${seg3(z)}`);
          for (const dzz of [-4.5, 4.5]) k.box(s * (hb - 3.2), y0 + 5.1, z + dzz, 1.2, 0.15, 0.15, P.steel);
        }
      }
    }
    // the gold ribbon along the hull + the name band at the bow
    if (k.at(1)) {
      for (let i = 1; i < 7; i++) {
        k.part(HULLS[i]);
        const za = zU(U[i]);
        const zb = zU(U[i + 1]);
        for (const s of [1, -1]) k.box(s * (k.deckHalf((za + zb) / 2) + 0.06), 20.2, (za + zb) / 2, 0.08, 0.35, (zb - za) / 2, gold);
      }
    }
    k.navLights({ mast: [0, yT + 19.6, tz1 - 1], mast2: [0, 40, 200], sideZ: tz1 + 1, sideY: yT - H, sideX: hb + 2.2, sternZ: -L / 2 + 0.8, sternY: 22, size: 0.95 });
    k.glow(0, yT + 20.4, tz1 - 1, [1, 0.15, 0.1], 2, 0.9);
    // the Aurelia's signature: gold lamps up the tower crowns at night
    for (const s of [1, -1]) for (let i = 0; i < 6; i++) k.glow(s * tx1, yT + 2 * H - 0.2, 64 + i * 14, [1, 0.8, 0.4], 3, 0.8);
    k.part('bow');
    mast(k, 0, k.deckY(200), 200, 40.4, 0.35, white);
    k.props.push({ x: 10, y: 4.2, z: -206, r: 3.8, side: 1 }, { x: -10, y: 4.2, z: -206, r: 3.8, side: -1 }, { x: 20, y: 4.6, z: -190, r: 3.4, side: 1 }, { x: -20, y: 4.6, z: -190, r: 3.4, side: -1 });
    k.rudders.push(v3(10, 6, -214), v3(-10, 6, -214));
    k.bowThruster = v3(0, 5, 200);
    k.helm.set(0, yT - 1.5 * H, tz1 + 2.6);
    k.boards.push(v3(0, k.deckY(205) + 0.1, 205), v3(0, yC + 0.1, 0));
    k.regions.push(
      { name: 'canyon', c: [0, yC + 1, 0], h: [tx0, 1, (tz1 - tz0) / 2] },
      { name: 'waterpark', c: [0, yP + 1, (wz0 + wz1) / 2], h: [30, 1, (wz1 - wz0) / 2] },
      { name: 'dome', c: [0, yP + 8, dz], h: [dr, 8, dr] },
    );
  },
};
