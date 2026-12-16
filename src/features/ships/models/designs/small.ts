import { GLASS, METAL, MATTE, rgb, rrect, v3, type ShipKit } from '../kit';
import { P, deckPlan, mast, radar, type ShipDesign } from '../design';

/** Skeeter jet ski (3.3 × 1.2 × 0.35 m): lime deep-V tub, black saddle, hood hump, handlebars. */
export const JETSKI: ShipDesign = {
  type: 'jetski',
  seed: 3,
  com: [0.42, -0.2],
  parts: [
    { name: 'hull', kind: 'hull', compartments: 1, fuelKg: 50 },
    { name: 'seat', kind: 'misc', massW: 0.15 },
  ],
  build(k: ShipKit) {
    const L = 3.3;
    k.hull(
      {
        L, B: 1.2, T: 0.35,
        sheer: [[0, 0.62], [0.5, 0.66], [0.9, 0.78], [1, 0.8]],
        keel: [[0, 0.02], [0.6, 0], [0.85, 0.12], [1, 0.62]],
        deckHB: [[0, 0.82], [0.4, 1], [0.8, 0.8], [0.95, 0.4], [1, 0.05]],
        wlHB: [[0, 0.78], [0.45, 0.92], [0.8, 0.6], [0.95, 0.15], [1, 0]],
        botHB: [[0, 0], [1, 0]],
        bilge: [[0, 1.25], [1, 1.2]],
        flare: 1.5,
        camber: 0.05,
        boot: [0.06, 0.08],
        colors: { top: P.lime, boot: P.black, bottom: rgb(0x2a2d33), deck: rgb(0x1d1f23) },
        stations: [20, 10, 6],
      },
      [{ name: 'hull', u0: 0, u1: 1 }],
    );
    k.part('hull');
    const y = k.deckY(0);
    k.prism([[0.38, 0.2], [0.3, 1.0], [0, 1.32], [-0.3, 1.0], [-0.38, 0.2]], y - 0.02, y + 0.26, { color: P.lime, topColor: P.lime, taper: 0.88 });
    // steering column + bars (the rider's hands at ~1.2 m above the water)
    k.box(0, y + 0.5, 0.3, 0.07, 0.26, 0.07, P.black);
    k.cyl(-0.4, y + 0.8, 0.24, 0.4, y + 0.8, 0.24, 0.024, 0.024, k.lod === 0 ? 6 : 4, P.black, { mat: METAL });
    if (k.at(1)) k.box(0, y + 0.34, 0.55, 0.22, 0.05, 0.12, rgb(0x2b3a47), { mat: GLASS });
    k.part('seat');
    k.tier(0.2, -1.3, 0.12, y - 0.02, y + 0.3, { color: P.black, topColor: rgb(0x24262b), rf: 0.15, rb: 0.1, mat: MATTE });
    k.props.push({ x: 0, y: 0.05, z: -1.62, r: 0.1, side: 0 });
    k.helm.set(0, y + 0.95, -0.35);
    k.boards.push(k.helm.clone().setY(y + 0.3));
    k.regions.push({ name: 'seat', c: [0, y + 0.3, -0.6], h: [0.25, 0.2, 0.7] });
    k.solid('hull', 0, 0.4, 0, 0.55, 0.38, L / 2);
  },
};

