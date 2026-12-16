import { prng } from '../../../../plane/models/builder';
import { MATTE, METAL, WIN, rgb, rrect, v3, type ShipKit } from '../kit';
import { P, deckPlan, lifeboat, mast, radar, type ShipDesign } from '../design';

const BOX_COLORS = [0xd9533f, 0x2f6db3, 0x3f8f5a, 0xe8b23a, 0x8a8f96, 0xe9e6dc, 0xc26b2d, 0x1f2a44];

/** Meridian Atlas container ship (300 × 48 × 14 m): deckhouse 2/3 aft, 20 bays × 16 rows × 6 tiers, lashing bridges. */
export const CONTAINER: ShipDesign = {
  type: 'container',
  seed: 71,
  com: [15.5, -8],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 3, fuelKg: 4_500_000 },
    { name: 'hold4', kind: 'hull', compartments: 2, oilKg: 200000 },
    { name: 'hold3', kind: 'hull', compartments: 3 },
    { name: 'hold2', kind: 'hull', compartments: 3 },
    { name: 'hold1', kind: 'hull', compartments: 3 },
    { name: 'bow', kind: 'hull', compartments: 2 },
    { name: 'deckhouse', kind: 'super' },
    { name: 'funnel', kind: 'funnel', massW: 0.3 },
  ],
  build(k: ShipKit) {
    const L = 300;
    const B = 48;
    const hullBlue = rgb(0x24406b);
    k.hull(
      {
        L, B, T: 14,
        sheer: [[0, 25], [0.5, 24.6], [0.85, 25.5], [0.95, 27], [1, 28.5]],
        keel: [[0, 7.5], [0.06, 2.4], [0.12, 0], [0.9, 0], [0.97, 2.5], [1, 15]],
        deckHB: [[0, 0.82], [0.12, 0.98], [0.2, 1], [0.7, 1], [0.85, 0.85], [0.95, 0.45], [1, 0.05]],
        wlHB: [[0, 0.5], [0.1, 0.9], [0.22, 1], [0.66, 1], [0.82, 0.72], [0.93, 0.3], [0.985, 0.04], [1, 0]],
        botHB: [[0, 0.2], [0.2, 0.92], [0.65, 0.92], [0.85, 0.35], [1, 0]],
        bilge: [[0, 2.5], [0.2, 5], [0.7, 5], [1, 2.2]],
        flare: 2.2,
        camber: 0.5,
        boot: [1.0, 1.2],
        bulb: { z: 150, y: 7.2, r: 4.4, len: 17 },
        colors: { top: hullBlue, boot: P.black, bottom: P.antifoul, deck: rgb(0x56605a) },
        stations: [44, 20, 10],
      },
      [
        { name: 'stern', u0: 0, u1: 0.2 },
        { name: 'hold4', u0: 0.2, u1: 0.33 },
        { name: 'hold3', u0: 0.33, u1: 0.52 },
        { name: 'hold2', u0: 0.52, u1: 0.71 },
        { name: 'hold1', u0: 0.71, u1: 0.9 },
        { name: 'bow', u0: 0.9, u1: 1 },
      ],
    );
    const partAt = (z: number) => {
      const u = (z + L / 2) / L;
      return u < 0.2 ? 'stern' : u < 0.33 ? 'hold4' : u < 0.52 ? 'hold3' : u < 0.71 ? 'hold2' : u < 0.9 ? 'hold1' : 'bow';
    };
    const yDeck = k.deckY(0);
    // fo'c'sle (raised bow deck) + breakwater
    k.part('bow');
    const yf = k.deckY(140);
    k.prism(deckPlan(k, 136, L / 2 - 1, 0.3, k.lod === 0 ? 8 : 4), yf - 0.4, yf + 2.6, { color: hullBlue, topColor: rgb(0x6b6f66) });
    if (k.at(1)) k.prism([[18, 134], [0, 138.5], [-18, 134], [-18, 133.2], [0, 137.7], [18, 133.2]], yf, yf + 4.2, { color: P.white });
    // foremast
    mast(k, 0, yf + 2.6, 143, 42, 0.35, P.white);
    // the stacks: bays (forward of the deckhouse 14, aft of the funnel 6), rows by the deck width, 6 tiers
    const rnd = prng(7101);
    const PITCH = 12.8;
    const bays: number[] = [];
    for (let b = 0; b < 14; b++) bays.push(-44 + PITCH / 2 + b * PITCH);
    for (let b = 0; b < 6; b++) bays.push(-68 - PITCH / 2 - b * PITCH);
    const TIERS = 6;
    const RW = 2.52;
    for (const zc of bays) {
      const half = Math.min(k.deckHalf(zc - 6), k.deckHalf(zc + 6)) - 1.2;
      const rows = Math.min(16, Math.max(2, Math.floor((2 * half) / RW)));
      const part = partAt(zc);
      const yh = k.deckY(zc) + 1.6;
      // hatch cover
      k.part(part);
      k.box(0, yh - 0.8, zc, (rows * RW) / 2 + 0.3, 0.8, 6.25, rgb(0x6f7a6c), { mat: MATTE });
      if (k.at(0)) {
        // lashing bridge between this bay and the next one aft
        const zb = zc - PITCH / 2;
        for (const s of [1, -1]) k.box(s * ((rows * RW) / 2 + 0.5), yh + 2.4, zb, 0.25, 2.4, 0.25, P.yellow);
        k.box(0, yh + 4.9, zb, (rows * RW) / 2 + 0.6, 0.15, 0.3, P.yellow);
      }
      const colorsBand: number[] = [];
      for (let r = 0; r < rows; r++) {
        const x = (r - (rows - 1) / 2) * RW;
        for (let t = 0; t < TIERS; t++) {
          const c = BOX_COLORS[Math.floor(rnd() * BOX_COLORS.length)];
          if (t === TIERS - 1 && rnd() < 0.05) continue; // ragged top tier
          k.cargo.push({ part, x, y: yh + 1.3 + t * 2.6, z: zc, hx: 1.2, hy: 1.29, hz: 6.08, yaw: 0, color: c, tier: t });
          if (t === TIERS - 2 && r % 4 === 1) colorsBand.push(c);
        }
      }
      // far LOD: four colour blocks per bay instead of boxes
      if (k.lod === 2) {
        const bands = Math.max(1, Math.ceil(rows / 4));
        for (let j = 0; j < bands; j++) {
          const r0 = j * 4;
          const r1 = Math.min(rows, r0 + 4);
          const x0 = (r0 - (rows - 1) / 2) * RW - RW / 2;
          const x1 = (r1 - 1 - (rows - 1) / 2) * RW + RW / 2;
          k.box((x0 + x1) / 2, yh + (TIERS * 2.6) / 2, zc, (x1 - x0) / 2 - 0.05, (TIERS * 2.6) / 2, 6.08, rgb(colorsBand[j % Math.max(1, colorsBand.length)] ?? 0x8a8f96), { mat: MATTE });
        }
      }
      k.solid(part, 0, yh + (TIERS * 2.6) / 2, zc, (rows * RW) / 2, (TIERS * 2.6) / 2, 6.2);
    }
    // deckhouse: tall narrow accommodation block 2/3 aft, bridge with full-beam wings
    k.part('deckhouse');
    const nDecks = 12;
    const H = 2.8;
    const yTop = yDeck + nDecks * H;
    k.tier(13, -58, -46, yDeck, yTop, { color: P.white, style: WIN.cabin, frontStyle: WIN.cabin, topColor: rgb(0xb9bfc4), rf: 1, rb: 1 });
    k.tier(B / 2, -52.5, -46.4, yTop, yTop + 3.1, { color: P.white, style: WIN.bridge, frontStyle: WIN.bridge, topColor: rgb(0xb9bfc4) });
    k.solid('deckhouse', 0, (yDeck + yTop) / 2, -52, 13, (yTop - yDeck) / 2, 6);
    k.solid('deckhouse', 0, yTop + 1.5, -49.5, B / 2, 1.6, 3);
    mast(k, 0, yTop + 3.1, -50, 75.8, 0.4, P.white);
    if (k.at(1)) k.box(0, yTop + 9, -50, 4.5, 0.18, 0.25, P.white);
    radar(k, 0, yTop + 5.2, -48.5, 6.5, 1);
    radar(k, 0, yTop + 8.2, -51, 5, 2);
    // funnel just aft of the deckhouse
    k.part('funnel');
    const seg = k.lod === 0 ? 4 : 1;
    k.prism(rrect(5, -67, -59.5, 2.2, 2.2, seg), yDeck, 66, { color: rgb(0xe9e6dc), topColor: P.black });
    if (k.at(1)) {
      k.prism(rrect(5.05, -67.05, -59.45, 2.2, 2.2, seg), 52, 57.5, { color: hullBlue, top: false });
      k.prism(rrect(5.05, -67.05, -59.45, 2.2, 2.2, seg), 63.5, 66.05, { color: P.black, top: false });
    }
    k.funnels.push(v3(0, 66, -63));
    k.solid('funnel', 0, (yDeck + 66) / 2, -63, 5, (66 - yDeck) / 2, 3.8);
    // stern: freefall lifeboat on its ramp, mooring deck
    k.part('stern');
    const ys = k.deckY(-140);
    if (k.at(1)) {
      lifeboat(k, 0, ys + 4.2, -146, 9, 1.6, P.orange, P.orange);
      k.box(0, ys + 2.4, -144, 1.8, 0.2, 5, P.steel, { mat: METAL });
    }
    k.navLights({ mast: [0, 75.6, -50], mast2: [0, 42.2, 143], sideZ: -47, sideY: yTop + 1.8, sideX: B / 2 + 0.1, sternZ: -L / 2 + 0.6, sternY: ys + 2.5, size: 0.7 });
    k.glow(0, 76.2, -50, [1, 0.15, 0.1], 2, 0.7);
    k.props.push({ x: 0, y: 6.2, z: -144, r: 4.6, side: 0 });
    k.rudders.push(v3(0, 8, -147.5));
    k.bowThruster = v3(0, 6, 136);
    k.helm.set(0, yTop + 1.9, -46.6);
    k.boards.push(v3(0, yf + 2.8, 142), v3(-20, yDeck + 0.2, -40));
    k.regions.push({ name: 'foredeck', c: [0, yf + 3, 144], h: [12, 1, 6] }, { name: 'stacks', c: [0, yDeck + 10, 40], h: [20, 9, 90] });
  },
};

