import { RECIPE_ASPECT, type TitanDeck } from './gen';
import { Geo, KIND_BARK, KIND_CITY, KIND_PLAIN, lin } from './mesh';
import type * as THREE from 'three';
import { len2 } from '../../core/math';

/**
 * B16 · Canopy-city geometry (MAIN THREAD): ring / limb / strip decks (planks, rails, warm lamps, struts), the six
 * building recipes (unit footprint 1 × 1, height = RECIPE_ASPECT; instanced per building with a uniform scale and a
 * pastel tint) and the far / mid "city crown" (a ring of glowing towers on a deck, instanced per ring deck).
 */

const PLANK = 0xc8b48c;
const PLAZA = 0xe2d8c4;
const UNDER = 0x5a4632;
const RAIL = 0xf4eee2;
const LAMP = 0xffd08a;
const WALL = 0xf0e8d8;
const ROOF = 0xc8643a;
const ROOF2 = 0xb8573a;
const GREEN = 0x6a9a4a;
const STRIP = 0x6f7458;

/** Deck geometry relative to the titan base. `trunkR` = trunk radius at the deck. lod 0 full, 1 mid, 2 far. */
export function deckGeo(g: Geo, d: TitanDeck, trunkR: number, lod: number): void {
  const T = 8;
  if (d.kind === 'ring' || d.kind === 'top') {
    const sides = lod === 0 ? 72 : lod === 1 ? 32 : 14;
    const r0 = trunkR * 0.8;
    const mid = trunkR + (d.r - trunkR) * 0.45;
    g.ring(0, d.y, 0, r0, mid, sides, PLAZA, KIND_PLAIN);
    g.ring(0, d.y, 0, mid, d.r, sides, PLANK, KIND_PLAIN);
    g.ring(0, d.y - T, 0, r0, d.r, sides, UNDER, KIND_PLAIN, true);
    g.cyl(0, d.y - T, 0, d.r, d.r, T, sides, UNDER, KIND_PLAIN, false);
    if (lod <= 1) g.cyl(0, d.y, 0, d.r - 0.4, d.r - 0.4, 1.5, sides, RAIL, KIND_PLAIN, false);
    // lamps on the rim
    const nl = lod === 0 ? Math.round((d.r * Math.PI * 2) / 26) : lod === 1 ? 24 : 0;
    for (let k = 0; k < nl; k++) {
      const a = (k / nl) * Math.PI * 2;
      g.box(Math.sin(a) * (d.r - 1.5), d.y + 3.2, Math.cos(a) * (d.r - 1.5), 0.8, 0.9, 0.8, a, LAMP, KIND_PLAIN, 1);
      if (lod === 0) g.box(Math.sin(a) * (d.r - 1.5), d.y + 1.2, Math.cos(a) * (d.r - 1.5), 0.25, 1.2, 0.25, a, RAIL, KIND_PLAIN);
    }
    // struts: bark-coloured beams from the trunk up under the deck rim
    const ns = lod === 0 ? 10 : lod === 1 ? 6 : 0;
    for (let k = 0; k < ns; k++) {
      const a = (k / ns) * Math.PI * 2 + 0.2;
      const sa = Math.sin(a), ca = Math.cos(a);
      const drop = Math.min(120, (d.r - trunkR) * 0.9);
      g.tube([[sa * trunkR * 0.9, d.y - T - drop, ca * trunkR * 0.9], [sa * (d.r - 6), d.y - T, ca * (d.r - 6)]], 6, () => 3.2, (_i, _a, out) => out.setHex(0x5a3e2a), KIND_BARK, 3);
    }
    return;
  }
  // limb / strip decks: a long plank box along the limb (yaw = az), rails + lamps on both long sides
  const strip = d.kind === 'strip';
  const top = strip ? STRIP : PLANK;
  g.box(d.cx, d.y - T / 2, d.cz, d.hw, T / 2, d.hl, d.az, top, KIND_PLAIN, 0, true, UNDER);
  if (lod > 1) return;
  const sx = Math.cos(d.az), sz = -Math.sin(d.az);
  const fx = Math.sin(d.az), fz = Math.cos(d.az);
  for (const side of [-1, 1]) {
    const ox = d.cx + sx * side * (d.hw - 0.6), oz = d.cz + sz * side * (d.hw - 0.6);
    if (!strip) g.box(ox, d.y + 0.75, oz, 0.3, 0.75, d.hl, d.az, RAIL, KIND_PLAIN);
    const step = strip ? 60 : 26;
    const n = lod === 0 ? Math.floor((d.hl * 2) / step) : Math.floor((d.hl * 2) / (step * 3));
    for (let k = 0; k <= n; k++) {
      const t = -d.hl + (k / Math.max(1, n)) * d.hl * 2;
      g.box(ox + fx * t, d.y + (strip ? 0.5 : 3.2), oz + fz * t, strip ? 1.2 : 0.8, strip ? 0.5 : 0.9, strip ? 1.2 : 0.8, d.az, strip ? 0xfff2c8 : LAMP, KIND_PLAIN, 1);
    }
  }
  // struts down to the limb (posts under the deck)
  if (lod === 0) {
    const n = Math.max(2, Math.round(d.hl / 60));
    for (let k = 0; k <= n; k++) {
      const t = -d.hl * 0.9 + (k / n) * d.hl * 1.8;
      for (const side of [-0.6, 0.6]) {
        const px = d.cx + fx * t + sx * side * d.hw, pz = d.cz + fz * t + sz * side * d.hw;
        g.tube([[px, d.y - T - 26, pz], [px, d.y - T + 1, pz]], 6, () => (strip ? 4 : 2.6), (_i, _a, out) => out.setHex(0x5a3e2a), KIND_BARK, 3);
      }
    }
  }
}

