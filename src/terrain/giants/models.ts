import type { GiantRule, Hex } from '../biomes/types';
import { len3 } from '../../core/math';

/**
 * W04 · Giant models (PURE data, no three.js: workers read heights, the main thread builds the meshes). A model is a
 * list of parts in model space (metres at scale 1, base centre at the origin, +Y up):
 *  - `tube` a → b with radii r0 → r1 (trunks, limbs, stems, ribs, needles): open-ended cylinder along the segment;
 *  - `blob` centre c, radii s (crowns, bulbs, vertebrae, skulls): icosahedron, jittered;
 *  - `box` centre c, size s, yaw (slabs, houses, bergs);
 *  - `cone` base a → tip b, radius r0 (crystal tips, needle tips);
 *  - `lathe` profile pairs [r, y, …] around the axis at c (mushroom caps);
 *  - `torus` centre c, radius s[0], tube s[1] (decks, rings).
 * `seg` = radial segments at the near band (mid ≈ half, far = the minimum, `minor` parts only near), `col` = gets a
 * collider near the player (default: tubes, cones, boxes, blobs, lathes; never minor parts), `glow` 0..1 = night
 * emissive (× vertex colour). Every model also names its `glowAt` (one far glow point for the whole giant at night).
 * B-specs add models with `registerGiantModel` (a def file is imported by both threads) and rules in `def.giants`.
 */
export type V3 = [number, number, number];
export interface GiantPart {
  k: 'tube' | 'blob' | 'box' | 'cone' | 'lathe' | 'torus';
  a?: V3;
  b?: V3;
  r0?: number;
  r1?: number;
  c?: V3;
  s?: V3;
  yaw?: number;
  /** Lathe profile: r, y pairs (y relative to c). */
  prof?: number[];
  seg?: number;
  color: Hex;
  glow?: number;
  jitter?: number;
  minor?: boolean;
  col?: boolean;
  /** B13: a crystal surface (glossy facets, sun sparkle, inner glow at dusk, resonance pulses). */
  crystal?: boolean;
}
export interface GiantModel {
  /** Height at scale 1 (m). */
  height: number;
  /** Footprint (base) radius at scale 1 (m). */
  radius: number;
  parts: GiantPart[];
  /** Night glow point (model space) and its colour / size (m at scale 1). */
  glowAt?: V3;
  glowColor?: Hex;
  glowSize?: number;
  /** D01 material and the collider surface (sounds / fx). */
  material: 'wood' | 'stone' | 'crystal' | 'bone' | 'ice' | 'concrete' | 'neon' | 'soft';
  surface: 'wood' | 'rock' | 'glass' | 'snow' | 'concrete' | 'foliage';
  /** Fallen-tree look: lies this much lower than the topple pivot (m, the trunk radius). */
  lieDrop?: number;
  /** W04-b · D03 column for `fell` giants (default: `columnOf`). */
  column?: GiantColumn;
}

/**
 * W04-b · how a `fell` giant breaks in D03 (`ctx.collapse.register`): stacked segments along the model's +Y axis.
 * `y` = the breaks in model space (ascending, metres at scale 1): segment 0 = the stump (stays standing), segment 1 =
 * the felling notch (what `giant fell` blows out: the trunk drops onto the stump, then topples), then the trunk
 * pieces; the last one carries the crown. `half` = each segment's box half extents [x, z] (model space, yawed with
 * the giant): D01 parts, D03's crush sweep, ground contact and landed colliders. Keep the falling part's boxes slimmer
 * than tall / 1.2 (D03 drops wide blocks instead of toppling them). The visuals are NOT split: every rigid block draws
 * the whole model clipped to its height range (giant material `aInst.zw`).
 */
export interface GiantColumn {
  y: number[];
  half: [number, number][];
}

/** The model's D03 column (its own, else a generic stump / notch / three trunk pieces from height + radius). */
export function columnOf(m: GiantModel): GiantColumn {
  if (m.column) return m.column;
  const H = m.height;
  const R = m.radius;
  const y = [-0.03 * H, 0.04 * H, 0.065 * H, 0.35 * H, 0.65 * H, 1.0 * H];
  const half: [number, number][] = [];
  for (let i = 0; i + 1 < y.length; i++) {
    const r = R * (1 - 0.55 * Math.max(0, (y[i] + y[i + 1]) / 2 / H));
    half.push([r, r]);
  }
  return { y, half };
}