/** Rip Tide 38 offshore speedboat (11.6 × 2.6 × 0.7 m): deep-V red/black racer, raked screen, twin outboards. */
export const SPEEDBOAT: ShipDesign = {
  type: 'speedboat',
  seed: 11,
  com: [0.62, -1.0],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 1, fuelKg: 400 },
    { name: 'cockpit', kind: 'hull', compartments: 1 },
    { name: 'bow', kind: 'hull', compartments: 1 },
    { name: 'motorL', kind: 'engine', massW: 0.12, oilKg: 10 },
    { name: 'motorR', kind: 'engine', massW: 0.12, oilKg: 10 },
  ],
  build(k: ShipKit) {
    const L = 11.6;
    k.hull(
      {
        L, B: 2.6, T: 0.7,
        sheer: [[0, 1.2], [0.5, 1.28], [0.85, 1.42], [1, 1.5]],
        keel: [[0, 0.06], [0.5, 0], [0.8, 0.06], [0.93, 0.35], [1, 1.25]],
        deckHB: [[0, 0.88], [0.35, 1], [0.65, 0.96], [0.85, 0.7], [0.95, 0.35], [1, 0.02]],
        wlHB: [[0, 0.82], [0.4, 0.9], [0.7, 0.78], [0.88, 0.42], [0.97, 0.08], [1, 0]],
        botHB: [[0, 0], [1, 0]],
        bilge: [[0, 1.15], [1, 1.1]],
        flare: 2,
        camber: 0.07,
        boot: [0.12, 0.14],
        colors: { top: rgb(0xe2392e), boot: P.black, bottom: rgb(0x24272c), deck: rgb(0xf2f2ee) },
        stations: [28, 14, 8],
      },
      [
        { name: 'stern', u0: 0, u1: 0.3 },
        { name: 'cockpit', u0: 0.3, u1: 0.62 },
        { name: 'bow', u0: 0.62, u1: 1 },
      ],
    );
    const yd = k.deckY(0);
    // a black racing flash along the sheer (bow part)
    k.part('bow');
    if (k.at(1)) {
      k.box(0, k.deckY(3.2) + 0.04, 3.2, 0.5, 0.05, 1.2, P.black);
    }
    // cockpit: raked windscreen, console, two bolsters
    k.part('cockpit');
    k.prism([[1.05, 0.55], [1.05, 0.78], [-1.05, 0.78], [-1.05, 0.55]], yd, yd + 0.58, { color: rgb(0x2a3a48), mat: GLASS, shiftZ: -0.5, taper: 0.92 });
    k.box(0, yd + 0.32, 0.2, 0.9, 0.32, 0.25, P.white);
    if (k.at(1)) {
      for (const x of [0.48, -0.48]) {
        k.box(x, yd + 0.42, -0.9, 0.34, 0.42, 0.36, P.black, { mat: MATTE });
        k.box(x, yd + 0.86, -1.18, 0.34, 0.2, 0.08, P.black, { mat: MATTE });
      }
      k.cyl(0.48, yd + 0.72, -0.05, 0.48, yd + 0.86, 0.02, 0.16, 0.16, 10, P.black);
    }
    // stern: engine hatch + sun pad
    k.part('stern');
    k.box(0, yd + 0.1, -3.9, 1.05, 0.12, 1.4, P.white);
    if (k.at(0)) k.box(0, yd + 0.25, -3.9, 0.9, 0.06, 1.1, rgb(0xd7d2c8), { mat: MATTE });
    // twin outboards on the transom
    for (const [name, x] of [['motorL', 0.55], ['motorR', -0.55]] as const) {
      k.part(name);
      const z = -L / 2 - 0.32;
      k.tier(0.27, z - 0.4, z + 0.36, yd - 0.05, yd + 0.72, { color: P.black, rf: 0.12, rb: 0.16, mat: { r: 0.3, m: 0.2 }, dx: x });
      if (k.at(1)) k.box(x, yd + 0.42, z - 0.02, 0.275, 0.05, 0.37, rgb(0xe2392e));
      k.box(x, yd - 0.45, z, 0.11, 0.42, 0.2, P.black);
      k.box(x, 0.0, z - 0.04, 0.05, 0.42, 0.22, rgb(0x2a2d33));
      k.cyl(x, -0.16, z - 0.3, x, -0.16, z - 0.42, 0.06, 0.03, 6, rgb(0xb0b6bd), { mat: METAL });
    }
    // sport arch over the aft cockpit (radar dome + masthead light on top), sidelights at the bow
    k.part('stern');
    const ya = yd + 1.55;
    for (const s of [1, -1]) k.cyl(s * 1.05, yd, -2.7, s * 0.95, ya, -3.1, 0.07, 0.06, k.lod === 0 ? 6 : 4, P.white);
    k.box(0, ya, -3.1, 1.05, 0.09, 0.22, P.white);
    if (k.at(1)) {
      k.latheY(0, ya + 0.08, -3.1, [[0.02, 0], [0.26, 0.05], [0.28, 0.14], [0.18, 0.22], [0.02, 0.24]], 8, P.white);
      k.cyl(0, ya, -3.35, 0, ya + 0.32, -3.35, 0.02, 0.015, 5, P.grey);
    }
    k.navLights({ mast: [0, ya + 0.34, -3.35], sideZ: 3.0, sideY: yd + 0.12, sideX: 0.95, sternZ: -5.9, sternY: yd + 0.3, size: 0.12 });
    k.props.push({ x: 0.55, y: -0.16, z: -L / 2 - 0.7, r: 0.2, side: 1 }, { x: -0.55, y: -0.16, z: -L / 2 - 0.7, r: 0.2, side: -1 });
    k.helm.set(0.48, yd + 1.15, -0.7);
    k.boards.push(v3(0, yd + 0.3, -3.2));
    k.regions.push({ name: 'cockpit', c: [0, yd + 0.4, -1], h: [1.1, 0.5, 1.6] });
    k.solid('cockpit', 0, yd + 0.3, 0.35, 1.0, 0.3, 0.25);
  },
};