/** Pelican Crown VLCC (330 × 60 × 21 m): black wall over a red underbody, pipe manifolds, catwalk, aft superstructure. */
export const TANKER: ShipDesign = {
  type: 'tanker',
  seed: 89,
  com: [16, -6],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 3, fuelKg: 6_000_000 },
    { name: 'tank5', kind: 'cargo', compartments: 2, oilKg: 50_000_000 },
    { name: 'tank4', kind: 'cargo', compartments: 2, oilKg: 50_000_000 },
    { name: 'tank3', kind: 'cargo', compartments: 2, oilKg: 50_000_000 },
    { name: 'tank2', kind: 'cargo', compartments: 2, oilKg: 50_000_000 },
    { name: 'tank1', kind: 'cargo', compartments: 2, oilKg: 50_000_000 },
    { name: 'bow', kind: 'hull', compartments: 2 },
    { name: 'superstructure', kind: 'super' },
    { name: 'funnel', kind: 'funnel', massW: 0.3 },
  ],
  build(k: ShipKit) {
    const L = 330;
    const B = 60;
    const black = rgb(0x1b1f24);
    const red = rgb(0xa8322a);
    k.hull(
      {
        L, B, T: 21,
        sheer: [[0, 29.5], [0.5, 29], [0.9, 30], [0.97, 31.2], [1, 32]],
        keel: [[0, 9.5], [0.06, 3], [0.1, 0], [0.92, 0], [0.98, 3.5], [1, 21]],
        deckHB: [[0, 0.84], [0.1, 0.98], [0.18, 1], [0.78, 1], [0.9, 0.82], [0.97, 0.45], [1, 0.08]],
        wlHB: [[0, 0.58], [0.1, 0.95], [0.18, 1], [0.8, 1], [0.92, 0.72], [0.98, 0.26], [1, 0]],
        botHB: [[0, 0.3], [0.15, 0.95], [0.82, 0.95], [0.95, 0.4], [1, 0]],
        bilge: [[0, 3], [0.2, 6], [0.8, 6], [1, 3]],
        flare: 2.0,
        camber: 0.6,
        boot: [0.6, 1.4],
        bulb: { z: 165, y: 10, r: 6.8, len: 20 },
        colors: { top: black, boot: rgb(0x7d241e), bottom: red, deck: rgb(0x6b2f2a) },
        stations: [44, 20, 10],
      },
      [
        { name: 'stern', u0: 0, u1: 0.15 },
        { name: 'tank5', u0: 0.15, u1: 0.3 },
        { name: 'tank4', u0: 0.3, u1: 0.45 },
        { name: 'tank3', u0: 0.45, u1: 0.6 },
        { name: 'tank2', u0: 0.6, u1: 0.75 },
        { name: 'tank1', u0: 0.75, u1: 0.9 },
        { name: 'bow', u0: 0.9, u1: 1 },
      ],
    );
    const partAt = (z: number) => {
      const u = (z + L / 2) / L;
      return u < 0.15 ? 'stern' : u < 0.3 ? 'tank5' : u < 0.45 ? 'tank4' : u < 0.6 ? 'tank3' : u < 0.75 ? 'tank2' : u < 0.9 ? 'tank1' : 'bow';
    };
    const yDeck = k.deckY(0);
    const green = rgb(0x4f6b52);
    // deck piping: 4 long lines + the catwalk (posts every 12 m) + midship manifolds and hose cranes
    const z0 = -112;
    const z1 = 146;
    for (const [a, b] of [[z0, -50], [-50, 0], [0, 50], [50, 100], [100, z1]] as const) {
      k.part(partAt((a + b) / 2));
      if (k.lod === 2) {
        k.box(0, yDeck + 0.6, (a + b) / 2, 4, 0.6, (b - a) / 2, green);
        continue;
      }
      for (const x of k.lod === 0 ? [-3.2, -1.6, 1.6, 3.2] : [-2.4, 2.4]) k.cyl(x, yDeck + 0.7, a, x, yDeck + 0.7, b, 0.38, 0.38, k.lod === 0 ? 8 : 5, green, { caps: false });
      k.box(0, yDeck + 2.6, (a + b) / 2, 0.8, 0.12, (b - a) / 2, P.grey, { mat: METAL });
      if (k.at(0)) for (let z = a + 6; z < b; z += 12) k.box(0, yDeck + 1.3, z, 0.12, 1.3, 0.12, P.grey);
    }
    k.part('tank3');
    for (const dz of [-3, 0, 3]) {
      if (k.lod === 2 && dz !== 0) continue;
      k.cyl(26, yDeck + 1.6, dz, -26, yDeck + 1.6, dz, 0.45, 0.45, k.lod === 0 ? 8 : 5, green);
    }
    if (k.at(1)) {
      for (const s of [1, -1]) {
        k.cyl(s * 21, yDeck, 6, s * 21, yDeck + 9, 6, 0.6, 0.5, 8, P.white);
        k.cyl(s * 21, yDeck + 8.5, 6, s * 12, yDeck + 13, -4, 0.35, 0.25, 6, P.white);
        if (k.at(0)) for (let i = 0; i < 5; i++) k.box(s * (26 - i * 1.2), yDeck + 2.6, -1.5 + (i % 2) * 3, 0.4, 0.5, 0.4, P.red);
      }
    }
    // tank domes / hatches along both sides
    if (k.at(0)) {
      for (let z = -100; z <= 140; z += 24) {
        k.part(partAt(z));
        for (const s of [1, -1]) k.cyl(s * 18, yDeck, z, s * 18, yDeck + 1.2, z, 1.2, 1.0, 8, green);
      }
    }
    // fo'c'sle
    k.part('bow');
    const yf = k.deckY(152);
    k.prism(deckPlan(k, 148, L / 2 - 1, 0.3, k.lod === 0 ? 8 : 4), yf - 0.3, yf + 2.6, { color: black, topColor: rgb(0x6b2f2a) });
    mast(k, 0, yf + 2.6, 156, 45, 0.4, P.white);
    // aft superstructure: 7 decks, full-beam bridge wings, mast
    k.part('superstructure');
    const H = 2.8;
    const yTop = yDeck + 7 * H;
    k.tier(21, -140, -116, yDeck, yTop, { color: rgb(0xf2f0ea), style: WIN.cabin, frontStyle: WIN.cabin, topColor: rgb(0xb9bfc4), rf: 1.5, rb: 1.5 });
    k.tier(B / 2, -124, -116.5, yTop, yTop + 3.1, { color: rgb(0xf2f0ea), style: WIN.bridge, frontStyle: WIN.bridge, topColor: rgb(0xb9bfc4) });
    k.solid('superstructure', 0, (yDeck + yTop) / 2, -128, 21, (yTop - yDeck) / 2, 12);
    mast(k, 0, yTop + 3.1, -121, 70.8, 0.45, P.white);
    radar(k, 0, yTop + 5.4, -119, 7, 1);
    radar(k, 0, yTop + 8.6, -122, 5.5, 2);
    for (const s of [1, -1]) {
      if (k.lod === 2) break;
      lifeboat(k, s * 22.5, yDeck + 2 * H + 1.2, -128, 8.5, 1.5, P.orange, P.orange);
    }
    // funnel on the poop deck
    k.part('funnel');
    const seg = k.lod === 0 ? 4 : 1;
    k.prism(rrect(6, -158, -145, 3, 3, seg), yDeck, 62, { color: red, topColor: P.black, shiftZ: -1.5 });
    if (k.at(1)) {
      k.prism(rrect(6.05, -158.05, -144.95, 3, 3, seg), 50, 54, { color: P.white, top: false, shiftZ: -0.2 });
      k.prism(rrect(6.05, -158.05, -144.95, 3, 3, seg), 59.5, 62.05, { color: P.black, top: false, shiftZ: -0.12 });
    }
    k.funnels.push(v3(0, 62, -153));
    k.solid('funnel', 0, (yDeck + 62) / 2, -151.5, 6, (62 - yDeck) / 2, 6.5);
    k.navLights({ mast: [0, 70.6, -121], mast2: [0, 45.2, 156], sideZ: -117, sideY: yTop + 1.8, sideX: B / 2 + 0.1, sternZ: -L / 2 + 0.6, sternY: k.deckY(-160) + 2, size: 0.8 });
    k.glow(0, 71, -121, [1, 0.15, 0.1], 2, 0.8);
    k.props.push({ x: 0, y: 8.5, z: -160, r: 5, side: 0 });
    k.rudders.push(v3(0, 10, -163.5));
    k.bowThruster = v3(0, 8, 150);
    k.helm.set(0, yTop + 1.9, -116.7);
    k.boards.push(v3(0, yf + 2.8, 154), v3(-26, yDeck + 0.2, 0));
    k.regions.push({ name: 'manifold', c: [0, yDeck + 2, 0], h: [28, 2, 8] }, { name: 'maindeck', c: [0, yDeck + 1, 20], h: [28, 1, 120] });
  },
};
