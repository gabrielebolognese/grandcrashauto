import { Rng } from '../../core/rng';
import { CHAIN_KINDS, SITE_SIZE, type ChainNodeKind, type ChainSiteKind } from './gen';
import { len2 } from '../../core/math';

/**
 * S07 · Site layouts (pure data, main thread). Site frame: x right, z front (toward the gate), y up from the site
 * floor; the renderer maps it with the site yaw (local +X → (cos yaw, −sin yaw), +Z → (sin yaw, cos yaw)).
 * Parts are unit primitives (instanced by shape); nodes are the chain's burnable / explosive things, each owning its
 * parts (charred / wrecked / hidden when it goes). Same seed → same layout.
 */

export const BOX = 0;
export const CYL = 1;
export const SPH = 2;
export const TANK = 3;
export const TOWER = 4;
export const PRISM = 5;
export const SHAPES = 6;

export interface Part {
  shape: number;
  /** Base centre (site frame; tilted cylinders: the centre of their start cap). */
  x: number;
  y: number;
  z: number;
  /** Box / prism: full extents. Cylinder / tank / tower: diameter (x, z) and height (y). Sphere: diameter. */
  sx: number;
  sy: number;
  sz: number;
  yaw: number;
  /** About the part's own X after the yaw (π/2 = a cylinder lying along the part's +Z). */
  tilt: number;
  color: number;
  /** Owning node (-1 = scenery). */
  node: number;
  /** Collider: 0 none, 1 cuboid, 2 cylinder, 3 ball. */
  col: number;
}

export interface NodeSpec {
  kind: ChainNodeKind;
  /** Bounds centre (site frame) and half extents (before the node yaw). */
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  /** Node yaw (site frame); pipes race their blast along it, from centre − hz to centre + hz. */
  yaw: number;
  parts: number[];
}

export interface Layout {
  kind: ChainSiteKind;
  hx: number;
  hz: number;
  parts: Part[];
  nodes: NodeSpec[];
  /** Flare stack tip (site frame) with its constant flame, or null. */
  flare: { x: number; y: number; z: number } | null;
  /** Where the camera looks (site frame): the middle of the action. */
  aim: { x: number; y: number; z: number };
}

// palette
const WHITE = 0xf4f1ea;
const CREAM = 0xfff4e0;
const CONCRETE = 0xc9c3b8;
const BUND = 0xb7b0a4;
const STEEL = 0x8e959c;
const STEEL_L = 0xb9c0c7;
const RUST = 0xb0644a;
const CORAL = 0xff7a6b;
const PEACH = 0xffb38a;
const BUTTER = 0xffe39a;
const MINT = 0x9ee0c8;
const AQUA = 0x5cc8d6;
const LILAC = 0xb8a6e8;
const YELLOW = 0xf6c431;
const RED = 0xd9534a;
const ASPHALT = 0x5b5d66;
const DARK = 0x3a3d44;
const WOOD = 0xa9784f;
const GREEN = 0x6f8f5a;

class LB {
  readonly parts: Part[] = [];
  readonly nodes: NodeSpec[] = [];
  flare: Layout['flare'] = null;
  aim = { x: 0, y: 10, z: 0 };
  constructor(readonly kind: ChainSiteKind) {}

  part(shape: number, x: number, y: number, z: number, sx: number, sy: number, sz: number, color: number, node = -1, col = 0, yaw = 0, tilt = 0): number {
    const i = this.parts.length;
    this.parts.push({ shape, x, y, z, sx, sy, sz, yaw, tilt, color, node, col });
    if (node >= 0) this.nodes[node].parts.push(i);
    return i;
  }

  box(x: number, y: number, z: number, sx: number, sy: number, sz: number, color: number, node = -1, col = 1, yaw = 0): number {
    return this.part(BOX, x, y, z, sx, sy, sz, color, node, col, yaw);
  }

  cyl(x: number, y: number, z: number, d: number, h: number, color: number, node = -1, col = 2): number {
    return this.part(CYL, x, y, z, d, h, d, color, node, col);
  }

  /** A horizontal / sloped cylinder from a to b (site frame). */
  pipe(ax: number, ay: number, az: number, bx: number, by: number, bz: number, d: number, color: number, node = -1): number {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const hl = len2(dx, dz);
    const L = len2(hl, dy);
    if (L < 0.01) return -1;
    return this.part(CYL, ax, ay, az, d, L, d, color, node, 0, Math.atan2(dx, dz), Math.PI / 2 - Math.atan2(dy, hl));
  }

