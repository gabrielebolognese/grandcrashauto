import { GB } from '../parking/geo';
import { ESC_RUN, ESC_SLOPE, holeHalf, sectionRange, type MallLayout } from './gen';
import { boxMM, col, cyl, disc, LB, ring, slope, solidMM, type ColBox } from './geo';

/**
 * T5-N05 · the static mall: ONE merged shell (floors, walls, shops, escalators, ramps, fountain, gables), the shop
 * interiors (shelves, phones skip L2), the lamp / sign quads, the fountain water, the colliders (mall-local boxes),
 * and the pane list (fronts, balustrades, doors, bridge sides, vault). Movers (columns, walkway sections, vault bays,
 * shutters, tree, carousel) are built by Mall.ts.
 */

export const C = {
  floorG: 0xe7ddcc,
  floorU: 0xeee6d8,
  ceil: 0xf7f2ea,
  roof: 0xb4afa6,
  wall: 0xfff1de,
  band: 0xff8f73,
  pilaster: 0xffc29e,
  base: 0xcfc5b6,
  shopWall: 0xe2d6c7,
  shopDark: 0xc8bba9,
  frame: 0x3b404b,
  rail: 0xc9ced6,
  stepA: 0x8b929c,
  stepB: 0x5f656e,
  escSide: 0xa9dbe6,
  rampDeck: 0x8a8c93,
  kerb: 0xffd166,
  parapet: 0xe8dfd2,
  pier: 0xd2c9bb,
  inlay: 0xb7a68f,
  inlay2: 0x9fc7c9,
  gable: 0xa9d3de,
  basin: 0xd8d2c8,
  bronze: 0xb08850,
  canopy: 0xff7a6b,
  counter: 0x6e5a4a,
  kiosk: [0xff7a6b, 0x5cc8d6, 0xffe39a, 0x9ee0c8, 0xb8a6e8],
} as const;

/** Glass pane (mall-local): centre, right / up / normal unit axes, size, kind, owner. */
export interface PaneSpec {
  cx: number;
  cy: number;
  cz: number;
  rx: number;
  ry: number;
  rz: number;
  ux: number;
  uy: number;
  uz: number;
  nx: number;
  ny: number;
  nz: number;
  w: number;
  h: number;
  /** 0 shop front, 1 balustrade, 2 door leaf, 3 vault, 4 bridge side */
  kind: number;
  /** D03 segment that carries it (walkway section / bay) or −1; door index for door leaves; group key */
  seg: number;
  door: number;
  group: string;
  color: number;
  /** door leaf: slide direction sign along `r` */
  slide: number;
  solid: boolean;
}

export interface ShellOut {
  shell: GB;
  shelves: GB;
  lamps: LB;
  water: GB;
  cols: ColBox[];
  panes: PaneSpec[];
}

const TINT = { front: 0x9fd8e0, rail: 0xc4eef4, door: 0xb5e3ea, vault: 0xd2f1f7, bridge: 0xbfeaf2 };

function pane(out: PaneSpec[], cx: number, cy: number, cz: number, rx: number, rz: number, nx: number, nz: number, w: number, h: number, kind: number, seg: number, group: string, color: number, solid: boolean, door = -1, slide = 0): void {
  out.push({ cx, cy, cz, rx, ry: 0, rz, ux: 0, uy: 1, uz: 0, nx, ny: 0, nz, w, h, kind, seg, door, group, color, slide, solid });
}

/**
 * Atlas cells (signs, canvas 8 × 16 cells): 0 = white (lamps), 1 = the GALLERIA wordmark (cols 4..7 × rows 0..3),
 * 2.. = shop i − 2 from row 4 on. Returns [u0, v0, u1, v1] (inset half a texel-ish).
 */
export function atlasCell(i: number): [number, number, number, number] {
  if (i === 1) return [0.5 + 0.002, 0.75 + 0.002, 1 - 0.002, 1 - 0.002];
  let col = 0, row = 0;
  if (i >= 2) {
    const k = i - 2;
    col = k % 8;
    row = 4 + Math.floor(k / 8);
  }
  return [col / 8 + 0.003, 1 - (row + 1) / 16 + 0.006, (col + 1) / 8 - 0.003, 1 - row / 16 - 0.006];
}