/** Deterministic little PRNG for model layout (same model everywhere). */
function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const GOLDEN = 2.399963;

/** Titan tree (B16): 3 km, buttress roots, 8 km-long limbs, cloud-high crown blobs, a canopy city ring deck. */
function titanTree(neon: boolean): GiantModel {
  const H = neon ? 2400 : 3000;
  const k = H / 3000;
  const rnd = prng(neon ? 2604 : 1604);
  const bark = neon ? 0x1f2a40 : 0x6a4a32;
  const barkDeep = neon ? 0x141c2e : 0x4a3222;
  const root = neon ? 0x182238 : 0x5a3e2a;
  const leaf = neon ? [0xff4fd8, 0xb04fff, 0x4ff0ff] : [0x3f8a3a, 0x6ab04a, 0x2a5a2e];
  const parts: GiantPart[] = [];
  // trunk: 6 stacked tapering sections, slight wander
  const ys = [0, 500, 1000, 1500, 1950, 2350, 2700].map((y) => y * k);
  const rs = [135, 118, 100, 82, 64, 46, 24].map((r) => r * k);
  let px = 0;
  let pz = 0;
  for (let i = 0; i < 6; i++) {
    const nx = px + (rnd() - 0.5) * 30 * k;
    const nz = pz + (rnd() - 0.5) * 30 * k;
    parts.push({ k: 'tube', a: [px, ys[i] - (i ? 4 : 30), pz], b: [nx, ys[i + 1] + 4, nz], r0: rs[i], r1: rs[i + 1], seg: 12, color: i % 2 ? bark : barkDeep, jitter: 0.1 });
    px = nx;
    pz = nz;
  }
  // buttress roots arching out like bridges
  for (let i = 0; i < 6; i++) {
    const a = i * (Math.PI / 3) + rnd() * 0.4;
    const L = (330 + rnd() * 120) * k;
    parts.push({ k: 'tube', a: [Math.cos(a) * L, -12 * k, Math.sin(a) * L], b: [Math.cos(a) * 80 * k, 280 * k, Math.sin(a) * 80 * k], r0: 38 * k, r1: 70 * k, seg: 6, color: root, jitter: 0.12 });
  }
  // limbs (golden angle), crown blobs at their ends
  const nL = 8;
  for (let i = 0; i < nL; i++) {
    const a = i * GOLDEN + 0.3;
    const y = (1350 + (i / (nL - 1)) * 1150) * k;
    const L = (1150 - (i / (nL - 1)) * 450 + rnd() * 120) * k;
    const up = 0.45 + rnd() * 0.3;
    const ex = Math.cos(a) * L;
    const ez = Math.sin(a) * L;
    const ey = y + L * up;
    parts.push({ k: 'tube', a: [0, y, 0], b: [ex, ey, ez], r0: (52 - i * 3) * k, r1: 16 * k, seg: 7, color: bark, jitter: 0.08 });
    const br = (300 - i * 12 + rnd() * 90) * k;
    parts.push({ k: 'blob', c: [ex, ey + br * 0.25, ez], s: [br, br * 0.62, br], seg: 1, color: leaf[i % 3], jitter: 0.25, glow: neon ? 0.85 : 0 });
  }
  // the crown top
  for (let i = 0; i < 3; i++) {
    const a = i * 2.1 + 0.5;
    const br = (380 + rnd() * 80) * k;
    parts.push({ k: 'blob', c: [Math.cos(a) * 180 * k, 2800 * k, Math.sin(a) * 180 * k], s: [br, br * 0.7, br], seg: 1, color: leaf[(i + 1) % 3], jitter: 0.25, glow: neon ? 0.85 : 0 });
  }
  if (neon) {
    // glowing veins climbing the trunk
    for (let i = 0; i < 5; i++) {
      const a = i * 1.257;
      const r = 118 * k;
      parts.push({ k: 'tube', a: [Math.cos(a) * r, 0, Math.sin(a) * r], b: [Math.cos(a + 0.6) * 40 * k, 2400 * k, Math.sin(a + 0.6) * 40 * k], r0: 6 * k, r1: 3 * k, seg: 4, color: 0x4ff0ff, glow: 1, minor: true, col: false });
    }
  } else {
    // the canopy city: a ring deck around the trunk with towers lit warm at night
    const dy = 1860 * k;
    parts.push({ k: 'torus', c: [0, dy, 0], s: [175 * k, 26 * k, 0], seg: 28, color: 0xb8a58a, minor: true, col: false });
    for (let i = 0; i < 12; i++) {
      const a = i * 0.5236 + rnd() * 0.2;
      const r = 175 * k;
      const h = (40 + rnd() * 90) * k;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      parts.push({ k: 'box', c: [x, dy + 20 * k + h / 2, z], s: [34 * k, h, 34 * k], yaw: -a, color: 0xf0e8d8, glow: 0.7, minor: true, col: false });
      parts.push({ k: 'box', c: [x, dy + 20 * k + h + 5 * k, z], s: [38 * k, 10 * k, 38 * k], yaw: -a, color: 0xc8643a, minor: true, col: false });
    }
  }
  return {
    height: H,
    radius: 135 * k,
    parts,
    glowAt: neon ? [0, 2700 * k, 0] : [0, 1900 * k, 0],
    glowColor: neon ? 0xff4fd8 : 0xffd08a,
    glowSize: neon ? 900 : 420,
    material: 'wood',
    surface: 'wood',
    lieDrop: 100 * k,
    // stump, 60 m notch, 4 trunk pieces, the crown (D03 settles every landed piece on its own box: a crown box much
    // thicker than the trunk would leave a step at the joint, so it stays slim and the foliage sinks into the ground)
    column: {
      y: [-30, 50, 110, 700, 1250, 1800, 2300, 3300].map((v) => v * k),
      half: ([[135, 135], [132, 132], [120, 120], [101, 101], [81, 81], [60, 60], [90, 90]] as [number, number][]).map(([a, b]) => [a * k, b * k] as [number, number]),
    },
  };
}

