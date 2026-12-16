import * as THREE from 'three';
import type { ShipTypeId } from '../types';
import { rgb, type PartSpec, type Pt, type RGB, type ShipKit } from './kit';

/** One ship design: its part table, centre of mass (design y, z) and the build function (run once per LOD). */
export interface ShipDesign {
  type: ShipTypeId;
  parts: PartSpec[];
  /** design-space centre of mass: y above the keel, z (m) */
  com: [number, number];
  /** window lit-pattern seed */
  seed: number;
  build(k: ShipKit): void;
}

/** Shared palette (linear RGB). */
export const P = {
  white: rgb(0xf4f4f0),
  cream: rgb(0xf3efe4),
  offWhite: rgb(0xe6e4dc),
  grey: rgb(0x9aa1a8),
  darkGrey: rgb(0x4b5057),
  black: rgb(0x16181c),
  navy: rgb(0x1d2b4f),
  red: rgb(0xc8322b),
  antifoul: rgb(0x9c2b25),
  teak: rgb(0xb98a5a),
  glass: rgb(0x26343f),
  yellow: rgb(0xe9b42a),
  orange: rgb(0xf08a24),
  steel: rgb(0x7d868f),
  rust: rgb(0x8a3a1c),
  green: rgb(0x3e6b4f),
  pool: rgb(0x2fc4d6),
  lime: rgb(0xb6f03c),
};

/** Plan polygon following the deck edge from z0 to z1 (design space), inset from the edge (m). */
export function deckPlan(k: ShipKit, z0: number, z1: number, inset: number, n = 10): Pt[] {
  const port: Pt[] = [];
  const stbd: Pt[] = [];
  for (let i = 0; i <= n; i++) {
    const z = z0 + ((z1 - z0) * i) / n;
    const h = Math.max(0.05, k.deckHalf(z) - inset);
    port.push([h, z]);
    stbd.push([-h, z]);
  }
  return [...port, ...stbd.reverse()];
}

/** Lifeboat / tender: an elongated lathe (axis z) with a canopy, length l, radius r, at (x, y, z). */
export function lifeboat(k: ShipKit, x: number, y: number, z: number, l: number, r: number, hull: RGB, roof: RGB): void {
  if (k.lod === 0) k.boats.push({ x, y, z, l, r });
  if (k.lod === 2) {
    k.box(x, y, z, r, r * 0.9, l / 2, hull);
    return;
  }
  const seg = k.lod === 0 ? 8 : 5;
  const g = k.g;
  g.color = hull;
  g.mat = { r: 0.5, m: 0.05 };
  g.variant = 0;
  g.sway = 0;
  g.surf = 0;
  const prof: [number, number][] = [[0.02, -l / 2], [r * 0.7, -l * 0.42], [r, -l * 0.2], [r, l * 0.2], [r * 0.7, l * 0.42], [0.02, l / 2]];
  g.push(new THREE.Matrix4().makeScale(1, 0.75, 1).setPosition(x, y, z));
  g.lathe(prof, seg);
  g.pop();
  k.box(x, y + r * 0.55, z, r * 0.82, r * 0.35, l * 0.36, roof);
}

/** A mast pole from (x, y0, z) up to y1. */
export function mast(k: ShipKit, x: number, y0: number, z: number, y1: number, r: number, color: RGB): void {
  k.cyl(x, y0, z, x, y1, z, r, r * 0.6, k.lod === 0 ? 8 : 5, color, { caps: true });
}

/** Spinning radar scanner bar (surface 1 or 2) at (x, y, z), length l. */
export function radar(k: ShipKit, x: number, y: number, z: number, l: number, surf: 1 | 2): void {
  k.pivot(surf, x, y, z);
  k.box(x, y, z, l / 2, 0.12 * Math.max(1, l / 4), 0.18 * Math.max(1, l / 5), P.darkGrey, { surf });
  k.box(x, y - 0.25, z, 0.15, 0.18, 0.15, P.grey);
}
