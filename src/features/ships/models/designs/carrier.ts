import { MATTE, METAL, SURF, WIN, rgb, rrect, v3, type Pt, type ShipKit } from '../kit';
import { P, mast, radar, type ShipDesign } from '../design';

/** Clip a polygon (x, z) to the slab z0 ≤ z ≤ z1 (Sutherland–Hodgman on two lines). */
function clipZ(poly: Pt[], z0: number, z1: number): Pt[] {
  const clip = (pts: Pt[], keep: (p: Pt) => boolean, zc: number): Pt[] => {
    const out: Pt[] = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const ka = keep(a);
      const kb = keep(b);
      if (ka) out.push(a);
      if (ka !== kb) {
        const t = (zc - a[1]) / (b[1] - a[1]);
        out.push([a[0] + (b[0] - a[0]) * t, zc]);
      }
    }
    return out;
  };
  return clip(clip(poly, (p) => p[1] >= z0, z0), (p) => p[1] <= z1, z1);
}

/** The flight deck planform (design x, z): axial bow, island sponson to starboard (−x), angled deck overhang to port. */
const DECK: Pt[] = [
  [8, 160], [-8, 160], [-20, 146], [-24, 100], [-30, 60], [-38, 34], [-38, -40], [-32, -70], [-26, -150], [-22, -160],
  [22, -160], [30, -122], [38, -62], [38, -10], [34, 30], [24, 60], [18, 100], [14, 140],
];