/** Giant parasol mushroom (B12): 260 m, a red cap with glowing spots. */
function parasol(): GiantModel {
  const rnd = prng(1201);
  const stem = 0xefe4cf;
  const parts: GiantPart[] = [
    { k: 'blob', c: [0, 8, 0], s: [26, 16, 26], seg: 1, color: 0xe6d8bc, jitter: 0.2 },
    { k: 'tube', a: [0, 0, 0], b: [6, 92, 3], r0: 17, r1: 13.5, seg: 10, color: stem, jitter: 0.06 },
    { k: 'tube', a: [6, 90, 3], b: [10, 172, -4], r0: 13.5, r1: 11.5, seg: 10, color: stem, jitter: 0.06 },
    { k: 'tube', a: [10, 170, -4], b: [8, 226, 0], r0: 11.5, r1: 10, seg: 10, color: stem, jitter: 0.06 },
    { k: 'torus', c: [9, 150, -2], s: [15, 4, 0], seg: 14, color: 0xf6efe0, minor: true, col: false },
    // cap: dome (top) + gill underside
    { k: 'lathe', c: [8, 222, 0], prof: [0, 42, 36, 39, 66, 30, 90, 15, 106, -2, 102, -9], seg: 16, color: 0xc84a3e, jitter: 0.04 },
    { k: 'lathe', c: [8, 222, 0], prof: [102, -9, 64, -7, 14, -3, 0, -3], seg: 16, color: 0xf0dcc8, col: false },
  ];
  for (let i = 0; i < 9; i++) {
    const a = i * GOLDEN;
    const r = 18 + rnd() * 70;
    const y = 222 + 42 * Math.max(0, 1 - Math.pow(r / 106, 2)) * 0.95;
    const sz = 6 + rnd() * 7;
    parts.push({ k: 'blob', c: [8 + Math.cos(a) * r, y, Math.sin(a) * r], s: [sz, sz * 0.4, sz], seg: 0, color: 0xfaf4ea, glow: 0.55, minor: true, col: false });
  }
  return {
    height: 266,
    radius: 17,
    parts,
    glowAt: [8, 250, 0],
    glowColor: 0xffa6e0,
    glowSize: 160,
    material: 'soft',
    surface: 'foliage',
    lieDrop: 10,
    // bulb stump, notch, three stem pieces, the cap (a slim box: D03 must topple it, not drop it, and a landed cap
    // must not prop its piece far above the stem's)
    column: { y: [-8, 6, 16, 80, 150, 205, 270], half: [[26, 26], [17, 17], [16.5, 16.5], [13, 13], [11.5, 11.5], [30, 30]] },
  };
}

/**
 * B13 · one hexagonal crystal prism (seg 6) from a base point along a leaning axis: a deep-coloured foot, a bright
 * body tapering a little, a pale pointed tip. `col`: colliders for the body + tip too (the big ones), else the foot only.
 */