export function buildShell(m: MallLayout, phone: boolean): ShellOut {
  const g = new GB();
  const sh = new GB();
  const lb = new LB();
  const wa = new GB();
  const cols: ColBox[] = [];
  const panes: PaneSpec[] = [];
  const { FH, slab: S, hx, hz, aw, al, walk, floors: F } = m;
  const front = aw + walk;
  const lampUV = atlasCell(0);
  const lamp = (x0: number, z0: number, x1: number, z1: number, y: number): void => {
    // ceiling panel facing down
    lb.quad([x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1], lampUV[0], lampUV[1], lampUV[2], lampUV[3], 1, 1, 0.97, 0.9);
  };

  // ── ground slab + concourse inlays
  boxMM(g, -hx, -0.4, -hz, hx, 0, hz, C.base, C.floorG);
  col(cols, 0, -0.25, 0, hx + 0.3, 0.25, hz + 0.3, 'slab');
  for (const s of [-1, 1]) boxMM(g, s > 0 ? aw - 0.7 : -aw - 0.1, 0, -hz + 1, s > 0 ? aw + 0.1 : -aw + 0.7, 0.012, hz - 1, C.inlay);
  for (let k = -5; k <= 5; k++) {
    const z = k * 15 + 7.5;
    if (Math.abs(z) > al - 2) continue;
    boxMM(g, -aw + 1.5, 0, z - 0.4, aw - 1.5, 0.012, z + 0.4, C.inlay2);
  }

  // ── upper decks (f = 1..F−1) and the roof (f = F)
  for (let f = 1; f <= F; f++) {
    const y1 = f * FH, y0 = y1 - S;
    const top = f === F ? C.roof : C.floorU;
    const deck = (x0: number, z0: number, x1: number, z1: number): void => {
      if (x1 - x0 < 0.01 || z1 - z0 < 0.01) return;
      boxMM(g, x0, y0, z0, x1, y1, z1, C.ceil, top);
      col(cols, (x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, S / 2, (z1 - z0) / 2, 'slab');
    };
    if (f < F) {
      for (const s of [-1, 1]) deck(s > 0 ? front : -hx, -hz, s > 0 ? hx : -front, hz);
      for (const h of [-1, 1]) deck(-front, h > 0 ? al : -hz, front, h > 0 ? hz : -al);
      const hh = holeHalf(m, f);
      if (hh < al) for (const h of [-1, 1]) deck(-aw, h > 0 ? hh : -al, aw, h > 0 ? al : -hh);
      for (const b of m.bridges) {
        if (b.f !== f) continue;
        const z0 = b.z - m.bridgeW / 2, z1 = b.z + m.bridgeW / 2;
        boxMM(g, -aw - 0.2, y0 + 0.1, z0, aw + 0.2, y1 - 0.05, z1, C.frame, C.inlay2);
        col(cols, 0, y1 - S / 2, b.z, aw + 0.2, S / 2, m.bridgeW / 2, 'slab');
        for (const zz of [z0, z1]) {
          const nz = zz === z0 ? -1 : 1;
          const n = 8;
          for (let i = 0; i < n; i++) {
            const w = (2 * aw) / n;
            pane(panes, -aw + w * (i + 0.5), y1 + 0.5, zz + nz * 0.1, 1, 0, 0, nz, w - 0.1, 0.95, 4, -1, `bridge${f}`, TINT.bridge, true);
          }
          boxMM(g, -aw, y1 + 0.97, zz - 0.06 + nz * 0.1, aw, y1 + 1.05, zz + 0.06 + nz * 0.1, C.rail);
        }
      }
      // platform / end-gallery edge rails over the hole (the escalator landings stay open)
      for (const h of [-1, 1]) {
        const z = h * hh;
        const openA = m.esc.find((e) => e.f === f - 1 && e.dir === h);
        const n = 10;
        for (let i = 0; i < n; i++) {
          const w = (2 * aw) / n;
          const x = -aw + w * (i + 0.5);
          if (openA && x > openA.x0 - 0.6 && x < openA.x1 + 0.6) continue;
          const zz = z - h * 0.15;
          pane(panes, x, y1 + 0.5, zz, 1, 0, 0, -h, w - 0.1, 0.95, 1, -1, `edge${f}`, TINT.rail, true);
          boxMM(g, x - w / 2, y1 + 0.97, zz - 0.06, x + w / 2, y1 + 1.05, zz + 0.06, C.rail);
        }
      }
    } else {
      // roof: around the vault + parapet + plant boxes
      for (const s of [-1, 1]) deck(s > 0 ? aw : -hx, -hz, s > 0 ? hx : -aw, hz);
      for (const h of [-1, 1]) deck(-aw, h > 0 ? al : -hz, aw, h > 0 ? hz : -al);
      const py = y1 + 1.1;
      for (const s of [-1, 1]) {
        solidMM(g, cols, s > 0 ? hx - 0.5 : -hx, y1, -hz, s > 0 ? hx : -hx + 0.5, py, hz, C.band, 'wall');
        solidMM(g, cols, -hx, y1, s > 0 ? hz - 0.5 : -hz, hx, py, s > 0 ? hz : -hz + 0.5, C.band, 'wall');
      }
      for (let k = 0; k < 6; k++) {
        const s = k % 2 ? 1 : -1;
        const z = -hz * 0.6 + (k >> 1) * hz * 0.6;
        solidMM(g, cols, s * (aw + 8), y1, z - 3, s * (aw + 8) + s * 6, y1 + 2.2, z + 3, 0xd6d2cb, 'misc', 0xa7a39b);
      }
      // vault gables (the barrel ends): glassy blue solid fans
      for (const h of [-1, 1]) {
        const z = h * al;
        const n = 16;
        for (let i = 0; i < n; i++) {
          const a = (i / n) * Math.PI, b = ((i + 1) / n) * Math.PI;
          const xa = Math.cos(a) * aw, ya = y1 + Math.sin(a) * m.vaultH, xb = Math.cos(b) * aw, yb = y1 + Math.sin(b) * m.vaultH;
          if (h > 0) g.tri(0, y1, z, xa, ya, z, xb, yb, z, C.gable);
          else g.tri(0, y1, z, xb, yb, z, xa, ya, z, C.gable);
          // the other face
          if (h > 0) g.tri(0, y1, z, xb, yb, z, xa, ya, z, C.gable);
          else g.tri(0, y1, z, xa, ya, z, xb, yb, z, C.gable);
        }
        boxMM(g, -aw - 0.3, y1, z - 0.3, aw + 0.3, y1 + 0.5, z + 0.3, C.frame);
      }
    }
  }

  // ── outer walls per floor with openings
  const opening = (f: number, wall: 'x+' | 'x-' | 'z+' | 'z-'): [number, number, number][] => {
    const out: [number, number, number][] = [];
    for (const d of m.doors) {
      if (d.f !== f) continue;
      const w = d.nx > 0 ? 'x+' : d.nx < 0 ? 'x-' : d.nz > 0 ? 'z+' : 'z-';
      if (w !== wall) continue;
      const c = d.nx !== 0 ? d.cz : d.cx;
      out.push([c - d.w / 2, c + d.w / 2, d.h]);
    }
    out.sort((a, b) => a[0] - b[0]);
    // merge adjacent bays
    const merged: [number, number, number][] = [];
    for (const o of out) {
      const last = merged[merged.length - 1];
      if (last && o[0] <= last[1] + 0.01) {
        last[1] = Math.max(last[1], o[1]);
        last[2] = Math.max(last[2], o[2]);
      } else merged.push([o[0], o[1], o[2]]);
    }
    return merged;
  };
  const T = 0.6;
  for (let f = 0; f < F; f++) {
    const y0 = f * FH, y1 = (f + 1) * FH;
    for (const wall of ['x+', 'x-', 'z+', 'z-'] as const) {
      const alongX = wall[0] === 'z';
      const half = alongX ? hx : hz;
      const sgn = wall[1] === '+' ? 1 : -1;
      const ops = opening(f, wall);
      let cur = -half;
      const piece = (a: number, b: number, ya: number, yb: number): void => {
        if (b - a < 0.01 || yb - ya < 0.01) return;
        if (alongX) solidMM(g, cols, a, ya, sgn > 0 ? hz - T : -hz, b, yb, sgn > 0 ? hz : -hz + T, C.wall, 'wall');
        else solidMM(g, cols, sgn > 0 ? hx - T : -hx, ya, a, sgn > 0 ? hx : -hx + T, yb, b, C.wall, 'wall');
      };
      for (const [a, b, h] of ops) {
        piece(cur, a, y0, y1);
        piece(a, b, y0 + h, y1);
        // shutter housing over the opening (inside)
        if (alongX) boxMM(g, a, y0 + h, sgn > 0 ? hz - T - 0.6 : -hz + T, b, y0 + h + 0.6, sgn > 0 ? hz - T : -hz + T + 0.6, C.frame);
        else boxMM(g, sgn > 0 ? hx - T - 0.6 : -hx + T, y0 + h, a, sgn > 0 ? hx - T : -hx + T + 0.6, y0 + h + 0.6, b, C.frame);
        cur = b;
      }
      piece(cur, half, y0, y1);
      // exterior band at the floor line above + pilasters (art deco)
      const out = sgn * (alongX ? hz : hx);
      if (alongX) boxMM(g, -hx - 0.15, y1 - 0.9, out > 0 ? out - 0.05 : out - 0.2, hx + 0.15, y1, out > 0 ? out + 0.2 : out + 0.05, C.band);
      else boxMM(g, out > 0 ? out - 0.05 : out - 0.2, y1 - 0.9, -hz - 0.15, out > 0 ? out + 0.2 : out + 0.05, y1, hz + 0.15, C.band);
      const step = 12;
      for (let t = -half + step / 2; t < half; t += step) {
        let blocked = false;
        for (const [a, b] of ops) if (t > a - 1.2 && t < b + 1.2) blocked = true;
        if (blocked) continue;
        if (alongX) boxMM(g, t - 0.6, y0, out > 0 ? out : out - 0.25, t + 0.6, y1 - 0.9, out > 0 ? out + 0.25 : out, C.pilaster);
        else boxMM(g, out > 0 ? out : out - 0.25, y0, t - 0.6, out > 0 ? out + 0.25 : out, y1 - 0.9, t + 0.6, C.pilaster);
      }
    }
  }
  // main entrance portals (coral fins + canopy + wordmark) at both ends
  const word = atlasCell(1);
  for (const h of [-1, 1]) {
    const z = h * hz;
    const zo = z + h * 0.25;
    for (const s of [-1, 1]) boxMM(g, s * (aw + 0.2) - 1, 0, Math.min(z, zo + h * 1.2), s * (aw + 0.2) + 1, F * FH + 7, Math.max(z, zo + h * 1.2), C.band);
    boxMM(g, -aw - 1.2, F * FH, Math.min(z, zo + h * 1.0), aw + 1.2, F * FH + 7, Math.max(z, zo + h * 1.0), C.wall);
    boxMM(g, -aw - 3, 5.0, Math.min(z, z + h * 5), aw + 3, 5.4, Math.max(z, z + h * 5), C.canopy);
    const y0 = F * FH + 1.2, y1 = F * FH + 5.8, zf = zo + h * 1.05;
    if (h > 0) lb.quad([-aw + 1, y0, zf], [aw - 1, y0, zf], [aw - 1, y1, zf], [-aw + 1, y1, zf], word[0], word[1], word[2], word[3], 0);
    else lb.quad([aw - 1, y0, zf], [-aw + 1, y0, zf], [-aw + 1, y1, zf], [aw - 1, y1, zf], word[0], word[1], word[2], word[3], 0);
  }

  // ── doors (glass leaves) on the ground floor
  m.doors.forEach((d, di) => {
    if (!d.glass) return;
    const rx = d.nx !== 0 ? 0 : 1, rz = d.nx !== 0 ? 1 : 0;
    const lw = d.w / 2;
    for (const s of [-1, 1]) {
      const cx = d.cx + rx * s * (lw / 2) - d.nx * 0.35, cz = d.cz + rz * s * (lw / 2) - d.nz * 0.35;
      pane(panes, cx, 2.1, cz, rx, rz, d.nx, d.nz, lw - 0.08, 4.1, 2, -1, 'doors', TINT.door, false, di, s);
    }
    // door frame / threshold
    if (rx) boxMM(g, d.cx - d.w / 2, 4.15, d.cz - 0.5, d.cx + d.w / 2, 4.6, d.cz + 0.5, C.frame);
    else boxMM(g, d.cx - 0.5, 4.15, d.cz - d.w / 2, d.cx + 0.5, 4.6, d.cz + d.w / 2, C.frame);
  });

  // ── shops: partitions, fronts (panes + mullions + sign band), interiors, lamps
  m.shops.forEach((s, si) => {
    const y0 = s.f * FH, yTop = (s.f + 1) * FH - S;
    const along = s.nx !== 0 ? 'z' : 'x';
    const rX = along === 'x' ? 1 : 0, rZ = along === 'z' ? 1 : 0;
    const inX = -s.nx, inZ = -s.nz; // into the shop
    const half = s.w / 2;
    // partitions at both ends
    for (const e of [-1, 1]) {
      const px = s.cx + rX * e * half, pz = s.cz + rZ * e * half;
      const qx = px + inX * s.depth, qz = pz + inZ * s.depth;
      solidMM(g, cols, Math.min(px, qx) - (rX ? 0.15 : 0), y0, Math.min(pz, qz) - (rZ ? 0.15 : 0), Math.max(px, qx) + (rX ? 0.15 : 0), yTop, Math.max(pz, qz) + (rZ ? 0.15 : 0), C.shopWall, 'wall');
    }
    // shop floor tint
    {
      const x0 = Math.min(s.cx - rX * half, s.cx + inX * s.depth + rX * half), x1 = Math.max(s.cx + rX * half, s.cx + inX * s.depth - rX * half);
      const z0 = Math.min(s.cz - rZ * half, s.cz + inZ * s.depth + rZ * half), z1 = Math.max(s.cz + rZ * half, s.cz + inZ * s.depth - rZ * half);
      boxMM(g, x0 + 0.2, y0, z0 + 0.2, x1 - 0.2, y0 + 0.01, z1 - 0.2, mixHex(s.color, 0xf4ede2, 0.72));
    }
    // sign band + kick + mullions
    const fx = s.cx + inX * 0.25, fz = s.cz + inZ * 0.25;
    const gh = 4.4;
    if (rX) boxMM(g, s.cx - half, y0 + gh, fz - 0.25, s.cx + half, yTop, fz + 0.25, C.frame);
    else boxMM(g, fx - 0.25, y0 + gh, s.cz - half, fx + 0.25, yTop, s.cz + half, C.frame);
    const np = Math.max(3, Math.min(6, Math.round(s.w / 3.4)));
    const pw = s.w / np;
    for (let i = 0; i <= np; i++) {
      const t = -half + i * pw;
      const mx = s.cx + rX * t, mz = s.cz + rZ * t;
      boxMM(g, mx - (rX ? 0.07 : 0.1), y0, mz - (rZ ? 0.07 : 0.1), mx + (rX ? 0.07 : 0.1), y0 + gh, mz + (rZ ? 0.07 : 0.1), C.frame);
    }
    if (rX) boxMM(g, s.cx - half, y0, fz - 0.08, s.cx + half, y0 + 0.3, fz + 0.08, C.frame);
    else boxMM(g, fx - 0.08, y0, s.cz - half, fx + 0.08, y0 + 0.3, s.cz + half, C.frame);
    for (let i = 0; i < np; i++) {
      const t = -half + (i + 0.5) * pw;
      pane(panes, s.cx + rX * t, y0 + 0.3 + (gh - 0.3) / 2, s.cz + rZ * t, rX, rZ, s.nx, s.nz, pw - 0.16, gh - 0.3, 0, -1, `front${s.f}`, TINT.front, true);
    }
    // sign (atlas cell 2 + si), on the band facing out
    const cell = atlasCell(2 + si);
    const sy0 = y0 + gh + 0.12, sy1 = Math.min(yTop - 0.1, sy0 + 0.95);
    const sw = Math.min(s.w - 1.2, (sy1 - sy0) * 4);
    const ox = s.cx + s.nx * 0.27, oz = s.cz + s.nz * 0.27;
    // right vector as seen from outside (looking at the front against n): r = up × n
    const rvx = s.nz, rvz = -s.nx;
    lb.quad([ox - rvx * sw / 2, sy0, oz - rvz * sw / 2], [ox + rvx * sw / 2, sy0, oz + rvz * sw / 2], [ox + rvx * sw / 2, sy1, oz + rvz * sw / 2], [ox - rvx * sw / 2, sy1, oz - rvz * sw / 2], cell[0], cell[1], cell[2], cell[3], 0);
    // ceiling lamps in the shop
    const lx = s.cx + inX * s.depth * 0.5, lz = s.cz + inZ * s.depth * 0.5;
    const ex = rX ? s.w * 0.3 : 0.6, ez = rZ ? s.w * 0.3 : 0.6;
    lamp(lx - ex, lz - ez, lx + ex, lz + ez, yTop - 0.02);
    // interiors (shelves): racks along the walls + an island + a counter
    if (phone && s.f >= 2) return;
    const shelf = mixHex(s.color, 0xffffff, 0.35), shelfDark = mixHex(s.color, 0x2a2c33, 0.45);
    const nr = Math.max(2, Math.floor(s.w / 3));
    for (let i = 0; i < nr; i++) {
      const t = -half + 1.2 + ((s.w - 2.4) * (i + 0.5)) / nr;
      const d = s.depth - 1.2;
      const bx = s.cx + rX * t + inX * d, bz = s.cz + rZ * t + inZ * d;
      boxMM(sh, bx - (rX ? 1.1 : 0.45), y0, bz - (rZ ? 1.1 : 0.45), bx + (rX ? 1.1 : 0.45), y0 + 2.3, bz + (rZ ? 1.1 : 0.45), shelf, shelfDark);
    }
    for (const dd of [0.38, 0.62]) {
      const bx = s.cx + inX * s.depth * dd, bz = s.cz + inZ * s.depth * dd;
      boxMM(sh, bx - (rX ? s.w * 0.25 : 0.6), y0, bz - (rZ ? s.w * 0.25 : 0.6), bx + (rX ? s.w * 0.25 : 0.6), y0 + 1.1, bz + (rZ ? s.w * 0.25 : 0.6), shelfDark, shelf);
    }
  });

  // ── walkway / concourse lamps (under each deck along the atrium)
  for (let f = 0; f < F; f++) {
    const y = (f + 1) * FH - S - 0.02;
    for (const s of [-1, 1]) {
      const x0 = s > 0 ? aw + 1.5 : -front + 1.5, x1 = s > 0 ? front - 1.5 : -aw - 1.5;
      for (let z = -al + 4; z < al - 2; z += 8) lamp(x0 + 2, z - 0.5, x1 - 2, z + 0.5, y);
    }
    if (f === 0) for (const h of [-1, 1]) for (let x = -aw + 3; x < aw - 2; x += 6) lamp(x - 1, h * (al + 12) - 1, x + 1, h * (al + 12) + 1, y);
  }

  // ── escalators (pairs): steps, glass sides, handrails, truss wedge, colliders
  for (const e of m.esc) {
    const y0 = e.f * FH, y1 = y0 + FH;
    const za = e.z0, zb = e.z0 + e.dir * ESC_RUN;
    const xm = (e.x0 + e.x1) / 2;
    const n = 14;
    for (let i = 0; i < n; i++) {
      const t0 = i / n, t1 = (i + 1) / n;
      const zA = za + (zb - za) * t0, zB = za + (zb - za) * t1;
      const yA = y0 + FH * t0, yB = y0 + FH * t1;
      for (const [xa, xb] of [[e.x0 + 0.25, xm - 0.15], [xm + 0.15, e.x1 - 0.25]] as const) slope(g, xa, xb, zA, yA + 0.02, zB, yB + 0.02, 0.02, i % 2 ? C.stepA : C.stepB, C.stepB);
    }
    // truss wedge (solid under the flight)
    const zl = Math.min(za, zb), zh = Math.max(za, zb);
    const yl = (z: number): number => y0 + FH * Math.abs(z - za) / ESC_RUN;
    const zTop = e.dir > 0 ? zh : zl, zFoot = e.dir > 0 ? zl : zh;
    for (const x of [e.x0, e.x1]) {
      // both windings: the wedge side is seen from either side of the pair
      g.tri(x, y0, zFoot, x, yl(zTop), zTop, x, y0, zTop, 0xb9bec7);
      g.tri(x, y0, zFoot, x, y0, zTop, x, yl(zTop), zTop, 0xb9bec7);
    }
    const zEnd = e.dir > 0 ? zh : zl;
    boxMM(g, e.x0, y0, zEnd - 0.1, e.x1, y1 - 0.02, zEnd + 0.1, 0xb9bec7);
    // glass side panels + rails + the middle balustrade
    for (const x of [e.x0 + 0.12, xm, e.x1 - 0.12]) {
      slope(g, x - 0.06, x + 0.06, za, y0 + 1.0, zb, y1 + 1.0, 0.95, C.escSide, C.escSide);
      slope(g, x - 0.08, x + 0.08, za, y0 + 1.08, zb, y1 + 1.08, 0.1, 0x22252b, 0x22252b);
    }
    // collider: one sloped slab under the whole pair (top face on the step line)
    const len = Math.sqrt(ESC_RUN * ESC_RUN + FH * FH);
    const cz = (za + zb) / 2 + e.dir * 0.2 * Math.sin(Math.atan(ESC_SLOPE)), cy = y0 + FH / 2 - 0.2 * Math.cos(Math.atan(ESC_SLOPE));
    cols.push({ x: xm, y: cy, z: cz, hx: (e.x1 - e.x0) / 2, hy: 0.2, hz: len / 2, pitch: Math.atan2(-FH, e.dir * ESC_RUN), seg: -1, pane: -1, kind: 'esc' });
  }

  // ── service ramps (outside the long walls)
  for (const r of m.ramps) {
    const p = r.pts;
    const outerX = r.side > 0 ? r.x1 : r.x0;
    for (let i = 0; i + 3 < p.length; i += 2) {
      const za = p[i], ya = p[i + 1], zb = p[i + 2], yb = p[i + 3];
      slope(g, r.x0, r.x1, za, ya + 0.01, zb, yb + 0.01, 0.45, C.rampDeck, 0xc2b9ab);
      // kerb stripe + outer parapet (+ inner parapet beyond the building ends)
      slope(g, r.side > 0 ? r.x1 - 0.35 : r.x0, r.side > 0 ? r.x1 : r.x0 + 0.35, za, ya + 1.05, zb, yb + 1.05, 1.04, C.parapet, C.parapet);
      slope(g, r.side > 0 ? r.x1 - 0.9 : r.x0 + 0.6, r.side > 0 ? r.x1 - 0.6 : r.x0 + 0.9, za, ya + 0.03, zb, yb + 0.03, 0.02, C.kerb, C.kerb);
      const len = Math.sqrt((zb - za) ** 2 + (yb - ya) ** 2);
      const pitch = Math.atan2(-(yb - ya), zb - za);
      const cz = (za + zb) / 2, cy = (ya + yb) / 2;
      cols.push({ x: (r.x0 + r.x1) / 2, y: cy - 0.22, z: cz, hx: (r.x1 - r.x0) / 2, hy: 0.22, hz: len / 2, pitch, seg: -1, pane: -1, kind: 'ramp' });
      cols.push({ x: outerX - r.side * 0.25, y: cy + 0.55, z: cz, hx: 0.17, hy: 0.55, hz: len / 2, pitch, seg: -1, pane: -1, kind: 'wall' });
      const zl = Math.min(za, zb), zh = Math.max(za, zb);
      if (zh > hz || zl < -hz) {
        const innerX = r.side > 0 ? r.x0 : r.x1;
        const a = Math.max(zl, hz), b = zh;
        if (b > a + 0.5) {
          const yA = ya + ((yb - ya) * (a - za)) / (zb - za || 1), yB = ya + ((yb - ya) * (b - za)) / (zb - za || 1);
          slope(g, innerX - 0.15, innerX + 0.15, za < zb ? a : b, (za < zb ? yA : yB) + 1.05, za < zb ? b : a, (za < zb ? yB : yA) + 1.05, 1.04, C.parapet, C.parapet);
        }
      }
      // piers
      for (let z = Math.ceil(zl / 10) * 10; z <= zh; z += 10) {
        if (Math.abs(z) < 7) continue;
        const y = ya + ((yb - ya) * (z - za)) / (zb - za || 1);
        if (y < 2) continue;
        const px = (r.x0 + r.x1) / 2;
        solidMM(g, cols, px - 0.5, 0, z - 0.5, px + 0.5, y - 0.4, z + 0.5, C.pier, 'col');
      }
    }
  }

  // ── fountain: basin rim, three tiers, water + jets
  {
    const fz = m.fountain.z, r = m.fountain.r;
    ring(g, 0, 0, fz, r - 0.35, r, 0.55, 28, C.basin, 0xf2ede4);
    disc(g, 0, 0.02, fz, r - 0.35, 28, 0x4e9fb5);
    cyl(g, 0, 0, fz, 0.55, 0.45, 4.2, 10, C.basin);
    const tiers = [[1.5, 0.45 * r], [2.8, 0.29 * r], [3.9, 0.15 * r]];
    for (const [ty, tr] of tiers) {
      cyl(g, 0, ty - 0.35, fz, tr * 0.55, tr, ty, 14, C.basin, true, 0x6cc3d6);
      disc(wa, 0, ty - 0.02, fz, tr * 0.92, 14, 0x9fe6f2);
    }
    cyl(g, 0, 4.2, fz, 0.3, 0.05, 5.1, 8, C.bronze);
    disc(wa, 0, 0.42, fz, r - 0.4, 28, 0x9fe6f2);
    // jets: thin cones around the tiers and the top
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const jx = Math.cos(a) * (r - 1.1), jz = fz + Math.sin(a) * (r - 1.1);
      cyl(wa, jx * 0.8, 0.4, jz * 0.8 + fz * 0.2, 0.12, 0.02, 2.6, 6, 0xd8f6fb, false);
    }
    cyl(wa, 0, 5.1, fz, 0.18, 0.03, 7.2, 6, 0xd8f6fb, false);
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2;
      const c = Math.cos(a), s = Math.sin(a);
      col(cols, c * (r - 0.18), 0.28, fz + s * (r - 0.18), 0.2, 0.28, (r * Math.PI) / 14 + 0.05, 'misc');
      cols[cols.length - 1].yaw = -a;
    }
    cols.push({ x: 0, y: 2.1, z: fz, hx: 0.55, hy: 2.1, hz: 0.55, pitch: 0, cyl: true, seg: -1, pane: -1, kind: 'misc' });
    cols.push({ x: 0, y: 1.32, z: fz, hx: 0.45 * r, hy: 0.18, hz: 0.45 * r, pitch: 0, cyl: true, seg: -1, pane: -1, kind: 'misc' });
  }

  // ── food court kiosks (ground floor, +z end) and anchor-store platforms (−z end)
  if (m.foodCourt) {
    const z1 = hz - T;
    for (const s of [-1, 1]) {
      for (let i = 0; i < 3; i++) {
        const x0 = s > 0 ? front + 2 + i * 7 : -front - 2 - (i + 1) * 7 + 1;
        const k = C.kiosk[(i + (s > 0 ? 0 : 2)) % C.kiosk.length];
        solidMM(g, cols, x0, 0, z1 - 4, x0 + 6, 1.1, z1, C.counter, 'misc', 0xf2ede4);
        boxMM(g, x0, 3.3, z1 - 4.6, x0 + 6, 3.9, z1, k);
        boxMM(g, x0 + 0.2, 1.1, z1 - 0.6, x0 + 5.8, 3.3, z1, 0xfaf3e6);
        lamp(x0 + 1, z1 - 3.6, x0 + 5, z1 - 3.0, 3.28);
      }
    }
  }
  if (m.anchor) {
    for (const s of [-1, 1])
      for (let i = 0; i < 2; i++) {
        const cx = s * (front + 6 + i * 10), cz = -(al + 15);
        cyl(g, cx, 0, cz, 3.2, 3.2, 0.35, 16, 0xfaf3e6, true, 0xffc29e);
        col(cols, cx, 0.17, cz, 3.2, 0.17, 3.2, 'misc');
        cols[cols.length - 1].cyl = true;
      }
  }
  return { shell: g, shelves: sh, lamps: lb, water: wa, cols, panes };
}