/** A gabled roof prism (ridge along local Z) over a w × d footprint at height y, rising `h`. */
function gable(g: Geo, cx: number, y: number, cz: number, hw: number, hd: number, h: number, color: number): void {
  const c = lin(color);
  const nL = 1 / len2(h, hw);
  // left slope (−x), right slope (+x), two gables
  const l0 = g.vert(cx - hw, y, cz - hd, -h * nL, hw * nL, 0, c, 0, KIND_PLAIN);
  const l1 = g.vert(cx - hw, y, cz + hd, -h * nL, hw * nL, 0, c, 0, KIND_PLAIN);
  const l2 = g.vert(cx, y + h, cz + hd, -h * nL, hw * nL, 0, c, 0, KIND_PLAIN);
  const l3 = g.vert(cx, y + h, cz - hd, -h * nL, hw * nL, 0, c, 0, KIND_PLAIN);
  g.quad(l0, l1, l2, l3);
  const r0 = g.vert(cx + hw, y, cz + hd, h * nL, hw * nL, 0, c, 0, KIND_PLAIN);
  const r1 = g.vert(cx + hw, y, cz - hd, h * nL, hw * nL, 0, c, 0, KIND_PLAIN);
  const r2 = g.vert(cx, y + h, cz - hd, h * nL, hw * nL, 0, c, 0, KIND_PLAIN);
  const r3 = g.vert(cx, y + h, cz + hd, h * nL, hw * nL, 0, c, 0, KIND_PLAIN);
  g.quad(r0, r1, r2, r3);
  const w = lin(WALL);
  const f0 = g.vert(cx + hw, y, cz + hd, 0, 0, 1, w, 0, KIND_CITY);
  const f1 = g.vert(cx, y + h, cz + hd, 0, 0, 1, w, 0, KIND_CITY);
  const f2 = g.vert(cx - hw, y, cz + hd, 0, 0, 1, w, 0, KIND_CITY);
  g.tri(f2, f0, f1);
  const b0 = g.vert(cx - hw, y, cz - hd, 0, 0, -1, w, 0, KIND_CITY);
  const b1 = g.vert(cx, y + h, cz - hd, 0, 0, -1, w, 0, KIND_CITY);
  const b2 = g.vert(cx + hw, y, cz - hd, 0, 0, -1, w, 0, KIND_CITY);
  g.tri(b2, b0, b1);
}