const CR_PAL: [number, number, number][] = [
  [0x1fa8d0, 0x5ff0ff, 0xd8fbff], // cyan
  [0xa01f9a, 0xff4fd8, 0xffd8f6], // magenta
  [0x5a3ad0, 0x8a5aff, 0xe8dcff], // violet
  [0x8ab8d8, 0xf0f6ff, 0xffffff], // quartz
];
export function prism(parts: GiantPart[], bx: number, bz: number, yaw: number, tilt: number, L: number, r: number, pal: number, col: boolean): void {
  const [deep, body, tip] = CR_PAL[pal % CR_PAL.length];
  const sx = Math.sin(tilt) * Math.cos(yaw);
  const sz = Math.sin(tilt) * Math.sin(yaw);
  const sy = Math.cos(tilt);
  const at = (t: number): V3 => [bx + sx * t, sy * t, bz + sz * t];
  const sink = Math.min(18, r * 1.4);
  parts.push({ k: 'tube', a: at(-sink), b: at(L * 0.42), r0: r, r1: r * 0.97, seg: 6, color: deep, glow: 0.32, crystal: true });
  parts.push({ k: 'tube', a: at(L * 0.42 - 0.5), b: at(L), r0: r * 0.97, r1: r * 0.9, seg: 6, color: body, glow: 0.5, crystal: true, col });
  parts.push({ k: 'cone', a: at(L - 0.5), b: at(L + r * 2.4), r0: r * 0.9, seg: 6, color: tip, glow: 0.75, crystal: true, col });
}

/**
 * Crystal colossus (B13): a cluster of seven hexagonal prisms (60–300 m at scale 1) leaning 5–35° out of a quartz
 * mound, cyan / magenta / violet / quartz, glowing from inside at dusk and at night. Shatters (the live module
 * src/features/biome-crystals turns it into the shard rain + resonance chain).
 */
function colossus(): GiantModel {
  const rnd = prng(1301);
  const parts: GiantPart[] = [{ k: 'blob', c: [0, -6, 0], s: [62, 22, 56], seg: 1, color: 0xc8c4d4, jitter: 0.3, col: false }];
  prism(parts, 0, 0, 0.6, 0.09, 300, 22, 0, true);
  const L = [220, 170, 140, 110, 85, 60];
  for (let i = 0; i < L.length; i++) {
    const a = i * GOLDEN + 0.4;
    const d = 16 + rnd() * 22;
    prism(parts, Math.cos(a) * d, Math.sin(a) * d, a + (rnd() - 0.5) * 0.5, 0.2 + rnd() * 0.42, L[i], 17 - i * 1.6, i + 1, i < 2);
  }
  return { height: 352, radius: 58, parts, glowAt: [0, 300, 0], glowColor: 0x9af4ff, glowSize: 200, material: 'crystal', surface: 'glass', lieDrop: 30 };
}

/** B13 · a single crystal spire (150–260 m): one tall violet-cyan prism and two small ones at its foot. */
function crystalNeedle(): GiantModel {
  const parts: GiantPart[] = [{ k: 'blob', c: [0, -4, 0], s: [30, 12, 28], seg: 1, color: 0xc8c4d4, jitter: 0.3, col: false }];
  prism(parts, 0, 0, 1.1, 0.07, 200, 16, 2, true);
  prism(parts, 14, 8, 0.5, 0.45, 42, 6.5, 0, false);
  prism(parts, -12, -9, 3.6, 0.55, 30, 5, 1, false);
  return { height: 238, radius: 22, parts, glowAt: [0, 210, 0], glowColor: 0xb89aff, glowSize: 120, material: 'crystal', surface: 'glass', lieDrop: 12 };
}

/** B13 · a house-size crystal cluster (20–60 m): the dense middle size that carries a resonance chain across a valley. */
function crystalTower(): GiantModel {
  const rnd = prng(1303);
  const parts: GiantPart[] = [{ k: 'blob', c: [0, -2, 0], s: [12, 5, 11], seg: 0, color: 0xd8d4e4, jitter: 0.3, col: false, minor: true }];
  prism(parts, 0, 0, 0.3, 0.12, 40, 6, rnd() < 0.5 ? 0 : 1, true);
  for (let i = 0; i < 3; i++) {
    const a = i * 2.1 + rnd();
    prism(parts, Math.cos(a) * 6, Math.sin(a) * 6, a, 0.35 + rnd() * 0.35, 26 - i * 6, 4.2 - i * 0.7, i + 1, false);
  }
  return { height: 48, radius: 9, parts, glowAt: [0, 40, 0], glowColor: 0x9af4ff, glowSize: 40, material: 'crystal', surface: 'glass', lieDrop: 4 };
}

