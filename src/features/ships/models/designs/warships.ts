import { prng } from '../../../../plane/models/builder';
import { GLASS, MATTE, METAL, WIN, rgb, rrect, v3, type Pt, type RGB, type ShipKit } from '../kit';
import { P, lifeboat, mast, radar, type ShipDesign } from '../design';

/**
 * T7-N01 · warships: the Tempest-class dreadnought (270 m, three triple 40 cm turrets, A / B forward superfiring, C aft)
 * and the Corsair-class heavy cruiser (190 m, two triple 20 cm turrets + two quad torpedo mounts). Original
 * silhouettes: raked clipper bow, a stepped tower bridge with a director on top (no pagoda), two raked funnels,
 * grey-blue paint over a pale deck. The rotating turret houses and the barrels are NOT in the merged mesh: the
 * dreadnought feature draws them instanced (2 draws for every warship) from `WAR_LAYOUT`; the design keeps the
 * barbettes (parts `turretA..C`, kind 'misc', the magazine sits at their base) and, at LOD 2 only, a crude house so
 * far silhouettes keep their turrets.
 */

/** One gun mount (design space: keel y = 0, bow +z, port +x). Yaw 0 = the bow, + = toward port (+x). */
export interface WarMount {
  /** 'A' | 'B' | 'C' (main) · 'S1'… (secondaries) */
  name: string;
  /** the design part the mount stands on (main turrets: their own barbette part) */
  part: string;
  battery: 'main' | 'secondary';
  /** ring centre on top of the barbette (design space) */
  x: number;
  y: number;
  z: number;
  /** rest bearing (rad) and the half-arc it can train around it (rad): beyond = a dead zone over the superstructure */
  rest: number;
  arc: number;
  guns: number;
  /** house half sizes (m), barrel length (m) and radius at the breech (m), trunnion height above the ring (m) */
  hx: number;
  hy: number;
  hz: number;
  barrel: number;
  bore: number;
  /** spacing between the barrels (m) */
  gap: number;
  /** magazine (design space): base of the barbette, deep in the hull */
  magY: number;
}

export interface WarLayout {
  mounts: WarMount[];
  /** flak mounts (design space): muzzle points of the flak guns */
  flak: [number, number, number][];
  /** torpedo mounts (design space, Corsair): x, y, z, side (+1 port, −1 starboard) */
  torpedo: [number, number, number, number][];
}

const DEG = Math.PI / 180;
const grey = rgb(0x76838f);
const greyLight = rgb(0x8d99a4);
const greyDark = rgb(0x4d5660);
const deckPale = rgb(0xcfc4a8);

function mainMount(name: string, part: string, x: number, y: number, z: number, aft: boolean, big: boolean, magY: number): WarMount {
  return {
    name, part, battery: 'main', x, y, z, rest: aft ? Math.PI : 0, arc: 150 * DEG, guns: 3,
    hx: big ? 7.2 : 4.6, hy: big ? 2.6 : 1.8, hz: big ? 7.6 : 5, barrel: big ? 19 : 11, bore: big ? 0.62 : 0.34, gap: big ? 2.5 : 1.6, magY,
  };
}

function secMount(name: string, part: string, x: number, y: number, z: number): WarMount {
  return { name, part, battery: 'secondary', x, y, z, rest: x > 0 ? 90 * DEG : -90 * DEG, arc: 80 * DEG, guns: 2, hx: 2.4, hy: 1.3, hz: 2.8, barrel: 6.5, bore: 0.18, gap: 1, magY: y - 4 };
}

/** Tempest: deck heights come from the hull curves below (deckY ≈ 19 midships, 23 at the bow). */
export const TEMPEST_LAYOUT: WarLayout = {
  mounts: [
    mainMount('A', 'turretA', 0, 23.6, 80, false, true, 6),
    mainMount('B', 'turretB', 0, 28.2, 57, false, true, 6),
    mainMount('C', 'turretC', 0, 21.4, -80, true, true, 6),
    secMount('S1', 'super', 13.5, 24.5, 14),
    secMount('S2', 'super', -13.5, 24.5, 14),
    secMount('S3', 'super', 13.5, 24.5, -4),
    secMount('S4', 'super', -13.5, 24.5, -4),
    secMount('S5', 'super', 12.5, 24.5, -40),
    secMount('S6', 'super', -12.5, 24.5, -40),
  ],
  flak: [
    [8.6, 30.6, 30], [-8.6, 30.6, 30], [10, 25.6, -14], [-10, 25.6, -14], [8.5, 25.6, -30], [-8.5, 25.6, -30],
    [6, 31.6, -52], [-6, 31.6, -52], [4, 24.4, 100], [-4, 24.4, 100], [6, 19.6, -104], [-6, 19.6, -104],
  ],
  torpedo: [],
};