/** Balustrade panes along the walkway edge of section (f, side, k) — f ≥ 1. */
export function walkRailPanes(m: MallLayout, f: number, side: number, k: number, seg: number, out: PaneSpec[]): void {
  const [z0, z1] = sectionRange(m, k);
  const hh = holeHalf(m, f);
  const x = side * (m.aw + 0.15);
  const y = f * m.FH + 0.5;
  const nPer = 6;
  for (let i = 0; i < nPer; i++) {
    const a = z0 + ((z1 - z0) * i) / nPer, b = z0 + ((z1 - z0) * (i + 1)) / nPer;
    const c = (a + b) / 2;
    if (Math.abs(c) > hh - 0.3) continue;
    let gap = false;
    for (const br of m.bridges) if (br.f === f && Math.abs(c - br.z) < m.bridgeW / 2 + 0.5) gap = true;
    for (const zc of m.cols) if (Math.abs(c - zc) < 0.4) gap = true;
    if (gap) continue;
    out.push({ cx: x, cy: y, cz: c, rx: 0, ry: 0, rz: 1, ux: 0, uy: 1, uz: 0, nx: -side, ny: 0, nz: 0, w: b - a - 0.12, h: 0.95, kind: 1, seg, door: -1, group: `rail${f}${side > 0 ? 'e' : 'w'}`, color: TINT.rail, slide: 0, solid: true });
  }
}