/** Bone giant (B17): a 900 m skeleton, spine arch, ribs and a skull, half sunk in the waste. */
function ribGiant(): GiantModel {
  const bone = 0xe8dcc0;
  const shade = 0xc8b89a;
  const parts: GiantPart[] = [];
  const spineY = (x: number) => 380 + 140 * Math.cos((x / 900) * 1.4);
  for (let i = 0; i < 9; i++) {
    const x = -800 + i * 200;
    parts.push({ k: 'blob', c: [x, spineY(x), 0], s: [70, 60, 60], seg: 1, color: i % 2 ? bone : shade, jitter: 0.18 });
  }
  for (let i = 0; i < 7; i++) {
    const x = -500 + i * 150;
    const y0 = spineY(x);
    for (const side of [-1, 1]) {
      const pts: V3[] = [[x, y0, 0], [x + 20, y0 + 120, side * 200], [x + 40, y0 - 60, side * 380], [x + 50, -20, side * 420]];
      for (let s = 0; s < 3; s++) parts.push({ k: 'tube', a: pts[s], b: pts[s + 1], r0: 26 - s * 4, r1: 22 - s * 4, seg: 7, color: bone, jitter: 0.06 });
    }
  }
  // skull + jaw at the head end
  parts.push({ k: 'blob', c: [1000, 300, 0], s: [240, 190, 200], seg: 1, color: bone, jitter: 0.15 });
  parts.push({ k: 'blob', c: [1150, 360, -110], s: [40, 40, 40], seg: 0, color: 0x3a3028, minor: true, col: false });
  parts.push({ k: 'blob', c: [1150, 360, 110], s: [40, 40, 40], seg: 0, color: 0x3a3028, minor: true, col: false });
  parts.push({ k: 'tube', a: [930, 120, 0], b: [1260, 40, 0], r0: 70, r1: 50, seg: 7, color: shade, jitter: 0.1 });
  return { height: 900, radius: 420, parts, glowAt: [1000, 420, 0], glowColor: 0xffe2a6, glowSize: 120, material: 'bone', surface: 'rock', lieDrop: 60 };
}

/** Granite sentinel (B04): an 800 m needle of rock with a snow cap. */
function sentinel(): GiantModel {
  const rnd = prng(401);
  const parts: GiantPart[] = [];
  const ys = [0, 250, 480, 650, 780];
  const rs = [72, 60, 47, 32, 14];
  let px = 0;
  let pz = 0;
  for (let i = 0; i < 4; i++) {
    const nx = px + (rnd() - 0.5) * 26;
    const nz = pz + (rnd() - 0.5) * 26;
    parts.push({ k: 'tube', a: [px, ys[i] - (i ? 3 : 40), pz], b: [nx, ys[i + 1] + 3, nz], r0: rs[i], r1: rs[i + 1], seg: 7, color: i % 2 ? 0x8a8a92 : 0x74747c, jitter: 0.22 });
    px = nx;
    pz = nz;
  }
  parts.push({ k: 'cone', a: [px, 780, pz], b: [px + 4, 830, pz - 3], r0: 15, seg: 7, color: 0xf2f6fa, jitter: 0.15 });
  parts.push({ k: 'blob', c: [px * 0.6, 640, pz * 0.6], s: [34, 10, 34], seg: 0, color: 0xeef4f8, minor: true, col: false });
  return {
    height: 830,
    radius: 72,
    parts,
    material: 'stone',
    surface: 'rock',
    lieDrop: 40,
    column: { y: [-40, 25, 45, 250, 480, 650, 835], half: [[72, 72], [70, 70], [66, 66], [54, 54], [40, 40], [22, 22]] },
  };
}

/** Tabular iceberg (B08): a 420 m table of ice on the sea (80 m above the water). */
function berg(): GiantModel {
  return {
    height: 80,
    radius: 200,
    parts: [
      { k: 'box', c: [0, 25, 0], s: [420, 110, 300], color: 0xeaf6ff, jitter: 0.12 },
      { k: 'box', c: [150, 20, 120], s: [140, 90, 110], yaw: 0.4, color: 0xd6ecfa, jitter: 0.15, minor: true },
      { k: 'box', c: [-170, 12, -90], s: [110, 70, 120], yaw: -0.3, color: 0xcfe6f5, jitter: 0.15, minor: true },
    ],
    material: 'ice',
    surface: 'snow',
    lieDrop: 0,
  };
}