/** Corsair. */
export const CORSAIR_LAYOUT: WarLayout = {
  mounts: [
    mainMount('A', 'turretA', 0, 15.6, 52, false, false, 4),
    mainMount('C', 'turretC', 0, 13.6, -58, true, false, 4),
  ],
  flak: [[5.5, 17.4, 18], [-5.5, 17.4, 18], [5, 17.4, -34], [-5, 17.4, -34], [3, 16.7, 72], [-3, 16.7, 72]],
  torpedo: [[6.2, 14.2, -26, 1], [-6.2, 14.2, -26, -1]],
};

export const WAR_LAYOUTS: Record<'dreadnought' | 'cruiser', WarLayout> = { dreadnought: TEMPEST_LAYOUT, cruiser: CORSAIR_LAYOUT };

/** A barbette (armoured ring) from the deck up to the ring top, + the LOD-2 house. */
function barbette(k: ShipKit, m: WarMount, deck: number): void {
  k.part(m.part);
  const r = Math.max(m.hx, m.hz) * 0.82;
  k.cyl(m.x, deck - 0.5, m.z, m.x, m.y, m.z, r, r, k.lod === 0 ? 20 : k.lod === 1 ? 12 : 8, greyDark, { mat: METAL });
  k.solid(m.part, m.x, (deck + m.y) / 2, m.z, r, (m.y - deck) / 2 + 0.5, r);
  if (k.lod === 2) {
    // far: a static house + one fat barrel, pointing at rest
    const s = m.rest === 0 ? 1 : -1;
    k.box(m.x, m.y + m.hy, m.z, m.hx, m.hy, m.hz, grey);
    k.box(m.x, m.y + m.hy, m.z + s * (m.hz + m.barrel * 0.5), m.gap * 1.2, m.bore, m.barrel * 0.5, greyDark);
  }
  k.solid(m.part, m.x, m.y + m.hy, m.z, m.hx, m.hy, m.hz);
}

/** A raked funnel with a cap band. */
function funnel(k: ShipKit, part: string, z: number, y0: number, y1: number, hx: number, hz: number, rake: number): void {
  k.part(part);
  const seg = k.lod === 0 ? 4 : 1;
  k.prism(rrect(hx, z - hz, z + hz, hx * 0.9, hx * 0.9, seg), y0, y1, { color: greyLight, topColor: P.black, shiftZ: -rake, taper: 0.96 });
  if (k.at(1)) {
    const kz = (y: number) => -rake * ((y - y0) / (y1 - y0));
    k.prism(rrect(hx * 1.01, z - hz, z + hz, hx * 0.9, hx * 0.9, seg).map(([x, zz]) => [x, zz + kz(y1 - 2.2)] as Pt), y1 - 2.2, y1 + 0.02, { color: P.black, top: false, shiftZ: kz(y1) - kz(y1 - 2.2), taper: 0.995 });
  }
  k.funnels.push(v3(0, y1, z - rake));
  k.solid(part, 0, (y0 + y1) / 2, z - rake / 2, hx, (y1 - y0) / 2, hz + rake / 2);
}

/** Flak mount: a tub + two short barrels pointing up and out (LOD 0 only). */
function flakTub(k: ShipKit, x: number, y: number, z: number, c: RGB): void {
  if (!k.at(0)) return;
  k.cyl(x, y - 1.2, z, x, y - 0.2, z, 1.4, 1.4, 8, c, { mat: METAL });
  const s = x >= 0 ? 1 : -1;
  for (const dz of [-0.35, 0.35]) k.cyl(x, y, z + dz, x + s * 1.2, y + 1.6, z + dz + 0.6, 0.09, 0.07, 5, P.black, { mat: METAL });
}

