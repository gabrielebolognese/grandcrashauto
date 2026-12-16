import * as THREE from 'three';
import { prng } from '../../../../plane/models/builder';
import { EM, GLASS, MATTE, METAL, SURF, WIN, ellipse, rgb, rrect, v3, type ShipKit } from '../kit';
import { P, deckPlan, lifeboat, mast, radar, type ShipDesign } from '../design';

type TierOpts = Parameters<ShipKit['prism']>[3] & { rf?: number; rb?: number };

/** A tier split at z = cut into an aft part and a fwd part (both halves keep their own windows). */
export function splitTier(k: ShipKit, aft: string, fwd: string, hx: number, z0: number, z1: number, y0: number, y1: number, o: TierOpts, cut = 0): void {
  const seg = k.lod === 0 ? 4 : k.lod === 1 ? 2 : 1;
  if (z1 <= cut) {
    k.part(aft);
    k.prism(rrect(hx, z0, z1, o.rf ?? 0, o.rb ?? 0, seg), y0, y1, o);
    return;
  }
  if (z0 >= cut) {
    k.part(fwd);
    k.prism(rrect(hx, z0, z1, o.rf ?? 0, o.rb ?? 0, seg), y0, y1, o);
    return;
  }
  k.part(aft);
  k.prism(rrect(hx, z0, cut, 0, o.rb ?? 0, seg), y0, y1, o);
  k.part(fwd);
  k.prism(rrect(hx, cut, z1, o.rf ?? 0, 0, seg), y0, y1, { ...o, sOff: 500 });
}

/** Horizontal disc (helipad) with an annulus ring and an H. */
function helipad(k: ShipKit, z: number, y: number, r: number): void {
  const g = k.g;
  const seg = k.lod === 0 ? 28 : k.lod === 1 ? 16 : 10;
  k.prism(ellipse(0, z, r, r, seg), y - 0.3, y, { color: P.offWhite, topColor: rgb(0x2e3b33), mat: MATTE });
  if (!k.at(1)) return;
  g.color = P.white;
  g.mat = MATTE;
  g.variant = 0;
  g.sway = 0;
  g.push(new THREE.Matrix4().makeRotationX(-Math.PI / 2).setPosition(0, y + 0.02, z));
  g.disc(r * 0.86, 0, seg, 1, r * 0.8);
  g.pop();
  k.plate(-r * 0.32, -r * 0.2, z - r * 0.38, z + r * 0.38, y + 0.03, P.white, { mat: MATTE });
  k.plate(r * 0.2, r * 0.32, z - r * 0.38, z + r * 0.38, y + 0.03, P.white, { mat: MATTE });
  k.plate(-r * 0.2, r * 0.2, z - r * 0.06, z + r * 0.06, y + 0.03, P.white, { mat: MATTE });
}