/** The six building recipes (unit footprint, base at y = 0, +Z front). lod 0 near, 1 simple. */
export function buildingGeo(recipe: number, lod: number): THREE.BufferGeometry {
  const g = new Geo();
  const A = RECIPE_ASPECT[recipe];
  const sides = lod === 0 ? 12 : 6;
  switch (recipe) {
    case 0: {
      // slim tower with a terracotta dome and a needle
      g.box(0, A * 0.43, 0, 0.4, A * 0.43, 0.4, 0, WALL, KIND_CITY, 0, false);
      g.box(0, A * 0.86 + 0.04, 0, 0.44, 0.04, 0.44, 0, RAIL, KIND_PLAIN);
      g.blob(0, A * 0.9, 0, 0.36, 0.3, 0.36, lod === 0 ? 1 : 0, 11, ROOF, ROOF, ROOF2, 0.02);
      g.cyl(0, A * 0.9 + 0.25, 0, 0.04, 0.0, 0.32, 4, 0xd8c8a0, KIND_PLAIN, false, 0.6);
      break;
    }
    case 1: {
      // block with a pitched roof
      g.box(0, 0.42, 0, 0.5, 0.42, 0.5, 0, WALL, KIND_CITY);
      gable(g, 0, 0.84, 0, 0.55, 0.55, A - 0.84, ROOF);
      break;
    }
    case 2: {
      // stepped tower
      g.box(0, 0.5, 0, 0.5, 0.5, 0.5, 0, WALL, KIND_CITY);
      g.box(0, 1.4, 0, 0.37, 0.4, 0.37, 0, WALL, KIND_CITY);
      g.box(0, 2.05, 0, 0.25, 0.25, 0.25, 0, WALL, KIND_CITY);
      g.box(0, A - 0.05, 0, 0.28, 0.05, 0.28, 0, ROOF, KIND_PLAIN);
      g.box(0, 1.0, 0, 0.53, 0.02, 0.53, 0, RAIL, KIND_PLAIN);
      break;
    }
    case 3: {
      // round tower with a cone roof
      g.cyl(0, 0, 0, 0.46, 0.44, A * 0.78, sides, WALL, KIND_CITY, false);
      g.cyl(0, A * 0.78, 0, 0.54, 0.0, A * 0.22, sides, ROOF, KIND_PLAIN, false);
      break;
    }
    case 4: {
      // wide hall with a roof garden and a little dome
      g.box(0, A * 0.42, 0, 0.5, A * 0.42, 0.5, 0, WALL, KIND_CITY);
      g.box(0, A * 0.84 + 0.02, 0, 0.42, 0.03, 0.42, 0, GREEN, KIND_PLAIN);
      g.blob(0.18, A * 0.86, -0.12, 0.16, 0.14, 0.16, 0, 5, 0x7fbf5a, GREEN, 0x4a7a3a, 0.25);
      g.blob(-0.2, A * 0.86, 0.1, 0.12, 0.1, 0.12, 0, 9, 0x7fbf5a, GREEN, 0x4a7a3a, 0.25);
      break;
    }
    default: {
      // spire with a lantern
      g.cyl(0, 0, 0, 0.34, 0.24, A * 0.8, sides, WALL, KIND_CITY, false);
      g.cyl(0, A * 0.8, 0, 0.27, 0.27, A * 0.05, sides, LAMP, KIND_PLAIN, false, 1);
      g.cyl(0, A * 0.85, 0, 0.3, 0.0, A * 0.15, sides, ROOF, KIND_PLAIN, false);
      break;
    }
  }
  return g.toGeometry();
}

/**
 * The far / mid "city crown": a deck disc (radius 1) with a ring of towers whose windows glow warm at night
 * (aMat.x glow: bright specks from 20 km). Instanced per ring deck with uniform scale = the deck's outer radius.
 */
export function cityCrownGeo(lod: number): THREE.BufferGeometry {
  const g = new Geo();
  const sides = lod === 0 ? 24 : 12;
  g.ring(0, 0, 0, 0.35, 1, sides, PLANK, KIND_PLAIN);
  g.ring(0, -0.04, 0, 0.35, 1, sides, UNDER, KIND_PLAIN, true);
  const n = lod === 0 ? 30 : 16;
  for (let k = 0; k < n; k++) {
    const a = (k / n) * Math.PI * 2 + 0.13 * Math.sin(k * 7.1);
    const r = 0.6 + 0.28 * (0.5 + 0.5 * Math.sin(k * 3.7));
    const h = 0.12 + 0.3 * (0.5 + 0.5 * Math.sin(k * 5.3 + 1.1));
    const w = 0.05 + 0.03 * (0.5 + 0.5 * Math.cos(k * 2.9));
    g.box(Math.sin(a) * r, h / 2, Math.cos(a) * r, w, h / 2, w, a, 0xfff0d8, KIND_PLAIN, 0.32);
    if (lod === 0) g.box(Math.sin(a) * r, h + 0.012, Math.cos(a) * r, w * 1.1, 0.012, w * 1.1, a, ROOF, KIND_PLAIN, 0);
  }
  return g.toGeometry();
}