  node(kind: ChainNodeKind, x: number, y: number, z: number, hx: number, hy: number, hz: number, yaw = 0): number {
    this.nodes.push({ kind, x, y, z, hx, hy, hz, yaw, parts: [] });
    return this.nodes.length - 1;
  }

  /** A vertical storage tank on a ring foundation (a node). */
  tank(x: number, z: number, d: number, h: number, color = WHITE): number {
    const n = this.node('tank', x, h / 2, z, d / 2, h / 2, d / 2);
    this.part(TANK, x, 0, z, d, h, d, color, n, 2);
    this.cyl(x, -0.6, z, d + 1.6, 1.0, CONCRETE, n, 0);
    // stair ring + a valve stub (read at a distance)
    this.box(x + d / 2 + 0.6, 0, z, 1.2, h * 0.9, 1.2, STEEL, n, 0);
    return n;
  }

  /** A row of tanks inside a bund (low concrete walls). */
  tankRow(x0: number, x1: number, z: number, n: number, rng: Rng, dLo: number, dHi: number, hLo: number, hHi: number, colors: number[]): number[] {
    const out: number[] = [];
    const span = x1 - x0;
    const step = span / n;
    let dMax = 0;
    for (let k = 0; k < n; k++) {
      const d = Math.min(step - 9, rng.range(dLo, dHi));
      dMax = Math.max(dMax, d);
      out.push(this.tank(x0 + step * (k + 0.5), z + rng.range(-2, 2), d, rng.range(hLo, hHi), colors[k % colors.length]));
    }
    const hz = dMax / 2 + 6;
    this.box((x0 + x1) / 2, -0.4, z - hz, span + 4, 2.0, 0.6, BUND);
    this.box((x0 + x1) / 2, -0.4, z + hz, span + 4, 2.0, 0.6, BUND);
    this.box(x0 - 2, -0.4, z, 0.6, 2.0, hz * 2, BUND);
    this.box(x1 + 2, -0.4, z, 0.6, 2.0, hz * 2, BUND);
    return out;
  }

  /** A spherical LPG tank on legs (a node). */
  sphere(x: number, z: number, d: number): number {
    const lift = d * 0.32;
    const n = this.node('sphere', x, lift + d / 2, z, d / 2, d / 2, d / 2);
    this.part(SPH, x, lift, z, d, d, d, CREAM, n, 3);
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      this.cyl(x + Math.cos(a) * d * 0.42, -0.5, z + Math.sin(a) * d * 0.42, 0.6, lift + d * 0.4, STEEL, n, 0);
    }
    this.cyl(x, lift + d - 0.2, z, 1.2, 1.4, RED, n, 0);
    return n;
  }

  /** A distillation column with platforms (a node). */
  column(x: number, z: number, d: number, h: number): number {
    const n = this.node('column', x, h / 2, z, d / 2, h / 2, d / 2);
    this.cyl(x, -0.5, z, d, h + 0.5, STEEL_L, n, 2);
    const rings = Math.max(2, Math.round(h / 16));
    for (let k = 1; k <= rings; k++) this.cyl(x, (h * k) / (rings + 1), z, d + 2.6, 0.45, STEEL, n, 0);
    this.cyl(x, h, z, d * 0.35, 4, STEEL, n, 0);
    this.box(x + d / 2 + 1, 0, z, 1.4, h, 1.4, RUST, n, 0);
    return n;
  }

  /** A pipe-rack spine from a to b (site frame, ground posts + pipes on top); pipes split into pipe nodes ≈ segLen. */
  rack(ax: number, az: number, bx: number, bz: number, h: number, pipes: number, segLen: number, rng: Rng): number[] {
    const dx = bx - ax, dz = bz - az;
    const L = len2(dx, dz);
    const ux = dx / L, uz = dz / L;
    const yaw = Math.atan2(dx, dz);
    const posts = Math.max(2, Math.round(L / 9));
    for (let k = 0; k <= posts; k++) {
      const t = k / posts;
      const px = ax + dx * t, pz = az + dz * t;
      // two posts across + a crossbeam
      this.box(px + uz * 2.4, -0.3, pz - ux * 2.4, 0.5, h + 0.3, 0.5, STEEL, -1, k % 3 === 0 ? 1 : 0, yaw);
      this.box(px - uz * 2.4, -0.3, pz + ux * 2.4, 0.5, h + 0.3, 0.5, STEEL, -1, k % 3 === 0 ? 1 : 0, yaw);
      this.box(px, h - 0.3, pz, 5.4, 0.35, 0.4, STEEL, -1, 0, yaw);
    }
    const nSeg = Math.max(1, Math.round(L / segLen));
    const out: number[] = [];
    const cols = [YELLOW, STEEL_L, PEACH, AQUA, STEEL_L];
    for (let s = 0; s < nSeg; s++) {
      const t0 = s / nSeg, t1 = (s + 1) / nSeg;
      const x0 = ax + dx * t0, z0 = az + dz * t0, x1 = ax + dx * t1, z1 = az + dz * t1;
      // the blast races along the node's yaw axis, from centre − hz to centre + hz
      const n = this.node('pipe', (x0 + x1) / 2, h + 0.8, (z0 + z1) / 2, 2.6, 1.0, L / nSeg / 2, yaw);
      for (let p = 0; p < pipes; p++) {
        const off = (p - (pipes - 1) / 2) * 1.25;
        const d = rng.range(0.45, 0.9);
        this.pipe(x0 + uz * off, h + d / 2, z0 - ux * off, x1 + uz * off, h + d / 2, z1 - ux * off, d, cols[p % cols.length], n);
      }
      out.push(n);
    }
    return out;
  }

  /** A plain building (scenery or a node's parts): body + roof slab. */
  building(x: number, z: number, sx: number, sy: number, sz: number, color: number, roof: number, node = -1, yaw = 0): void {
    this.box(x, -0.3, z, sx, sy + 0.3, sz, color, node, 1, yaw);
    this.box(x, sy, z, sx + 0.8, 0.5, sz + 0.8, roof, node, 0, yaw);
  }

  /** A gable shed (prism roof). */
  shed(x: number, z: number, sx: number, sy: number, sz: number, color: number, roof: number, node = -1): void {
    this.box(x, -0.3, z, sx, sy + 0.3, sz, color, node, 1);
    this.part(PRISM, x, sy, z, sx + 1, sy * 0.45, sz + 1, roof, node, 0);
  }

  out(hx: number, hz: number): Layout {
    return { kind: this.kind, hx, hz, parts: this.parts, nodes: this.nodes, flare: this.flare, aim: this.aim };
  }
}