/** Tempest-class dreadnought (270 × 36 × 10 m, 58 000 t, 30 kn). */
export const DREADNOUGHT: ShipDesign = {
  type: 'dreadnought',
  seed: 271,
  com: [11, -4],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 4, fuelKg: 1_800_000 },
    { name: 'aft', kind: 'hull', compartments: 5, oilKg: 90000 },
    { name: 'mid', kind: 'hull', compartments: 6 },
    { name: 'fwd', kind: 'hull', compartments: 5 },
    { name: 'bow', kind: 'hull', compartments: 3 },
    { name: 'super', kind: 'super' },
    { name: 'funnel1', kind: 'funnel', massW: 0.3 },
    { name: 'funnel2', kind: 'funnel', massW: 0.3 },
    { name: 'turretA', kind: 'misc', massW: 2.2 },
    { name: 'turretB', kind: 'misc', massW: 2.2 },
    { name: 'turretC', kind: 'misc', massW: 2.2 },
  ],
  build(k: ShipKit) {
    const L = 270;
    const B = 36;
    k.hull(
      {
        L, B, T: 10,
        sheer: [[0, 17.5], [0.3, 18.6], [0.55, 19.2], [0.75, 21.5], [0.9, 23.5], [1, 25]],
        keel: [[0, 3.4], [0.07, 0.6], [0.13, 0], [0.9, 0], [0.96, 3.5], [0.99, 9], [1, 16]],
        deckHB: [[0, 0.62], [0.08, 0.86], [0.22, 1], [0.66, 1], [0.84, 0.78], [0.95, 0.34], [1, 0.02]],
        wlHB: [[0, 0.5], [0.1, 0.86], [0.24, 0.99], [0.64, 0.99], [0.84, 0.62], [0.96, 0.16], [1, 0]],
        botHB: [[0, 0.25], [0.2, 0.84], [0.66, 0.84], [0.9, 0.2], [1, 0]],
        bilge: [[0, 2.6], [0.5, 3.2], [1, 2.2]],
        flare: 2.4,
        camber: 0.35,
        boot: [0.7, 1.1],
        colors: { top: grey, boot: P.black, bottom: rgb(0x7d2b27), deck: deckPale },
        topMat: { r: 0.62, m: 0.25 },
        deckMat: { r: 0.8, m: 0.02 },
        stations: [44, 20, 10],
      },
      [
        { name: 'stern', u0: 0, u1: 0.16 },
        { name: 'aft', u0: 0.16, u1: 0.36 },
        { name: 'mid', u0: 0.36, u1: 0.6 },
        { name: 'fwd', u0: 0.6, u1: 0.83 },
        { name: 'bow', u0: 0.83, u1: 1 },
      ],
    );
    const lay = TEMPEST_LAYOUT;
    // barbettes (+ the B barbette's tall superfiring drum)
    for (const m of lay.mounts) if (m.battery === 'main') barbette(k, m, k.deckY(m.z));
    // ── the citadel superstructure: a long low deckhouse, the stepped tower bridge forward, the aft director ──
    k.part('super');
    const yd = k.deckY(0);
    const hs = { color: grey, topColor: greyLight, topMat: MATTE };
    k.tier(11.5, -52, 42, yd, yd + 5, { ...hs, style: WIN.porthole, rf: 6, rb: 4 });
    k.solid('super', 0, yd + 2.5, -5, 11.5, 2.5, 47);
    // secondary gun deck sponsons
    for (const m of lay.mounts) if (m.battery === 'secondary') k.cyl(m.x, yd + 2, m.z, m.x, m.y, m.z, 2.9, 2.9, k.lod === 0 ? 12 : 6, greyDark, { mat: METAL });
    // tower bridge: four steps up to the flag bridge, the armoured conning tower in front
    const yb = yd + 5;
    k.tier(9, 14, 40, yb, yb + 5, { ...hs, style: WIN.porthole, rf: 4, rb: 2 });
    k.tier(7.5, 20, 39, yb + 5, yb + 10, { ...hs, style: WIN.porthole, rf: 4, rb: 2 });
    k.tier(6.5, 25, 38, yb + 10, yb + 14.5, { ...hs, style: WIN.bridge, frontStyle: WIN.bridge, rf: 3, rb: 2 });
    k.tier(8.5, 30, 37.5, yb + 14.5, yb + 17, { ...hs, style: WIN.bridge, frontStyle: WIN.bridge, rf: 2.5, rb: 1 }); // bridge wings
    k.cyl(0, yb, 41.5, 0, yb + 12, 41.5, 3.2, 3, k.lod === 0 ? 12 : 6, greyDark, { mat: METAL }); // conning tower
    k.solid('super', 0, yb + 8.5, 28, 8.5, 8.5, 12);
    // the director: a drum on a stalk with the wide range-finder arms (not a pagoda: one clean stepped stack)
    const ydir = yb + 17;
    k.cyl(0, ydir, 31, 0, ydir + 7, 31, 2.2, 1.8, k.lod === 0 ? 10 : 6, greyLight);
    k.cyl(0, ydir + 7, 31, 0, ydir + 10, 31, 3.4, 3.2, k.lod === 0 ? 14 : 8, grey, { mat: METAL });
    k.box(0, ydir + 8.6, 31, 8, 0.6, 0.75, greyDark, { mat: METAL });
    if (k.at(1)) for (const s of [-1, 1]) k.cyl(s * 8, ydir + 8.6, 30.2, s * 8, ydir + 8.6, 31.8, 0.85, 0.85, 8, P.black, { mat: GLASS });
    mast(k, 0, ydir + 10, 29, 62, 0.45, greyLight);
    if (k.at(1)) k.box(0, ydir + 15, 29, 5, 0.18, 0.25, greyLight);
    radar(k, 0, ydir + 12.5, 29, 5.5, 1);
    // aft superstructure + aft director
    k.tier(7, -56, -26, yb, yb + 6, { ...hs, style: WIN.porthole, rf: 3, rb: 4 });
    k.tier(4.5, -48, -34, yb + 6, yb + 10, { ...hs, style: WIN.bridge, rf: 2, rb: 2 });
    k.cyl(0, yb + 10, -42, 0, yb + 13, -42, 2.6, 2.4, k.lod === 0 ? 12 : 6, grey, { mat: METAL });
    k.box(0, yb + 12, -42, 5, 0.45, 0.6, greyDark, { mat: METAL });
    mast(k, 0, yb + 13, -44, 50, 0.35, greyLight);
    radar(k, 0, yb + 14.5, -44, 3.6, 2);
    k.solid('super', 0, yb + 5, -41, 7, 5, 15);
    // boats in davits along the deckhouse + the catapult crane aft
    if (k.at(1)) {
      for (const s of [-1, 1]) for (const z of [-20, -6]) lifeboat(k, s * 10.2, yb + 1.4, z, 9, 1.3, greyLight, deckPale);
      k.cyl(-6, k.deckY(-100), -100, -6, k.deckY(-100) + 9, -100, 0.45, 0.35, 6, greyDark);
      k.cyl(-6, k.deckY(-100) + 9, -100, 2, k.deckY(-100) + 7, -108, 0.3, 0.2, 5, greyDark);
    }
    // funnels: raked, the first trunked against the bridge
    funnel(k, 'funnel1', 4, yb, yb + 24, 4.2, 5.5, 3);
    funnel(k, 'funnel2', -16, yb, yb + 21, 3.8, 5, 3);
    // flak tubs
    k.part('super');
    for (const [x, y, z] of lay.flak) flakTub(k, x, y, z, greyDark);
    // deck: planking lines, anchors chains, breakwater forward of A
    if (k.at(0)) {
      const rnd = prng(2711);
      k.part('fwd');
      for (let i = 0; i < 6; i++) k.box(-1.5 + i * 0.6, k.deckY(110) + 0.12, 110 + rnd() * 2, 0.15, 0.1, 6, P.black, { mat: METAL });
      k.part('fwd');
      const ybw = k.deckY(92);
      k.prism([[13, 92], [0, 96], [-13, 92], [-13, 91.3], [0, 95.2], [13, 91.3]], ybw, ybw + 1.6, { color: grey, top: true });
    }
    // jack staff + ensign staff
    k.part('bow');
    mast(k, 0, k.deckY(132), 132, k.deckY(132) + 6, 0.12, greyLight);
    k.part('stern');
    mast(k, 0, k.deckY(-133), -133, k.deckY(-133) + 7, 0.12, greyLight);
    k.navLights({ mast: [0, 62, 29], mast2: [0, 50, -44], sideZ: 33, sideY: yb + 15, sideX: 8.8, sternZ: -L / 2 + 0.5, sternY: k.deckY(-134) + 0.6, size: 0.75 });
    k.glow(0, 62.4, 29, [1, 0.15, 0.1], 2, 0.6);
    // battle lanterns on the director (dim red at night) + searchlights on the funnel platform
    for (const s of [-1, 1]) k.glow(s * 4, yb + 22.5, 6, [1, 0.95, 0.8], 0, 0.9, [s * 0.5, 0.1, 1]);
    k.props.push({ x: 4.5, y: 3, z: -120, r: 2.6, side: 1 }, { x: -4.5, y: 3, z: -120, r: 2.6, side: -1 }, { x: 11, y: 3.6, z: -104, r: 2.4, side: 1 }, { x: -11, y: 3.6, z: -104, r: 2.4, side: -1 });
    k.rudders.push(v3(-3.5, 5, -127), v3(3.5, 5, -127));
    k.bowThruster = null;
    k.helm.set(0, yb + 13, 37);
    k.boards.push(v3(0, k.deckY(110) + 0.1, 110), v3(0, k.deckY(-110) + 0.1, -110), v3(0, yb + 0.1, 0));
    k.regions.push({ name: 'foredeck', c: [0, k.deckY(105) + 1, 105], h: [9, 1, 10] }, { name: 'quarterdeck', c: [0, k.deckY(-110) + 1, -110], h: [10, 1, 12] });
    void B;
  },
};