/** Vault panes of bay b (seg = the bay's D03 segment). */
export function vaultPanes(m: MallLayout, b: number, seg: number, out: PaneSpec[]): void {
  const NA = 15, NZ = 5;
  const bl = (2 * m.al) / m.bays;
  const z0 = -m.al + b * bl;
  const y0 = m.floors * m.FH;
  for (let i = 0; i < NA; i++) {
    const a = (i / NA) * Math.PI, c = ((i + 1) / NA) * Math.PI;
    const xa = Math.cos(a) * m.aw, ya = y0 + Math.sin(a) * m.vaultH;
    const xc = Math.cos(c) * m.aw, yc = y0 + Math.sin(c) * m.vaultH;
    const dx = xc - xa, dy = yc - ya;
    const w = Math.sqrt(dx * dx + dy * dy);
    const rx = dx / w, ry = dy / w;
    // outward normal: perpendicular to the chord, pointing away from the barrel axis
    let nx = ry, ny = -rx;
    const mx = (xa + xc) / 2, my = (ya + yc) / 2;
    if (nx * mx + ny * (my - y0) < 0) {
      nx = -nx;
      ny = -ny;
    }
    for (let j = 0; j < NZ; j++) {
      const zc = z0 + (bl * (j + 0.5)) / NZ;
      out.push({ cx: mx, cy: my, cz: zc, rx, ry, rz: 0, ux: 0, uy: 0, uz: 1, nx, ny, nz: 0, w: w - 0.06, h: bl / NZ - 0.08, kind: 3, seg, door: -1, group: `vault${b}`, color: TINT.vault, slide: 0, solid: false });
    }
  }
}