/** Entrance gatehouse + barrier + name pylon at the front edge (+z). */
function entrance(b: LB, hz: number, color: number): void {
  b.box(-14, -0.3, hz - 6, 6, 4.3, 5, CREAM, -1, 1);
  b.box(-14, 4, hz - 6, 7, 0.4, 6, color, -1, 0);
  b.box(0, 0.9, hz - 4, 12, 0.25, 0.25, RED, -1, 0);
  b.box(10, -0.3, hz - 3, 1.2, 9, 1.2, STEEL, -1, 1);
  b.box(10, 6.5, hz - 3, 6, 2.4, 0.5, color, -1, 0);
  // perimeter posts (a low fence line, cheap)
  b.box(-60, -0.3, hz - 1, 80, 1.6, 0.25, STEEL_L, -1, 0);
  b.box(60, -0.3, hz - 1, 80, 1.6, 0.25, STEEL_L, -1, 0);
}

// ─────────────────────────────── fuel depot ───────────────────────────────
function depot(seed: number): Layout {
  const S = SITE_SIZE.depot;
  const b = new LB('depot');
  const rng = Rng.from(seed, 0xde90);
  entrance(b, S.hz, CORAL);
  // tank farm: two bunded rows of big white tanks at the back
  b.tankRow(-150, 40, -70, 4, rng, 24, 30, 13, 18, [WHITE, WHITE, 0xeef3f4]);
  b.tankRow(-150, 40, -5, 4, rng, 22, 28, 12, 17, [WHITE, 0xeef3f4, WHITE]);
  // LPG spheres on the east side
  for (let k = 0; k < 4; k++) b.sphere(85 + (k % 2) * 34, -85 + Math.floor(k / 2) * 36, 15);
  // pipe-rack spine joining the rows and the loading rack
  b.rack(-150, 38, 150, 38, 5.5, 4, 60, rng);
  b.rack(70, -100, 70, 36, 5.5, 3, 50, rng);
  // truck loading rack: canopy + 4 pump nodes
  const rx = 60, rz = 52;
  b.box(rx, 6.2, rz, 46, 0.7, 16, CREAM, -1, 0);
  b.box(rx, 6.9, rz, 46.4, 0.4, 16.4, CORAL, -1, 0);
  for (const px of [-21, 21]) for (const pz of [-6.5, 6.5]) b.box(rx + px, -0.3, rz + pz, 0.6, 6.6, 0.6, STEEL, -1, 1);
  for (let k = 0; k < 4; k++) {
    const x = rx - 16 + k * 10.7;
    const n = b.node('pump', x, 1.2, rz, 0.8, 1.2, 1.4);
    b.box(x, -0.2, rz, 1.4, 2.6, 2.6, k % 2 ? CREAM : PEACH, n, 1);
    b.box(x, 2.4, rz, 1.6, 0.5, 2.8, RED, n, 0);
  }
  // offices, pump house, a vent stack
  b.building(-95, S.hz - 30, 34, 8, 15, CREAM, CORAL);
  b.building(-30, S.hz - 26, 16, 6, 12, MINT, STEEL);
  b.cyl(120, -0.5, 60, 2.2, 32, STEEL_L, -1, 2);
  b.box(0, -0.45, S.hz - 22, 2 * S.hx - 30, 0.6, 26, ASPHALT, -1, 0);
  b.aim = { x: -40, y: 12, z: -35 };
  return b.out(S.hx, S.hz);
}