/** Halcyon Azure superyacht (92 × 14 × 4.2 m): raked navy hull, four white tiers with dark glass, helipad, beach club, pool party. */
export const YACHT: ShipDesign = {
  type: 'yacht',
  seed: 37,
  com: [5.2, -3],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 3, fuelKg: 180000 },
    { name: 'aft', kind: 'hull', compartments: 3, oilKg: 6000 },
    { name: 'fwd', kind: 'hull', compartments: 3 },
    { name: 'bow', kind: 'hull', compartments: 2 },
    { name: 'superAft', kind: 'super' },
    { name: 'superFwd', kind: 'super' },
    { name: 'radarMast', kind: 'mast', massW: 0.2 },
    { name: 'tender', kind: 'misc', massW: 0.15 },
  ],
  build(k: ShipKit) {
    const L = 92;
    const B = 14;
    k.hull(
      {
        L, B, T: 4.2,
        sheer: [[0, 5.6], [0.3, 5.9], [0.6, 6.3], [0.85, 7.4], [1, 8.6]],
        keel: [[0, 2.2], [0.12, 0.9], [0.3, 0], [0.82, 0], [0.95, 1.6], [1, 6.6]],
        deckHB: [[0, 0.88], [0.25, 0.98], [0.55, 1], [0.78, 0.88], [0.92, 0.55], [1, 0.03]],
        wlHB: [[0, 0.76], [0.3, 0.95], [0.6, 0.97], [0.82, 0.72], [0.95, 0.22], [1, 0]],
        botHB: [[0, 0.4], [0.5, 0.35], [0.85, 0.1], [1, 0]],
        bilge: [[0, 2.2], [1, 2.0]],
        flare: 1.7,
        camber: 0.2,
        boot: [0.25, 0.35],
        colors: { top: P.navy, boot: rgb(0xeceef0), bottom: rgb(0x2a3550), deck: P.teak },
        topMat: { r: 0.18, m: 0.35 },
        deckMat: { r: 0.8, m: 0 },
        stations: [36, 16, 9],
      },
      [
        { name: 'stern', u0: 0, u1: 0.25 },
        { name: 'aft', u0: 0.25, u1: 0.5 },
        { name: 'fwd', u0: 0.5, u1: 0.75 },
        { name: 'bow', u0: 0.75, u1: 1 },
      ],
    );
    const y0 = k.deckY(0);
    const H = 2.9;
    const white = rgb(0xf6f6f3);
    const roof = rgb(0xe9ebec);
    const band = { color: white, style: WIN.band, topColor: roof };
    splitTier(k, 'superAft', 'superFwd', 6.2, -34, 24, y0, y0 + H, { ...band, rf: 5, rb: 1 });
    splitTier(k, 'superAft', 'superFwd', 6.0, -26, 18, y0 + H, y0 + 2 * H, { ...band, rf: 6, rb: 1, taper: 0.99 });
    splitTier(k, 'superAft', 'superFwd', 5.6, -12, 13, y0 + 2 * H, y0 + 3 * H, { ...band, frontStyle: WIN.bridge, rf: 5.2, rb: 1 });
    splitTier(k, 'superAft', 'superFwd', 4.6, -4, 6, y0 + 3 * H, y0 + 4 * H, { ...band, rf: 3, rb: 1 });
    // hardtop overhangs (the sleek shadow lines)
    k.part('superFwd');
    k.tier(5.4, 0, 9, y0 + 4 * H, y0 + 4 * H + 0.3, { color: white, rf: 4 });
    k.part('superAft');
    k.tier(5.4, -9, 0, y0 + 4 * H, y0 + 4 * H + 0.3, { color: white, rb: 2 });
    k.tier(6.6, -30, -12, y0 + 3 * H, y0 + 3 * H + 0.25, { color: white, rb: 3 });
    k.solid('superAft', 0, y0 + 1.5 * H, -10, 6, 1.5 * H, 16);
    k.solid('superFwd', 0, y0 + 1.5 * H, 9, 6, 1.5 * H, 9);
    // pool on the upper aft deck + the party spots around it
    const yp = y0 + 2 * H;
    k.part('superAft');
    k.box(0, yp + 0.12, -18.5, 2.6, 0.14, 4.2, white);
    k.plate(-2.2, 2.2, -22.2, -14.8, yp + 0.27, P.pool, { em: EM.pool, mat: { r: 0.05, m: 0.1 } });
    if (k.at(0)) {
      for (let i = 0; i < 6; i++) k.box(i < 3 ? 4.4 : -4.4, yp + 0.25, -22 + (i % 3) * 3.2, 0.5, 0.2, 1.1, rgb(0xf2e6cf), { mat: MATTE });
      k.rail([[6.1, -26], [6.1, -12]], yp, 1.0, rgb(0xd9dde0), { mat: GLASS });
      k.rail([[-6.1, -26], [-6.1, -12]], yp, 1.0, rgb(0xd9dde0), { mat: GLASS });
    }
    const rnd = prng(371);
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      k.party.push({ x: Math.cos(a) * 3.6 + (rnd() - 0.5) * 0.6, y: yp + 0.05, z: -18.5 + Math.sin(a) * 5.4, yaw: a + Math.PI / 2 + (rnd() - 0.5) });
    }
    // beach club: lit glass wall on the transom + swim platform
    k.part('stern');
    k.box(0, 5.9, -L / 2 - 0.06, 5.0, 1.05, 0.08, rgb(0x6e5a3e), { mat: GLASS, em: EM.warm });
    k.box(0, 4.85, -L / 2 - 1.2, 5.6, 0.12, 1.2, P.teak, { mat: MATTE });
    // helipad on the foredeck
    k.part('bow');
    helipad(k, 30, k.deckY(30) + 0.6, 6.4);
    // tender on the main aft deck, with its davit
    k.part('tender');
    const yt = y0 + H;
    lifeboat(k, 0, yt + 0.9, -30, 8.5, 1.05, P.white, rgb(0x8a9197));
    if (k.at(1)) k.cyl(3.2, yt, -28, 1.4, yt + 3.2, -29.5, 0.16, 0.12, 6, P.steel);
    // radar mast: swept arch with domes and a spinning scanner
    k.part('radarMast');
    const ym = y0 + 4 * H + 0.3;
    k.prism(rrect(0.5, -2.2, 2.2, 0.4, 0.4, k.lod === 0 ? 3 : 1), ym, ym + 8.8, { color: white, taper: 0.55, shiftZ: -3.6 });
    if (k.at(1)) {
      for (const x of [1.3, -1.3]) k.latheY(x, ym + 8.6, -3.8, [[0.02, 0], [0.75, 0.22], [0.82, 0.8], [0.55, 1.35], [0.02, 1.5]], 10, white);
      k.box(0, ym + 8.7, -3.7, 1.5, 0.12, 0.3, white);
    }
    radar(k, 0, ym + 7.1, -2.8, 2.6, 1);
    // nav lights
    k.navLights({ mast: [0, ym + 10.4, -3.7], sideZ: 11.6, sideY: y0 + 2.5 * H, sideX: 5.7, sternZ: -L / 2 + 0.3, sternY: 6.8, size: 0.28 });
    k.glow(0, ym + 10.7, -3.7, [1, 0.97, 0.9], 3, 0.25);
    k.props.push({ x: 1.8, y: 1.4, z: -40, r: 1.2, side: 1 }, { x: -1.8, y: 1.4, z: -40, r: 1.2, side: -1 });
    k.rudders.push(v3(1.8, 1.8, -42), v3(-1.8, 1.8, -42));
    k.bowThruster = v3(0, 2, 38);
    k.helm.set(0, y0 + 2 * H + 1.7, 11.8);
    k.boards.push(v3(0, 4.9, -L / 2 - 1.2), v3(0, yp + 0.1, -22));
    k.regions.push({ name: 'pool', c: [0, yp + 1, -18.5], h: [6, 1, 7] }, { name: 'helipad', c: [0, k.deckY(30) + 0.8, 30], h: [6.4, 0.5, 6.4] });
    void B;
  },
};