export function mixHex(a: number, b: number, t: number): number {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
  return (Math.round(ar + (br - ar) * t) << 16) | (Math.round(ag + (bg - ag) * t) << 8) | Math.round(ab + (bb - ab) * t);
}

/** The movers' geometries (mall-local unit frames). */
export function columnGeo(m: MallLayout): GB {
  const g = new GB();
  const h = m.FH - m.slab;
  cyl(g, 0, -h / 2, 0, 0.6, 0.6, h / 2 - 0.5, 12, 0xf4efe6, false);
  cyl(g, 0, h / 2 - 0.5, 0, 0.6, 0.95, h / 2, 12, C.pilaster, true);
  cyl(g, 0, -h / 2, 0, 0.75, 0.75, -h / 2 + 0.3, 12, C.bronze, true);
  return g;
}

/** Walkway section, 1 m long along z (scaled), atrium edge at x = −side·walk/2. */
export function walkGeo(m: MallLayout, side: number): GB {
  const g = new GB();
  const w = m.walk / 2, S = m.slab / 2;
  g.box(0, 0, 0, w, S, 0.5, C.ceil, 0, C.floorU);
  const ex = -side * w;
  g.box(ex + side * 0.15, S + 1.01, 0, 0.08, 0.04, 0.5, C.rail);
  g.box(ex + side * 0.15, S + 0.03, 0, 0.1, 0.03, 0.5, C.frame);
  g.box(ex + side * 0.02, -S + 0.3, 0, 0.04, 0.3, 0.5, C.band);
  return g;
}