// ─────────────────────────────── refinery ───────────────────────────────
function refinery(seed: number): Layout {
  const S = SITE_SIZE.refinery;
  const b = new LB('refinery');
  const rng = Rng.from(seed, 0x7e41);
  entrance(b, S.hz, AQUA);
  // process area: two rows of distillation columns along the main spine
  for (let k = 0; k < 8; k++) {
    const x = -215 + k * 34 + rng.range(-4, 4);
    const z = k % 2 ? 40 : -38;
    b.column(x, z, rng.range(5, 9), rng.range(36, 68));
    // a furnace box beside every other column
    if (k % 2 === 0) b.building(x + 13, z + (z > 0 ? 18 : -18), 12, 9, 16, RUST, DARK);
  }
  // main spine (east-west) + a cross spine (north-south) between the units
  b.rack(-265, 0, 250, 0, 7, 5, 64, rng);
  b.rack(-80, -185, -80, 150, 7, 4, 60, rng);
  // tank farm on the east: 3 rows × 4 south of the spine (the nearest row is fed by it)
  b.tankRow(95, 275, -160, 4, rng, 26, 34, 14, 19, [WHITE, WHITE, 0xeef3f4, WHITE]);
  b.tankRow(95, 275, -100, 4, rng, 24, 32, 13, 18, [WHITE, 0xeef3f4, WHITE]);
  b.tankRow(95, 275, -40, 4, rng, 22, 30, 12, 17, [WHITE, WHITE, 0xf0ebdf]);
  // LPG spheres in a row north of the spine
  for (let k = 0; k < 4; k++) b.sphere(110 + k * 40, 42, 16);
  // flare stack with its constant flame (NW corner)
  b.cyl(-262, -0.5, 150, 3.2, 86, STEEL_L, -1, 2);
  for (let k = 1; k < 6; k++) b.cyl(-262, k * 14, 150, 3.5, 3, k % 2 ? RED : WHITE, -1, 0);
  b.flare = { x: -262, y: 87, z: 150 };
  // control room, workshops, cooling-fan bank, a car park
  b.building(-150, S.hz - 34, 40, 9, 18, CREAM, CORAL);
  b.building(-90, S.hz - 30, 22, 7, 14, MINT, STEEL);
  for (let k = 0; k < 5; k++) b.box(-10 + k * 12, -0.3, 110, 10, 7, 10, STEEL_L, -1, 1);
  for (let k = 0; k < 5; k++) b.cyl(-10 + k * 12, 6.6, 110, 7, 0.8, DARK, -1, 0);
  b.box(-120, -0.45, S.hz - 64, 90, 0.6, 30, ASPHALT, -1, 0);
  b.aim = { x: -40, y: 20, z: 0 };
  return b.out(S.hx, S.hz);
}

// ─────────────────────────────── fireworks factory ───────────────────────────────
const CRATE_COLORS = [RED, PEACH, AQUA, LILAC, BUTTER, MINT, CORAL];