/** Monolith (B19): a 1.5 km black slab with glowing seams. */
function monolith(): GiantModel {
  return {
    height: 1500,
    radius: 160,
    parts: [
      { k: 'box', c: [0, 740, 0], s: [320, 1500, 70], color: 0x1c1c22 },
      { k: 'box', c: [0, 400, 0], s: [326, 7, 74], color: 0x6af0ff, glow: 1, col: false },
      { k: 'box', c: [0, 800, 0], s: [326, 7, 74], color: 0x6af0ff, glow: 1, col: false },
      { k: 'box', c: [0, 1200, 0], s: [326, 7, 74], color: 0x6af0ff, glow: 1, col: false },
    ],
    glowAt: [0, 1500, 0],
    glowColor: 0x6af0ff,
    glowSize: 260,
    material: 'concrete',
    surface: 'concrete',
    lieDrop: 35,
    column: { y: [-10, 45, 80, 450, 820, 1190, 1500], half: [[160, 35], [160, 35], [160, 35], [160, 35], [160, 35], [160, 35]] },
  };
}

export const GIANT_MODELS: Record<string, GiantModel> = {
  titanTree: titanTree(false),
  neonTitan: titanTree(true),
  parasol: parasol(),
  colossus: colossus(),
  crystalNeedle: crystalNeedle(),
  crystalTower: crystalTower(),
  ribGiant: ribGiant(),
  sentinel: sentinel(),
  berg: berg(),
  monolith: monolith(),
};

/** B-specs: add a giant model (call it at import time in a def file or a builder: both threads import those). */
export function registerGiantModel(key: string, m: GiantModel): void {
  GIANT_MODELS[key] = m;
}

/**
 * W04 giant rules, one per biome that has giants (W04-b: the defs own them now, `giants: [GIANT_RULES.x]`; an owner
 * replaces / extends its list or sets `giants: []`). Cells / chances / heights from the B-specs (mushrooms 600 m,
 * crystal colossi 900 m, bone giants 5 km) + two of W04's own: granite sentinels in the alps (a horizon from home: ring
 * 1 starts 40 km north) and bergs in arctic seas; monoliths stand in for B19 until its walls land. B16's titans are
 * T4's live module (src/features/biome-titans), so `titanTree` has no rule (the model stays for registerFarModel /
 * tools). `fell` giants topple through D03 (`ctx.collapse`) when it is there.
 */
export const GIANT_RULES = {
  neonTitan: { model: 'neonTitan', cell: 3000, chance: 0.7, scale: [0.6, 1.15], collider: 'segments', breaks: 'fell', hp: 300000, glow: 0xff4fd8 },
  // B12: cell 600 / chance 0.75 / bounce 0.92 per spec; reach 16 km keeps the dense forest's job + far band cheap
  parasol: { model: 'parasol', cell: 600, chance: 0.75, scale: [0.4, 1.5], collider: 'segments', breaks: 'fell', hp: 30000, bounce: 0.92, glow: 0xffa6e0, glowShare: 0.6, reach: 16000 },
  // B13: brittle (the live module also shatters any colossus a blast reaches at its foot), drawn to 30 km
  colossus: { model: 'colossus', cell: 900, chance: 0.7, scale: [0.4, 0.95], collider: 'segments', breaks: 'shatter', hp: 6000, glow: 0x9af4ff, glowShare: 0.8, reach: 30000 },
  ribGiant: { model: 'ribGiant', cell: 5000, chance: 0.85, scale: [0.6, 1.4], collider: 'segments', breaks: 'shatter', hp: 150000, slope: 0.35 },
  sentinel: { model: 'sentinel', cell: 4000, chance: 0.45, scale: [0.6, 1.4], collider: 'segments', breaks: 'fell', hp: 200000, slope: 1.4 },
  berg: { model: 'berg', cell: 2500, chance: 0.5, scale: [0.7, 1.5], collider: 'segments', breaks: 'shatter', hp: 80000, on: 'sea' },
  monolith: { model: 'monolith', cell: 6000, chance: 0.5, scale: [0.6, 1.3], collider: 'segments', breaks: 'fell', hp: 500000, glow: 0x6af0ff },
} satisfies Record<string, GiantRule>;
