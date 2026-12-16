import { prng } from '../../../../plane/models/builder';
import { EM, GLASS, MATTE, METAL, WIN, rgb, rrect, v3, type Pt, type RGB, type ShipKit } from '../kit';
import { P, mast, type ShipDesign } from '../design';

/**
 * SH04 slice C · Driftcity (1,600 × 600 m platform hull, 12 m draft): a floating city on six mega-sections, 30 towers
 * (60–300 m) in two districts either side of a 1,200 m runway down its spine, an inner harbour with moored yachts,
 * parks, a ring promenade. Parts: sec1..sec6 (hull, stern → bow) + 30 towers t1..t30 (SH04-b: one part each so one
 * can topple: hidden + replaced by falling segments, `mega/CityTowers.ts`; each rides its section by its joint, so a
 * split takes it over) + harbour. 37 parts (ship NPART 64).
 */

const L = 1600;
const B = 600;
const T = 12;
/** deck (design y) */
const YD = 26;
const CUTS = [-800, -533, -267, 0, 267, 533, 800];
const SECS = ['sec1', 'sec2', 'sec3', 'sec4', 'sec5', 'sec6'];
const secOf = (z: number): number => {
  for (let i = 1; i < CUTS.length - 1; i++) if (z < CUTS[i]) return i - 1;
  return 5;
};

export const DRIFT = {
  deckY: YD,
  /** runway: centre line x = 0, z from −600 to +600, 45 m wide (landing toward +z = the bow) */
  runway: { x: 0, z0: -600, z1: 600, hw: 22.5 },
  /** the inner harbour basin (x0, x1, z0, z1) */
  harbour: [130, 270, -380, 40] as [number, number, number, number],
  /** SH04-b: the 30 towers (design space, filled by the first build): footprint, tiers, colour, window style, part */
  towers: [] as DriftTower[],
};

export interface DriftTower {
  x: number;
  z: number;
  /** height above the deck */
  tall: number;
  color: RGB;
  /** tiers: [y0, y1] above the deck + half width / half depth */
  tiers: { y0: number; y1: number; hw: number; hd: number }[];
  part: string;
  /** its red beacon's index in the LOD-0 glow list (-1 = none) */
  glow: number;
}

const NTOWER = 30;

const PASTEL: RGB[] = [rgb(0xfff4e0), rgb(0xffb38a), rgb(0x9ee0c8), rgb(0xb8a6e8), rgb(0xffe39a), rgb(0x8fd0ec), rgb(0xf3dcb2), rgb(0xff7a6b), rgb(0xe6e4dc)];
const STYLES = [WIN.band, WIN.cabin, WIN.balcony, WIN.band, WIN.island];