function fireworks(seed: number): Layout {
  const S = SITE_SIZE.fireworks;
  const b = new LB('fireworks');
  const rng = Rng.from(seed, 0xf14e);
  entrance(b, S.hz, LILAC);
  // the magazine bunker at the back: earth-covered concrete (the finale: every shell left goes up at once)
  const mg = b.node('magazine', 0, 3, -75, 12, 3.5, 7);
  b.box(0, -0.4, -75, 24, 6.5, 14, CONCRETE, mg, 1);
  b.part(PRISM, 0, 6, -75, 28, 4, 18, GREEN, mg, 0);
  b.box(0, -0.3, -67.6, 5, 4.2, 0.4, RED, mg, 0);
  // five sheds in a row (each a node with stock inside)
  const shedCols = [BUTTER, PEACH, MINT, CREAM, LILAC];
  for (let k = 0; k < 5; k++) {
    const x = -88 + k * 44;
    const n = b.node('shed', x, 3.5, -45, 12, 3.5, 8);
    b.shed(x, -45, 24, 6.5, 15, shedCols[k], CORAL, n);
    b.box(x, -0.3, -37.3, 4.5, 4.2, 0.3, DARK, n, 0);
  }
  // the yard: 30 crate stacks (60 crates) on pallets, 6 columns × 5 rows
  let c = 0;
  for (let row = 0; row < 5; row++) {
    for (let k = 0; k < 6; k++) {
      const x = -75 + k * 30 + rng.range(-3, 3);
      const z = -22 + row * 12 + rng.range(-1.5, 1.5);
      const n = b.node('crate', x, 1.6, z, 1.6, 1.6, 1.8);
      b.box(x, -0.1, z, 2.8, 0.25, 3.2, WOOD, n, 0);
      b.box(x, 0.15, z, 2.4, 1.5, 2.8, CRATE_COLORS[c % 7], n, 1);
      b.box(x + rng.range(-0.2, 0.2), 1.65, z + rng.range(-0.2, 0.2), 2.3, 1.45, 2.6, CRATE_COLORS[(c + 3) % 7], n, 0, rng.range(-0.25, 0.25));
      c++;
    }
  }
  // mortar racks (decor) between the sheds and the yard, the office
  for (let k = 0; k < 4; k++)
    for (let t = 0; t < 6; t++) b.cyl(-70 + k * 46 + t * 1.2, -0.2, -31, 0.7, 2.2, DARK, -1, 0);
  b.building(80, S.hz - 26, 26, 7, 14, CREAM, LILAC);
  b.box(0, -0.45, S.hz - 20, 2 * S.hx - 20, 0.6, 22, ASPHALT, -1, 0);
  b.aim = { x: 0, y: 8, z: -20 };
  return b.out(S.hx, S.hz);
}

// ─────────────────────────────── power plant ───────────────────────────────
function power(seed: number): Layout {
  const S = SITE_SIZE.power;
  const b = new LB('power');
  const rng = Rng.from(seed, 0x90e5);
  entrance(b, S.hz, BUTTER);
  // two cooling towers on the west (they collapse when the boiler goes)
  for (const z of [-75, 40]) {
    const n = b.node('tower', -130, 60, z, 46, 60, 46);
    b.part(TOWER, -130, -1, z, 92, 121, 92, 0xe6e1d6, n, 2);
  }
  // turbine hall + boiler house (the plant's big blast: it reaches everything) + chimney
  b.building(-5, -20, 130, 28, 46, CREAM, STEEL);
  const boiler = b.node('boiler', 95, 26, -20, 22, 26, 22);
  b.building(95, -20, 44, 52, 44, PEACH, DARK, boiler);
  b.cyl(40, -0.5, -72, 9, 160, WHITE, -1, 2);
  for (let k = 0; k < 4; k++) b.cyl(40, 120 + k * 10, -72, 9.3, 5, k % 2 ? RED : WHITE, -1, 0);
  // fuel-oil tanks south of the boiler
  for (let k = 0; k < 3; k++) b.tank(70 + k * 32, -95 - (k % 2) * 6, 18, rng.range(11, 14), 0xeef3f4);
  // transformer yard right beside the boiler house: 4 × 3, sparking from one to the next
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 3; j++) {
      const x = 137 + i * 22, z = -40 + j * 20;
      const n = b.node('transformer', x, 3, z, 4, 3, 3);
      b.box(x, -0.3, z, 7.5, 5.8, 5.5, 0x7f8c8d, n, 1);
      for (let t = -1; t <= 1; t++) b.cyl(x + t * 2.2, 5.5, z, 0.5, 3.2, 0xd0c8b8, n, 0);
      b.box(x + 4.3, -0.3, z, 0.6, 4.2, 4.5, DARK, n, 0);
    }
  for (let i = 0; i <= 4; i++) {
    const x = 126 + i * 22;
    b.box(x, -0.3, -54, 0.7, 18, 0.7, STEEL_L, -1, 1);
    b.box(x, 17.5, -21, 0.5, 0.5, 66, STEEL_L, -1, 0);
    b.box(x, -0.3, 12, 0.7, 18, 0.7, STEEL_L, -1, 1);
  }
  // coal yard + a line of pylons leaving the plant (scenery)
  for (let k = 0; k < 3; k++) b.part(PRISM, -20 + k * 34, -0.4, 95, 28, 9, 40, 0x34363c, -1, 0);
  for (let k = 0; k < 4; k++) {
    const x = 150 + k * 18, z = 70 + k * 28;
    b.box(x, -0.3, z, 1.2, 30, 1.2, STEEL_L, -1, 1);
    b.box(x, 26, z, 12, 0.5, 0.6, STEEL_L, -1, 0, 0.6);
  }
  b.box(0, -0.45, S.hz - 22, 2 * S.hx - 30, 0.6, 26, ASPHALT, -1, 0);
  b.building(-60, S.hz - 36, 30, 8, 14, CREAM, BUTTER);
  b.aim = { x: -10, y: 40, z: -20 };
  return b.out(S.hx, S.hz);
}

