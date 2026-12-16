import { MATTE, METAL, rgb, v3, type Pt, type ShipKit } from '../kit';
import { P, mast, radar, type ShipDesign } from '../design';

/**
 * SH04 · Dominion supercarrier (420 m deck × 92 m, hull 52 m, 13 m draft): 14° angled deck, main island + small aft
 * island to starboard, 4 catapults (2 bow, 2 waist, 95 m strokes), 4 arresting wires, 4 deck-edge elevators (one
 * lowered: the hangar shows below), 4 point-defence mounts. The deck layout is exported (design space) for the
 * catapults / deck park / turrets in `features/ships/mega/` (root = design − template.com).
 */

const L = 420;
const YD0 = 31.6;
/** flight deck top (design y) */
const YD = 33;
const ANG = (14 * Math.PI) / 180;
const SA = Math.sin(ANG);
const CA = Math.cos(ANG);
/** angled-deck axis: from the stern (x0, z0) toward port-forward; off > 0 = port of the axis */
const AX0 = -14;
const AZ0 = -206;
const ax = (s: number, off: number): [number, number] => [AX0 + SA * s + CA * off, AZ0 + CA * s - SA * off];

export interface CatapultDef {
  /** start of the stroke (design x, z), unit direction (x, z), stroke length (m) */
  x: number;
  z: number;
  dx: number;
  dz: number;
  len: number;
}

export interface DeckSpot {
  x: number;
  z: number;
  /** yaw (rad, 0 = +Z / bow) */
  yaw: number;
}

const cat = (x: number, z: number, yaw: number, len: number): CatapultDef => ({ x, z, dx: Math.sin(yaw), dz: Math.cos(yaw), len });
const [w1x, w1z] = ax(118, -5);
const [w2x, w2z] = ax(122, 9);

/** The deck plan, exported for the SH04 systems (design space; y = the flight deck top). */
export const DOMINION = {
  deckY: YD,
  angle: ANG,
  /** angled-deck axis origin at the stern (design x, z): s along it = (x − x0)·sin(angle) + (z − z0)·cos(angle) */
  axis: { x: AX0, z: AZ0 },
  catapults: [cat(-9, 106, 0, 95), cat(9, 104, 0, 95), cat(w1x, w1z, ANG, 95), cat(w2x, w2z, ANG, 95)] as CatapultDef[],
  /** arresting wires: centre + half span along the angled axis */
  wires: [52, 64, 76, 88].map((s) => {
    const [x, z] = ax(s, 0);
    return { x, z, half: 15 };
  }),
  /** 24 parking spots: 8 forward of the island (starboard), 8 aft starboard, 8 port bow */
  park: [] as DeckSpot[],
  /** deck-edge elevators (x0, x1, z0, z1); index 1 is shown lowered to the hangar deck */
  elevators: [[-46, -32, 48, 64], [-46, -32, -64, -48], [-40, -26, -150, -134], [32, 46, -112, -96]] as [number, number, number, number][],
  hangarY: YD - 9,
  /** point-defence mounts (x, y, z) on the sponson corners */
  turrets: [[-40, YD + 0.2, 176], [34, YD + 0.2, 150], [-36, YD + 0.2, -196], [32, YD + 0.2, -198]] as [number, number, number][],
  /** main island centre */
  island: [-40, -6] as [number, number],
};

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

/** Flight deck planform (design x, z): port (+x) angled-deck overhang, starboard island sponson. */
const DECK: Pt[] = [
  [10, 210], [-10, 210], [-24, 190], [-32, 130], [-42, 80], [-46, 40], [-46, -70], [-42, -110], [-34, -196], [-30, -210],
  [28, -210], [38, -160], [46, -86], [46, -10], [44, 34], [32, 74], [24, 130], [18, 184],
];

const CUTS = [-210, -132, -48, 42, 128, 210];
const SECTIONS = ['stern', 'aft', 'mid', 'fwd', 'bow'];
function partAt(z: number): string {
  for (let i = 1; i < CUTS.length - 1; i++) if (z < CUTS[i]) return SECTIONS[i - 1];
  return 'bow';
}