/** One vault bay frame (ribs at both ends + purlins), mall-local frame centred on the bay (y = roof). */
export function bayGeo(m: MallLayout): GB {
  const g = new GB();
  const bl = (2 * m.al) / m.bays;
  const NA = 15;
  const pt = (a: number): [number, number] => [Math.cos(a) * m.aw, Math.sin(a) * m.vaultH];
  for (const zr of [-bl / 2 + 0.12, 0, bl / 2 - 0.12]) {
    const th = zr === 0 ? 0.08 : 0.14;
    for (let i = 0; i < NA; i++) {
      const [xa, ya] = pt((i / NA) * Math.PI), [xb, yb] = pt(((i + 1) / NA) * Math.PI);
      const cx = (xa + xb) / 2, cy = (ya + yb) / 2;
      const len = Math.sqrt((xb - xa) ** 2 + (yb - ya) ** 2);
      const ang = Math.atan2(yb - ya, xb - xa);
      // rotated box in the x-y plane: build manually
      const c = Math.cos(ang), s = Math.sin(ang);
      const P = (u: number, v: number, w: number): number[] => [cx + u * c - v * s, cy + u * s + v * c, zr + w];
      const hl = len / 2 + 0.02, hv = 0.16;
      const p = [P(-hl, -hv, -th), P(hl, -hv, -th), P(hl, hv, -th), P(-hl, hv, -th), P(-hl, -hv, th), P(hl, -hv, th), P(hl, hv, th), P(-hl, hv, th)];
      const col = 0xeef2f6;
      g.quad(p[4], p[5], p[6], p[7], col);
      g.quad(p[1], p[0], p[3], p[2], col);
      g.quad(p[7], p[6], p[2], p[3], col);
      g.quad(p[0], p[1], p[5], p[4], col);
    }
  }
  // purlins along z at every 3rd node
  for (let i = 0; i <= NA; i += 3) {
    const [x, y] = pt((i / NA) * Math.PI);
    g.box(x, y + 0.05, 0, 0.09, 0.09, bl / 2, 0xeef2f6);
  }
  return g;
}