export const DRIFTCITY: ShipDesign = {
  type: 'driftcity',
  seed: 16001,
  com: [30, 0],
  parts: [
    ...SECS.map((name, i) => ({ name, kind: 'hull' as const, compartments: 6, fuelKg: i === 0 ? 20_000_000 : 0 })),
    ...Array.from({ length: NTOWER }, (_, i) => ({ name: `t${i + 1}`, kind: 'super' as const })),
    { name: 'harbour', kind: 'misc' as const, massW: 0.3 },
  ],
  build(k: ShipKit) {
    const hullC = rgb(0xe8e2d6);
    k.hull(
      {
        L, B, T,
        sheer: [[0, YD], [1, YD]],
        keel: [[0, 3], [0.04, 0], [0.96, 0], [1, 3]],
        deckHB: [[0, 0.5], [0.05, 0.82], [0.14, 0.97], [0.3, 1], [0.7, 1], [0.86, 0.97], [0.95, 0.82], [1, 0.5]],
        wlHB: [[0, 0.46], [0.05, 0.8], [0.14, 0.96], [0.3, 0.99], [0.7, 0.99], [0.86, 0.96], [0.95, 0.8], [1, 0.46]],
        botHB: [[0, 0.4], [0.06, 0.78], [0.3, 0.97], [0.7, 0.97], [0.94, 0.78], [1, 0.4]],
        bilge: [[0, 6], [1, 6]],
        flare: 1.2,
        camber: 0.2,
        boot: [1.2, 1.6],
        colors: { top: hullC, boot: rgb(0x1d3c78), bottom: rgb(0x5e6b70), deck: rgb(0x9bb48f) },
        stations: [40, 20, 10],
      },
      SECS.map((name, i) => ({ name, u0: (CUTS[i] + L / 2) / L, u1: (CUTS[i + 1] + L / 2) / L })),
    );
    const R = DRIFT.runway;
    const ym = YD + 0.05;
    // ── the runway down the spine (asphalt, centreline, edges, thresholds, touchdown zones) ──
    for (let i = 0; i < 6; i++) {
      const z0 = Math.max(R.z0, CUTS[i]);
      const z1 = Math.min(R.z1, CUTS[i + 1]);
      if (z1 <= z0) continue;
      k.part(SECS[i]);
      k.plate(-R.hw, R.hw, z0, z1, ym, rgb(0x4a4d57), { mat: MATTE });
      if (k.at(1)) {
        for (let z = z0 + 12; z < z1 - 12; z += 50) k.plate(-0.5, 0.5, z, z + 30, ym + 0.02, P.white, { mat: MATTE });
        for (const x of [-R.hw + 1, R.hw - 1.6]) k.plate(x, x + 0.6, z0, z1, ym + 0.02, P.white, { mat: MATTE });
      }
    }
    if (k.at(1)) {
      for (const [zt, dir] of [[R.z0, 1], [R.z1, -1]] as const) {
        k.part(SECS[secOf(zt + dir * 10)]);
        for (let j = 0; j < 8; j++) {
          const x = -R.hw + 3 + j * 5.6;
          k.plate(x, x + 2.6, Math.min(zt, zt + dir * 40), Math.max(zt, zt + dir * 40), ym + 0.02, P.white, { mat: MATTE });
        }
        for (const x of [-12, 8]) k.plate(x, x + 4, Math.min(zt + dir * 140, zt + dir * 180), Math.max(zt + dir * 140, zt + dir * 180), ym + 0.02, P.white, { mat: MATTE });
      }
    }
    // runway edge lights + approach strobes on the bow / stern rims
    for (let z = R.z0; z <= R.z1; z += 60) for (const x of [-R.hw - 1, R.hw + 1]) k.glow(x, YD + 0.3, z, [1, 0.95, 0.8], 3, 0.6);
    for (let j = 0; j < 6; j++) k.glow(0, YD + 0.4, R.z0 - 40 - j * 25, [1, 1, 1], 1, 0.9, [0, 0, -1], j * 0.12);
    for (const x of [-R.hw, R.hw]) {
      k.glow(x, YD + 0.4, R.z0, [0.2, 1, 0.35], 0, 0.9);
      k.glow(x, YD + 0.4, R.z1, [1, 0.15, 0.1], 0, 0.9);
    }
    // ── the ring promenade + rim rail ──
    if (k.at(1)) {
      for (let i = 0; i < 6; i++) {
        k.part(SECS[i]);
        const z0 = CUTS[i];
        const z1 = CUTS[i + 1];
        const n = 6;
        for (const s of [1, -1]) {
          const pts: Pt[] = [];
          for (let j = 0; j <= n; j++) {
            const z = z0 + ((z1 - z0) * j) / n;
            pts.push([s * (k.deckHalf(z) - 1.2), z]);
          }
          k.rail(pts, YD, 1.2, rgb(0xcfe0e8), { mat: GLASS });
        }
      }
    }
    // ── the inner harbour: a quay ring around a lagoon, moored yachts, a lighthouse ──
    const [hx0, hx1, hz0, hz1] = DRIFT.harbour;
    k.part('harbour');
    const quay = rgb(0xd9d2c5);
    k.plate(hx0, hx1, hz0, hz1, YD + 0.4, rgb(0x2aa3c4), { em: EM.pool, mat: { r: 0.05, m: 0.1 } });
    k.prism([[hx0 - 8, hz0 - 8], [hx1 + 8, hz0 - 8], [hx1 + 8, hz1 + 8], [hx0 - 8, hz1 + 8]], YD, YD + 3, { color: quay, top: false });
    k.prism([[hx0, hz0], [hx0, hz1], [hx1, hz1], [hx1, hz0]], YD, YD + 3, { color: quay, top: false });
    for (const [x0, x1, z0, z1] of [[hx0 - 8, hx0, hz0 - 8, hz1 + 8], [hx1, hx1 + 8, hz0 - 8, hz1 + 8], [hx0, hx1, hz0 - 8, hz0], [hx0, hx1, hz1, hz1 + 8]] as const) {
      k.plate(x0, x1, z0, z1, YD + 3, quay, { mat: MATTE });
    }
    k.solid('harbour', (hx0 + hx1) / 2, YD + 1.5, (hz0 + hz1) / 2, (hx1 - hx0) / 2 + 8, 1.5, (hz1 - hz0) / 2 + 8);
    if (k.at(1)) {
      const rnd = prng(16002);
      const hulls = [P.white, rgb(0x3d5a9e), P.cream, rgb(0x1d2b4f)];
      for (let j = 0; j < (k.lod === 0 ? 14 : 6); j++) {
        const side = j % 2;
        const x = side ? hx1 - 14 : hx0 + 14;
        const z = hz0 + 30 + Math.floor(j / 2) * 52 + rnd() * 6;
        const l = 22 + rnd() * 26;
        const c = hulls[(rnd() * 4) | 0];
        k.prism(rrect(l * 0.09, z - l / 2, z + l / 2, l * 0.08, 1, 2).map(([a, b]) => [a + x, b] as Pt), YD + 0.4, YD + 3.2, { color: c, topColor: P.teak, topMat: MATTE });
        k.prism(rrect(l * 0.06, z - l * 0.25, z + l * 0.15, 1, 0.5, 1).map(([a, b]) => [a + x, b] as Pt), YD + 3.2, YD + 5.6, { color: P.white, style: WIN.band, topColor: P.white });
      }
      // lighthouse on the harbour mouth
      k.cyl(hx1 + 4, YD + 3, hz1 + 4, hx1 + 4, YD + 30, hz1 + 4, 2.4, 1.6, 10, P.white);
      k.cyl(hx1 + 4, YD + 18, hz1 + 4, hx1 + 4, YD + 22, hz1 + 4, 2.1, 1.9, 10, P.red, { caps: false });
    }
    k.glow(hx1 + 4, YD + 31, hz1 + 4, [1, 0.9, 0.5], 1, 2.2);
    // ── the city: 30 towers in two districts either side of the runway (clear of the harbour) ──
    const rnd = prng(16003);
    const lots: { x: number; z: number }[] = [];
    for (let tries = 0; lots.length < 30 && tries < 4000; tries++) {
      const side = lots.length % 2 ? 1 : -1;
      const x = side * (70 + rnd() * 190);
      const z = -680 + rnd() * 1360;
      if (side > 0 && x > hx0 - 40 && x < hx1 + 40 && z > hz0 - 40 && z < hz1 + 40) continue;
      if (Math.abs(x) + 40 > k.deckHalf(z) - 10) continue;
      if (lots.some((o) => (o.x - x) ** 2 + (o.z - z) ** 2 < 75 * 75)) continue;
      lots.push({ x, z });
    }
    const record = DRIFT.towers.length === 0 && k.lod === 0;
    lots.forEach(({ x, z }, i) => {
      const part = `t${i + 1}`;
      k.part(part);
      const tall = i === 0 ? 300 : i < 4 ? 190 + rnd() * 80 : 60 + rnd() * rnd() * 170;
      const w = 12 + rnd() * 10;
      const d = 12 + rnd() * 12;
      const col = PASTEL[(rnd() * PASTEL.length) | 0];
      const style = STYLES[(rnd() * STYLES.length) | 0];
      const tiers = tall > 150 ? 3 : tall > 90 ? 2 : 1;
      let y0 = YD;
      let hw = w;
      let hd = d;
      const rf = rnd() < 0.4 ? Math.min(w, d) * 0.5 : 2;
      const rec: DriftTower | null = record ? { x, z, tall, color: col, tiers: [], part, glow: -1 } : null;
      for (let t = 0; t < tiers; t++) {
        const h = t === tiers - 1 ? YD + tall - y0 : tall * (t === 0 ? 0.55 : 0.28);
        rec?.tiers.push({ y0: y0 - YD, y1: y0 - YD + h, hw, hd });
        const plan = rrect(hw, z - hd, z + hd, rf, rf, k.lod === 0 ? 3 : 1).map(([a, b]) => [a + x, b] as Pt);
        k.prism(plan, y0, y0 + h, { color: col, style, frontStyle: style, topColor: rgb(0xd5dadd) });
        y0 += h;
        hw *= 0.78;
        hd *= 0.78;
      }
      if (k.at(1)) {
        // a crown + a mast on the tall ones, a gold band on the tallest
        k.prism(rrect(hw * 0.7, z - hd * 0.7, z + hd * 0.7, 1, 1, 1).map(([a, b]) => [a + x, b] as Pt), y0, y0 + 4, { color: P.white, style: WIN.band, topColor: P.white });
        if (tall > 150) mast(k, x, y0 + 4, z, y0 + 4 + tall * 0.12, 0.6, P.white);
        if (i === 0) k.box(x, YD + tall * 0.55, z, w + 0.3, 1.2, d + 0.3, rgb(0xe8c25a), { mat: METAL });
      }
      if (rec) {
        if (tall > 150) rec.glow = k.glows.length;
        DRIFT.towers.push(rec);
      }
      if (tall > 150) k.glow(x, y0 + 4 + tall * 0.12, z, [1, 0.15, 0.1], 2, 2.4, [0, 1, 0], i * 0.3);
      k.solid(part, x, YD + tall / 2, z, w, tall / 2, d);
    });
    // ── parks: lawns + trees between the towers ──
    if (k.at(1)) {
      const prk = prng(16004);
      const lawn = rgb(0x7fb35f);
      for (let j = 0; j < 10; j++) {
        const side = j % 2 ? 1 : -1;
        const x = side * (60 + prk() * 200);
        const z = -700 + prk() * 1400;
        if (side > 0 && x > hx0 - 30 && x < hx1 + 30 && z > hz0 - 30 && z < hz1 + 30) continue;
        if (Math.abs(x) + 30 > k.deckHalf(z) - 10) continue;
        k.part(SECS[secOf(z)]);
        k.plate(x - 25, x + 25, z - 25, z + 25, YD + 0.06, lawn, { mat: MATTE });
        for (let t = 0; t < (k.lod === 0 ? 7 : 3); t++) {
          const tx = x + (prk() - 0.5) * 42;
          const tz = z + (prk() - 0.5) * 42;
          const h = 7 + prk() * 5;
          k.cyl(tx, YD, tz, tx, YD + h * 0.45, tz, 0.35, 0.25, 4, rgb(0x7a5a3c), { caps: false, mat: MATTE });
          k.latheY(tx, YD + h * 0.35, tz, [[0.05, 0], [h * 0.32, h * 0.18], [h * 0.36, h * 0.38], [h * 0.26, h * 0.56], [0.05, h * 0.66]], k.lod === 0 ? 6 : 4, P.green, { mat: MATTE });
        }
      }
    }
    // the control tower beside the runway (the helm)
    k.part(SECS[secOf(40)]);
    k.cyl(-60, YD, 40, -60, YD + 52, 40, 4.5, 3.6, 12, P.white);
    k.prism(rrect(7, 33, 47, 3, 3, k.lod === 0 ? 3 : 1).map(([a, b]) => [a - 60, b] as Pt), YD + 52, YD + 58, { color: rgb(0x26343f), style: WIN.bridge, frontStyle: WIN.bridge, topColor: P.white, mat: GLASS });
    k.glow(-60, YD + 60, 40, [1, 0.15, 0.1], 2, 1.6);
    // nav lights on the rim, thrusters + props at the stern
    k.navLights({ mast: [-60, YD + 59, 40], mast2: [0, YD + 2, 790], sideZ: 600, sideY: YD + 2, sideX: B / 2 - 2, sternZ: -L / 2 + 1, sternY: YD + 2, size: 2.2 });
    for (const x of [-180, -60, 60, 180]) k.props.push({ x, y: 4, z: -790, r: 6, side: x > 0 ? 1 : -1 });
    k.rudders.push(v3(-120, 6, -795), v3(120, 6, -795));
    k.bowThruster = v3(0, 6, 760);
    k.helm.set(-60, YD + 55, 47);
    k.boards.push(v3(0, YD + 0.1, 650), v3(-60, YD + 0.1, 30), v3(200, YD + 0.1, 100));
    k.regions.push(
      { name: 'runway', c: [0, YD + 0.5, 0], h: [R.hw, 0.5, (R.z1 - R.z0) / 2] },
      { name: 'harbour', c: [(hx0 + hx1) / 2, YD + 1, (hz0 + hz1) / 2], h: [(hx1 - hx0) / 2, 1, (hz1 - hz0) / 2] },
    );
  },
};