/** Deck edge x at z on one side (+1 port / −1 starboard): the extreme crossing of the planform. */
function edgeAt(z: number, side: 1 | -1): number {
  let best = 0;
  for (let i = 0; i < DECK.length; i++) {
    const [x0, z0] = DECK[i];
    const [x1, z1] = DECK[(i + 1) % DECK.length];
    if ((z0 - z) * (z1 - z) > 0 || z0 === z1) continue;
    const x = x0 + ((x1 - x0) * (z - z0)) / (z1 - z0);
    if (x * side > best * side) best = x;
  }
  return best;
}
/** (x, z) inside the deck with `m` metres to spare */
const onDeck = (x: number, z: number, m: number): boolean => z > -210 + m && z < 210 - m && x < edgeAt(z, 1) - m && x > edgeAt(z, -1) + m;
// the deck park: 8 forward of the island (starboard), 8 aft starboard, 8 on the port bow, noses angled inboard
for (let i = 0; i < 8; i++) {
  const z = 22 + i * 15;
  DOMINION.park.push({ x: edgeAt(z, -1) + 8.5, z, yaw: Math.PI / 2 + 0.55 });
}
for (let i = 0; i < 8; i++) {
  const z = -194 + i * 14;
  DOMINION.park.push({ x: edgeAt(z, -1) + 8.5, z, yaw: Math.PI / 2 + 0.55 });
}
for (let i = 0; i < 8; i++) {
  const z = 82 + i * 14;
  DOMINION.park.push({ x: edgeAt(z, 1) - 8.5, z, yaw: -Math.PI / 2 - 0.5 });
}

