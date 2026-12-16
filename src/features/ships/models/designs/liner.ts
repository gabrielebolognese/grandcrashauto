import { prng } from '../../../../plane/models/builder';
import * as THREE from 'three';
import { EM, GLASS, MATTE, WIN, rgb, rrect, v3, type ShipKit } from '../kit';
import { P, lifeboat, mast, radar, type ShipDesign } from '../design';
import { splitTier } from './mid';

/** Solstice Grandeur cruise liner (300 × 38 × 8.6 m): 12 balcony rows, glass atrium, spiral waterslide, 20 tenders. */
export const LINER: ShipDesign = {
  type: 'liner',
  seed: 97,
  com: [17, -4],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 3, fuelKg: 2_500_000 },
    { name: 'aft', kind: 'hull', compartments: 4, oilKg: 150000 },
    { name: 'midAft', kind: 'hull', compartments: 4 },
    { name: 'midFwd', kind: 'hull', compartments: 4 },
    { name: 'fwd', kind: 'hull', compartments: 4 },
    { name: 'bow', kind: 'hull', compartments: 2 },
    { name: 'super1', kind: 'super' },
    { name: 'super2', kind: 'super' },
    { name: 'super3', kind: 'super' },
    { name: 'super4', kind: 'super' },
    { name: 'funnel', kind: 'funnel', massW: 0.3 },
    { name: 'slide', kind: 'misc', massW: 0.05 },
    // SH03: the tenders (hidden while the instanced ones are lowered)
    { name: 'boats', kind: 'misc', massW: 0.03 },
  ],
  build(k: ShipKit) {
    const L = 300;
    const B = 38;
    const white = rgb(0xf6f6f3);
    const navy = rgb(0x1d3c78);
    k.hull(
      {
        L, B, T: 8.6,
        sheer: [[0, 14], [0.5, 14], [0.9, 15.5], [0.97, 16.4], [1, 17]],
        keel: [[0, 3.5], [0.08, 0.6], [0.15, 0], [0.88, 0], [0.97, 2], [1, 9]],
        deckHB: [[0, 0.86], [0.12, 0.98], [0.2, 1], [0.72, 1], [0.86, 0.8], [0.96, 0.38], [1, 0.03]],
        wlHB: [[0, 0.75], [0.15, 0.98], [0.7, 0.98], [0.86, 0.65], [0.96, 0.2], [1, 0]],
        botHB: [[0, 0.4], [0.2, 0.85], [0.7, 0.85], [0.9, 0.3], [1, 0]],
        bilge: [[0, 3.2], [0.5, 3.6], [1, 2.6]],
        flare: 1.6,
        camber: 0.4,
        boot: [0.6, 1.2],
        bulb: { z: 147, y: 4.3, r: 3.2, len: 12 },
        colors: { top: white, boot: navy, bottom: rgb(0x8a2c28), deck: rgb(0x9db4c0) },
        stations: [44, 20, 10],
      },
      [
        { name: 'stern', u0: 0, u1: 0.15 },
        { name: 'aft', u0: 0.15, u1: 0.35 },
        { name: 'midAft', u0: 0.35, u1: 0.5 },
        { name: 'midFwd', u0: 0.5, u1: 0.65 },
        { name: 'fwd', u0: 0.65, u1: 0.85 },
        { name: 'bow', u0: 0.85, u1: 1 },
      ],
    );
    const y0 = k.deckY(0);
    const H = 2.8;
    const roof = rgb(0xd5dadd);
    // hull window strip (portholes) on the parallel midbody
    if (k.at(1)) {
      for (const s of [1, -1]) {
        for (const [part, z0, z1] of [['aft', -100, -45], ['midAft', -45, 0], ['midFwd', 0, 45], ['fwd', 45, 100]] as const) {
          k.part(part);
          k.tier(0.04, z0, z1, 9.4, 13.4, { color: white, style: WIN.porthole, dx: s * (k.deckHalf(0) - 0.15), top: false });
        }
      }
    }
    // lower superstructure: boat deck (inset: the tenders hang in the recess) + 4 full-beam balcony decks
    const bal = { color: white, sideStyle: WIN.balcony, frontStyle: WIN.cabin, topColor: P.teak, topMat: MATTE };
    const yA = y0 + 2 * H;
    const yB = yA + 4 * H;
    const yC = yB + 8 * H;
    splitTier(k, 'super1', 'super2', 15.6, -126, 112, y0, yA, { color: white, style: WIN.cabin, topColor: roof, rf: 16, rb: 6 }, -6);
    splitTier(k, 'super1', 'super2', 19, -128, 112, yA, yB, { ...bal, rf: 17, rb: 6 }, -6);
    splitTier(k, 'super3', 'super4', 18.4, -118, 96, yB, yC, { ...bal, rf: 15, rb: 5 }, -6);
    k.solid('super1', 0, (y0 + yB) / 2, -67, 19, (yB - y0) / 2, 61);
    k.solid('super2', 0, (y0 + yB) / 2, 53, 19, (yB - y0) / 2, 59);
    k.solid('super3', 0, (yB + yC) / 2, -62, 18.4, (yC - yB) / 2, 56);
    k.solid('super4', 0, (yB + yC) / 2, 45, 18.4, (yC - yB) / 2, 51);
    // balcony slabs + glass rails (12 rows a side)
    if (k.at(0)) {
      const rail = rgb(0xcfe0e8);
      for (let d = 0; d < 12; d++) {
        const y = d < 4 ? yA + d * H : yB + (d - 4) * H;
        const hx = d < 4 ? 19 : 18.4;
        const [za, zb] = d < 4 ? [-118, 100] : [-110, 86];
        for (const [part, z0, z1] of [[d < 4 ? 'super1' : 'super3', za, -6], [d < 4 ? 'super2' : 'super4', -6, zb]] as const) {
          k.part(part);
          for (const s of [1, -1]) {
            k.box(s * (hx + 0.55), y + 0.06, (z0 + z1) / 2, 0.55, 0.07, (z1 - z0) / 2, white);
            k.rail([[s * (hx + 1.08), z0], [s * (hx + 1.08), z1]], y + 0.13, 1.0, rail, { mat: GLASS });
          }
        }
      }
    }
    // 20 orange tenders in davits along the boat-deck recess
    for (const s of [1, -1]) {
      for (let i = 0; i < 10; i++) {
        const z = -95 + i * 17;
        k.part('boats');
        if (k.lod === 2) {
          if (i === 0) k.box(s * 17.4, y0 + 3.2, -19, 1.5, 1.3, 85, P.orange);
          continue;
        }
        lifeboat(k, s * 17.4, y0 + 3.2, z, 11, 1.65, P.orange, P.white);
        k.part(z < -6 ? 'super1' : 'super2');
        if (k.at(0)) for (const dz of [-4, 4]) k.box(s * 16.4, y0 + 4.8, z + dz, 1.1, 0.14, 0.14, P.steel);
      }
    }
    // bridge block with wings at the front of the upper superstructure
    k.part('super4');
    k.tier(16, 94, 104, yC - 2 * H, yC, { color: white, style: WIN.bridge, frontStyle: WIN.bridge, topColor: roof, rf: 6 });
    k.tier(B / 2 + 1.5, 100, 104, yC - H, yC, { color: white, style: WIN.bridge, frontStyle: WIN.bridge, topColor: roof });
    // top deck: sun decks, two pools, the glass atrium
    const yt = yC;
    k.part('super3');
    k.plate(-6.5, 6.5, -30, -10, yt + 0.06, P.pool, { em: EM.pool, mat: { r: 0.05, m: 0.1 } });
    k.box(0, yt + 0.03, -20, 7.6, 0.06, 11, white);
    k.part('super4');
    k.plate(-5, 5, 52, 64, yt + 0.06, P.pool, { em: EM.pool, mat: { r: 0.05, m: 0.1 } });
    k.box(0, yt + 0.03, 58, 6, 0.06, 7, white);
    k.prism(rrect(9, 8, 34, 4, 4, k.lod === 0 ? 4 : 1), yt, yt + 6.4, { color: rgb(0x8fb3c4), mat: GLASS, em: EM.warm, topColor: rgb(0x9fc2d2), topEm: EM.warm });
    if (k.at(0)) {
      for (let z = 10; z <= 32; z += 4.4) k.box(0, yt + 6.45, z, 9.05, 0.08, 0.1, white);
      const deck = rgb(0xf2e6cf);
      const rnd = prng(9701);
      for (let i = 0; i < 24; i++) k.box((rnd() - 0.5) * 30, yt + 0.25, -60 + rnd() * 40, 0.4, 0.15, 0.95, deck, { mat: MATTE });
      k.rail([[18.2, -116], [18.2, 94]], yt, 1.1, rgb(0xcfe0e8), { mat: GLASS });
      k.rail([[-18.2, -116], [-18.2, 94]], yt, 1.1, rgb(0xcfe0e8), { mat: GLASS });
    }
    // funnel (raked, white with a golden band and a black top)
    k.part('funnel');
    const fseg = k.lod === 0 ? 5 : 1;
    const fTop = 74.6;
    k.prism(rrect(5.5, -80, -56, 4, 6, fseg), yt, fTop, { color: white, topColor: P.black, shiftZ: -4.5, taper: 0.94 });
    if (k.at(1)) {
      const kz = (y: number) => -4.5 * ((y - yt) / (fTop - yt));
      k.prism(rrect(5.56, -80.05, -55.95, 4, 6, fseg).map(([x, z]) => [x, z + kz(64)] as [number, number]), 64, 68, { color: rgb(0xffd35a), top: false, shiftZ: kz(68) - kz(64), taper: 0.995 });
      k.prism(rrect(5.56, -80.05, -55.95, 4, 6, fseg).map(([x, z]) => [x, z + kz(72)] as [number, number]), 72, fTop + 0.02, { color: P.black, top: false, shiftZ: kz(fTop) - kz(72), taper: 0.995 });
    }
    k.funnels.push(v3(0, fTop, -72));
    k.solid('funnel', 0, (yt + fTop) / 2, -70, 5.5, (fTop - yt) / 2, 12);
    // the spiral waterslide on the aft top deck
    k.part('slide');
    const sx = 9;
    const sz = -106;
    const sTop = yt + 15;
    k.cyl(sx, yt, sz, sx, sTop + 1.5, sz, 1.1, 1.0, k.lod === 0 ? 10 : 6, white);
    if (k.at(1)) {
      const turns = 2.6;
      const n = k.lod === 0 ? 64 : 24;
      const pts: THREE.Vector3[] = [];
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        const a = t * turns * Math.PI * 2;
        pts.push(new THREE.Vector3(sx + Math.cos(a) * 5.2, sTop - t * (sTop - yt - 1.2), sz + Math.sin(a) * 5.2));
      }
      const g = k.g;
      g.color = rgb(0xffd35a);
      g.mat = { r: 0.25, m: 0.05 };
      g.variant = 0;
      g.sway = 0;
      g.tube(pts.slice(0, Math.ceil(n / 2) + 1), 0.75, k.lod === 0 ? 8 : 5);
      g.color = rgb(0x2a8fd6);
      g.tube(pts.slice(Math.ceil(n / 2)), 0.75, k.lod === 0 ? 8 : 5);
      k.box(sx, sTop + 1.5, sz, 2.2, 0.15, 2.2, white);
    }
    // mast on the bridge
    k.part('super4');
    mast(k, 0, yC, 98, 74.4, 0.5, white);
    if (k.at(1)) k.box(0, yC + 9, 98, 5, 0.2, 0.3, white);
    radar(k, 0, yC + 4.5, 101, 7, 1);
    radar(k, 0, yC + 7.5, 96, 5.5, 2);
    k.navLights({ mast: [0, 74.2, 98], mast2: [0, 40, 138], sideZ: 102, sideY: yC - 1.2, sideX: B / 2 + 1.6, sternZ: -L / 2 + 0.6, sternY: 15, size: 0.75 });
    k.glow(0, 74.8, 98, [1, 0.15, 0.1], 2, 0.7);
    k.part('bow');
    mast(k, 0, k.deckY(138), 138, 40.4, 0.3, white);
    k.props.push({ x: 7, y: 3.2, z: -138, r: 3, side: 1 }, { x: -7, y: 3.2, z: -138, r: 3, side: -1 });
    k.bowThruster = v3(0, 4, 135);
    k.helm.set(0, yC - 1, 103.8);
    k.boards.push(v3(0, k.deckY(125) + 0.1, 125), v3(0, yt + 0.1, -40));
    k.regions.push({ name: 'pooldeck', c: [0, yt + 1, -20], h: [14, 1, 14] }, { name: 'foredeck', c: [0, k.deckY(125) + 1, 125], h: [10, 1, 10] });
  },
};