/** Corsair-class heavy cruiser (190 × 21 × 6.5 m, 17 000 t, 34 kn). */
export const CRUISER: ShipDesign = {
  type: 'cruiser',
  seed: 191,
  com: [7.5, -2],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 3, fuelKg: 900_000 },
    { name: 'aft', kind: 'hull', compartments: 4, oilKg: 40000 },
    { name: 'mid', kind: 'hull', compartments: 5 },
    { name: 'fwd', kind: 'hull', compartments: 4 },
    { name: 'bow', kind: 'hull', compartments: 2 },
    { name: 'super', kind: 'super' },
    { name: 'funnel1', kind: 'funnel', massW: 0.3 },
    { name: 'funnel2', kind: 'funnel', massW: 0.3 },
    { name: 'turretA', kind: 'misc', massW: 1.4 },
    { name: 'turretC', kind: 'misc', massW: 1.4 },
  ],
  build(k: ShipKit) {
    const L = 190;
    const B = 21;
    const paint = rgb(0x83909c);
    k.hull(
      {
        L, B, T: 6.5,
        sheer: [[0, 11.5], [0.4, 12.4], [0.6, 13], [0.8, 14.5], [1, 16.5]],
        keel: [[0, 2.4], [0.07, 0.4], [0.13, 0], [0.9, 0], [0.96, 2.2], [0.99, 6], [1, 11]],
        deckHB: [[0, 0.62], [0.1, 0.9], [0.25, 1], [0.66, 1], [0.85, 0.74], [0.96, 0.3], [1, 0.02]],
        wlHB: [[0, 0.5], [0.12, 0.88], [0.25, 0.99], [0.64, 0.99], [0.85, 0.58], [0.96, 0.14], [1, 0]],
        botHB: [[0, 0.25], [0.2, 0.8], [0.66, 0.8], [0.9, 0.2], [1, 0]],
        bilge: [[0, 2.4], [0.5, 3], [1, 2.1]],
        flare: 2.2,
        camber: 0.25,
        boot: [0.5, 0.8],
        colors: { top: paint, boot: P.black, bottom: rgb(0x7d2b27), deck: deckPale },
        topMat: { r: 0.62, m: 0.25 },
        deckMat: { r: 0.8, m: 0.02 },
        stations: [40, 18, 10],
      },
      [
        { name: 'stern', u0: 0, u1: 0.18 },
        { name: 'aft', u0: 0.18, u1: 0.4 },
        { name: 'mid', u0: 0.4, u1: 0.62 },
        { name: 'fwd', u0: 0.62, u1: 0.82 },
        { name: 'bow', u0: 0.82, u1: 1 },
      ],
    );
    const lay = CORSAIR_LAYOUT;
    for (const m of lay.mounts) barbette(k, m, k.deckY(m.z));
    k.part('super');
    const yd = k.deckY(0);
    const hs = { color: paint, topColor: greyLight, topMat: MATTE };
    k.tier(6.5, -40, 36, yd, yd + 3.4, { ...hs, style: WIN.porthole, rf: 3, rb: 3 });
    k.solid('super', 0, yd + 1.7, -2, 6.5, 1.7, 38);
    const yb = yd + 3.4;
    k.tier(5.5, 20, 36, yb, yb + 4, { ...hs, style: WIN.porthole, rf: 3, rb: 1 });
    k.tier(4.6, 24, 35, yb + 4, yb + 7.5, { ...hs, style: WIN.bridge, frontStyle: WIN.bridge, rf: 2, rb: 1 });
    k.tier(6, 28, 34.5, yb + 7.5, yb + 9.2, { ...hs, style: WIN.bridge, frontStyle: WIN.bridge, rf: 1.5, rb: 1 });
    k.cyl(0, yb + 9.2, 30, 0, yb + 12, 30, 1.8, 1.6, k.lod === 0 ? 10 : 6, greyDark, { mat: METAL });
    k.box(0, yb + 11, 30, 4.4, 0.35, 0.5, greyDark, { mat: METAL });
    k.solid('super', 0, yb + 5, 28, 5.5, 5, 8);
    mast(k, 0, yb + 12, 27, 44, 0.32, greyLight);
    radar(k, 0, yb + 14, 27, 4, 1);
    k.tier(4, -36, -22, yb, yb + 4.5, { ...hs, style: WIN.porthole, rf: 2, rb: 2 });
    mast(k, 0, yb + 4.5, -28, 36, 0.25, greyLight);
    funnel(k, 'funnel1', 9, yb, yb + 14, 2.8, 3.6, 2.2);
    funnel(k, 'funnel2', -6, yb, yb + 13, 2.6, 3.4, 2.2);
    k.part('super');
    for (const [x, y, z] of lay.flak) flakTub(k, x, y, z, greyDark);
    // quad torpedo mounts amidships (static: they fire from here)
    for (const [x, y, z, s] of lay.torpedo) {
      k.cyl(x, y - 0.8, z, x, y - 0.2, z, 1.2, 1.2, k.lod === 0 ? 10 : 6, greyDark, { mat: METAL });
      if (k.at(1)) for (let i = 0; i < 4; i++) k.box(x + s * 0.2, y + 0.15, z - 0.9 + i * 0.6, 3.6, 0.26, 0.26, greyLight, { mat: METAL });
    }
    if (k.at(1)) for (const s of [-1, 1]) lifeboat(k, s * 6.4, yb + 1.1, -14, 7, 1, greyLight, deckPale);
    k.part('bow');
    mast(k, 0, k.deckY(92), 92, k.deckY(92) + 4.5, 0.1, greyLight);
    k.navLights({ mast: [0, 44, 27], mast2: [0, 36, -28], sideZ: 31, sideY: yb + 8.6, sideX: 6.1, sternZ: -L / 2 + 0.5, sternY: k.deckY(-94) + 0.5, size: 0.6 });
    k.props.push({ x: 3.2, y: 2.2, z: -84, r: 1.9, side: 1 }, { x: -3.2, y: 2.2, z: -84, r: 1.9, side: -1 });
    k.rudders.push(v3(0, 3.5, -90));
    k.bowThruster = null;
    k.helm.set(0, yb + 8.6, 34);
    k.boards.push(v3(0, k.deckY(75) + 0.1, 75), v3(0, k.deckY(-78) + 0.1, -78));
    k.regions.push({ name: 'foredeck', c: [0, k.deckY(75) + 1, 75], h: [6, 1, 8] });
    void B;
  },
};