/** Shutter panel: 1 × 1 (x −0.5..0.5, y −1..0 hanging from its top), slats. */
export function shutterGeo(): GB {
  const g = new GB();
  const n = 10;
  for (let i = 0; i < n; i++) {
    const y0 = -(i + 1) / n, y1 = -i / n;
    g.box(0, (y0 + y1) / 2, 0, 0.5, (y1 - y0) / 2 - 0.004, 0.05, i % 2 ? 0x9aa1ab : 0x878e98);
  }
  g.box(0, -0.98, 0, 0.5, 0.02, 0.07, 0xffd166);
  return g;
}

/** The festive tree (base at the origin): trunk, six tiers, the star at ~28 m. */
export function treeGeo(): GB {
  const g = new GB();
  cyl(g, 0, 0, 0, 0.9, 0.35, 26.5, 10, 0x6b4a33, true);
  cyl(g, 0, 0, 0, 2.2, 2.0, 1.0, 14, 0xb3262e, true, 0xffd166);
  const tiers: [number, number, number][] = [[1.6, 6.0, 6.5], [5.6, 5.2, 6.0], [9.4, 4.4, 5.6], [13.0, 3.5, 5.2], [16.4, 2.6, 4.8], [19.6, 1.6, 6.0]];
  const greens = [0x2f7d4a, 0x35874f, 0x2b7445, 0x3a9156, 0x2f7d4a, 0x35874f];
  tiers.forEach(([y, r, h], i) => {
    cyl(g, 0, y, 0, r, 0, y + h, 16, greens[i], true);
    // a garland ring (gold)
    ring(g, 0, y + h * 0.35, 0, r * 0.62, r * 0.66, y + h * 0.35 + 0.12, 16, 0xffd166);
  });
  // star: two crossed flat stars (12 tris each)
  const sy = 26.8;
  for (const rot of [0, Math.PI / 2]) {
    const c = Math.cos(rot), s = Math.sin(rot);
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2, b = ((i + 1) / 10) * Math.PI * 2;
      const ra = i % 2 ? 0.55 : 1.3, rb = i % 2 ? 1.3 : 0.55;
      const ax = Math.sin(a) * ra, ay = sy + Math.cos(a) * ra, bx = Math.sin(b) * rb, by = sy + Math.cos(b) * rb;
      g.tri(0, sy, 0, ax * c, ay, ax * s, bx * c, by, bx * s, 0xffe066);
      g.tri(0, sy, 0, bx * c, by, bx * s, ax * c, ay, ax * s, 0xffe066);
    }
  }
  return g;
}