/** Bastion aircraft carrier (320 m, 76 m flight deck over a 40 m hull, 11 m draft): angled deck, starboard island. */
export const CARRIER: ShipDesign = {
  type: 'carrier',
  seed: 113,
  com: [15, 0],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 4, fuelKg: 3_000_000 },
    { name: 'aft', kind: 'hull', compartments: 5, oilKg: 120000 },
    { name: 'mid', kind: 'hull', compartments: 5 },
    { name: 'fwd', kind: 'hull', compartments: 5 },
    { name: 'bow', kind: 'hull', compartments: 3 },
    { name: 'island', kind: 'super' },
    { name: 'sponson', kind: 'misc', massW: 0.6 },
  ],
  build(k: ShipKit) {
    const L = 320;
    const B = 40;
    const grey = rgb(0x7d868f);
    const deckC = rgb(0x464b51);
    k.hull(
      {
        L, B, T: 11,
        sheer: [[0, 27], [0.5, 27.4], [1, 27.8]],
        keel: [[0, 4.5], [0.08, 0.8], [0.14, 0], [0.88, 0], [0.97, 2.5], [1, 12]],
        deckHB: [[0, 0.9], [0.1, 1.08], [0.6, 1.12], [0.85, 0.95], [0.96, 0.45], [1, 0.05]],
        wlHB: [[0, 0.6], [0.12, 0.95], [0.65, 1], [0.85, 0.7], [0.96, 0.2], [1, 0]],
        botHB: [[0, 0.3], [0.2, 0.85], [0.65, 0.85], [0.9, 0.3], [1, 0]],
        bilge: [[0, 3], [0.5, 3.4], [1, 2.4]],
        flare: 2.2,
        camber: 0.05,
        boot: [0.8, 1.0],
        bulb: { z: 155, y: 5.5, r: 4.2, len: 14 },
        colors: { top: grey, boot: P.black, bottom: rgb(0x6e2a26), deck: rgb(0x5a6067) },
        topMat: { r: 0.6, m: 0.2 },
        stations: [44, 20, 10],
      },
      [
        { name: 'stern', u0: 0, u1: 0.18 },
        { name: 'aft', u0: 0.18, u1: 0.4 },
        { name: 'mid', u0: 0.4, u1: 0.62 },
        { name: 'fwd', u0: 0.62, u1: 0.82 },
        { name: 'bow', u0: 0.82, u1: 1 },
      ],
    );
    const yd0 = 27.6;
    const yd = 29;
    // flight deck slab, split with the hull sections (the angled overhang beyond the hull is the sponson's)
    const cuts: [string, number, number][] = [['stern', -160, -102.4], ['aft', -102.4, -32], ['mid', -32, 38.4], ['fwd', 38.4, 102.4], ['bow', 102.4, 160]];
    for (const [part, z0, z1] of cuts) {
      const poly = clipZ(DECK, z0, z1);
      if (poly.length < 3) continue;
      k.part(part);
      k.prism(poly, yd0, yd, { color: grey, topColor: deckC, topMat: { r: 0.85, m: 0.05 } });
      let hx = 0;
      for (const [x] of poly) hx = Math.max(hx, Math.abs(x));
      k.solid(part, 0, (yd0 + yd) / 2, (z0 + z1) / 2, hx, (yd - yd0) / 2, (z1 - z0) / 2);
    }
    // sponson: the supporting structure under the angled deck overhang (port) and the island sponson (starboard)
    k.part('sponson');
    k.prism([[21, -120], [37, -62], [37, -10], [33, 28], [21, 40]], 19.5, yd0, { color: grey, taper: 1, top: false, bottom: true });
    k.prism([[-21, -66], [-37, -40], [-37, 32], [-21, 52]], 21, yd0, { color: grey, top: false, bottom: true });
    k.solid('sponson', 29, 23.5, -30, 8, 4, 50);
    // markings: angled-deck centreline dashes + edge lines, bow catapults, wires, elevators, stern stripes
    const ym = yd + 0.03;
    const yaw = (9 * Math.PI) / 180;
    const sa = Math.sin(yaw);
    const ca = Math.cos(yaw);
    const ax = (s: number, off: number): [number, number] => [-2 + sa * s + ca * off, -158 + ca * s - sa * off];
    const W = P.white;
    const partAt = (z: number) => (z < -102.4 ? 'stern' : z < -32 ? 'aft' : z < 38.4 ? 'mid' : z < 102.4 ? 'fwd' : 'bow');
    if (k.at(1)) {
      for (let s = 6; s < 178; s += 12) {
        const [x, z] = ax(s, 0);
        k.part(partAt(z));
        k.plateYaw(x, z, 0.3, 3, ym, yaw, W, { mat: MATTE });
      }
      for (const off of [-12.5, 12.5]) {
        for (let s = 0; s < 176; s += 22) {
          const [x, z] = ax(s + 11, off);
          k.part(partAt(z));
          k.plateYaw(x, z, 0.22, 11, ym, yaw, off < 0 ? rgb(0xf2d24a) : W, { mat: MATTE });
        }
      }
      const dark = rgb(0x2b2e33);
      for (const x of [-7, 7]) {
        k.part('fwd');
        k.plate(x - 0.3, x + 0.3, 62, 102.4, ym, dark, { mat: METAL });
        k.part('bow');
        k.plate(x - 0.3, x + 0.3, 102.4, 152, ym, dark, { mat: METAL });
      }
      for (const off of [6, 14]) {
        const [x, z] = ax(100, off);
        k.part(partAt(z));
        k.plateYaw(x, z, 0.3, 30, ym, yaw, dark, { mat: METAL });
      }
      // arresting wires
      for (const s of [40, 52, 64, 76]) {
        const [x0, z0] = ax(s, -13);
        const [x1, z1] = ax(s, 13);
        k.part(partAt((z0 + z1) / 2));
        k.cyl(x0, yd + 0.12, z0, x1, yd + 0.12, z1, 0.07, 0.07, 4, rgb(0x3a3d42), { caps: false });
      }
      // stern ramp stripes
      k.part('stern');
      for (let i = 0; i < 9; i++) k.plate(-20 + i * 4.6, -20 + i * 4.6 + 2.3, -159.5, -155, ym, i % 2 ? P.black : W, { mat: MATTE });
    }
    // elevators (lighter squares at the deck edge): 3 starboard, 1 port
    const elev = rgb(0x5f666d);
    for (const [x0, x1, z0, z1] of [[-37.5, -22, 36, 52], [-37.5, -22, -60, -44], [-29, -14, -128, -112], [22, 37, -100, -84]] as const) {
      k.part(x0 > 0 ? 'sponson' : partAt((z0 + z1) / 2));
      k.plate(x0, x1, z0, z1, ym - 0.01, elev, { mat: MATTE });
    }
    // the island (starboard): hangar-coloured tiers, bridge levels, mast with rotating radar
    k.part('island');
    const ix = -31;
    k.tier(4.6, -20, 16, yd, yd + 18, { color: grey, style: WIN.island, frontStyle: WIN.island, topColor: rgb(0x6c737a), rf: 2, rb: 1, dx: ix });
    k.tier(4.2, -12, 13, yd + 18, yd + 24, { color: grey, style: WIN.bridge, frontStyle: WIN.bridge, topColor: rgb(0x6c737a), rf: 2, rb: 1, dx: ix });
    k.solid('island', ix, yd + 12, -2, 4.6, 12, 18);
    if (k.at(1)) {
      // flat phased-array panels on the island faces
      for (const [x, z, yw] of [[ix + 4.75, 4, 0], [ix - 4.75, 4, 0], [ix, 16.2, 1]] as const) k.box(x, yd + 14, z, yw ? 2.4 : 0.12, 2.4, yw ? 0.12 : 2.4, rgb(0x5c636a), { mat: METAL });
    }
    mast(k, ix, yd + 24, 2, 72.6, 0.7, grey);
    if (k.at(1)) {
      k.box(ix, yd + 30, 2, 4.5, 0.25, 0.4, grey);
      k.box(ix, yd + 37, 2, 3.2, 0.2, 0.35, grey);
    }
    radar(k, ix, yd + 27.5, 4, 6.5, 1);
    radar(k, ix, yd + 34, 0, 4.2, 2);
    // deck lights: angled-deck edges (white), centreline (amber), drop lights (red), the lens (amber / green)
    for (let s = 8; s < 176; s += 12) {
      const [x, z] = ax(s, 0);
      k.glow(x, yd + 0.15, z, [1, 0.72, 0.3], 3, 0.32);
      for (const off of [-13.2, 13.2]) {
        const [ex, ez] = ax(s, off);
        k.glow(ex, yd + 0.15, ez, [1, 0.97, 0.9], 3, 0.3);
      }
    }
    for (let i = 0; i < 6; i++) k.glow(-2, yd - 1 - i * 2.2, -160.4, [1, 0.25, 0.15], 0, 0.45, [0, 0, -1]);
    k.glow(36.5, yd + 1.2, -40, [1, 0.72, 0.2], 0, 0.7, [-0.2, 0.1, -1]);
    for (const dx of [-2.5, 2.5]) k.glow(36.5 + dx * 0.2, yd + 1.2, -40 + dx, [0.2, 1, 0.35], 0, 0.5, [-0.2, 0.1, -1]);
    // deck tractors
    if (k.at(0)) {
      k.part('mid');
      for (const [x, z] of [[-30, 26], [-28, -28], [-33, 30]] as const) k.box(x, yd + 0.6, z, 1.1, 0.6, 1.8, P.yellow, { mat: MATTE });
    }
    k.navLights({ mast: [ix, 72.4, 2], mast2: [0, yd + 1, 158], sideZ: 10, sideY: yd + 20, sideX: 0, sternZ: -L / 2 - 0.3, sternY: yd - 0.6, size: 0.7 });
    // sidelights for a carrier sit on the port deck edge and the island (starboard)
    if (k.glows.length >= 5) {
      k.glows[k.glows.length - 3].pos.set(37.6, yd + 0.4, 40);
      k.glows[k.glows.length - 2].pos.set(ix - 4.8, yd + 20, 10);
    }
    k.glow(ix, 73, 2, [1, 0.15, 0.1], 2, 0.8);
    for (const x of [-14, -6, 6, 14]) k.props.push({ x, y: 4, z: -145, r: 3.4, side: x > 0 ? 1 : -1 });
    k.rudders.push(v3(-10, 6, -152), v3(10, 6, -152));
    k.bowThruster = null;
    k.helm.set(ix + 4.3, yd + 21.5, 12.5);
    k.boards.push(v3(0, yd + 0.1, 120), v3(20, yd + 0.1, -60));
    k.regions.push({ name: 'flightdeck', c: [0, yd + 0.5, 0], h: [36, 0.5, 158] }, { name: 'landing', c: [12, yd + 0.5, -80], h: [13, 0.5, 80] });
    void rrect;
    void B;
    void SURF;
  },
};