// ─────────────────────────────── gas station ───────────────────────────────
/**
 * A forecourt for a highway rest stop / town (site frame: +z along the road, `out` = +1 when +x points away from the
 * road). Canopy 13 × 17 m on 4 posts, 4 pumps under it, the buried tank behind (manholes), a price pylon.
 */
export function gasStation(out: 1 | -1): Layout {
  const b = new LB('gas');
  const cn = b.node('canopy', 0, 5.9, 0, 6.6, 0.5, 8.6);
  b.box(0, 5.55, 0, 13, 0.7, 17, CREAM, cn, 0);
  b.box(0, 6.2, 0, 13.3, 0.32, 17.3, CORAL, cn, 0);
  for (const px of [-4.5, 4.5]) for (const pz of [-6.5, 6.5]) b.box(px, -0.2, pz, 0.44, 5.8, 0.44, WHITE, cn, 1);
  for (const px of [-2.2, 2.2])
    for (const pz of [-3, 3]) {
      const n = b.node('pump', px, 0.9, pz, 0.45, 0.9, 0.6);
      b.box(px, -0.1, pz, 0.8, 1.9, 1.15, px * out > 0 ? PEACH : CREAM, n, 1);
      b.box(px, 1.75, pz, 0.9, 0.3, 1.25, RED, n, 0);
      b.box(px, -0.15, pz, 1.6, 0.3, 2.2, CONCRETE, n, 0);
    }
  const bx = out * 11;
  const bt = b.node('buriedTank', bx, -1.5, -2, 2, 1.5, 6);
  b.box(bx, -0.05, -5, 1.1, 0.12, 1.1, DARK, bt, 0);
  b.box(bx, -0.05, 1, 1.1, 0.12, 1.1, DARK, bt, 0);
  b.box(bx - out * 2, -0.05, -2, 0.3, 0.9, 0.3, YELLOW, bt, 0);
  // price pylon (scenery)
  b.box(out * 9, -0.3, 13, 0.5, 8.5, 0.5, STEEL, -1, 1);
  b.box(out * 9, 7.5, 13, 0.4, 3, 2.6, CORAL, -1, 0);
  b.aim = { x: 0, y: 3, z: 0 };
  return b.out(14, 18);
}

/** A loose ad-hoc fuel dump (spawnable): tanks, drums of pumps, pipes, around the origin. */
/** S12 launch-site tank farm: LOX / fuel spheres + tall propellant tanks + a pipe rack toward the pad (site frame +X). */
export function rocketTankFarm(seed: number): Layout {
  const b = new LB('custom');
  const rng = Rng.from(seed, 0x512a);
  for (let k = 0; k < 4; k++) b.sphere(-36 + k * 24, -20, rng.range(15, 19));
  for (let k = 0; k < 5; k++) b.tank(-44 + k * 22, 18, rng.range(11, 14), rng.range(14, 20), k % 2 ? WHITE : 0xeef3f4);
  b.rack(-50, 0, 70, 0, 5, 4, 30, rng);
  b.aim = { x: 0, y: 8, z: 0 };
  return b.out(70, 40);
}

/**
 * T5-N03 · a megaport hazmat row: `n` ISO tank containers (a tank lying in a 20 ft frame) in two lines along +z,
 * 13.5 m apart (site frame: +z along the row). Every tank is an 'isotank' node (0.3–0.9 s fuse): the row unzips.
 */