export const SUPERCARRIER: ShipDesign = {
  type: 'supercarrier',
  seed: 4202,
  com: [17, 0],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 5, fuelKg: 4_000_000 },
    { name: 'aft', kind: 'hull', compartments: 6, oilKg: 160000 },
    { name: 'mid', kind: 'hull', compartments: 6 },
    { name: 'fwd', kind: 'hull', compartments: 6 },
    { name: 'bow', kind: 'hull', compartments: 4 },
    { name: 'island', kind: 'super' },
    { name: 'island2', kind: 'super', massW: 0.5 },
    { name: 'sponsonL', kind: 'misc', massW: 0.6 },
    { name: 'sponsonR', kind: 'misc', massW: 0.6 },
  ],
  build(k: ShipKit) {
    const B = 52;
    const grey = rgb(0x77818b);
    const deckC = rgb(0x3f444a);
    k.hull(
      {
        L, B, T: 13,
        sheer: [[0, 31], [0.5, 31.3], [1, 31.8]],
        keel: [[0, 5.5], [0.08, 1], [0.14, 0], [0.88, 0], [0.97, 3], [1, 14]],
        deckHB: [[0, 0.9], [0.1, 1.08], [0.6, 1.12], [0.85, 0.95], [0.96, 0.45], [1, 0.05]],
        wlHB: [[0, 0.6], [0.12, 0.95], [0.65, 1], [0.85, 0.7], [0.96, 0.2], [1, 0]],
        botHB: [[0, 0.3], [0.2, 0.85], [0.65, 0.85], [0.9, 0.3], [1, 0]],
        bilge: [[0, 4], [0.5, 4.4], [1, 3.2]],
        flare: 2.4,
        camber: 0.05,
        boot: [1.0, 1.2],
        bulb: { z: 202, y: 6.5, r: 5.2, len: 17 },
        colors: { top: grey, boot: P.black, bottom: rgb(0x6e2a26), deck: rgb(0x5a6067) },
        topMat: { r: 0.6, m: 0.2 },
        stations: [48, 22, 10],
      },
      SECTIONS.map((name, i) => ({ name, u0: (CUTS[i] + L / 2) / L, u1: (CUTS[i + 1] + L / 2) / L })),
    );
    // flight deck slab, split with the hull sections
    for (let i = 0; i < 5; i++) {
      const poly = clipZ(DECK, CUTS[i], CUTS[i + 1]);
      if (poly.length < 3) continue;
      k.part(SECTIONS[i]);
      k.prism(poly, YD0, YD, { color: grey, topColor: deckC, topMat: { r: 0.85, m: 0.05 } });
      let hx = 0;
      for (const [x] of poly) hx = Math.max(hx, Math.abs(x));
      k.solid(SECTIONS[i], 0, (YD0 + YD) / 2, (CUTS[i] + CUTS[i + 1]) / 2, hx, (YD - YD0) / 2, (CUTS[i + 1] - CUTS[i]) / 2);
    }
    // sponsons under the overhangs (port angled deck, starboard island)
    k.part('sponsonL');
    k.prism([[27, -160], [45, -86], [45, -10], [43, 34], [27, 56]], 22, YD0, { color: grey, taper: 1, top: false, bottom: true });
    k.solid('sponsonL', 36, 26.5, -50, 9, 5, 70);
    k.part('sponsonR');
    k.prism([[-27, -110], [-45, -70], [-45, 40], [-27, 90]], 23, YD0, { color: grey, top: false, bottom: true });
    k.solid('sponsonR', -36, 27, -10, 9, 4.6, 80);
    // the lowered elevator: platform at the hangar deck + the dark hangar bay behind it
    {
      const [x0, x1, z0, z1] = DOMINION.elevators[1];
      const zc = (z0 + z1) / 2;
      k.part('sponsonR');
      k.box(-45.4, DOMINION.hangarY + 4.5, zc, 0.6, 4.4, (z1 - z0) / 2 - 1, rgb(0x15171a), { mat: MATTE });
      k.box((x0 + x1) / 2 - 6, DOMINION.hangarY, zc, (x1 - x0) / 2, 0.4, (z1 - z0) / 2, rgb(0x5f666d), { mat: METAL });
      if (k.at(1)) {
        // hangar lights + a parked jet silhouette inside
        k.box(-45.9, DOMINION.hangarY + 8.2, zc, 0.1, 0.15, (z1 - z0) / 2 - 2, rgb(0xfff1dc), { em: 3 });
        k.box(-41, DOMINION.hangarY + 1.6, zc, 3.5, 0.6, 5, rgb(0x6b747d), { mat: METAL });
      }
    }
    // markings
    const ym = YD + 0.03;
    const W = P.white;
    const yel = rgb(0xf2d24a);
    const dark = rgb(0x24272b);
    if (k.at(1)) {
      for (let s = 6; s < 250; s += 12) {
        const [x, z] = ax(s, 0);
        if (!onDeck(x, z, 2)) continue;
        k.part(partAt(z));
        k.plateYaw(x, z, 0.3, 3, ym, ANG, W, { mat: MATTE });
      }
      for (const off of [-16, 16]) {
        for (let s = 0; s < 240; s += 24) {
          const [x, z] = ax(s + 12, off);
          if (!onDeck(x, z, 4)) continue;
          k.part(partAt(z));
          k.plateYaw(x, z, 0.22, 12, ym, ANG, off < 0 ? yel : W, { mat: MATTE });
        }
      }
      // catapult tracks (dark steel slots) + their yellow shuttle start boxes
      for (const c of DOMINION.catapults) {
        const yaw = Math.atan2(c.dx, c.dz);
        for (let s = 0; s < c.len; s += 24) {
          const l = Math.min(24, c.len - s);
          const cx = c.x + c.dx * (s + l / 2);
          const cz = c.z + c.dz * (s + l / 2);
          k.part(partAt(cz));
          k.plateYaw(cx, cz, 0.35, l / 2, ym + 0.005, yaw, dark, { mat: METAL });
        }
        k.part(partAt(c.z));
        k.plateYaw(c.x - c.dx * 3, c.z - c.dz * 3, 2.6, 0.18, ym + 0.006, yaw, yel, { mat: MATTE });
        // blast deflector hinge line behind the start
        k.plateYaw(c.x - c.dx * 14, c.z - c.dz * 14, 6, 0.4, ym + 0.006, yaw + Math.PI / 2, rgb(0x55606a), { mat: METAL });
      }
      for (const w of DOMINION.wires) {
        const [x0, z0] = [w.x - CA * w.half, w.z + SA * w.half];
        const [x1, z1] = [w.x + CA * w.half, w.z - SA * w.half];
        k.part(partAt(w.z));
        k.cyl(x0, YD + 0.14, z0, x1, YD + 0.14, z1, 0.08, 0.08, 4, rgb(0x3a3d42), { caps: false });
      }
      k.part('stern');
      for (let i = 0; i < 11; i++) k.plate(-26 + i * 4.8, -26 + i * 4.8 + 2.4, -209.5, -204, ym, i % 2 ? P.black : W, { mat: MATTE });
      // bow number
      k.part('bow');
      k.plate(-5, -1, 160, 176, ym, W, { mat: MATTE });
      k.plate(1, 5, 160, 176, ym, W, { mat: MATTE });
    }
    const elev = rgb(0x5f666d);
    DOMINION.elevators.forEach(([x0, x1, z0, z1], i) => {
      if (i === 1) return;
      k.part(x0 > 0 ? 'sponsonL' : partAt((z0 + z1) / 2));
      k.plate(x0, x1, z0, z1, ym - 0.01, elev, { mat: MATTE });
    });
    // the island: tall, raked, phased-array faces, a mast with two radars; the small aft island
    k.part('island');
    const [ix, iz] = DOMINION.island;
    k.tier(5.6, iz - 22, iz + 18, YD, YD + 22, { color: grey, style: 7, frontStyle: 7, topColor: rgb(0x6c737a), rf: 2, rb: 1, dx: ix });
    k.tier(5, iz - 12, iz + 14, YD + 22, YD + 29, { color: grey, style: 4, frontStyle: 4, topColor: rgb(0x6c737a), rf: 2, rb: 1, dx: ix });
    k.solid('island', ix, YD + 14.5, iz - 2, 5.6, 14.5, 20);
    if (k.at(1)) for (const [x, z, yw] of [[ix + 5.75, iz + 4, 0], [ix - 5.75, iz + 4, 0], [ix, iz + 18.2, 1]] as const) k.box(x, YD + 17, z, yw ? 3 : 0.12, 3, yw ? 0.12 : 3, rgb(0x5c636a), { mat: METAL });
    mast(k, ix, YD + 29, iz + 2, YD + 54, 0.8, grey);
    if (k.at(1)) {
      k.box(ix, YD + 36, iz + 2, 5, 0.28, 0.45, grey);
      k.box(ix, YD + 43, iz + 2, 3.6, 0.22, 0.4, grey);
    }
    radar(k, ix, YD + 33, iz + 6, 7.5, 1);
    radar(k, ix, YD + 40, iz, 5, 2);
    k.part('island2');
    k.tier(4, -88, -70, YD, YD + 10, { color: grey, style: 7, frontStyle: 4, topColor: rgb(0x6c737a), rf: 1, rb: 1, dx: -40 });
    k.solid('island2', -40, YD + 5, -79, 4, 5, 9);
    // point-defence mounts (bases; the rotating heads are instanced by the carrier system)
    for (const [x, y, z] of DOMINION.turrets) {
      k.part(partAt(z));
      k.cyl(x, y - 0.2, z, x, y + 1.6, z, 2, 1.7, k.lod === 0 ? 10 : 6, rgb(0x8b949d));
    }
    // deck lights: angled-deck edges + centreline, drop lights, the lens
    for (let s = 8; s < 250; s += 12) {
      const [x, z] = ax(s, 0);
      if (onDeck(x, z, 1)) k.glow(x, YD + 0.15, z, [1, 0.72, 0.3], 3, 0.34);
      for (const off of [-16.4, 16.4]) {
        const [ex, ez] = ax(s, off);
        if (onDeck(ex, ez, 1)) k.glow(ex, YD + 0.15, ez, [1, 0.97, 0.9], 3, 0.3);
      }
    }
    for (const c of DOMINION.catapults) for (let s = 0; s < c.len; s += 15) k.glow(c.x + c.dx * s, YD + 0.12, c.z + c.dz * s, [0.3, 1, 0.5], 3, 0.24);
    for (let i = 0; i < 7; i++) k.glow(AX0, YD - 1 - i * 2.4, -210.4, [1, 0.25, 0.15], 0, 0.5, [0, 0, -1]);
    k.glow(44.5, YD + 1.3, -66, [1, 0.72, 0.2], 0, 0.8, [-0.2, 0.1, -1]);
    for (const d of [-3, 3]) k.glow(44.5, YD + 1.3, -66 + d, [0.2, 1, 0.35], 0, 0.55, [-0.2, 0.1, -1]);
    // deck tractors + a fuel cart
    if (k.at(0)) {
      for (const [x, z] of [[-34, 14], [-31, -40], [-38, 30], [-30, -120]] as const) {
        k.part(partAt(z));
        k.box(x, YD + 0.65, z, 1.2, 0.65, 2, P.yellow, { mat: MATTE });
      }
    }
    k.navLights({ mast: [ix, YD + 53.8, iz + 2], mast2: [0, YD + 1, 208], sideZ: iz + 10, sideY: YD + 22, sideX: 0, sternZ: -L / 2 - 0.3, sternY: YD - 0.6, size: 0.8 });
    if (k.glows.length >= 5) {
      k.glows[k.glows.length - 3].pos.set(46.6, YD + 0.4, 34);
      k.glows[k.glows.length - 2].pos.set(ix - 5.8, YD + 24, iz + 10);
    }
    k.glow(ix, YD + 54.4, iz + 2, [1, 0.15, 0.1], 2, 0.9);
    for (const x of [-18, -7, 7, 18]) k.props.push({ x, y: 5, z: -190, r: 4.2, side: x > 0 ? 1 : -1 });
    k.rudders.push(v3(-12, 7, -199), v3(12, 7, -199));
    k.bowThruster = null;
    k.helm.set(ix + 5.2, YD + 26.5, iz + 13.5);
    k.boards.push(v3(0, YD + 0.1, 160), v3(26, YD + 0.1, -80));
    const [lx, lz] = ax(110, 0);
    k.regions.push({ name: 'flightdeck', c: [0, YD + 0.5, 0], h: [44, 0.5, 208] }, { name: 'landing', c: [lx, YD + 0.5, lz], h: [16, 0.5, 110] });
    void B;
  },
};
