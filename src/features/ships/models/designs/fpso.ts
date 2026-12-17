import { METAL, WIN, rgb, rrect, v3, type ShipKit } from '../kit';
import { P, deckPlan, lifeboat, mast, radar, type ShipDesign } from '../design';

/**
 * T7-N08 · Wildcat Spirit FPSO (260 × 46 × 16 m): a floating production ship moored on a bow turret (it never sails):
 * the boxy tanker hull, six process modules on stools midships, the flare tower at the bow beside the turret, the
 * accommodation block + helideck aft, offloading reel on the stern. Her tanks blow like a tanker's (SH03 tankBlast).
 */
export const FPSO: ShipDesign = {
  type: 'fpso',
  seed: 137,
  com: [14, -4],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 3, fuelKg: 3_000_000 },
    { name: 'tank3', kind: 'cargo', compartments: 2, oilKg: 60_000_000 },
    { name: 'tank2', kind: 'cargo', compartments: 2, oilKg: 60_000_000 },
    { name: 'tank1', kind: 'cargo', compartments: 2, oilKg: 60_000_000 },
    { name: 'bow', kind: 'hull', compartments: 2 },
    { name: 'process', kind: 'super', massW: 0.6 },
    { name: 'quarters', kind: 'super' },
    { name: 'flare', kind: 'mast', massW: 0.2 },
  ],
  build(k: ShipKit) {
    const L = 260;
    const B = 46;
    const hullC = rgb(0x6d1f1c);
    const red = rgb(0x9c2b25);
    k.hull(
      {
        L, B, T: 16,
        sheer: [[0, 25.5], [0.5, 25], [0.92, 26], [1, 27.5]],
        keel: [[0, 7], [0.05, 2], [0.08, 0], [0.95, 0], [0.99, 4], [1, 14]],
        deckHB: [[0, 0.9], [0.06, 1], [0.9, 1], [0.97, 0.82], [1, 0.5]],
        wlHB: [[0, 0.75], [0.08, 1], [0.9, 1], [0.97, 0.7], [1, 0.3]],
        botHB: [[0, 0.5], [0.1, 0.97], [0.9, 0.97], [0.98, 0.5], [1, 0.1]],
        bilge: [[0, 3], [0.2, 4], [0.8, 4], [1, 3]],
        flare: 0.6,
        camber: 0.4,
        boot: [0.5, 1.2],
        colors: { top: hullC, boot: rgb(0x4a1512), bottom: red, deck: rgb(0x5c5f63) },
        stations: [36, 18, 9],
      },
      [
        { name: 'stern', u0: 0, u1: 0.18 },
        { name: 'tank3', u0: 0.18, u1: 0.42 },
        { name: 'tank2', u0: 0.42, u1: 0.66 },
        { name: 'tank1', u0: 0.66, u1: 0.88 },
        { name: 'bow', u0: 0.88, u1: 1 },
      ],
    );
    const yDeck = k.deckY(0);
    const grey = rgb(0x8a9096);
    const dark = rgb(0x4b5057);
    const yellow = rgb(0xe9b42a);
    const green = rgb(0x4f6b52);
    const white = rgb(0xf0efe9);
    // process modules on stools: 3 × 2, each a stack of decks with vessels and pipe racks
    k.part('process');
    for (let i = 0; i < 3; i++) {
      for (const s of [1, -1]) {
        const z = -60 + i * 52;
        const x = s * 11;
        const y0 = yDeck + 3;
        k.box(x, y0 - 1.5, z, 9.5, 1.5, 20, dark);
        k.box(x, y0 + 0.4, z, 10, 0.4, 21, grey);
        k.box(x, y0 + 8.4, z, 10, 0.4, 21, grey);
        if (k.lod === 2) {
          k.box(x, y0 + 6, z, 9, 5, 19, i === 1 ? white : green);
          continue;
        }
        for (let c = -1; c <= 1; c += 2) for (let d = -1; d <= 1; d += 2) k.box(x + c * 9, y0 + 4.4, z + d * 19, 0.4, 4, 0.4, yellow);
        k.cyl(x, y0 + 3, z - 16, x, y0 + 3, z + 16, 2.3, 2.3, k.lod === 0 ? 10 : 6, i === 1 ? white : rgb(0xe6e1d3), { caps: true });
        k.cyl(x - s * 5, y0 + 0.8, z + 6, x - s * 5, y0 + 15, z + 6, 1.6, 1.6, k.lod === 0 ? 8 : 5, white, { caps: true });
        if (k.at(0)) for (let p = -3; p <= 3; p++) k.cyl(x - 9, y0 + 7 + (p & 1), z + p * 2.5, x + 9, y0 + 7 + (p & 1), z + p * 2.5, 0.3, 0.3, 5, p % 2 ? yellow : green, { caps: false });
      }
    }
    // the central pipe rack down the whole deck
    for (const x of [-1.6, 1.6]) k.cyl(x, yDeck + 1.4, -95, x, yDeck + 1.4, 105, 0.5, 0.5, k.lod === 0 ? 8 : 4, green, { caps: false });
    k.solid('process', 0, yDeck + 8, 0, 21, 6, 82);
    // bow turret + the flare tower
    k.part('bow');
    const zt = 106;
    const yb = k.deckY(zt);
    k.cyl(0, yb, zt, 0, yb + 9, zt, 9, 9, k.lod === 0 ? 16 : 8, grey, { caps: true });
    k.cyl(0, yb + 9, zt, 0, yb + 14, zt, 6, 5, k.lod === 0 ? 12 : 6, yellow, { caps: true });
    k.part('flare');
    const zf = 90;
    const yf = k.deckY(zf);
    const H = 78;
    if (k.lod === 2) k.box(0, yf + H / 2, zf, 2.5, H / 2, 2.5, grey);
    else {
      for (const [sx, sz] of [[1, 1], [-1, 1], [-1, -1], [1, -1]] as const) k.cyl(sx * 4, yf, zf + sz * 4, sx * 1.4, yf + H, zf + sz * 1.4, 0.45, 0.35, 5, grey, { caps: false });
      if (k.at(0)) for (let y = 8; y < H; y += 9) {
        const w = 4 - (2.6 * y) / H;
        k.box(0, yf + y, zf + w, w, 0.2, 0.2, red);
        k.box(0, yf + y, zf - w, w, 0.2, 0.2, red);
        k.box(w, yf + y, zf, 0.2, 0.2, w, red);
        k.box(-w, yf + y, zf, 0.2, 0.2, w, red);
      }
    }
    k.cyl(0, yf + H, zf, 0, yf + H + 3, zf, 0.9, 0.7, 6, P.black, { caps: true });
    k.glow(0, yf + H + 4, zf, [1, 0.55, 0.15], 2, 2.4);
    k.solid('flare', 0, yf + H / 2, zf, 4, H / 2, 4);
    // accommodation aft: 6 storeys + bridge, helideck over the stern
    k.part('quarters');
    const hs = 3;
    const yTop = yDeck + 6 * hs;
    k.tier(18, -118, -95, yDeck, yTop, { color: white, style: WIN.cabin, frontStyle: WIN.cabin, topColor: rgb(0xb9bfc4), rf: 1.2, rb: 1.2 });
    k.tier(B / 2 - 1, -108, -98, yTop, yTop + 3, { color: white, style: WIN.bridge, frontStyle: WIN.bridge, topColor: rgb(0xb9bfc4) });
    k.solid('quarters', 0, (yDeck + yTop) / 2, -106, 18, (yTop - yDeck) / 2, 11.5);
    const yh = yTop + 5;
    k.box(0, yh, -124, 13, 0.4, 12, rgb(0x2f5a3a));
    if (k.at(1)) {
      k.box(-3, yh + 0.42, -124, 0.6, 0.02, 4, P.white);
      k.box(3, yh + 0.42, -124, 0.6, 0.02, 4, P.white);
      k.box(0, yh + 0.42, -124, 3, 0.02, 0.5, P.white);
      for (const [sx, sz] of [[-10, -116], [10, -116], [-10, -132], [10, -132]] as const) k.cyl(sx, yDeck, sz, sx * 0.8, yh - 0.4, sz, 0.5, 0.4, 5, grey, { caps: false });
    }
    mast(k, 0, yTop + 3, -103, yTop + 22, 0.4, P.white);
    radar(k, 0, yTop + 6, -101, 6, 1);
    for (const s of [1, -1]) if (k.lod !== 2) lifeboat(k, s * 19.5, yDeck + 2 * hs + 1, -106, 8.5, 1.5, P.orange, P.orange);
    // offloading reel on the stern
    k.part('stern');
    const ys = k.deckY(-126);
    k.cyl(-6, ys + 3, -127, 6, ys + 3, -127, 2.8, 2.8, k.lod === 0 ? 12 : 6, yellow, { caps: true });
    k.box(0, ys + 0.6, -127, 7, 0.6, 2.5, dark, { mat: METAL });
    k.prism(rrect(5, -131, -122, 1.5, 1.5, k.lod === 0 ? 3 : 1), ys, ys + 2, { color: hullC, topColor: grey });
    // fo'c'sle rail
    k.part('bow');
    k.prism(deckPlan(k, 118, L / 2 - 1, 0.3, k.lod === 0 ? 8 : 4), yb - 0.3, yb + 1.2, { color: hullC, topColor: grey });
    k.funnels.push(v3(0, yf + H + 2, zf));
    k.navLights({ mast: [0, yTop + 22, -103], mast2: [0, yf + H + 1, zf], sideZ: -100, sideY: yTop + 1.5, sideX: B / 2, sternZ: -L / 2 + 0.6, sternY: ys + 2, size: 0.8 });
    k.props.push({ x: 0, y: 6, z: -126, r: 4, side: 0 });
    k.rudders.push(v3(0, 8, -129));
    k.bowThruster = v3(0, 6, 118);
    k.helm.set(0, yTop + 1.6, -99);
    k.boards.push(v3(0, yb + 1.4, 124), v3(-B / 2 + 2, yDeck + 0.2, -60), v3(0, yh + 0.6, -124));
    k.regions.push({ name: 'process', c: [0, yDeck + 10, 0], h: [20, 6, 80] }, { name: 'helideck', c: [0, yh + 0.5, -124], h: [12, 1, 11] });
  },
};