export function hazmatRow(seed: number, n: number): Layout {
  const b = new LB('custom');
  const rng = Rng.from(seed, 0x4a2a);
  const per = Math.ceil(n / 2);
  const TANKS = [WHITE, 0xff9a3c, 0x8fd0ec, 0x9ee0c8, 0xeef3f4];
  for (let k = 0; k < n; k++) {
    const row = k % 2, idx = Math.floor(k / 2);
    const x = row ? 3.4 : -3.4;
    const z = (idx - (per - 1) / 2) * 13.5;
    const nd = b.node('isotank', x, 1.3, z, 1.25, 1.3, 3.1);
    const c = TANKS[Math.floor(rng.next() * TANKS.length)];
    b.part(CYL, x, 1.3, z - 2.9, 2.3, 5.8, 2.3, c, nd, 2, 0, Math.PI / 2);
    for (const e of [-2.95, 2.95]) b.box(x, 0, z + e, 2.44, 2.6, 0.22, 0x3a3d44, nd, 0);
    b.box(x, 0, z, 2.44, 0.25, 6.06, 0x3a3d44, nd, 1);
    b.box(x + 1.0, 2.35, z, 0.3, 0.3, 0.6, RED, nd, 0);
  }
  b.aim = { x: 0, y: 2, z: 0 };
  return b.out(9, per * 7 + 4);
}

export function fuelDump(seed: number, n = 6): Layout {
  const b = new LB('custom');
  const rng = Rng.from(seed, 0xd0d0);
  const cols = Math.ceil(Math.sqrt(n));
  for (let k = 0; k < n; k++) {
    const i = k % cols, j = Math.floor(k / cols);
    const d = rng.range(9, 13);
    b.tank((i - (cols - 1) / 2) * 17, (j - 0.5) * 17, d, rng.range(7, 10), k % 3 ? WHITE : 0xeef3f4);
  }
  b.rack(-(cols * 17) / 2, 18, (cols * 17) / 2, 18, 4, 3, 30, rng);
  b.aim = { x: 0, y: 6, z: 0 };
  return b.out(60, 60);
}

export function siteLayout(kind: ChainSiteKind, seed: number): Layout {
  switch (kind) {
    case 'refinery':
      return refinery(seed);
    case 'depot':
      return depot(seed);
    case 'fireworks':
      return fireworks(seed);
    case 'power':
      return power(seed);
    case 'gas':
      return gasStation(1);
    default:
      return fuelDump(seed);
  }
}

/** Mean of the kinds' mid fuses (s) over a layout's nodes (pacing). */
export function meanFuse(L: Layout): number {
  let s = 0, n = 0;
  for (const nd of L.nodes) {
    const f = CHAIN_KINDS[nd.kind].fuse;
    if (CHAIN_KINDS[nd.kind].blastR <= 0) continue;
    s += (f[0] + f[1]) / 2;
    n++;
  }
  return n ? s / n : 2;
}

// ─────────────────────────────── ignition graph (pure) ───────────────────────────────
/** Distance (m) from a site-frame point to a node's oriented box. */
function boxDist(px: number, py: number, pz: number, n: NodeSpec): number {
  const dx = px - n.x, dy = py - n.y, dz = pz - n.z;
  const c = Math.cos(n.yaw), s = Math.sin(n.yaw);
  const lx = dx * c - dz * s, lz = dx * s + dz * c;
  const ex = Math.max(0, Math.abs(lx) - n.hx), ey = Math.max(0, Math.abs(dy) - n.hy), ez = Math.max(0, Math.abs(lz) - n.hz);
  return Math.sqrt(ex * ex + ey * ey + ez * ez);
}

/** Approximate box-to-box gap: the source sampled along its long axis (pipes), each sample to the target box. */
export function nodeGap(a: NodeSpec, b: NodeSpec): number {
  const long = a.hz > 2 * Math.max(a.hx, a.hy);
  const ux = Math.sin(a.yaw), uz = Math.cos(a.yaw);
  let best = Infinity;
  const steps = long ? 4 : 0;
  for (let k = -steps; k <= steps; k++) {
    const t = steps ? (k / steps) * a.hz : 0;
    const d = boxDist(a.x + ux * t, a.y, a.z + uz * t, b);
    if (d < best) best = d;
  }
  // the source's own size: measured from its surface (≈ its smaller half extent)
  return Math.max(0, best - Math.min(a.hx, a.hz));
}

export interface IgnitionGraph {
  /** CSR: i → nodes within its igniteR (box gap). */
  edgeStart: Int32Array;
  edges: Int32Array;
  /** CSR: i → nodes within `gap` m (fire catches). */
  nearStart: Int32Array;
  near: Int32Array;
}