/** Bauble spots on the tiers (tree-local): x, y, z per bauble. Deterministic. */
export function baubleSpots(n: number, seed: number): Float32Array {
  const out = new Float32Array(n * 3);
  const tiers: [number, number, number][] = [[1.6, 6.0, 6.5], [5.6, 5.2, 6.0], [9.4, 4.4, 5.6], [13.0, 3.5, 5.2], [16.4, 2.6, 4.8], [19.6, 1.6, 6.0]];
  let s = seed >>> 0 || 1;
  const rnd = (): number => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 100000) / 100000;
  };
  for (let i = 0; i < n; i++) {
    const t = tiers[Math.min(5, Math.floor(rnd() * rnd() * 6.99))];
    const v = 0.15 + rnd() * 0.75;
    const r = t[1] * (1 - v) + 0.25;
    const a = rnd() * Math.PI * 2;
    out[i * 3] = Math.cos(a) * r;
    out[i * 3 + 1] = t[0] + t[2] * v;
    out[i * 3 + 2] = Math.sin(a) * r;
  }
  return out;
}

/** Carousel (base at the origin): platform, pole, striped canopy (rotates as one instance). */
export function carouselGeo(r: number): GB {
  const g = new GB();
  cyl(g, 0, 0, 0, r, r, 0.45, 24, 0xfaf3e6, true, 0xd94f5c);
  ring(g, 0, 0.45, 0, r * 0.3, r * 0.34, 0.5, 24, 0xffd166);
  cyl(g, 0, 0.45, 0, 0.45, 0.45, 5.0, 10, 0xffd166, false);
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2, b = ((i + 1) / 24) * Math.PI * 2;
    const col = i % 2 ? 0xff7a6b : 0xfff4e0;
    g.tri(0, 6.6, 0, Math.cos(b) * (r + 0.4), 5.0, Math.sin(b) * (r + 0.4), Math.cos(a) * (r + 0.4), 5.0, Math.sin(a) * (r + 0.4), col);
    g.tri(0, 4.9, 0, Math.cos(a) * (r + 0.4), 4.95, Math.sin(a) * (r + 0.4), Math.cos(b) * (r + 0.4), 4.95, Math.sin(b) * (r + 0.4), 0xf2e6d0);
    g.quad([Math.cos(a) * (r + 0.4), 4.5, Math.sin(a) * (r + 0.4)], [Math.cos(b) * (r + 0.4), 4.5, Math.sin(b) * (r + 0.4)], [Math.cos(b) * (r + 0.4), 5.0, Math.sin(b) * (r + 0.4)], [Math.cos(a) * (r + 0.4), 5.0, Math.sin(a) * (r + 0.4)], i % 2 ? 0xffd166 : 0x5cc8d6);
  }
  cyl(g, 0, 6.6, 0, 0.25, 0, 7.6, 6, 0xffd166, false);
  return g;
}

/** Re-export so Mall.ts can size the bauble count from the shell's tree. */
export { ESC_RUN };