/** Marnie Gale stern trawler (34 × 8.5 × 3.8 m): red hull, shelter deck, forward wheelhouse, A-frame gantry, net drum, outriggers. */
export const TRAWLER: ShipDesign = {
  type: 'trawler',
  seed: 23,
  com: [3.4, -1.2],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 2, fuelKg: 60000 },
    { name: 'mid', kind: 'hull', compartments: 2, oilKg: 2000 },
    { name: 'bow', kind: 'hull', compartments: 2 },
    { name: 'wheelhouse', kind: 'super' },
    { name: 'gantry', kind: 'misc', massW: 0.4 },
    { name: 'mast', kind: 'mast', massW: 0.15 },
  ],
  build(k: ShipKit) {
    const L = 34;
    const B = 8.5;
    k.hull(
      {
        L, B, T: 3.8,
        sheer: [[0, 5.2], [0.4, 5.0], [0.7, 5.2], [0.9, 6.2], [1, 6.9]],
        keel: [[0, 1.7], [0.12, 0.6], [0.3, 0], [0.85, 0], [0.95, 0.9], [1, 5.0]],
        deckHB: [[0, 0.86], [0.15, 0.97], [0.5, 1], [0.78, 0.92], [0.93, 0.55], [1, 0.08]],
        wlHB: [[0, 0.62], [0.2, 0.9], [0.5, 0.98], [0.75, 0.85], [0.92, 0.38], [1, 0]],
        botHB: [[0, 0.1], [0.3, 0.5], [0.6, 0.5], [0.85, 0.15], [1, 0]],
        bilge: [[0, 2.4], [1, 2.2]],
        flare: 1.6,
        camber: 0.15,
        bulwark: { h: 1.1, u0: 0, u1: 1 },
        boot: [0.3, 0.5],
        colors: { top: P.red, boot: P.black, bottom: rgb(0x2f343a), deck: rgb(0x5f6e66), bulwarkIn: rgb(0xd9d3c3) },
        stations: [30, 14, 8],
      },
      [
        { name: 'stern', u0: 0, u1: 0.32 },
        { name: 'mid', u0: 0.32, u1: 0.64 },
        { name: 'bow', u0: 0.64, u1: 1 },
      ],
    );
    // shelter deck forward (white upper works over the red hull)
    k.part('bow');
    const ys = k.deckY(6);
    k.prism(deckPlan(k, 2, L / 2 - 0.6, 0.12, k.lod === 0 ? 12 : 6), ys - 0.1, ys + 2.4, { color: P.cream, topColor: rgb(0x8d968f), style: 0 });
    k.solid('bow', 0, ys + 1.1, 9, 3.6, 1.3, 7);
    // stern slipway in the transom
    k.part('stern');
    k.box(0, k.deckY(-L / 2) - 0.5, -L / 2 + 0.02, 1.25, 0.9, 0.06, P.black);
    // working deck: net drum, fish boxes
    k.part('mid');
    const yw = k.deckY(-8);
    k.cyl(2.6, yw + 1.5, -8.8, -2.6, yw + 1.5, -8.8, 1.25, 1.25, k.lod === 0 ? 14 : 8, rgb(0x2f5a3c), { mat: MATTE });
    if (k.at(1)) {
      for (const x of [2.7, -2.7]) k.cyl(x, yw + 1.5, -8.8, x * 1.04, yw + 1.5, -8.8, 1.55, 1.55, 12, P.steel);
      k.box(2.9, yw + 0.6, -8.8, 0.15, 0.6, 0.4, P.steel);
      k.box(-2.9, yw + 0.6, -8.8, 0.15, 0.6, 0.4, P.steel);
    }
    if (k.at(0)) {
      const blue = rgb(0x2f7fc1);
      for (let i = 0; i < 6; i++) k.box(-2.4 + (i % 3) * 0.9, yw + 0.2 + Math.floor(i / 3) * 0.4, -3.5, 0.4, 0.2, 0.3, blue, { mat: MATTE });
    }
    // wheelhouse on the shelter deck
    k.part('wheelhouse');
    const y0 = ys + 2.3;
    k.tier(3.3, 4.2, 12.0, y0, y0 + 2.6, { color: P.white, style: 1, topColor: rgb(0xcfd3d6), rf: 1.2, rb: 0.4 });
    k.tier(3.0, 6.6, 11.6, y0 + 2.6, y0 + 5.2, { color: P.white, style: 4, frontStyle: 4, topColor: rgb(0xcfd3d6), rf: 1.0, rb: 0.3 });
    k.box(0, y0 + 5.32, 9.0, 3.3, 0.12, 3.0, P.white);
    // funnel behind the wheelhouse
    k.prism([[0.75, 3.0], [0.75, 4.6], [-0.75, 4.6], [-0.75, 3.0]], y0, y0 + 4.2, { color: P.white, topColor: P.black, shiftZ: -0.4 });
    if (k.at(1)) k.prism([[0.77, 2.95], [0.77, 4.62], [-0.77, 4.62], [-0.77, 2.95]], y0 + 3.4, y0 + 4.25, { color: P.black, shiftZ: -0.1 });
    k.solid('wheelhouse', 0, y0 + 2.6, 8.2, 3.3, 2.6, 4);
    k.funnels.push(v3(0, y0 + 4.3, 3.6));
    // mast with radar, fishing lights and outriggers
    k.part('mast');
    const top = 19.6;
    mast(k, 0, y0 + 5.3, 10.2, top, 0.16, P.white);
    radar(k, 0, y0 + 6.4, 10.2, 3.4, 1);
    if (k.at(1)) {
      for (const s of [1, -1]) {
        k.cyl(s * 0.5, ys + 2.6, 2.0, s * 7.2, ys + 10.5, 1.2, 0.14, 0.08, 6, P.white);
        if (k.at(0)) k.cyl(s * 0.2, top - 1.5, 10.2, s * 7.2, ys + 10.5, 1.2, 0.02, 0.02, 4, P.darkGrey);
      }
    }
    k.glow(0, top - 0.3, 10.2, [0.15, 1, 0.35], 3, 0.32);
    k.glow(0, top - 1.4, 10.2, [1, 0.97, 0.9], 3, 0.32);
    // the gantry: an A-frame over the stern ramp, trawl doors hung on its legs
    k.part('gantry');
    const yg = k.deckY(-15);
    const yellow = P.yellow;
    for (const s of [1, -1]) {
      k.cyl(s * 3.55, yg, -15.2, s * 3.3, yg + 7.6, -16.4, 0.28, 0.24, k.lod === 0 ? 8 : 5, yellow);
      if (k.at(1)) k.cyl(s * 3.45, yg, -12.6, s * 3.3, yg + 5.6, -15.8, 0.12, 0.12, 6, P.steel);
      k.box(s * 4.35, yg + 2.7, -15.4, 0.12, 1.0, 1.55, P.rust, { mat: MATTE });
    }
    k.box(0, yg + 7.7, -16.4, 3.8, 0.32, 0.32, yellow);
    if (k.at(1)) for (const x of [1.6, -1.6, 0]) k.box(x, yg + 7.15, -16.5, 0.25, 0.32, 0.22, P.darkGrey);
    k.solid('gantry', 0, yg + 7.7, -16.4, 3.8, 0.4, 0.4);
    k.glow(2.6, yg + 7.9, -16.2, [1, 0.95, 0.82], 3, 0.45);
    k.glow(-2.6, yg + 7.9, -16.2, [1, 0.95, 0.82], 3, 0.45);
    k.gullAt = v3(0, yg + 10, -14);
    // nav lights
    k.part('wheelhouse');
    k.navLights({ mast: [0, top + 0.1, 10.2], sideZ: 10.0, sideY: y0 + 3.6, sideX: 3.35, sternZ: -16.6, sternY: yg + 8.1, size: 0.3 });
    k.props.push({ x: 0, y: 1.5, z: -16.2, r: 1.2, side: 0 });
    k.rudders.push(v3(0, 2, -16.9));
    k.helm.set(0, y0 + 4.3, 10.6);
    k.boards.push(v3(0, yw + 0.2, -6));
    k.regions.push({ name: 'workdeck', c: [0, yw + 1, -10], h: [3.6, 1, 6] });
    void B;
    void rrect;
  },
};