export function ignitionGraph(L: Layout, gap: number): IgnitionGraph {
  const N = L.nodes.length;
  const eStart = new Int32Array(N + 1), nStart = new Int32Array(N + 1);
  const e: number[] = [], nr: number[] = [];
  for (let i = 0; i < N; i++) {
    const a = L.nodes[i];
    const da = CHAIN_KINDS[a.kind];
    eStart[i] = e.length;
    nStart[i] = nr.length;
    for (let j = 0; j < N; j++) {
      if (j === i) continue;
      const g = nodeGap(a, L.nodes[j]);
      if (da.igniteR > 0 && g < da.igniteR) e.push(j);
      if (da.fire > 0 && g < gap) nr.push(j);
    }
  }
  eStart[N] = e.length;
  nStart[N] = nr.length;
  return { edgeStart: eStart, edges: Int32Array.from(e), nearStart: nStart, near: Int32Array.from(nr) };
}

/**
 * Expected length (s) of a chain lit at `start` with pacing 1: shortest fuse paths (each node burns its mean fuse,
 * then lights its graph neighbours), the last node to blow. `depth` = BFS hops of the farthest reached node.
 */
export function chainEstimate(L: Layout, g: IgnitionGraph, start: number): { seconds: number; depth: number; reach: number } {
  const N = L.nodes.length;
  const t = new Float64Array(N).fill(Infinity);
  const hop = new Int16Array(N).fill(-1);
  const done = new Uint8Array(N);
  t[start] = 0;
  hop[start] = 0;
  let seconds = 0, depth = 0, reach = 0;
  for (;;) {
    let i = -1, bt = Infinity;
    for (let k = 0; k < N; k++) if (!done[k] && t[k] < bt) {
      bt = t[k];
      i = k;
    }
    if (i < 0) break;
    done[i] = 1;
    reach++;
    const f = CHAIN_KINDS[L.nodes[i].kind].fuse;
    const end = t[i] + (f[0] + f[1]) / 2;
    if (end > seconds) seconds = end;
    if (hop[i] > depth) depth = hop[i];
    for (let k = g.edgeStart[i]; k < g.edgeStart[i + 1]; k++) {
      const j = g.edges[k];
      if (!done[j] && end < t[j]) {
        t[j] = end;
        hop[j] = hop[i] + 1;
      }
    }
  }
  return { seconds, depth, reach };
}

/**
 * S07-b · Blow time (s, pacing 1) of every node of a chain whose `src` nodes blow at `srcBlow` (s): a node lights when
 * its first graph neighbour blows and blows after its fuse (mean ± 30 % via `rand`). Nodes in `gone` never blow
 * again; Infinity = never reached. The far view replays a chain from this (a site lit from afar, or one you left).
 */
export function chainSchedule(L: Layout, g: IgnitionGraph, src: readonly number[], srcBlow: readonly number[], gone?: Uint8Array, rand: () => number = Math.random): Float64Array {
  const N = L.nodes.length;
  const B = new Float64Array(N).fill(Infinity);
  const done = new Uint8Array(N);
  for (let k = 0; k < src.length; k++) if (srcBlow[k] < B[src[k]]) B[src[k]] = srcBlow[k];
  for (;;) {
    let i = -1, bt = Infinity;
    for (let k = 0; k < N; k++) if (!done[k] && B[k] < bt) {
      bt = B[k];
      i = k;
    }
    if (i < 0) break;
    done[i] = 1;
    for (let e = g.edgeStart[i]; e < g.edgeStart[i + 1]; e++) {
      const j = g.edges[e];
      if (done[j] || (gone && gone[j])) continue;
      const f = CHAIN_KINDS[L.nodes[j].kind].fuse;
      const b = B[i] + ((f[0] + f[1]) / 2) * (0.7 + 0.6 * rand());
      if (b < B[j]) B[j] = b;
    }
  }
  return B;
}

/** The node whose ignition walks the longest (max depth, then the longest estimated chain); pure. */
export function bestStartOf(L: Layout, g: IgnitionGraph): number {
  let best = 0, bd = -1, bs = -1;
  for (let i = 0; i < L.nodes.length; i++) {
    if (CHAIN_KINDS[L.nodes[i].kind].blastR <= 0) continue;
    const e = chainEstimate(L, g, i);
    if (e.depth > bd || (e.depth === bd && e.seconds > bs)) {
      bd = e.depth;
      bs = e.seconds;
      best = i;
    }
  }
  return best;
}