/** Coastline Spirit car ferry (186 × 28 × 6.6 m): blue band, white decks, lifting bow visor, stern ramp, twin funnels, 156 vehicles. */
export const FERRY: ShipDesign = {
  type: 'ferry',
  seed: 53,
  com: [10.5, -6],
  parts: [
    { name: 'stern', kind: 'hull', compartments: 4, fuelKg: 600000 },
    { name: 'aft', kind: 'hull', compartments: 4, oilKg: 40000 },
    { name: 'mid', kind: 'hull', compartments: 4 },
    { name: 'fwd', kind: 'hull', compartments: 4 },
    { name: 'bow', kind: 'hull', compartments: 3 },
    { name: 'bowVisor', kind: 'misc', massW: 0.3 },
    { name: 'sternRamp', kind: 'misc', massW: 0.2 },
    { name: 'superAft', kind: 'super' },
    { name: 'superFwd', kind: 'super' },
    { name: 'funnelL', kind: 'funnel', massW: 0.25 },
    { name: 'funnelR', kind: 'funnel', massW: 0.25 },
    // SH03: the lifeboats (hidden while the instanced ones are lowered)
    { name: 'boats', kind: 'misc', massW: 0.03 },
  ],
  build(k: ShipKit) {
    const L = 186;
    const B = 28;
    const blue = rgb(0x1f4e8c);
    k.hull(
      {
        L, B, T: 6.6,
        sheer: [[0, 15], [0.4, 15], [0.8, 15.5], [0.93, 16.8], [1, 17.6]],
        keel: [[0, 3.2], [0.1, 0.6], [0.2, 0], [0.85, 0], [0.95, 2.2], [1, 9.5]],
        deckHB: [[0, 0.9], [0.15, 1], [0.7, 1], [0.86, 0.8], [0.96, 0.36], [1, 0.05]],
        wlHB: [[0, 0.82], [0.2, 1], [0.68, 1], [0.85, 0.7], [0.96, 0.18], [1, 0]],
        botHB: [[0, 0.5], [0.25, 0.9], [0.65, 0.9], [0.85, 0.4], [1, 0]],
        bilge: [[0, 3.4], [0.5, 4], [1, 2.6]],
        flare: 1.8,
        camber: 0.3,
        boot: [0.8, 4.2],
        bulb: { z: 89, y: 3.6, r: 2.6, len: 9 },
        colors: { top: rgb(0xf3f4f2), boot: blue, bottom: rgb(0x8f2f2a), deck: rgb(0x5a6670) },
        stations: [40, 18, 10],
      },
      [
        { name: 'stern', u0: 0, u1: 0.15 },
        { name: 'aft', u0: 0.15, u1: 0.35 },
        { name: 'mid', u0: 0.35, u1: 0.55 },
        { name: 'fwd', u0: 0.55, u1: 0.75 },
        { name: 'bow', u0: 0.75, u1: 1 },
      ],
    );
    const y0 = k.deckY(0);
    const H = 2.8;
    const white = rgb(0xf6f6f3);
    const roof = rgb(0xc9d1d6);
    // car-deck vents along the white topsides
    if (k.lod === 2) {
      for (const s of [1, -1]) {
        k.part('mid');
        k.box(s * (B / 2 + 0.02), 12.6, -8, 0.04, 1.1, 70, rgb(0x2a2f36));
      }
    } else {
      const step = k.lod === 0 ? 9 : 18;
      for (let z = -70; z <= 36; z += step) {
        const part = z < -65 ? 'stern' : z < -28 ? 'aft' : z < 9 ? 'mid' : z < 46 ? 'fwd' : 'bow';
        k.part(part);
        for (const s of [1, -1]) k.box(s * (k.deckHalf(z) + 0.03), 12.6, z, 0.04, 1.1, step * 0.36, rgb(0x2a2f36));
      }
    }
    // superstructure: 4 decks stepping back, saloon windows, bridge with wings
    const sw = { color: white, style: WIN.ferry, topColor: roof };
    splitTier(k, 'superAft', 'superFwd', 13.6, -62, 56, y0, y0 + H, { ...sw, rf: 8, rb: 1 });
    splitTier(k, 'superAft', 'superFwd', 13.2, -58, 52, y0 + H, y0 + 2 * H, { ...sw, rf: 8, rb: 1 });
    splitTier(k, 'superAft', 'superFwd', 12.4, -48, 48, y0 + 2 * H, y0 + 3 * H, { ...sw, style: WIN.cabin, rf: 7, rb: 1 });
    k.part('superFwd');
    k.tier(10.8, 30, 46.5, y0 + 3 * H, y0 + 4 * H, { color: white, style: WIN.bridge, frontStyle: WIN.bridge, topColor: roof, rf: 4 });
    k.tier(B / 2, 43.5, 46.5, y0 + 3 * H, y0 + 4 * H, { color: white, style: WIN.bridge, frontStyle: WIN.bridge, topColor: roof });
    k.solid('superAft', 0, y0 + 1.5 * H, -29, 13.4, 1.5 * H, 30);
    k.solid('superFwd', 0, y0 + 1.5 * H, 27, 13.4, 1.5 * H, 28);
    if (k.at(0)) {
      k.part('superAft');
      k.rail([[12.3, -48], [12.3, -2]], y0 + 3 * H, 1.1, rgb(0xd9dde0));
      k.rail([[-12.3, -48], [-12.3, -2]], y0 + 3 * H, 1.1, rgb(0xd9dde0));
    }
    // lifeboats in davits, 4 a side
    for (const s of [1, -1]) {
      for (let i = 0; i < 4; i++) {
        const z = -40 + i * 12;
        k.part('boats');
        if (k.lod === 2) {
          if (i === 0) k.box(s * 13.9, y0 + H + 1.3, -22, 0.9, 1.0, 22, P.orange);
          continue;
        }
        lifeboat(k, s * 13.9, y0 + H + 1.3, z, 9, 1.4, P.orange, P.white);
        k.part(z < 0 ? 'superAft' : 'superFwd');
        if (k.at(0)) for (const dz of [-3, 3]) k.box(s * 13.2, y0 + H + 2.4, z + dz, 0.9, 0.12, 0.12, P.steel);
      }
    }
    // twin funnels
    for (const [name, s] of [['funnelL', 1], ['funnelR', -1]] as const) {
      k.part(name);
      const seg = k.lod === 0 ? 16 : k.lod === 1 ? 10 : 6;
      const fx = s * 6.8;
      const plan = ellipse(fx, -44, 2.5, 4.6, seg);
      k.prism(plan, y0 + 3 * H - 0.5, 42.5, { color: white, topColor: P.black, shiftZ: -3.2, taper: 0.92 });
      if (k.at(1)) {
        k.prism(ellipse(fx, -44, 2.53, 4.63, seg), 31, 34.5, { color: blue, top: false, shiftZ: -0.75, taper: 0.99 });
        k.prism(ellipse(fx, -44, 2.53, 4.63, seg), 40.5, 42.6, { color: P.black, top: false, shiftZ: -0.45, taper: 0.99 });
      }
      k.funnels.push(v3(fx, 42.5, -47));
      k.solid(name, fx, 34, -45, 2.4, 8, 4.4);
    }
    // mast on the bridge roof: radars, masthead lights
    k.part('superFwd');
    const yb = y0 + 4 * H;
    mast(k, 0, yb, 40, 48.4, 0.35, white);
    if (k.at(1)) k.box(0, yb + 4.5, 40, 3.2, 0.15, 0.2, white);
    radar(k, 0, yb + 2.2, 37.5, 5.5, 1);
    radar(k, 0, yb + 5.4, 40, 4.4, 2);
    k.navLights({ mast: [0, 48.2, 40], mast2: [0, 44, -30], sideZ: 45, sideY: yb - 1.2, sideX: B / 2 + 0.1, sternZ: -L / 2 + 0.5, sternY: 16.4, size: 0.5 });
    k.glow(0, 48.6, 40, [1, 0.15, 0.1], 2, 0.5);
    // bow visor (lifts about its top hinge) over the bow door
    k.part('bowVisor');
    const zv = 74;
    const yv0 = 9.8;
    const yv1 = k.deckY(zv) + 1.4;
    k.prism(deckPlan(k, zv, L / 2 - 0.3, -0.06, k.lod === 0 ? 8 : 4), yv0, yv1, { color: white, topColor: rgb(0x5a6670) });
    k.pivot(SURF.visor, 0, yv1, zv, 1, 0, 0);
    // stern ramp (hinged at its foot on the transom)
    k.part('sternRamp');
    k.box(0, 11.8, -L / 2 - 0.25, 6.2, 3.6, 0.22, rgb(0x50565c), { mat: METAL, surf: SURF.ramp });
    k.pivot(SURF.ramp, 0, 8.2, -L / 2 - 0.25, 1, 0, 0);
    // tag the visor geometry with its surface id (all of the bowVisor part)
    const gv = k.geo[k.partIndex('bowVisor')];
    for (let i = 0; i < gv.count; i++) gv.fx[i * 4] = SURF.visor;
    // vehicles: lower car deck (inside), open aft weather deck
    const rnd = prng(5303);
    const CAR = [0xd94b3d, 0xf2f2f2, 0x2b2f36, 0x3e6fb0, 0x9aa3ab, 0xe8c547, 0x6b8f5a, 0xb8b0a4, 0x1d2b4f, 0x8c2f39];
    const car = (x: number, y: number, z: number, part: string) => k.vehicles.push({ part, x, y, z, hx: 0.9, hy: 0.72, hz: 2.2, yaw: 0, color: CAR[Math.floor(rnd() * CAR.length)], tier: 0 });
    const partAt = (z: number) => (z < -65 ? 'stern' : z < -28 ? 'aft' : z < 9 ? 'mid' : z < 46 ? 'fwd' : 'bow');
    const yc = 9.3;
    for (const x of [-10.5, -6.3, 6.3, 10.5]) for (let j = 0; j < 24; j++) car(x, yc, -84 + j * 5.2, partAt(-84 + j * 5.2));
    for (const x of [-2.1, 2.1]) {
      for (let j = 0; j < 8; j++) {
        const z = -80 + j * 14;
        k.vehicles.push({ part: partAt(z), x, y: yc + 1.2, z, hx: 1.25, hy: 1.9, hz: 6.4, yaw: 0, color: [0xf2f2f2, 0x3e6fb0, 0xd94b3d, 0x6b8f5a][j % 4], tier: 0 });
      }
      for (let j = 0; j < 7; j++) car(x, yc, 36 + j * 5.2, partAt(36 + j * 5.2));
    }
    for (const x of [-10, -5, 0, 5, 10]) for (let j = 0; j < 6; j++) car(x, y0 + 0.02, -90 + j * 5.2, 'stern');
    k.props.push({ x: 4.5, y: 3, z: -86, r: 2.4, side: 1 }, { x: -4.5, y: 3, z: -86, r: 2.4, side: -1 });
    k.rudders.push(v3(4.5, 3.5, -89), v3(-4.5, 3.5, -89));
    k.bowThruster = v3(0, 3, 80);
    k.helm.set(0, yb - 1.1, 46);
    k.boards.push(v3(0, y0 + 0.1, -88), v3(0, yc + 0.1, -60));
    k.regions.push({ name: 'cardeck', c: [0, yc + 1.5, -10], h: [12, 2.5, 78] }, { name: 'sundeck', c: [0, y0 + 3 * H + 0.5, -25], h: [12, 1, 22] });
  },
};
