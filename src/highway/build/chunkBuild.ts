import type { ColliderKind, SurfaceMaterial } from '../../core/Physics';
import { hash32 } from '../../core/rng';
import { CONFIG } from '../../config';
import { K_BRIDGE, K_GALLERY, K_ROAD, K_TUNNEL, VISTA_OFF, VISTA_R, laneStart, laneWOf, lanesAt, outerOf, pylonHeightOf, isSuspension, type EdgeRoute } from '../net/route';
import { PARK, type Kicker, type Layby, type MegaJump, type RestStop } from '../net/features';
import { isMinor } from '../net/lattice';
import { teeDirsAt } from '../net/country';
import { knotRailGap } from '../net/knot';
import { worksRailGap } from '../net/works';
import { tollRailGap } from '../net/tollgate';
import { tubeLiningRow } from '../net/seatube';
import { spurDirsAt } from '../net/spurs';
import { CHAIN_BRIDGE, chainHeightAt, LOOK_VARIANT, NEON_FORK, NEON_KIND_LAMP, NEON_KIND_PAVE, NEON_KIND_SOLID, NEON_KIND_TUBE, NEON_MINOR, NEON_VARIANT, mixHex, roadStyle, type RoadStyle } from '../style/styles';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { GeoBuf, rgb } from './GeoBuf';
import type { SignAtlas } from './materials';
import { CABLE_TAG, PIER_TAG, SUP_ANCHOR, bridgePlanOf, chunkHasPieces, type BridgePlan } from '../net/bridgePlan';
import { len2, len3 } from '../../core/math';
import { townNearJunction, townSiteForRoute, townWindowForRoute } from '../../features/towns/gen';

/**
 * Builds one streamed highway chunk (samples i0..i1 of an edge route): flat-shaded vertex-coloured geometry for the
 * shared road material, emissive lamp / tunnel-light / flashing-arrow geometry, textured sign panels and collider
 * specs (road trimesh, barrier/rail/wall/pier cuboids, ramp hulls). All positions ABSOLUTE (GeoBuf stores them
 * relative to the chunk anchor). Seams: the boundary rows of adjacent chunks use the identical route samples.
 */

export interface ColTag {
  kind: ColliderKind;
  material: SurfaceMaterial;
}
export type ColliderSpec = (
  | { type: 'trimesh'; verts: number[]; idx: number[]; tag: ColTag }
  | { type: 'cuboid'; c: [number, number, number]; h: [number, number, number]; fx: number; fz: number; pitch: number; tag: ColTag }
  | { type: 'hull'; pts: number[]; tag: ColTag }
) & {
  /** S08: breakable bridge piece / pier tag (bridgePlan.ts): the collider goes off while that piece falls */
  seg?: number;
};

export interface AmbientSpotSpec {
  x: number;
  y: number;
  z: number;
  radius: number;
  count: number;
  benches: { x: number; y: number; z: number; yaw: number }[];
}

/** S07: a gas station forecourt (ABSOLUTE ground centre, unit road direction f, unit outward o): a chain site. */
export interface GasSpec {
  id: string;
  x: number;
  y: number;
  z: number;
  fx: number;
  fz: number;
  ox: number;
  oz: number;
  name: string;
}

export interface ChunkOut {
  main: GeoBuf;
  lamp: GeoBuf;
  tun: GeoBuf;
  sign: GeoBuf;
  flash: GeoBuf;
  /** R02 neon roads: glass pavement + light tubes + neon lamps (the `neon` material, per-vertex `aNeon`); empty otherwise */
  neon: GeoBuf;
  cols: ColliderSpec[];
  ambient: AmbientSpotSpec[];
  /** S07: gas station forecourts (the chain feature builds canopy, pumps and the buried tank as a chain site). */
  gas: GasSpec[];
  /** S08: main / neon / lamp geometry carries per-vertex bridge piece tags (GeoBuf.tagArray) */
  tagged: boolean;
}

// ───────────────────────────── palette (linear RGB) ─────────────────────────────
const C_ASPH = rgb(0x4a4d57);
const C_SHOULDER = rgb(0x5b5d66);
const C_ASPH_C = rgb(0x565962); // R01 country roads: a little lighter, older asphalt
const C_SHOULDER_C = rgb(0x6a6a6c);
const C_FORK = rgb(0x50535c);
const C_LINE = rgb(0xf1efe6);
const C_LINE_Y = rgb(0xead07a);
const C_MEDIAN = rgb(0xb9b4aa);
const C_VERGE = rgb(0xa29a86);
const C_SKIRT = rgb(0x8d8b6a);
const C_JERSEY = rgb(0xd2cdc2);
const C_JERSEY_TOP = rgb(0xe6e1d6);
const C_RAIL = rgb(0xc3cad1);
const C_RAIL_DARK = rgb(0x8e959c);
const C_POST = rgb(0x7c838a);
const C_WHITE = rgb(0xf4f4f0);
const C_BLACK = rgb(0x2a2a30);
const C_ORANGE = rgb(0xff8a3a);
const C_YELLOW = rgb(0xf6c431);
const C_PARAPET = rgb(0xefe6d2);
const C_FASCIA = rgb(0xffb38a);
const C_FASCIA_SEA = rgb(0xff8f7e);
const C_DECK_UNDER = rgb(0x9a958c);
const C_PIER = rgb(0xdcd5c6);
const C_PIER_WET = rgb(0x8f8a80);
const C_TUN_WALL = rgb(0x8a8a90);
const C_TUN_TILE = rgb(0xcfd6d8);
const C_TUN_CEIL = rgb(0x46454e);
const C_PORTAL = rgb(0xf3e6cf);
const C_PORTAL_TRIM = rgb(0xff7a6b);
const C_PORTAL_SAND = rgb(0xf3dcb2);
const C_GAL_ROOF = rgb(0xcfc8b8);
const C_STEEL = rgb(0x6f7985);
const C_SIGN_GREEN = rgb(0x2f7a59);
const C_SIGN_BLUE = rgb(0x2b5fa8);
const C_GRASS = rgb(0x7fae62);
const C_TRUNK = rgb(0x7a5a3c);
const C_LEAF = rgb(0x4f9a5a);
const C_LEAF2 = rgb(0x67b26a);
const C_MINT = rgb(0x9ee0c8);
const C_PEACH = rgb(0xffb38a);
const C_CORAL = rgb(0xff7a6b);
const C_CREAM = rgb(0xfff4e0);
const C_GLASS = rgb(0x3d5f7a);
const C_WOOD = rgb(0xb98a5a);
const C_PYLON = rgb(0xf1eadc);
const C_PYLON_SHADE = rgb(0xd9d0bf);
const C_CABLE = rgb(0xe8edf1);
const C_SIGN_BROWN = rgb(0x6e4426); // R01-c: tourist-attraction boards (viewpoints at wonders / landmarks)
const KICK_COL: [number, number, number][] = [rgb(0xcfc8bb), rgb(0x7f8fa6), rgb(0xa07a52), rgb(0xc4935e)];
const KICK_SIDE: [number, number, number][] = [rgb(0xb4ad9f), rgb(0x5f6d82), rgb(0x86643f), rgb(0x9c7144)];
const KICK_MAT: SurfaceMaterial[] = ['concrete', 'metal', 'dirt', 'wood'];

// ───────────────────────────── R02 · per-style palette ─────────────────────────────
type C3 = [number, number, number];
/** The colours a road style changes (structures, pavement patches). Default = the C_ constants themselves (the
 * builders compare some of them by identity). */
interface Pal {
  /** lanes / shoulders / fork zones / median strip of painted highways (R02: per style) */
  asph: C3;
  fork: C3;
  median: C3;
  /** edge line / centre line paint (null = none: the lane colour) */
  line: C3 | null;
  lineY: C3 | null;
  /** lamp heads, glowing parts; the pattern's second colour */
  glow: C3;
  accent: C3;
  asphC: C3;
  shoulder: C3;
  verge: C3;
  skirt: C3;
  jersey: C3;
  jerseyTop: C3;
  rail: C3;
  railDark: C3;
  post: C3;
  white: C3;
  parapet: C3;
  fascia: C3;
  fasciaSea: C3;
  deckUnder: C3;
  pier: C3;
  pierWet: C3;
  steel: C3;
}
const PAL_DEFAULT: Pal = {
  asph: C_ASPH, fork: C_FORK, median: C_MEDIAN, line: C_LINE, lineY: C_LINE_Y, glow: rgb(0xfff1dc), accent: C_WHITE,
  asphC: C_ASPH_C, shoulder: C_SHOULDER, verge: C_VERGE, skirt: C_SKIRT, jersey: C_JERSEY, jerseyTop: C_JERSEY_TOP,
  rail: C_RAIL, railDark: C_RAIL_DARK, post: C_POST, white: C_WHITE, parapet: C_PARAPET, fascia: C_FASCIA,
  fasciaSea: C_FASCIA_SEA, deckUnder: C_DECK_UNDER, pier: C_PIER, pierWet: C_PIER_WET, steel: C_STEEL,
};
const palMemo = new Map<string, Pal>();
function palOf(st: RoadStyle, key: string): Pal {
  if (st.id === 'asphalt' && st.look === 'paint' && st.pavement[0] === 0x4a4d57 && st.verge === 0xa29a86) return PAL_DEFAULT;
  let p = palMemo.get(key);
  if (p) return p;
  const neon = st.look === 'neon';
  const s = rgb(st.structure), s2 = mulc(s, neon ? 1.35 : 1.08), s3 = mulc(s, neon ? 0.7 : 0.8);
  const a = rgb(st.pavement[0]);
  const fascia = neon ? s3 : rgb(mixHex(st.structure, st.glow, 0.45));
  const lineOf = (l: RoadStyle['edgeLine']) => (st.markings === 'none' || !l ? null : rgb(l.colour));
  p = {
    asph: a, fork: mulc(a, 1.05), median: rgb(mixHex(st.structure, st.verge, 0.4)), line: lineOf(st.edgeLine), lineY: lineOf(st.centreLine),
    glow: rgb(st.glow), accent: rgb(st.accent),
    asphC: neon ? a : mulc(a, 1.05), shoulder: rgb(st.pavement[1]), verge: rgb(st.shoulder === 'none' ? st.skirt : st.verge), skirt: rgb(st.skirt),
    jersey: s, jerseyTop: s2, rail: s2, railDark: s3, post: s3, white: s, parapet: s, fascia, fasciaSea: fascia,
    deckUnder: s3, pier: s, pierWet: mulc(s, 0.6), steel: s3,
  };
  palMemo.set(key, p);
  return p;
}
const DQ = newNeonDistrict();
/** R02: deck colours when a bridge kind brings its own look onto another style's road */
const C_PLANK = rgb(0x9c6c43);
const C_ICE = rgb(0xa6dcf2);
const C_IRON = rgb(0x3d424a);
const C_SNOW = rgb(0xf4f9fc);
const C_POLE = rgb(0xff6a1a);
/** R02: colour blend length toward a junction's style (m) */
const BLEND = 200;
const PAL_KEYS = ['asph', 'fork', 'median', 'glow', 'accent', 'asphC', 'shoulder', 'verge', 'skirt', 'jersey', 'jerseyTop', 'rail', 'railDark', 'post', 'white', 'parapet', 'fascia', 'fasciaSea', 'deckUnder', 'pier', 'pierWet', 'steel'] as const;
const smooth = (t: number) => t * t * (3 - 2 * t);
/** R02: chain-bridge decks sway (vertex shader) once their parapets / chains are drawn in the styled mesh too */
const CHAIN_SWAY = true;
/** R02: chain-bridge tower height above the deck (m) and the chains' lowest point */
const CHAIN_H = CHAIN_BRIDGE.h;
/** sRGB 0..1 → linear */
const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

const TAG_ROAD: ColTag = { kind: 'road', material: 'asphalt' };
const TAG_CONCRETE: ColTag = { kind: 'staticProp', material: 'concrete' };
const TAG_METAL: ColTag = { kind: 'staticProp', material: 'metal' };
const TAG_BUILDING: ColTag = { kind: 'building', material: 'concrete' };

/** Push quad (a,b,c,d) as two triangles with upward normals (Rapier trimesh / consistent winding). */
function upQuad(verts: number[], idx: number[], a: number, b: number, c: number, d: number): void {
  const ny = (i: number, j: number, k: number) => {
    const ux = verts[3 * j] - verts[3 * i], uz = verts[3 * j + 2] - verts[3 * i + 2];
    const vx = verts[3 * k] - verts[3 * i], vz = verts[3 * k + 2] - verts[3 * i + 2];
    return uz * vx - ux * vz;
  };
  if (ny(a, b, c) >= 0) idx.push(a, b, c);
  else idx.push(a, c, b);
  if (ny(a, c, d) >= 0) idx.push(a, c, d);
  else idx.push(a, d, c);
}

const mulc = (c: ArrayLike<number>, m: number): [number, number, number] => [c[0] * m, c[1] * m, c[2] * m];
/** R02: a scratch palette (row blends). */
function blankPal(): Pal {
  const z = (): C3 => [0, 0, 0];
  return {
    asph: z(), fork: z(), median: z(), line: z(), lineY: z(), glow: z(), accent: z(), asphC: z(), shoulder: z(), verge: z(), skirt: z(),
    jersey: z(), jerseyTop: z(), rail: z(), railDark: z(), post: z(), white: z(), parapet: z(), fascia: z(), fasciaSea: z(),
    deckUnder: z(), pier: z(), pierWet: z(), steel: z(),
  };
}

export class ChunkBuilder {
  readonly out: ChunkOut;
  private r: EdgeRoute;
  private P = new Array(12).fill(0);
  /** R02 (B22): pixel-dash quad scratch */
  private PX = new Array(12).fill(0);
  private t3 = [0, 0, 0];
  private hw: number;
  private a0: number;
  private W: number;
  private salt: number;
  /** R01: country road / spur (2 lanes, no median, guard posts) */
  private minor: boolean;
  private laneW: number;
  private outer: number;
  /** R01: sides (bit 1 = +l, bit 2 = −l) where country T-junctions meet this highway at node A / B */
  private teeA = 0;
  private teeB = 0;
  /** R02: the edge's road style, its palette, neon look (glass + light tubes in `out.neon`) */
  private style: RoadStyle;
  private pal: Pal;
  private neon: boolean;
  /** R02: pattern variant of the pavement in the styled (`out.neon`) mesh, −1 = painted in the road material */
  private variant: number;
  /** R02: the road collider's tag (tyres feel the style's surface) */
  private roadTag: ColTag;
  /** R02 transitions: palettes of the junction styles at A / B (null = same as ours / not near) + the row blend */
  private palA: Pal | null = null;
  private palB: Pal | null = null;
  private blendPal: Pal | null = null;
  /** R02 neon: district colour (linear rgb) per sample row of this chunk, NaN = not computed yet */
  private dcol: Float32Array | null = null;
  private NP = new Array(12).fill(0);
  private NC = new Array(12).fill(0);
  private NE = new Array(16).fill(0);
  /** S08: the route's bridge plan when this chunk holds breakable pieces (null = nothing tagged) */
  private bp: BridgePlan | null = null;

  constructor(r: EdgeRoute, private i0: number, private i1: number, anchor: [number, number, number], private atlas: SignAtlas) {
    this.r = r;
    this.out = {
      main: new GeoBuf(anchor[0], anchor[1], anchor[2]),
      lamp: new GeoBuf(anchor[0], anchor[1], anchor[2]),
      tun: new GeoBuf(anchor[0], anchor[1], anchor[2]),
      sign: new GeoBuf(anchor[0], anchor[1], anchor[2], true),
      flash: new GeoBuf(anchor[0], anchor[1], anchor[2]),
      neon: new GeoBuf(anchor[0], anchor[1], anchor[2], false, true),
      cols: [],
      ambient: [],
      gas: [],
      tagged: false,
    };
    // S08: breakable bridge pieces in this chunk → tag their geometry (main, neon, lamp) and colliders
    const bp = bridgePlanOf(r);
    if (chunkHasPieces(bp, i0, i1)) {
      this.bp = bp;
      this.out.tagged = true;
      this.out.main.enableTags();
      this.out.neon.enableTags();
      this.out.lamp.enableTags();
      this.out.flash.enableTags(); // S08-b: tower beacons fall with their tower
    }
    this.style = roadStyle(r.style);
    this.neon = this.style.look === 'neon';
    this.variant = LOOK_VARIANT[this.style.look] ?? -1;
    this.pal = palOf(this.style, r.style || 'asphalt');
    // R02 transitions: colours blend over 200 m toward the style at each junction (neon keeps its own light)
    if (!this.neon) {
      const sa = r.styleA ?? r.style, sb = r.styleB ?? r.style;
      if (sa !== r.style && i0 * r.ds < BLEND) this.palA = palOf(roadStyle(sa), sa || 'asphalt');
      if (sb !== r.style && r.L - i1 * r.ds < BLEND) this.palB = palOf(roadStyle(sb), sb || 'asphalt');
      if (this.palA === this.pal) this.palA = null;
      if (this.palB === this.pal) this.palB = null;
    }
    this.roadTag = this.style.surface === 'asphalt' ? TAG_ROAD : { kind: 'road', material: this.style.surface };
    if (this.neon) this.dcol = new Float32Array((i1 - i0 + 1) * 3).fill(NaN);
    this.minor = isMinor(r.cls);
    this.laneW = laneWOf(r.cls);
    this.outer = outerOf(r.cls);
    this.a0 = laneStart(r.cls);
    this.hw = this.a0 + r.lanes * this.laneW + this.outer;
    this.W = this.hw + 0.4;
    this.salt = hash32(r.key.length, r.n, Math.round(r.L));
    if (!this.minor) {
      // T-junction gaps (rails / median) only matter for chunks touching a node without a fork zone
      try {
        if (i0 === 0 && r.forkA === 0 && !r.exitA) this.teeA = this.teeSides(r.desc.a.key, 0);
        if (i1 === r.n && r.forkB === 0 && !r.exitB) this.teeB = this.teeSides(r.desc.b.key, r.n);
      } catch {
        /* country lattice unavailable: no gaps */
      }
    }
  }

  private teeSides(nodeKey: string, i: number): number {
    const r = this.r;
    let m = 0;
    // country T-links + (R01-b) site spurs / Narrows approaches that join this highway junction
    for (const list of [teeDirsAt(nodeKey), spurDirsAt(nodeKey)])
      for (const u of list) {
        const side = u.x * -r.tz[i] + u.z * r.tx[i];
        m |= side >= 0 ? 1 : 2;
      }
    return m;
  }
  private teeGap(i: number, side: number, reach: number): boolean {
    if (!this.teeA && !this.teeB) return false;
    const s = this.sOf(i), bit = side > 0 ? 1 : side < 0 ? 2 : 3;
    return (s < reach && (this.teeA & bit) !== 0) || (s > this.r.L - reach && (this.teeB & bit) !== 0);
  }

  // ───────────────────────────── S08 · bridge piece tags ─────────────────────────────
  /** Breakable piece of quad row i (−1 = static road). */
  private pieceOf(i: number): number {
    const bp = this.bp;
    return bp && i >= 0 && i < bp.rowPiece.length ? bp.rowPiece[i] : -1;
  }
  /** Geometry emitted next belongs to tag t (piece id, PIER_TAG + pier, −1 = static). */
  private setTag(t: number): void {
    if (!this.bp) return;
    this.out.main.tag = t;
    this.out.neon.tag = t;
    this.out.lamp.tag = t;
    this.out.flash.tag = t;
  }
  private rowTag(i: number): void {
    if (this.bp) this.setTag(this.pieceOf(i));
  }

  // ───────────────────────────── frame helpers ─────────────────────────────
  private sOf(i: number): number {
    return i * this.r.ds;
  }
  private a2At(i: number): number {
    return this.a0 + lanesAt(this.r, this.sOf(i)) * this.laneW + this.outer;
  }
  private a1At(i: number): number {
    return this.a0 + lanesAt(this.r, this.sOf(i)) * this.laneW;
  }
  /** abs point at sample i, lateral l (+ right of +s), height h above the banked surface. */
  private pt(i: number, l: number, h: number, out: number[], o: number): void {
    const r = this.r;
    out[o] = r.x[i] - r.tz[i] * l;
    out[o + 1] = r.y[i] - r.bank[i] * l + h;
    out[o + 2] = r.z[i] + r.tx[i] * l;
  }
  /** abs point at station s (interpolated). */
  private ptS(s: number, l: number, h: number, out: number[], o: number): void {
    const r = this.r;
    const f = Math.max(0, Math.min(r.n, s / r.ds));
    const i = Math.min(r.n - 1, Math.floor(f));
    const u = f - i;
    let tx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, tz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
    const tl = len2(tx, tz) || 1;
    tx /= tl;
    tz /= tl;
    const bank = r.bank[i] + (r.bank[i + 1] - r.bank[i]) * u;
    out[o] = r.x[i] + (r.x[i + 1] - r.x[i]) * u - tz * l;
    out[o + 1] = r.y[i] + (r.y[i + 1] - r.y[i]) * u - bank * l + h;
    out[o + 2] = r.z[i] + (r.z[i + 1] - r.z[i]) * u + tx * l;
  }
  private tanS(s: number): [number, number] {
    const r = this.r;
    const f = Math.max(0, Math.min(r.n, s / r.ds));
    const i = Math.min(r.n - 1, Math.floor(f));
    const u = f - i;
    const tx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, tz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
    const tl = len2(tx, tz) || 1;
    return [tx / tl, tz / tl];
  }
  private gradeS(s: number): number {
    const r = this.r;
    const i = Math.max(0, Math.min(r.n - 1, Math.floor(s / r.ds)));
    return (r.y[i + 1] - r.y[i]) / r.ds;
  }
  private inFork(i: number): boolean {
    const s = this.sOf(i);
    return s < this.r.forkA || s > this.r.L - this.r.forkB;
  }
  private noMedian(i: number): boolean {
    const s = this.sOf(i);
    return this.inFork(i) || (this.r.exitA && s < 45) || (this.r.exitB && s > this.r.L - 45) || this.teeGap(i, 0, 16);
  }
  private restAt(i: number, side: number): RestStop | null {
    const s = this.sOf(i);
    for (const rs of this.r.features.rest) if (rs.side === side && s >= rs.s0 && s <= rs.s1) return rs;
    return null;
  }
  private megaAt(i: number, side: number): MegaJump | null {
    const s = this.sOf(i);
    for (const m of this.r.features.megas) if (m.side === side && s >= Math.min(m.sA, m.sEnd) && s <= Math.max(m.sA, m.sEnd)) return m;
    return null;
  }
  private jitter(i: number, k: number): number {
    return 0.96 + (hash32(this.salt, i, k) % 1000) / 12500;
  }
  /** segment collider along the road between samples (or stations) at lateral l. */
  private cuboidAlong(sa: number, sb: number, l: number, hc: number, hr: number, hy: number, tag: ColTag, seg = -1): void {
    const A = [0, 0, 0], B = [0, 0, 0];
    this.ptS(sa, l, hc, A, 0);
    this.ptS(sb, l, hc, B, 0);
    const dx = B[0] - A[0], dy = B[1] - A[1], dz = B[2] - A[2];
    const hl = len2(dx, dz);
    if (hl < 0.05) return;
    this.out.cols.push({ type: 'cuboid', c: [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2, (A[2] + B[2]) / 2], h: [hr, hy, hl / 2 + 0.06], fx: dx / hl, fz: dz / hl, pitch: dy / hl, tag, ...(seg >= 0 ? { seg } : {}) });
  }

  // ───────────────────────────── build ─────────────────────────────
  build(): ChunkOut {
    const it = this.buildGen();
    while (!it.next().done) {
      /* drain */
    }
    return this.out;
  }

  /** Time-sliced build: yields between phases (the caller checks its frame budget). */
  *buildGen(): Generator<void, ChunkOut> {
    if (this.minor) {
      yield* this.variant >= 0 ? this.neonCountryPavement() : this.countryPavement();
      yield;
      this.guardPosts();
      this.bridges();
      this.skyPylons();
      yield;
      for (const lb of this.r.features.laybys) if (this.ownsStation((lb.s0 + lb.s1) / 2)) this.layby(lb);
      for (const k of this.r.features.kickers) if (this.ownsStation(k.s)) this.kicker(k); // R05 country kickers
      this.trimPads();
      if (this.r.cls === 'spur') {
        this.vistaEnd();
        this.siteSign();
      }
      if (this.r.cls === 'country') this.townBoards(); // S05-b
      this.roadCollider();
      return this.out;
    }
    yield* this.variant >= 0 ? this.neonPavement() : this.pavement();
    yield;
    this.median();
    this.guardrails();
    yield;
    this.reflectors();
    this.bridges();
    this.skyPylons(); // R01-b: the Halcyon mega-bridge's navigation span
    yield;
    this.tunnels();
    this.galleries();
    this.portals();
    yield;
    this.gantries();
    this.streetlights();
    yield;
    for (const k of this.r.features.kickers) if (this.ownsStation(k.s)) this.kicker(k);
    for (const m of this.r.features.megas) if (this.ownsStation((m.sA + m.sEnd) / 2)) this.mega(m);
    yield;
    for (const rs of this.r.features.rest) if (this.ownsStation((rs.s0 + rs.s1) / 2)) this.restStop(rs);
    this.roadCollider();
    return this.out;
  }

  private ownsStation(s: number): boolean {
    const i = Math.round(s / this.r.ds);
    return i >= this.i0 && (i < this.i1 || (this.i1 === this.r.n && i <= this.i1));
  }

  // ───────────────────────────── pavement & markings ─────────────────────────────
  private *pavement(): Generator<void, void> {
    const r = this.r, C = CONFIG.highway, P = this.P, g = this.out.main;
    const K = r.lanes;
    const w = C.laneW;
    const mh = C.medianHalf;
    const cols = (i: number): { b: number[]; h: number[] } => {
      const a1 = this.a1At(i), a2 = this.a2At(i);
      const b = [mh, this.a0 - 0.1, this.a0 + 0.1];
      for (let k = 1; k < K; k++) {
        b.push(Math.min(a1 - 0.14, this.a0 + k * w - 0.075), Math.min(a1 - 0.12, this.a0 + k * w + 0.075));
      }
      b.push(a1 - 0.1, a1 + 0.1, a2, a2 + 0.7, a2 + 3.6);
      const h = b.map(() => 0);
      h[h.length - 2] = this.bermH();
      h[h.length - 1] = -2.3;
      // R02: corrugated dirt (visual only): the lane columns ride a slow washboard
      const cg = this.style.corrugation ?? 0;
      if (cg > 0) for (let q = 1; q < h.length - 3; q++) h[q] = cg * (i % 2 === 0 ? 0.5 : -0.5);
      return { b, h };
    };
    for (let i = this.i0; i < this.i1; i++) {
      // R02: plank / ice decks on bridges are drawn by the styled road material
      if (this.deckVar(i) >= 0) {
        this.styledRow(i);
        continue;
      }
      const pal = this.rowPal(i); // R02: blended toward the junction styles near the ends
      const lineE = pal.line ?? pal.asph, lineC = pal.lineY ?? pal.asph;
      const A = cols(i), B = cols(i + 1);
      const s = (this.sOf(i) + this.sOf(i + 1)) / 2;
      const fork = this.inFork(i) || this.inFork(i + 1);
      const kind = r.kind[i] === r.kind[i + 1] ? r.kind[i] : Math.max(r.kind[i], r.kind[i + 1]);
      const dim = kind === K_TUNNEL ? 0.55 : kind === K_GALLERY ? 0.75 : 1;
      const jit = fork ? 1 : this.jit(i, 0);
      const px = this.style.dash === 'pixels'; // R02 (B22): separators drawn as square pixels after the columns
      const dashOn = !px && ((s % 18) + 18) % 18 < 6;
      const nLanes = lanesAt(r, s);
      if ((i - this.i0) % 16 === 15) yield;
      this.rowTag(i); // S08
      // median strip
      this.pt(i, -mh, 0, P, 0);
      this.pt(i, mh, 0, P, 3);
      this.pt(i + 1, mh, 0, P, 6);
      this.pt(i + 1, -mh, 0, P, 9);
      g.quad(P, mulc(fork ? pal.fork : pal.median, dim));
      for (const side of [1, -1]) {
        const rest = this.restAt(i, side) || this.restAt(i + 1, side);
        const mega = this.megaAt(i, side) || this.megaAt(i + 1, side);
        const nq = A.b.length - 1;
        for (let q = 0; q < nq; q++) {
          // column colour
          let c: ArrayLike<number>;
          const isVerge = q === nq - 2, isSkirt = q === nq - 1;
          if (isVerge || isSkirt) {
            if (kind === K_BRIDGE || kind === K_TUNNEL || kind === K_GALLERY || rest || mega || tollRailGap(r, s)) continue; // (T5-N08: the toll plaza pavement covers the verge)
            c = isVerge ? pal.verge : pal.skirt;
          } else if (fork) c = pal.fork;
          else if (q === 0 || q === nq - 3) c = pal.shoulder;
          else if (q === 1) c = lineC;
          else if (q === nq - 4) c = lineE;
          else {
            const k = q - 2; // 0 lane, 1 sep, 2 lane, …
            if (k % 2 === 1) {
              const sepIdx = (k + 1) / 2;
              c = dashOn && nLanes >= sepIdx + 0.9 ? lineE : pal.asph;
            } else c = pal.asph;
          }
          const lA0 = A.b[q] * side, lA1 = A.b[q + 1] * side, lB0 = B.b[q] * side, lB1 = B.b[q + 1] * side;
          const hA0 = A.h[q], hA1 = A.h[q + 1], hB0 = B.h[q], hB1 = B.h[q + 1];
          if (side > 0) {
            this.pt(i, lA0, hA0, P, 0);
            this.pt(i, lA1, hA1, P, 3);
            this.pt(i + 1, lB1, hB1, P, 6);
            this.pt(i + 1, lB0, hB0, P, 9);
          } else {
            this.pt(i, lA1, hA1, P, 0);
            this.pt(i, lA0, hA0, P, 3);
            this.pt(i + 1, lB0, hB0, P, 6);
            this.pt(i + 1, lB1, hB1, P, 9);
          }
          let m = c === pal.asph || c === pal.shoulder ? jit * dim : dim;
          if (px && c === pal.asph && !fork) m *= (i + q) % 2 === 0 ? 1.04 : 0.96; // R02 (B22): faint slab checker
          g.quad(P, mulc(c, m));
        }
        // R02 (B22): lane separators as rows of white pixels
        if (px && !fork && pal.line) {
          const sa = this.sOf(i), sb = this.sOf(i + 1);
          for (let k = 1; k < K && nLanes >= k + 0.9; k++) this.pixelDash(sa, sb, side * (this.a0 + k * w), mulc(pal.line, dim));
        }
      }
    }
    this.setTag(-1);
  }

  /** R02 (B22): square pixel dashes centred on lateral l between stations sa → sb (4 × 0.6 m pixels every 12 m). */
  private pixelDash(sa: number, sb: number, l: number, c: ArrayLike<number>): void {
    const g = this.out.main, Q = this.PX, h = 0.3, y = 0.03;
    for (let k = Math.floor(sa / 12); k * 12 < sb; k++) {
      for (let j = 0; j < 4; j++) {
        const sc = k * 12 + 0.6 + j * 1.2;
        if (sc < sa || sc >= sb) continue;
        this.ptS(sc - h, l - h, y, Q, 0);
        this.ptS(sc - h, l + h, y, Q, 3);
        this.ptS(sc + h, l + h, y, Q, 6);
        this.ptS(sc + h, l - h, y, Q, 9);
        g.quad(Q, c);
      }
    }
  }

  // ───────────────────────────── R02 · neon roads ─────────────────────────────
  /** District colour (linear rgb) of sample row i into out[o..o+2] (memoized per chunk; B23 colour districts). */
  private dist(i: number, out: number[], o: number): void {
    const d = this.dcol;
    if (!d || this.cv) {
      // R02 pattern looks: the current row / part colour
      const c = this.cv ?? this.pal.asph;
      out[o] = c[0];
      out[o + 1] = c[1];
      out[o + 2] = c[2];
      return;
    }
    const j = Math.max(this.i0, Math.min(this.i1, i));
    const k = (j - this.i0) * 3;
    if (d[k] !== d[k]) {
      const e = this.style.edges;
      if (e === 'district') {
        const q = neonDistrictAt(this.r.x[j], this.r.z[j], DQ);
        d[k] = lin(q.r);
        d[k + 1] = lin(q.g);
        d[k + 2] = lin(q.b);
      } else {
        d[k] = lin(((e >> 16) & 255) / 255);
        d[k + 1] = lin(((e >> 8) & 255) / 255);
        d[k + 2] = lin((e & 255) / 255);
      }
    }
    out[o] = d[k];
    out[o + 1] = d[k + 1];
    out[o + 2] = d[k + 2];
  }

  /** Neon corner k at sample i, lateral l, height h; `lc` = the lateral the shader reads (side, lines). */
  private nCorner(k: number, i: number, l: number, h: number, lc: number, code: number): void {
    this.pt(i, l, h, this.NP, 3 * k);
    this.dist(i, this.NC, 3 * k);
    const e = this.NE, o = 4 * k;
    e[o] = this.sOf(i);
    e[o + 1] = lc;
    e[o + 2] = this.swayOn ? -this.swayAt(i) : this.a1At(i);
    e[o + 3] = code;
  }
  /** Same at station s (country roads: trimmed junction ends). */
  private nCornerS(k: number, s: number, l: number, code: number): void {
    this.ptS(s, l, 0, this.NP, 3 * k);
    const i = Math.round(s / this.r.ds);
    this.dist(i, this.NC, 3 * k);
    const e = this.NE, o = 4 * k;
    e[o] = s;
    e[o + 1] = l;
    e[o + 2] = this.swayOn ? -this.swayAt(Math.min(this.r.n, Math.max(0, i))) : this.a0 + this.r.lanes * this.laneW;
    e[o + 3] = code;
  }

  // ───────────────────────────── R02 · style helpers ─────────────────────────────
  /** Styled vertex code: kind + minor + fork + variant (default: this road's look). */
  private sc(kind: number, fork = false, v = this.variant): number {
    return kind + (this.minor ? NEON_MINOR : 0) + (fork ? NEON_FORK : 0) + NEON_VARIANT * Math.max(0, v);
  }
  /** Per-face brightness jitter scaled by the style (asphalt 0.04 = the old look). */
  private jit(i: number, k: number): number {
    const j = this.jitter(i, k);
    const a = this.style.jitter;
    return a === 0.04 ? j : 1 + (j - 1) * (a / 0.04);
  }
  /** Height of the verge's outer edge: a snowbank rises, everything else drops into the skirt. */
  private bermH(): number {
    return this.style.shoulder === 'snowbank' ? 0.55 : -0.12;
  }
  /** Pattern variant a bridge kind forces onto its deck rows (plank / chain = planks, ice = ice), −1 = the road's. */
  private deckVar(i: number): number {
    const r = this.r;
    if (i < 0 || i >= r.n || r.kind[i] !== K_BRIDGE || r.kind[i + 1] !== K_BRIDGE) return -1;
    const b = this.style.bridge;
    const v = b === 'chain' || b === 'plank' ? 4 : b === 'ice' ? 2 : -1;
    return v === this.variant ? -1 : v;
  }
  /** Variant of pavement row i in the styled mesh. */
  private rowVar(i: number): number {
    const d = this.deckVar(i);
    return d >= 0 ? d : this.variant;
  }
  /** Pavement colour of row i in variant v (jittered per row). */
  private rowCol(i: number, v: number): C3 {
    const own = this.rowPal(i).asph;
    const base = v === this.variant ? own : v === 4 ? C_PLANK : v === 2 ? C_ICE : own;
    const j = this.jit(i, 0);
    const c = this.RC;
    c[0] = base[0] * j;
    c[1] = base[1] * j;
    c[2] = base[2] * j;
    return c;
  }
  private RC: C3 = [0, 0, 0];

  /** R02 transitions: the palette of row i (blended toward the junction styles within 200 m of either end). The
   * returned object is reused: read it inside the row only. */
  private rowPal(i: number): Pal {
    if (!this.palA && !this.palB) return this.pal;
    const s = this.sOf(i + 0.5), L = this.r.L;
    const tA = this.palA ? smooth(Math.max(0, 1 - s / BLEND)) : 0;
    const tB = this.palB ? smooth(Math.max(0, 1 - (L - s) / BLEND)) : 0;
    if (tA <= 0 && tB <= 0) return this.pal;
    const o = (this.blendPal ??= blankPal());
    const P = this.pal as unknown as Record<string, C3 | null>;
    const A = this.palA as unknown as Record<string, C3 | null> | null;
    const B = this.palB as unknown as Record<string, C3 | null> | null;
    const O = o as unknown as Record<string, C3 | null>;
    for (const k of PAL_KEYS) {
      const p = P[k]!, d = O[k]!;
      for (let c = 0; c < 3; c++) {
        let v = p[c];
        if (A && tA > 0) v += (A[k]![c] - p[c]) * tA;
        if (B && tB > 0) v += (B[k]![c] - p[c]) * tB;
        d[c] = v;
      }
    }
    // lines: a missing line fades in from / out to the pavement colour
    for (const k of ['line', 'lineY'] as const) {
      const p = P[k] ?? P.asph!, d = (O[k] ??= [0, 0, 0]);
      const a = A ? (A[k] ?? A.asph!) : p, b = B ? (B[k] ?? B.asph!) : p;
      for (let c = 0; c < 3; c++) d[c] = p[c] + (a[c] - p[c]) * tA + (b[c] - p[c]) * tB;
    }
    if (!this.pal.line && tA + tB < 0.25) o.line = null;
    if (!this.pal.lineY && tA + tB < 0.25) o.lineY = null;
    return o;
  }
  /** Chain bridges: sway weight of sample i (0 at the abutments, 1 mid-span), 0 elsewhere. */
  private swayAt(i: number): number {
    if (!CHAIN_SWAY || this.style.bridge !== 'chain' || this.r.kind[i] !== K_BRIDGE) return 0;
    if (!this.bayOf(i)) return 0;
    const a = this.bay[0], b = this.bay[1];
    const u = (i - a) / Math.max(1, b - a);
    return Math.max(0, Math.sin(Math.PI * u)) * Math.min(1, ((b - a) * this.r.ds) / 60);
  }
  /** Bridge bay (support rows a ≤ i ≤ b of its run) of sample i into `this.bay`; false off a bridge run. */
  private bayOf(i: number): boolean {
    if (this.bayI === i) return this.bayOk;
    this.bayI = i;
    this.bayOk = false;
    for (const run of bridgePlanOf(this.r).runs) {
      if (i < run.a || i > run.b) continue;
      const sr = run.supRow;
      for (let k = 0; k + 1 < sr.length; k++) {
        if (i >= sr[k] && i <= sr[k + 1] && sr[k + 1] > sr[k]) {
          this.bay[0] = sr[k];
          this.bay[1] = sr[k + 1];
          this.bayOk = true;
          return true;
        }
      }
    }
    return false;
  }
  private bay = [0, 0];
  private bayI = -1;
  private bayOk = false;
  /** The styled-mesh colour override (null = neon district colours / the pavement). */
  private cv: ArrayLike<number> | null = null;
  private swayOn = false;

  /** One styled pavement row (bridge decks of a painted road: planks / ice), both sides + the parapet feet. */
  private styledRow(i: number): void {
    const v = this.rowVar(i);
    const nb = this.out.neon;
    this.rowTag(i);
    this.cv = this.rowCol(i, v);
    this.swayOn = v === 4 && this.style.bridge === 'chain';
    const code = this.sc(NEON_KIND_PAVE, false, v);
    if (this.minor) {
      const r = this.r, a2 = this.hw;
      const sa = Math.max(this.sOf(i), r.trimA), sb = Math.min(this.sOf(i + 1), r.L - r.trimB);
      if (sb > sa + 0.01)
        for (const side of [1, -1]) {
          if (side > 0) {
            this.nCornerS(0, sa, 0, code);
            this.nCornerS(1, sa, a2, code);
            this.nCornerS(2, sb, a2, code);
            this.nCornerS(3, sb, 0, code);
          } else {
            this.nCornerS(0, sa, -a2, code);
            this.nCornerS(1, sa, -0.001, code);
            this.nCornerS(2, sb, -0.001, code);
            this.nCornerS(3, sb, -a2, code);
          }
          nb.quadX(this.NP, this.NC, this.NE);
        }
    } else {
      const a2A = this.a2At(i), a2B = this.a2At(i + 1);
      for (const side of [1, -1]) {
        if (side > 0) {
          this.nCorner(0, i, 0, 0, 0, code);
          this.nCorner(1, i, a2A, 0, a2A, code);
          this.nCorner(2, i + 1, a2B, 0, a2B, code);
          this.nCorner(3, i + 1, 0, 0, 0, code);
        } else {
          this.nCorner(0, i, -a2A, 0, -a2A, code);
          this.nCorner(1, i, 0, 0, -0.001, code);
          this.nCorner(2, i + 1, 0, 0, -0.001, code);
          this.nCorner(3, i + 1, -a2B, 0, -a2B, code);
        }
        nb.quadX(this.NP, this.NC, this.NE);
      }
    }
    this.cv = null;
    this.swayOn = false;
    this.setTag(-1);
  }

  /** A dark verge / skirt strip (main mesh) between samples i, i+1 on one side: l0 → l1, heights h0 → h1. */
  private vergeQuad(i: number, side: number, l0A: number, l1A: number, l0B: number, l1B: number, h0: number, h1: number, c: ArrayLike<number>): void {
    const P = this.P;
    if (side > 0) {
      this.pt(i, l0A, h0, P, 0);
      this.pt(i, l1A, h1, P, 3);
      this.pt(i + 1, l1B, h1, P, 6);
      this.pt(i + 1, l0B, h0, P, 9);
    } else {
      this.pt(i, -l1A, h1, P, 0);
      this.pt(i, -l0A, h0, P, 3);
      this.pt(i + 1, -l0B, h0, P, 6);
      this.pt(i + 1, -l1B, h1, P, 9);
    }
    this.out.main.quad(P, c);
  }

  /**
   * Neon highway pavement: per side ONE black-glass quad from the centreline to the paved edge (each side's
   * cross-section is planar, so this is the asphalt surface exactly): the shader draws every line, dash and pulse from
   * the lateral coordinate. Dark verge + skirt stay in the main mesh.
   */
  private *neonPavement(): Generator<void, void> {
    const r = this.r, nb = this.out.neon, pal = this.pal;
    const bh = this.bermH();
    for (let i = this.i0; i < this.i1; i++) {
      if ((i - this.i0) % 32 === 31) yield;
      this.rowTag(i); // S08
      const fork = this.inFork(i) || this.inFork(i + 1);
      const kind = r.kind[i] === r.kind[i + 1] ? r.kind[i] : Math.max(r.kind[i], r.kind[i + 1]);
      // R02: every pattern look (neon keeps its district colours; the others the jittered pavement / deck colour)
      const v = this.rowVar(i);
      if (!this.neon || v !== this.variant) this.cv = this.rowCol(i, v);
      this.swayOn = v === 4 && this.style.bridge === 'chain' && kind === K_BRIDGE;
      const code = this.sc(NEON_KIND_PAVE, fork, v);
      const a2A = this.a2At(i), a2B = this.a2At(i + 1);
      for (const side of [1, -1]) {
        if (side > 0) {
          this.nCorner(0, i, 0, 0, 0, code);
          this.nCorner(1, i, a2A, 0, a2A, code);
          this.nCorner(2, i + 1, a2B, 0, a2B, code);
          this.nCorner(3, i + 1, 0, 0, 0, code);
        } else {
          this.nCorner(0, i, -a2A, 0, -a2A, code);
          this.nCorner(1, i, 0, 0, -0.001, code);
          this.nCorner(2, i + 1, 0, 0, -0.001, code);
          this.nCorner(3, i + 1, -a2B, 0, -a2B, code);
        }
        nb.quadX(this.NP, this.NC, this.NE);
        const rest = this.restAt(i, side) || this.restAt(i + 1, side);
        const mega = this.megaAt(i, side) || this.megaAt(i + 1, side);
        if (kind === K_BRIDGE || kind === K_TUNNEL || kind === K_GALLERY || rest || mega || tollRailGap(r, this.sOf(i))) continue; // (T5-N08: the toll plaza pavement covers the verge)
        const rp = this.rowPal(i);
        this.vergeQuad(i, side, a2A, a2A + 0.7, a2B, a2B + 0.7, 0, bh, rp.verge);
        this.vergeQuad(i, side, a2A + 0.7, a2A + 3.6, a2B + 0.7, a2B + 3.6, bh, -2.3, rp.skirt);
      }
      this.cv = null;
      this.swayOn = false;
    }
    this.setTag(-1);
  }

  /** Neon country road / spur: glass per side, centre line + edge lines + pulses from the shader, dark verge. */
  private *neonCountryPavement(): Generator<void, void> {
    const r = this.r, P = this.P, nb = this.out.neon, g = this.out.main, pal = this.pal;
    const a2 = this.hw;
    const tA = r.trimA, tB = r.L - r.trimB;
    const bh = this.bermH() + 0.02;
    for (let i = this.i0; i < this.i1; i++) {
      if ((i - this.i0) % 32 === 31) yield;
      const sa = Math.max(this.sOf(i), tA), sb = Math.min(this.sOf(i + 1), tB);
      if (sb <= sa + 0.01) continue;
      this.rowTag(i); // S08
      const kind = r.kind[i] === r.kind[i + 1] ? r.kind[i] : Math.max(r.kind[i], r.kind[i + 1]);
      // R02: every pattern look on country roads / spurs too
      const v = this.rowVar(i);
      if (!this.neon || v !== this.variant) this.cv = this.rowCol(i, v);
      this.swayOn = v === 4 && this.style.bridge === 'chain' && kind === K_BRIDGE;
      const code = this.sc(NEON_KIND_PAVE, false, v);
      const sm = (sa + sb) / 2;
      for (const side of [1, -1]) {
        if (side > 0) {
          this.nCornerS(0, sa, 0, code);
          this.nCornerS(1, sa, a2, code);
          this.nCornerS(2, sb, a2, code);
          this.nCornerS(3, sb, 0, code);
        } else {
          this.nCornerS(0, sa, -a2, code);
          this.nCornerS(1, sa, -0.001, code);
          this.nCornerS(2, sb, -0.001, code);
          this.nCornerS(3, sb, -a2, code);
        }
        nb.quadX(this.NP, this.NC, this.NE);
        if (kind === K_BRIDGE || this.laybyAt(sm, side)) continue;
        // verge a2 → a2 + 0.6 (0 → −0.1 / snowbank up), skirt → a2 + 3.2 (→ −1.7)
        for (let q = 0; q < 2; q++) {
          const l0 = q === 0 ? a2 : a2 + 0.6, l1 = q === 0 ? a2 + 0.6 : a2 + 3.2;
          const h0 = q === 0 ? 0 : bh, h1 = q === 0 ? bh : -1.7;
          if (side > 0) {
            this.ptS(sa, l0, h0, P, 0);
            this.ptS(sa, l1, h1, P, 3);
            this.ptS(sb, l1, h1, P, 6);
            this.ptS(sb, l0, h0, P, 9);
          } else {
            this.ptS(sa, -l1, h1, P, 0);
            this.ptS(sa, -l0, h0, P, 3);
            this.ptS(sb, -l0, h0, P, 6);
            this.ptS(sb, -l1, h1, P, 9);
          }
          const rp = this.rowPal(i);
          g.quad(P, q === 0 ? rp.verge : rp.skirt);
        }
      }
      this.cv = null;
      this.swayOn = false;
    }
    this.setTag(-1);
  }

  /**
   * R02 neon: a light tube (top + both side faces, the `neon` material: district colour, pulses running with the
   * traffic of its side) along samples ia..ib at lateral `lat` (a number or per sample), height h, half width w,
   * half height t.
   */
  private neonTube(ia: number, ib: number, lat: number | ((i: number) => number), hh: number | ((i: number) => number), w: number, t: number, kind = NEON_KIND_TUBE, col: ArrayLike<number> | null = null, bottom = false, v = this.variant): void {
    const nb = this.out.neon, NP = this.NP, NC = this.NC, NE = this.NE;
    const code = this.sc(kind, false, v);
    const prev = this.cv;
    if (col) this.cv = col;
    for (let i = ia; i < ib; i++) {
      const lA = typeof lat === 'number' ? lat : lat(i), lB = typeof lat === 'number' ? lat : lat(i + 1);
      const h = typeof hh === 'number' ? hh : hh(i), hB = typeof hh === 'number' ? hh : hh(i + 1);
      // top
      this.nCorner(0, i, lA - w, h + t, lA, code);
      this.nCorner(1, i, lA + w, h + t, lA, code);
      this.nCorner(2, i + 1, lB + w, hB + t, lB, code);
      this.nCorner(3, i + 1, lB - w, hB + t, lB, code);
      nb.quadX(NP, NC, NE);
      // face toward −l
      this.nCorner(0, i, lA - w, h - t, lA, code);
      this.nCorner(1, i, lA - w, h + t, lA, code);
      this.nCorner(2, i + 1, lB - w, hB + t, lB, code);
      this.nCorner(3, i + 1, lB - w, hB - t, lB, code);
      nb.quadX(NP, NC, NE);
      // face toward +l
      this.nCorner(0, i, lA + w, h + t, lA, code);
      this.nCorner(1, i, lA + w, h - t, lA, code);
      this.nCorner(2, i + 1, lB + w, hB - t, lB, code);
      this.nCorner(3, i + 1, lB + w, hB + t, lB, code);
      nb.quadX(NP, NC, NE);
      if (bottom) {
        this.nCorner(0, i, lA + w, h - t, lA, code);
        this.nCorner(1, i, lA - w, h - t, lA, code);
        this.nCorner(2, i + 1, lB - w, hB - t, lB, code);
        this.nCorner(3, i + 1, lB + w, hB - t, lB, code);
        nb.quadX(NP, NC, NE);
      }
    }
    this.cv = prev;
  }

  /** R02 neon: a glowing box (lamp heads, post caps, pier bands) in the district colour of sample i. */
  private neonBox(i: number, l: number, cx: number, cy: number, cz: number, fx: number, fz: number, hr: number, hy: number, hf: number): void {
    const c = this.NC;
    this.dist(i, c, 0);
    this.out.neon.setExt(this.sOf(i), l, this.a1At(i), this.sc(NEON_KIND_LAMP)).box(cx, cy, cz, fx, fz, hr, hy, hf, c, 0, false);
  }

  /** R02: a box in the styled mesh (kind: tube / lamp / solid of this road's variant, or `v`), colour c. */
  private sBox(i: number, l: number, kind: number, cx: number, cy: number, cz: number, fx: number, fz: number, hr: number, hy: number, hf: number, c: ArrayLike<number>, v = this.variant, pitch = 0): void {
    const sw = this.swayOn ? -this.swayAt(i) : this.a1At(i);
    this.out.neon.setExt(this.sOf(i), l, sw, this.sc(kind, false, v)).box(cx, cy, cz, fx, fz, hr, hy, hf, c, pitch, false);
  }
  /** R02: a prism from A to B in the styled mesh (shards, ribs of light, lollipop sticks). */
  private sPrism(i: number, l: number, kind: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, fx: number, fz: number, hp: number, hq: number, c: ArrayLike<number>, v = this.variant): void {
    const sw = this.swayOn ? -this.swayAt(i) : this.a1At(i);
    this.out.neon.setExt(this.sOf(i), l, sw, this.sc(kind, false, v));
    this.prism(ax, ay, az, bx, by, bz, fx, fz, hp, hq, c, this.out.neon);
  }
  /** R02: a flat disc (n-gon prism, axis along the road f) in the styled mesh: lollipop heads, mushroom caps (tilt = 0). */
  private sDisc(i: number, l: number, kind: number, cx: number, cy: number, cz: number, fx: number, fz: number, rad: number, half: number, c: ArrayLike<number>, n = 8, flat = false): void {
    const nb = this.out.neon;
    nb.setExt(this.sOf(i), l, this.a1At(i), this.sc(kind));
    // flat = horizontal (axis up: caps), else vertical facing along f (lollipops)
    const rx = -fz, rz = fx;
    const P = this.P;
    const ptA = (k: number, side: number, o: number) => {
      const a = (k / n) * Math.PI * 2, ca = Math.cos(a) * rad, sa = Math.sin(a) * rad;
      if (flat) {
        P[o] = cx + rx * ca + fx * sa;
        P[o + 1] = cy + side * half;
        P[o + 2] = cz + rz * ca + fz * sa;
      } else {
        P[o] = cx + rx * ca + fx * side * half;
        P[o + 1] = cy + sa;
        P[o + 2] = cz + rz * ca + fz * side * half;
      }
    };
    for (let k = 0; k < n; k++) {
      // rim quad (outward)
      const u = flat ? -1 : 1;
      ptA(k, u, 0);
      ptA(k + 1, u, 3);
      ptA(k + 1, -u, 6);
      ptA(k, -u, 9);
      nb.quad(P, c);
    }
    // both faces as fans (centre + rim)
    for (const side of [1, -1]) {
      const ox = flat ? 0 : fx * side * half, oy = flat ? side * half : 0, oz = flat ? 0 : fz * side * half;
      for (let k = 0; k < n; k++) {
        ptA(k, side, 0);
        ptA(k + 1, side, 3);
        const x0 = P[0], y0 = P[1], z0 = P[2], x1 = P[3], y1 = P[4], z1 = P[5];
        if ((side > 0) !== flat) nb.tri(cx + ox, cy + oy, cz + oz, x1, y1, z1, x0, y0, z0, c[0], c[1], c[2]);
        else nb.tri(cx + ox, cy + oy, cz + oz, x0, y0, z0, x1, y1, z1, c[0], c[1], c[2]);
      }
    }
  }

  // ───────────────────────────── median barrier ─────────────────────────────
  private median(): void {
    const r = this.r, P = this.P, g = this.out.main;
    const prof: [number, number][] = [[-0.3, 0], [-0.13, 0.24], [-0.09, 0.84], [0.09, 0.84], [0.13, 0.24], [0.3, 0]];
    const pal = this.pal;
    const cols = [pal.jersey, pal.jersey, pal.jerseyTop, pal.jersey, pal.jersey];
    const start = this.i0 - (this.i0 % 2);
    for (let i = start; i < this.i1; i += 2) {
      const ia = Math.max(this.i0, i), ib = Math.min(this.i1, i + 2);
      if (ib <= ia) continue;
      if (this.style.bridge === 'chain' && (r.kind[ia] === K_BRIDGE || r.kind[ib] === K_BRIDGE)) continue; // R02: swaying deck
      if (this.noMedian(ia) || this.noMedian(ib)) {
        // crash cushion where the barrier ends
        const prevOn = !this.noMedian(Math.max(0, ia - 2)) && this.noMedian(ib);
        const nextOn = this.noMedian(ia) && !this.noMedian(Math.min(r.n, ib + 2));
        if (prevOn || nextOn) {
          const at = prevOn ? ia : ib;
          this.pt(at, 0, 0.5, this.t3, 0);
          const [fx, fz] = [r.tx[at], r.tz[at]];
          g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.45, 0.5, 1.2, C_YELLOW);
          g.box(this.t3[0], this.t3[1] + 0.52, this.t3[2], fx, fz, 0.46, 0.04, 1.21, C_BLACK);
        }
        continue;
      }
      // S08: a barrier segment never straddles two breakable bridge pieces (each falls with its own piece)
      const split = this.bp !== null && ib - ia === 2 && this.pieceOf(ia) !== this.pieceOf(ia + 1);
      for (let h = 0; h < (split ? 2 : 1); h++) {
        const ja = split ? ia + h : ia, jb = split ? ja + 1 : ib;
        const t = this.pieceOf(ja);
        this.setTag(t);
        for (let q = 0; q < prof.length - 1; q++) {
          this.pt(ja, prof[q][0], prof[q][1], P, 0);
          this.pt(ja, prof[q + 1][0], prof[q + 1][1], P, 3);
          this.pt(jb, prof[q + 1][0], prof[q + 1][1], P, 6);
          this.pt(jb, prof[q][0], prof[q][1], P, 9);
          g.quad(P, cols[q]);
        }
        if (this.neon) this.neonTube(ja, jb, 0, 0.875, 0.055, 0.035); // R02: a light tube along the barrier top
        else if (this.style.barrier === 'crystal' && this.variant >= 0) this.neonTube(ja, jb, 0, 0.875, 0.06, 0.04, NEON_KIND_TUBE, this.pal.glow);
        else if (this.style.barrier === 'candyCane' && this.variant >= 0) this.neonTube(ja, jb, 0, 0.9, 0.07, 0.07, NEON_KIND_TUBE, this.pal.asph);
        this.cuboidAlong(this.sOf(ja), this.sOf(jb), 0, 0.5, 0.32, 0.55, TAG_CONCRETE, t);
      }
      this.setTag(-1);
    }
  }

  // ───────────────────────────── guardrails ─────────────────────────────
  private railAllowed(i: number, side: number): boolean {
    const r = this.r;
    if (r.kind[i] !== K_ROAD) return false;
    if (this.inFork(i)) return false;
    const s = this.sOf(i);
    if ((r.exitA && s < 25) || (r.exitB && s > r.L - 25)) return false;
    if (this.restAt(i, side) || this.megaAt(i, side)) return false;
    if (this.teeGap(i, side, 14)) return false;
    if (knotRailGap(r, s)) return false; // T5-N01: the knot ramps leave / join here
    if (worksRailGap(r, s, side)) return false; // T5-N06: a viaduct works access ramp peels off here
    if (tollRailGap(r, s)) return false; // T5-N08: the toll plaza fans out here
    return true;
  }

  private guardrails(): void {
    const P = this.P, g = this.out.main;
    const start = this.i0 - (this.i0 % 2);
    for (const side of [1, -1]) {
      for (let i = start; i < this.i1; i += 2) {
        const ia = Math.max(this.i0, i), ib = Math.min(this.i1, i + 2);
        if (ib <= ia || !this.railAllowed(ia, side) || !this.railAllowed(ib, side)) continue;
        const ga = this.a2At(ia) + 0.3, gb = this.a2At(ib) + 0.3;
        // R02: the style's barrier (same collider as the guardrail: physics unchanged)
        const bk = this.style.barrier;
        if (bk !== 'guardrail' && bk !== 'neonTube' && bk !== 'rib') {
          this.barrierSeg(bk, ia, ib, side, ga);
          this.cuboidAlong(this.sOf(ia), this.sOf(ib), side * (ga + 0.55), 0.45, 0.55, 0.75, TAG_METAL);
          continue;
        }
        if (bk === 'rib') this.rib(ia, side, ga, 1);
        // rail: inner face, top, outer face (profile left→right over the top)
        const prof = side > 0 ? [[0, 0.48], [0, 0.82], [0.12, 0.82], [0.12, 0.48]] : [[-0.12, 0.48], [-0.12, 0.82], [0, 0.82], [0, 0.48]];
        const pal = this.pal;
        const colr = side > 0 ? [pal.rail, pal.railDark, pal.railDark] : [pal.railDark, pal.railDark, pal.rail];
        for (let q = 0; q < 3; q++) {
          this.pt(ia, side * ga + prof[q][0], prof[q][1], P, 0);
          this.pt(ia, side * ga + prof[q + 1][0], prof[q + 1][1], P, 3);
          this.pt(ib, side * gb + prof[q + 1][0], prof[q + 1][1], P, 6);
          this.pt(ib, side * gb + prof[q][0], prof[q][1], P, 9);
          g.quad(P, colr[q]);
        }
        // R02 neon: a light tube along the rail top (pulses run with this side's traffic)
        if (this.neon) this.neonTube(ia, ib, (k) => side * (this.a2At(k) + 0.36), 0.855, 0.05, 0.03);
        // post
        if (bk !== 'rib') {
          this.pt(ia, side * (ga + 0.2), 0.36, this.t3, 0);
          g.box(this.t3[0], this.t3[1], this.t3[2], this.r.tx[ia], this.r.tz[ia], 0.07, 0.4, 0.07, pal.post);
        }
        this.cuboidAlong(this.sOf(ia), this.sOf(ib), side * (ga + 0.55), 0.45, 0.55, 0.75, TAG_METAL);
      }
    }
  }

  // ───────────────────────────── R02 · barrier builders ─────────────────────────────
  /** One 12 m barrier segment (samples ia → ib, side ±1, rail line ga) of a non-guardrail style. */
  private barrierSeg(bk: RoadStyle['barrier'], ia: number, ib: number, side: number, ga: number): void {
    const g = this.out.main, r = this.r, pal = this.pal, T = this.t3;
    const fx = r.tx[ia], fz = r.tz[ia];
    switch (bk) {
      case 'snowPoles': {
        // tall orange snow poles on the snowbank every 24 m (black tip, a reflector band)
        if (ia % 4 !== 0) return;
        const bh = this.bermH();
        this.pt(ia, side * (ga + 0.3), bh + 0.95, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.045, 1.0, 0.045, C_POLE);
        g.box(T[0], T[1] + 0.86, T[2], fx, fz, 0.05, 0.14, 0.05, C_BLACK);
        g.box(T[0], T[1] + 0.35, T[2], fx, fz, 0.052, 0.06, 0.052, C_WHITE);
        return;
      }
      case 'candyCane': {
        // a candy-striped rail (banded in the shader) on candy-cane posts hooked toward the road
        this.neonTube(ia, ib, (k) => side * (this.a2At(k) + 0.36), 0.68, 0.075, 0.075, NEON_KIND_TUBE, pal.asph);
        this.cane(ia, side, ga + 0.06, 1);
        return;
      }
      case 'crystal': {
        // a glowing glass rail + a cluster of pink / cyan shards leaning out of the verge
        this.neonTube(ia, ib, (k) => side * (this.a2At(k) + 0.36), 0.62, 0.06, 0.05, NEON_KIND_TUBE, pal.glow);
        this.shards(ia, side, ga + 0.45, 1);
        return;
      }
      case 'chainRail': {
        // dark iron posts with a sagging chain between them
        this.pt(ia, side * (ga + 0.2), 0.45, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.08, 0.46, 0.08, C_IRON);
        g.box(T[0], T[1] + 0.5, T[2], fx, fz, 0.11, 0.05, 0.11, C_IRON);
        this.chainAlong(this.sOf(ia), this.sOf(ib), side * (ga + 0.2), 0.86, 0.2, 4);
        return;
      }
      case 'posts': {
        this.pt(ia, side * (ga + 0.5), 0.5, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.06, 0.5, 0.06, pal.white);
        g.box(T[0], T[1] + 0.36, T[2], fx, fz, 0.065, 0.07, 0.065, C_BLACK);
        g.box(T[0], T[1] + 0.22, T[2], fx, fz, 0.068, 0.05, 0.068, side > 0 ? C_ORANGE : C_WHITE);
        return;
      }
      case 'cubes': {
        // R02 (B22): stacked cream cube posts (a big block, a smaller block, a red reflector pixel facing the road)
        const l = side * (ga + 0.5);
        this.pt(ia, l, 0.3, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.3, 0.3, 0.3, mulc(pal.white, 0.86));
        this.pt(ia, l, 0.82, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.22, 0.22, 0.22, pal.white);
        this.pt(ia, l - side * 0.24, 0.82, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.06, 0.09, 0.09, pal.accent);
        return;
      }
      case 'flags': {
        if (ia % 4 !== 0) return;
        this.pt(ia, side * (ga + 0.5), 0.9, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.035, 0.9, 0.035, pal.post);
        const c = (ia >> 2) % 2 === 0 ? pal.glow : pal.accent;
        const x = T[0], y = T[1] + 0.85, z = T[2];
        // a pennant streaming back along the road, both faces
        g.tri(x, y, z, x - fx * 0.9, y - 0.18, z - fz * 0.9, x, y - 0.42, z, c[0], c[1], c[2]);
        g.tri(x, y, z, x, y - 0.42, z, x - fx * 0.9, y - 0.18, z - fz * 0.9, c[0], c[1], c[2]);
        return;
      }
      default:
        return; // 'none'
    }
  }

  /** A candy cane at sample i: banded stick + hook curling toward the road (scale k: 1 highway, 0.7 country). */
  private cane(i: number, side: number, l: number, k: number): void {
    const r = this.r, fx = r.tx[i], fz = r.tz[i], T = this.t3, red = this.pal.asph;
    const top = 0.95 * k;
    this.pt(i, side * l, top / 2, T, 0);
    this.sBox(i, side * l, NEON_KIND_SOLID, T[0], T[1], T[2], fx, fz, 0.07 * k, top / 2, 0.07 * k, red);
    // hook: 3 prisms over the top, curling in (−side) and down
    const H = [[0, top], [-0.14, top + 0.2], [-0.36, top + 0.24], [-0.48, top + 0.08]];
    const A = [0, 0, 0], B = [0, 0, 0];
    for (let q = 0; q < 3; q++) {
      this.pt(i, side * (l + H[q][0] * k), H[q][1], A, 0);
      this.pt(i, side * (l + H[q + 1][0] * k), H[q + 1][1], B, 0);
      this.sPrism(i, side * l, NEON_KIND_SOLID, A[0], A[1], A[2], B[0], B[1], B[2], fx, fz, 0.065 * k, 0.065 * k, red);
    }
  }

  /** A cluster of 2–3 crystal shards at sample i leaning out of the verge (k: scale). */
  private shards(i: number, side: number, l: number, k: number): void {
    const r = this.r, fx = r.tx[i], fz = r.tz[i], pal = this.pal;
    const A = [0, 0, 0], B = [0, 0, 0];
    const n = 2 + (hash32(this.salt, i, 77) % 2);
    for (let q = 0; q < n; q++) {
      const h = hash32(this.salt, i, 91 + q);
      const len = (0.9 + (h % 1000) / 900) * k;
      const lean = 0.25 + ((h >>> 10) % 100) / 220;
      const ds = (((h >>> 17) % 100) / 100 - 0.5) * 2.4;
      const s = this.sOf(i) + ds;
      this.ptS(s, side * l, -0.25, A, 0);
      this.ptS(s + ds * 0.2, side * (l + lean * len), -0.25 + len, B, 0);
      const c = q % 2 === 0 ? pal.asph : pal.accent;
      this.sPrism(i, side * l, NEON_KIND_SOLID, A[0], A[1], A[2], B[0], B[1], B[2], fx, fz, 0.16 * k, 0.11 * k, c);
    }
  }

  /** A bone rib at sample i rising from the outer foot, arching over the shoulder (k: scale). */
  private rib(i: number, side: number, ga: number, k: number): void {
    const r = this.r, fx = r.tx[i], fz = r.tz[i];
    const j = 0.94 + (hash32(this.salt, i, 33) % 100) / 900;
    const c = mulc(this.pal.white, j);
    const pts = [[1.5, -0.7], [1.05, 1.5], [0.25, 2.75 * k], [-0.85 * k, 3.15 * k], [-1.55 * k, 2.85 * k]];
    const A = [0, 0, 0], B = [0, 0, 0];
    for (let q = 0; q < pts.length - 1; q++) {
      const w = 0.2 - q * 0.035;
      this.pt(i, side * (ga + pts[q][0]), pts[q][1], A, 0);
      this.pt(i, side * (ga + pts[q + 1][0]), pts[q + 1][1], B, 0);
      this.prism(A[0], A[1], A[2], B[0], B[1], B[2], fx, fz, w * k, (w + 0.06) * k, c);
    }
  }

  /** A sagging chain between stations sa → sb at lateral l, attach height h, sag (m), n links (main mesh). */
  private chainAlong(sa: number, sb: number, l: number, h: number, sag: number, n: number, col: ArrayLike<number> = C_IRON, gb: GeoBuf = this.out.main): void {
    const A = [0, 0, 0], B = [0, 0, 0];
    const [fx, fz] = this.tanS((sa + sb) / 2);
    for (let q = 0; q < n; q++) {
      const u0 = q / n, u1 = (q + 1) / n;
      this.ptS(sa + (sb - sa) * u0, l, h - sag * 4 * u0 * (1 - u0), A, 0);
      this.ptS(sa + (sb - sa) * u1, l, h - sag * 4 * u1 * (1 - u1), B, 0);
      this.prism(A[0], A[1], A[2], B[0], B[1], B[2], fx, fz, 0.035, 0.05, col, gb);
    }
  }

  private reflectors(): void {
    const g = this.out.main;
    if (this.neon) return; // R02: the light tubes mark the edge
    const bk = this.style.barrier;
    if (bk !== 'guardrail' && bk !== 'posts' && bk !== 'flags' && bk !== 'none') return; // R02: the barrier marks it
    for (let i = this.i0; i < this.i1; i++) {
      if (i % 8 !== 0) continue;
      for (const side of [1, -1]) {
        if (!this.railAllowed(i, side)) continue;
        const l = side * (this.a2At(i) + 1.15);
        this.pt(i, l, 0.5, this.t3, 0);
        const fx = this.r.tx[i], fz = this.r.tz[i];
        g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.06, 0.5, 0.06, C_WHITE);
        g.box(this.t3[0], this.t3[1] + 0.38, this.t3[2], fx, fz, 0.065, 0.08, 0.065, C_BLACK);
        g.box(this.t3[0], this.t3[1] + 0.22, this.t3[2], fx, fz, 0.068, 0.05, 0.068, C_ORANGE);
      }
    }
  }

  // ───────────────────────────── bridges ─────────────────────────────
  private bridges(): void {
    const r = this.r, P = this.P, g = this.out.main;
    const sea = r.desc.ref.sea || r.desc.ref.coastal !== null;
    const pal = this.pal;
    const fascia = sea ? pal.fasciaSea : pal.fascia;
    const plan = bridgePlanOf(r);
    const bk = this.style.bridge;
    for (let i = this.i0; i < this.i1; i++) {
      if (r.kind[i] !== K_BRIDGE || r.kind[i + 1] !== K_BRIDGE) continue;
      const piece = this.pieceOf(i);
      this.setTag(piece); // S08: this row falls with its piece
      const ea = this.a2At(i), eb = this.a2At(i + 1);
      // R02: chain bridges hang a swaying plank deck between towers (no concrete parapets)
      if (bk === 'chain') this.chainDeckRow(i);
      else {
        const prof = (e: number): [number, number, number[]][] => [
          [-e - 0.65, -2.2, pal.deckUnder as unknown as number[]],
          [-e - 0.65, 1.0, fascia as unknown as number[]],
          [-e - 0.15, 1.0, pal.parapet as unknown as number[]],
          [-e - 0.15, 0.0, pal.parapet as unknown as number[]],
        ];
        // left parapet + fascia (bottom → up → top → inner face)
        const pa = prof(ea), pb = prof(eb);
        for (let q = 0; q < 3; q++) {
          this.pt(i, pa[q][0], pa[q][1], P, 0);
          this.pt(i, pa[q + 1][0], pa[q + 1][1], P, 3);
          this.pt(i + 1, pb[q + 1][0], pb[q + 1][1], P, 6);
          this.pt(i + 1, pb[q][0], pb[q][1], P, 9);
          g.quad(P, pa[q + 1][2]);
        }
        // right parapet (inner face → top → fascia down)
        const ra: [number, number][] = [[ea + 0.15, 0], [ea + 0.15, 1.0], [ea + 0.65, 1.0], [ea + 0.65, -2.2]];
        const rb: [number, number][] = [[eb + 0.15, 0], [eb + 0.15, 1.0], [eb + 0.65, 1.0], [eb + 0.65, -2.2]];
        const rc = [pal.parapet, pal.parapet, fascia];
        for (let q = 0; q < 3; q++) {
          this.pt(i, ra[q][0], ra[q][1], P, 0);
          this.pt(i, ra[q + 1][0], ra[q + 1][1], P, 3);
          this.pt(i + 1, rb[q + 1][0], rb[q + 1][1], P, 6);
          this.pt(i + 1, rb[q][0], rb[q][1], P, 9);
          g.quad(P, rc[q]);
        }
        // the pavement stops at a2: fill a2 → a2+0.15 (parapet foot) both sides
        for (const side of [1, -1]) {
          const l0a = side * ea, l1a = side * (ea + 0.15), l0b = side * eb, l1b = side * (eb + 0.15);
          if (side > 0) {
            this.pt(i, l0a, 0, P, 0);
            this.pt(i, l1a, 0, P, 3);
            this.pt(i + 1, l1b, 0, P, 6);
            this.pt(i + 1, l0b, 0, P, 9);
          } else {
            this.pt(i, l1a, 0, P, 0);
            this.pt(i, l0a, 0, P, 3);
            this.pt(i + 1, l0b, 0, P, 6);
            this.pt(i + 1, l1b, 0, P, 9);
          }
          g.quad(P, pal.shoulder);
        }
        // underside (faces down: right → left)
        this.pt(i, ea + 0.65, -2.2, P, 0);
        this.pt(i, -ea - 0.65, -2.2, P, 3);
        this.pt(i + 1, -eb - 0.65, -2.2, P, 6);
        this.pt(i + 1, eb + 0.65, -2.2, P, 9);
        g.quad(P, pal.deckUnder);
      }
      // R02: arches of crystal blocks / bone under the deck, icicles off an ice deck
      if (bk === 'crystalArch' || bk === 'boneArch') this.archRow(i, bk === 'boneArch');
      else if (bk === 'ice') this.icicles(i);
      if (bk === 'crystalArch' && this.variant >= 0) {
        this.neonTube(i, i + 1, (k) => this.a2At(k) + 0.4, 1.06, 0.1, 0.06, NEON_KIND_TUBE, pal.glow);
        this.neonTube(i, i + 1, (k) => -this.a2At(k) - 0.4, 1.06, 0.1, 0.06, NEON_KIND_TUBE, pal.glow);
      }
      if (this.neon) {
        // R02 neon: light tubes on both parapet tops + a glowing line along each deck edge (viaducts drawn in light)
        this.neonTube(i, i + 1, (k) => this.a2At(k) + 0.4, 1.035, 0.07, 0.035);
        this.neonTube(i, i + 1, (k) => -this.a2At(k) - 0.4, 1.035, 0.07, 0.035);
        this.neonTube(i, i + 1, (k) => this.a2At(k) + 0.68, 0.2, 0.03, 0.06);
        this.neonTube(i, i + 1, (k) => -this.a2At(k) - 0.68, 0.2, 0.03, 0.06);
      }
      if (piece >= 0) {
        // S08: one parapet collider per side per breakable piece (it goes off while the piece falls)
        if (i === this.bp!.p0[piece]) {
          const sa = this.sOf(i), sb = this.sOf(this.bp!.p1[piece]);
          this.cuboidAlong(sa, sb, ea + 0.75, 0.5, 0.6, 0.75, TAG_CONCRETE, piece);
          this.cuboidAlong(sa, sb, -ea - 0.75, 0.5, 0.6, 0.75, TAG_CONCRETE, piece);
        }
      } else if (i % 2 === 0) {
        const sa = this.sOf(i), sb = this.sOf(Math.min(r.n, i + 2));
        this.cuboidAlong(sa, sb, ea + 0.75, 0.5, 0.6, 0.75, TAG_CONCRETE);
        this.cuboidAlong(sa, sb, -ea - 0.75, 0.5, 0.6, 0.75, TAG_CONCRETE);
      }
      // piers every ~48 m (not right at the abutments, never on a highway the bridge crosses): S08 bridgePlan.ts
      const pj = plan.rowPier[i];
      if (pj >= 0) {
        const pt = this.bp && plan.runs[plan.pierRun[pj]].breakable ? PIER_TAG + pj : -1;
        this.setTag(pt);
        this.pier(i, pt);
      }
    }
    this.setTag(-1);
    if (bk === 'chain') this.chainTowers(plan);
    // abutments at bridge ends
    for (const sp of r.spans) {
      if (sp.kind !== K_BRIDGE) continue;
      for (const s of [sp.s0, sp.s1]) {
        const i = Math.round(s / r.ds);
        if (i < this.i0 || i > this.i1 || (i === this.i1 && i !== r.n)) continue;
        this.pt(i, 0, -2.6, this.t3, 0);
        const e = this.a2At(i);
        g.box(this.t3[0], this.t3[1] - 1.5, this.t3[2], r.tx[i], r.tz[i], e + 1.2, 2.2, 1.6, pal.pier, this.gradeS(s), false);
      }
    }
  }

  // ───────────────────────────── R02 · bridge styles ─────────────────────────────
  /** Arch depth of bay a → b: deep enough to read, never into the ground / water (m below the deck soffit). */
  private archDepth(a: number, b: number): number {
    const r = this.r;
    const key = a * 65536 + b;
    const m = this.archMemo.get(key);
    if (m !== undefined) return m;
    let clear = Infinity;
    const step = Math.max(1, Math.floor((b - a) / 8));
    for (let k = a; k <= b; k += step) {
      const wl = r.wl ? r.wl[k] : NaN;
      const floor = wl === wl ? Math.max(r.g[k], wl) : r.g[k];
      clear = Math.min(clear, r.y[k] - 2.8 - floor - 0.6);
    }
    const d = Math.max(0, Math.min(clear, 0.36 * (b - a) * r.ds, 42));
    this.archMemo.set(key, d);
    return d;
  }
  private archMemo = new Map<number, number>();
  /** Height (relative to the deck) of the arch rib's centre at sample k of bay a → b. */
  private archH(k: number, a: number, b: number, D: number): number {
    const u = (k - a) / Math.max(1, b - a);
    return -2.8 - D * (1 - Math.sin(Math.PI * Math.max(0, Math.min(1, u))));
  }

  /**
   * R02: one row of the twin arch ribs under a crystal-arch / bone-arch bridge (between its supports) + a spandrel
   * column every second row. Crystal = glowing pink / cyan blocks in the styled mesh (they crack and burst when the
   * span breaks: BridgeSystem), bone = ivory vertebrae in the road mesh. Tagged with the row's piece (falls with it).
   */
  private archRow(i: number, bone: boolean): void {
    if (!this.bayOf(i)) return;
    const a = this.bay[0], b = this.bay[1];
    if (b - a < 3) return;
    const D = this.archDepth(a, b);
    if (D < 2.5) return;
    const r = this.r, pal = this.pal, g = this.out.main;
    const hA = this.archH(i, a, b, D), hB = this.archH(i + 1, a, b, D);
    const e = this.a2At(i);
    const fx = r.tx[i], fz = r.tz[i];
    const A = this.TA, B = this.TB;
    for (const side of [1, -1]) {
      const l = side * e * 0.55;
      this.pt(i, l, hA, A, 0);
      this.pt(i + 1, l, hB, B, 0);
      const h = hash32(this.salt, i, side + 500);
      if (bone) {
        const c = mulc(pal.white, 0.9 + (h % 100) / 700);
        this.prism(A[0], A[1], A[2], B[0], B[1], B[2], fx, fz, 0.55, 0.5, c);
        g.box(A[0], A[1], A[2], fx, fz, 0.8, 0.72, 0.32, mulc(pal.white, 0.97)); // a vertebra at each joint
      } else {
        // a crystal block (a little short so the blocks read), pink or cyan
        const k = 0.05;
        const c = h % 3 === 0 ? pal.accent : pal.asph;
        this.sPrism(i, l, NEON_KIND_SOLID, A[0] + (B[0] - A[0]) * k, A[1] + (B[1] - A[1]) * k, A[2] + (B[2] - A[2]) * k,
          B[0] - (B[0] - A[0]) * k, B[1] - (B[1] - A[1]) * k, B[2] - (B[2] - A[2]) * k, fx, fz, 0.75, 0.62, c);
      }
      // spandrel column from the arch up to the soffit
      if (i % 2 === 0 && hA + 0.6 < -2.9) {
        this.pt(i, l, hA + 0.55, A, 0);
        this.pt(i, l, -2.2, B, 0);
        if (bone) this.prism(A[0], A[1], A[2], B[0], B[1], B[2], fx, fz, 0.2, 0.2, pal.white);
        else this.sPrism(i, l, NEON_KIND_SOLID, A[0], A[1], A[2], B[0], B[1], B[2], fx, fz, 0.28, 0.28, h % 2 ? pal.asph : pal.accent);
      }
    }
    // bone: a rib bracing both arches every 4th row (the bridge is a giant spine)
    if (bone && i % 4 === 0) {
      this.pt(i, e * 0.55, hA - 0.2, A, 0);
      this.pt(i, -e * 0.55, hA - 0.2, B, 0);
      this.prism(A[0], A[1], A[2], B[0], B[1], B[2], fx, fz, 0.25, 0.3, mulc(pal.white, 0.93));
    }
  }
  private TA = [0, 0, 0];
  private TB = [0, 0, 0];

  /** R02: icicles hanging off both deck edges of an ice bridge (styled mesh, ice look). */
  private icicles(i: number): void {
    const r = this.r, e = this.a2At(i), nb = this.out.neon;
    const A = this.TA;
    for (const side of [1, -1]) {
      for (let q = 0; q < 2; q++) {
        const h = hash32(this.salt, i, 700 + q * 3 + side);
        const s = this.sOf(i) + (q + 0.2 + (h % 100) / 170) * r.ds * 0.5;
        const len = 0.5 + ((h >>> 8) % 1000) / 420;
        this.ptS(s, side * (e + 0.4 + ((h >>> 20) % 40) / 100), -2.15, A, 0);
        nb.setExt(this.sOf(i), side * e, this.a1At(i), this.sc(NEON_KIND_SOLID, false, 2));
        const w = 0.12 + len * 0.04;
        const x = A[0], y = A[1], z = A[2], ty = y - len;
        const c = C_ICE;
        nb.tri(x + w, y, z, x, y, z + w, x, ty, z, c[0], c[1], c[2]);
        nb.tri(x, y, z + w, x - w, y, z, x, ty, z, c[0], c[1], c[2]);
        nb.tri(x - w, y, z, x, y, z - w, x, ty, z, c[0], c[1], c[2]);
        nb.tri(x, y, z - w, x + w, y, z, x, ty, z, c[0], c[1], c[2]);
      }
    }
  }

  /** R02: chain height above the deck at sample k (towers at the supports, lowest mid-bay). */
  private chainY(k: number): number {
    if (!this.bayOf(k)) return CHAIN_H;
    const a = this.bay[0], b = this.bay[1];
    return chainHeightAt((k - a) / Math.max(1, b - a));
  }

  /**
   * R02: one row of a chain bridge (styled mesh, plank look, swaying in the wind with the plank deck): dark timber
   * underside + edge beams, a chain handrail on iron posts, hangers up to the two main chains slung between towers.
   */
  private chainDeckRow(i: number): void {
    const r = this.r, nb = this.out.neon, pal = this.pal;
    const wood = this.style.look === 'plank' ? pal.accent : rgb(0x3e2a1a);
    this.swayOn = true;
    const code = this.sc(NEON_KIND_SOLID, false, 4);
    const eA = this.a2At(i), eB = this.a2At(i + 1);
    // underside (faces down)
    const prev = this.cv;
    this.cv = wood;
    this.nCorner(0, i, eA + 0.3, -0.45, 0, code);
    this.nCorner(1, i, -eA - 0.3, -0.45, 0, code);
    this.nCorner(2, i + 1, -eB - 0.3, -0.45, 0, code);
    this.nCorner(3, i + 1, eB + 0.3, -0.45, 0, code);
    nb.quadX(this.NP, this.NC, this.NE);
    this.cv = prev;
    const T = this.t3, fx = r.tx[i], fz = r.tz[i];
    for (const side of [1, -1]) {
      this.neonTube(i, i + 1, (k) => side * (this.a2At(k) + 0.25), -0.2, 0.25, 0.22, NEON_KIND_SOLID, wood, true, 4);
      this.neonTube(i, i + 1, (k) => side * (this.a2At(k) + 0.45), 1.0, 0.04, 0.04, NEON_KIND_SOLID, C_IRON, true, 4);
      this.neonTube(i, i + 1, (k) => side * (this.a2At(k) + 0.6), (k) => this.chainY(k), 0.09, 0.09, NEON_KIND_SOLID, C_IRON, true, 4);
      if (i % 2 === 0) {
        this.pt(i, side * (eA + 0.45), 0.5, T, 0);
        this.sBox(i, side * eA, NEON_KIND_SOLID, T[0], T[1], T[2], fx, fz, 0.06, 0.5, 0.06, C_IRON, 4);
        const cy = this.chainY(i);
        if (cy > 1.2) {
          this.pt(i, side * (eA + 0.6), cy / 2, T, 0);
          this.sBox(i, side * eA, NEON_KIND_SOLID, T[0], T[1], T[2], fx, fz, 0.03, cy / 2, 0.03, C_IRON, 4);
        }
      }
    }
    this.swayOn = false;
  }

  /** R02: chain-bridge towers at every support this chunk owns: twin posts, a cross beam, lanterns on top. */
  private chainTowers(plan: BridgePlan): void {
    const r = this.r, g = this.out.main, pal = this.pal, T = this.t3;
    for (const run of plan.runs) {
      for (let k = 0; k < run.supRow.length; k++) {
        const j = run.supRow[k];
        if (j < this.i0 || j > this.i1 || (j === this.i1 && j !== r.n) || run.supKind[k] === SUP_ANCHOR) continue;
        const pj = run.supPier[k];
        this.setTag(pj >= 0 && this.bp && run.breakable ? PIER_TAG + pj : -1);
        const e = this.a2At(j), fx = r.tx[j], fz = r.tz[j];
        const post = this.style.look === 'plank' ? pal.post : rgb(0x5a4030);
        for (const side of [1, -1]) {
          this.pt(j, side * (e + 0.6), (CHAIN_H + 0.2) / 2, T, 0);
          g.box(T[0], T[1], T[2], fx, fz, 0.32, (CHAIN_H + 1.2) / 2, 0.32, post, 0, false);
          this.pt(j, side * (e + 0.6), CHAIN_H + 1.05, T, 0);
          this.sBox(j, side * e, NEON_KIND_LAMP, T[0], T[1], T[2], fx, fz, 0.2, 0.26, 0.2, pal.glow, 4);
        }
        this.pt(j, 0, CHAIN_H + 0.35, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, e + 0.95, 0.3, 0.32, post, 0, false);
      }
    }
    this.setTag(-1);
  }

  private pier(i: number, seg = -1): void {
    const r = this.r, g = this.out.main, pal = this.pal;
    const e = this.a2At(i);
    const top = r.y[i] - 2.2;
    const ground = Math.min(r.g[i], top - 1) - 1.5;
    const fx = r.tx[i], fz = r.tz[i];
    const x = r.x[i], z = r.z[i];
    // cap beam
    g.box(x, top - 0.7, z, fx, fz, e - 0.5, 0.7, 1.4, pal.pier);
    const hgt = top - 1.4 - ground;
    if (hgt > 1) {
      const wl = r.wl ? r.wl[i] : NaN;
      const water = r.g[i] < 0.3 || wl === wl;
      const cy = ground + hgt / 2;
      // twin columns under the carriageways (sky-high crossings get stouter ones); country bridges: one column
      const cw = (this.minor ? 0.8 : 1.1) + Math.min(0.9, hgt * 0.012);
      for (const side of this.minor ? [0] : [1, -1]) {
        const l = side * (e * 0.45);
        const cx = x - fz * l, cz = z + fx * l;
        g.box(cx, cy, cz, fx, fz, cw, hgt / 2, cw, pal.pier);
        // R02 neon: a glowing band round each column under the cap
        if (this.neon && hgt > 6) this.neonBox(i, 0, cx, cy + hgt / 2 - 1.1, cz, fx, fz, cw + 0.05, 0.14, cw + 0.05);
        if (water) g.box(cx, Math.max(ground + 1, (wl === wl ? wl : CONFIG.world.waterLevel) - 0.6), cz, fx, fz, cw + 0.08, 1.2, cw + 0.08, pal.pierWet);
        this.out.cols.push({ type: 'cuboid', c: [cx, cy, cz], h: [cw, hgt / 2, cw], fx, fz, pitch: 0, tag: TAG_CONCRETE, ...(seg >= 0 ? { seg } : {}) });
      }
      // R02 timber trestles: X-bracing between the twin columns, every 8 m up
      if (this.style.bridge === 'plank' && !this.minor && hgt > 5) {
        const l = e * 0.45;
        const x0 = x + fz * l, z0 = z - fx * l, x1 = x - fz * l, z1 = z + fx * l;
        for (let y0 = ground + 1; y0 + 4 < top - 1.4; y0 += 8) {
          const y1 = Math.min(top - 1.4, y0 + 7);
          this.prism(x0, y0, z0, x1, y1, z1, fx, fz, 0.18, 0.14, pal.pier);
          this.prism(x1, y0, z1, x0, y1, z0, fx, fz, 0.18, 0.14, pal.pier);
        }
      }
    }
  }

  // ───────────────────────────── tunnels ─────────────────────────────
  private tubeProfile(): [number, number][] {
    const W = this.W;
    // right → left over the top so the faces point INTO the tube
    return [[W, -0.1], [W, 1.1], [W, 5.2], [W * 0.72, 7.6], [W * 0.32, 8.7], [-W * 0.32, 8.7], [-W * 0.72, 7.6], [-W, 5.2], [-W, 1.1], [-W, -0.1]];
  }

  private tunnels(): void {
    const r = this.r, P = this.P, g = this.out.main, tl = this.out.tun;
    const prof = this.tubeProfile();
    const cols = [C_TUN_TILE, C_TUN_WALL, C_TUN_CEIL, C_TUN_CEIL, C_TUN_CEIL, C_TUN_CEIL, C_TUN_CEIL, C_TUN_WALL, C_TUN_TILE];
    const W = this.W;
    for (let i = this.i0; i < this.i1; i++) {
      if (r.kind[i] !== K_TUNNEL || r.kind[i + 1] !== K_TUNNEL) continue;
      // T5-N07: inside a Sea Tube the seatube feature draws the twin bores (lining, light strips, glass); walls stay
      if (tubeLiningRow(r, i) && tubeLiningRow(r, i + 1)) {
        if (i % 2 === 0) {
          const sa = this.sOf(i), sb = this.sOf(Math.min(r.n, i + 2));
          this.cuboidAlong(sa, sb, W + 0.6, 3, 0.6, 3.2, TAG_CONCRETE);
          this.cuboidAlong(sa, sb, -W - 0.6, 3, 0.6, 3.2, TAG_CONCRETE);
        }
        continue;
      }
      for (let q = 0; q < prof.length - 1; q++) {
        this.pt(i, prof[q][0], prof[q][1], P, 0);
        this.pt(i, prof[q + 1][0], prof[q + 1][1], P, 3);
        this.pt(i + 1, prof[q + 1][0], prof[q + 1][1], P, 6);
        this.pt(i + 1, prof[q][0], prof[q][1], P, 9);
        g.quad(P, mulc(cols[q], this.jitter(i, q)));
      }
      // light strips on both walls (facing inward)
      for (const side of [1, -1]) {
        const l = side * (W - 0.05);
        if (side > 0) {
          this.pt(i, l, 4.75, P, 0);
          this.pt(i, l, 5.05, P, 3);
          this.pt(i + 1, l, 5.05, P, 6);
          this.pt(i + 1, l, 4.75, P, 9);
        } else {
          this.pt(i + 1, l, 4.75, P, 0);
          this.pt(i + 1, l, 5.05, P, 3);
          this.pt(i, l, 5.05, P, 6);
          this.pt(i, l, 4.75, P, 9);
        }
        tl.quad(P, [1, 1, 1]);
      }
      if (i % 4 === 0) {
        for (const l of [-W * 0.42, W * 0.42]) {
          this.pt(i, l, 8.05, this.t3, 0);
          tl.box(this.t3[0], this.t3[1], this.t3[2], r.tx[i], r.tz[i], 0.35, 0.08, 0.7, [1, 1, 1], 0, false);
        }
      }
      if (i % 2 === 0) {
        const sa = this.sOf(i), sb = this.sOf(Math.min(r.n, i + 2));
        this.cuboidAlong(sa, sb, W + 0.6, 3, 0.6, 3.2, TAG_CONCRETE);
        this.cuboidAlong(sa, sb, -W - 0.6, 3, 0.6, 3.2, TAG_CONCRETE);
      }
    }
  }

  private galleries(): void {
    const r = this.r, P = this.P, g = this.out.main, tl = this.out.tun;
    const W = this.W;
    for (let i = this.i0; i < this.i1; i++) {
      if (r.kind[i] !== K_GALLERY || r.kind[i + 1] !== K_GALLERY) continue;
      const sp = r.spans.find((x) => x.kind === K_GALLERY && this.sOf(i) >= x.s0 - 1 && this.sOf(i) <= x.s1 + 1);
      const open = sp ? sp.side || 1 : 1; // valley side
      const wall = -open;
      // mountain-side wall (inner face toward the road)
      const lw = wall * W;
      if (wall > 0) {
        this.pt(i + 1, lw, -0.1, P, 0);
        this.pt(i, lw, -0.1, P, 3);
        this.pt(i, lw, 7.2, P, 6);
        this.pt(i + 1, lw, 7.2, P, 9);
      } else {
        this.pt(i, lw, -0.1, P, 0);
        this.pt(i + 1, lw, -0.1, P, 3);
        this.pt(i + 1, lw, 7.2, P, 6);
        this.pt(i, lw, 7.2, P, 9);
      }
      g.quad(P, C_TUN_WALL);
      // roof: underside (faces down) and top (faces up)
      const l0 = Math.min(wall * (W + 0.6), open * (W + 1.6)), l1 = Math.max(wall * (W + 0.6), open * (W + 1.6));
      this.pt(i, l1, 7.2, P, 0);
      this.pt(i, l0, 7.2, P, 3);
      this.pt(i + 1, l0, 7.2, P, 6);
      this.pt(i + 1, l1, 7.2, P, 9);
      g.quad(P, C_TUN_CEIL);
      this.pt(i, l0, 8.1, P, 0);
      this.pt(i, l1, 8.1, P, 3);
      this.pt(i + 1, l1, 8.1, P, 6);
      this.pt(i + 1, l0, 8.1, P, 9);
      g.quad(P, C_GAL_ROOF);
      // roof edge (valley side)
      const le = open * (W + 1.6);
      if (open > 0) {
        this.pt(i, le, 7.2, P, 0);
        this.pt(i + 1, le, 7.2, P, 3);
        this.pt(i + 1, le, 8.1, P, 6);
        this.pt(i, le, 8.1, P, 9);
      } else {
        this.pt(i + 1, le, 7.2, P, 0);
        this.pt(i, le, 7.2, P, 3);
        this.pt(i, le, 8.1, P, 6);
        this.pt(i + 1, le, 8.1, P, 9);
      }
      g.quad(P, C_PORTAL_TRIM);
      // light strip on the wall
      const ll = wall * (W - 0.05);
      if (wall > 0) {
        this.pt(i, ll, 5.6, P, 0);
        this.pt(i, ll, 5.9, P, 3);
        this.pt(i + 1, ll, 5.9, P, 6);
        this.pt(i + 1, ll, 5.6, P, 9);
      } else {
        this.pt(i + 1, ll, 5.6, P, 0);
        this.pt(i + 1, ll, 5.9, P, 3);
        this.pt(i, ll, 5.9, P, 6);
        this.pt(i, ll, 5.6, P, 9);
      }
      tl.quad(P, [1, 1, 1]);
      if (i % 2 === 0) {
        // valley-side columns
        this.pt(i, open * (W + 0.9), 3.6, this.t3, 0);
        g.box(this.t3[0], this.t3[1], this.t3[2], r.tx[i], r.tz[i], 0.4, 3.6, 0.4, C_PORTAL);
        this.out.cols.push({ type: 'cuboid', c: [this.t3[0], this.t3[1], this.t3[2]], h: [0.4, 3.6, 0.4], fx: r.tx[i], fz: r.tz[i], pitch: 0, tag: TAG_CONCRETE });
        const sa = this.sOf(i), sb = this.sOf(Math.min(r.n, i + 2));
        this.cuboidAlong(sa, sb, wall * (W + 0.6), 3.4, 0.6, 3.6, TAG_CONCRETE);
      }
    }
  }

  /** Art-deco portal facades at tunnel / gallery ends. */
  private portals(): void {
    const r = this.r, g = this.out.main;
    for (let k = 0; k < r.spans.length; k++) {
      const sp = r.spans[k];
      if (sp.kind !== K_TUNNEL && sp.kind !== K_GALLERY) continue;
      for (const [s, face] of [[sp.s0, -1], [sp.s1, 1]] as [number, number][]) {
        const i = Math.round(s / r.ds);
        if (i < this.i0 || i > this.i1 || (i === this.i1 && i !== r.n)) continue;
        if (sp.kind === K_TUNNEL) this.tunnelPortal(s, face);
        else this.galleryPortal(s, face, sp.side || 1);
      }
    }
    void g;
  }

  private tunnelPortal(s: number, face: number): void {
    const g = this.out.main;
    const W = this.W;
    const [fx, fz] = this.tanS(s);
    // frame: outward = face·f; the facade occupies [s, s − face·1.6] (into the tunnel)
    const sc = s - face * 0.8;
    const block = (l0: number, l1: number, h0: number, h1: number, c: ArrayLike<number>, depth = 0.8) => {
      this.ptS(sc, (l0 + l1) / 2, (h0 + h1) / 2, this.t3, 0);
      g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, (l1 - l0) / 2, (h1 - h0) / 2, depth, c, 0, false);
    };
    block(-W - 9, -W, -3, 15, C_PORTAL);
    block(W, W + 9, -3, 15, C_PORTAL);
    block(-W, W, 9.3, 15, C_PORTAL);
    block(-W - 9.6, W + 9.6, 14.6, 15.4, C_PORTAL_SAND, 0.95);
    block(-W * 0.55, W * 0.55, 15.4, 18.2, C_PORTAL_TRIM, 0.7);
    block(-W * 0.3, W * 0.3, 18.2, 19.6, C_PORTAL, 0.6);
    // vertical coral fins on the piers
    for (const l of [-W - 6, -W - 3, W + 3, W + 6]) block(l - 0.4, l + 0.4, 2, 14.6, C_PORTAL_TRIM, 0.95);
    // spandrels between the arch and the lintel
    const arch = this.tubeProfile().slice(2, 8); // (W,5.2) … (−W,5.2)
    const P = this.P;
    for (const zf of [-face, face]) {
      const sOff = sc + zf * 0.8;
      for (let q = 0; q < arch.length - 1; q++) {
        const [la, ha] = arch[q], [lb, hb] = arch[q + 1];
        const outward = zf === face ? face : -face; // +1 → faces +f
        if (outward > 0) {
          this.ptS(sOff, la, ha, P, 0);
          this.ptS(sOff, lb, hb, P, 3);
          this.ptS(sOff, lb, 9.4, P, 6);
          this.ptS(sOff, la, 9.4, P, 9);
        } else {
          this.ptS(sOff, lb, hb, P, 0);
          this.ptS(sOff, la, ha, P, 3);
          this.ptS(sOff, la, 9.4, P, 6);
          this.ptS(sOff, lb, 9.4, P, 9);
        }
        g.quad(P, C_PORTAL);
      }
    }
    // wall caps beside the opening (between the tube walls and the piers, up to the arch spring)
  }

  private galleryPortal(s: number, face: number, open: number): void {
    const g = this.out.main;
    const W = this.W;
    const [fx, fz] = this.tanS(s);
    const sc = s - face * 0.6;
    this.ptS(sc, -open * (W + 2.5), 4.8, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 2.4, 5.2, 0.6, C_PORTAL, 0, false);
    this.ptS(sc, open * 0.5, 8.6, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, W + 2.4, 0.55, 0.65, C_PORTAL_TRIM, 0, false);
  }

  // ───────────────────────────── gantries & signs ─────────────────────────────
  private gantries(): void {
    const r = this.r, g = this.out.main;
    for (const gt of r.features.gantries) {
      if (!this.ownsStation(gt.s)) continue;
      if (tollRailGap(r, gt.s)) continue; // T5-N08: the toll plaza's LED signals replace it
      const side = gt.side;
      const s = gt.s;
      const [fx, fz] = this.tanS(s);
      const i = Math.round(s / r.ds);
      const a2 = this.a2At(i), a1 = this.a1At(i);
      // S08: a gantry on a breakable deck falls with its piece
      const gp = this.pieceOf(Math.min(r.n - 1, i));
      this.setTag(gp);
      // posts
      for (const l of [side * 0.75, side * (a2 + 1.3)]) {
        this.ptS(s, l, 3.9, this.t3, 0);
        g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.22, 3.9, 0.22, C_STEEL);
        this.out.cols.push({ type: 'cuboid', c: [this.t3[0], this.t3[1], this.t3[2]], h: [0.25, 3.9, 0.25], fx, fz, pitch: 0, tag: TAG_METAL, ...(gp >= 0 ? { seg: gp } : {}) });
      }
      // truss beam
      const lc = side * (a2 + 1.3 + 0.75) / 2;
      this.ptS(s, lc, 7.45, this.t3, 0);
      g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, (a2 + 1.3 - 0.75) / 2 + 0.3, 0.42, 0.32, C_STEEL);
      // panels facing the approaching traffic (traffic travels side·f → panel front faces −side·f)
      const panels = this.townPanel(gt.panels, side, i);
      const np = panels.length;
      const lane0 = this.a0, lane1 = a1;
      const pw = (lane1 - lane0) / np;
      const sP = s - side * 0.45;
      for (let k = 0; k < np; k++) {
        const [name, arrow] = panels[k];
        const lm0 = lane0 + k * pw + 0.25, lm1 = lane0 + (k + 1) * pw - 0.25;
        const lmid = side * (lm0 + lm1) / 2;
        const half = (lm1 - lm0) / 2;
        this.ptS(sP, lmid, 6.7, this.t3, 0);
        g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, half, 1.25, 0.08, C_SIGN_GREEN);
        // text (upper part) — textured quad just in front of the panel
        const uv = this.atlas.slot(name, 0);
        const sF = sP - side * 0.1;
        this.signQuad(sF, side, lmid, half - 0.15, 6.85, 7.75, uv);
        // arrow (lower part), white geometry
        this.arrow(sF - side * 0.01, side, lmid, 6.05, arrow, C_WHITE, this.out.main);
      }
    }
    this.setTag(-1);
  }

  /**
   * S05-b: town names on the gantries: the nearest town reachable through the junction ahead (its country T-links)
   * gets a panel "ASHFORD 4" with an arrow toward it (memoized verdicts only: none until the towns scan saw the area).
   */
  private townPanel(panels: [string, number][], side: number, i: number): [string, number][] {
    if (panels.length >= 3) return panels;
    const r = this.r;
    const node = side > 0 ? r.desc.b : r.desc.a;
    let town: ReturnType<typeof townNearJunction> = null;
    try {
      town = townNearJunction(node.key, node.x, node.z);
    } catch {
      town = null;
    }
    if (!town) return panels;
    const name = town.name.toUpperCase();
    for (const p of panels) if (p[0].toUpperCase() === name) return panels;
    const gx = r.x[Math.max(0, Math.min(r.n, i))], gz = r.z[Math.max(0, Math.min(r.n, i))];
    const km = Math.max(1, Math.round(len2(town.ax - gx, town.az - gz) / 1000));
    // arrow: the town seen from the junction vs the travel direction (same rule as the destination panels)
    const tdx = r.tx[Math.max(0, Math.min(r.n, i))] * side, tdz = r.tz[Math.max(0, Math.min(r.n, i))] * side;
    const fx = town.ax - node.x, fz = town.az - node.z;
    const fl = len2(fx, fz) || 1;
    const dot = (tdx * fx + tdz * fz) / fl;
    const cr = tdx * fz - tdz * fx;
    const arrow = dot > 0.8 ? 0 : cr > 0 ? 1 : -1;
    return [...panels, [`${name} ${km}`, arrow]];
  }

  /** S05-b: "ASHFORD · 1.2 km" boards on a town's country road, 40 m in from each end, facing the drivers heading in. */
  private townBoards(): void {
    const r = this.r;
    let t: ReturnType<typeof townSiteForRoute> = null;
    try {
      t = townSiteForRoute(r);
    } catch {
      t = null;
    }
    if (!t) return;
    const sc = (t.s0 + t.s1) / 2;
    const name = t.site.name.toUpperCase();
    const sA = r.trimA + 40, sB = r.L - r.trimB - 40;
    const plain = (s: number) => r.kind[Math.max(0, Math.min(r.n, Math.round(s / r.ds)))] === K_ROAD;
    if (sA < t.s0 - 120 && this.ownsStation(sA) && plain(sA)) this.board(sA, `${name} · ${((sc - sA) / 1000).toFixed(1)} km`, 0, 1);
    if (sB > t.s1 + 120 && this.ownsStation(sB) && plain(sB)) this.board(sB, `${name} · ${((sB - sc) / 1000).toFixed(1)} km`, 0, -1);
  }

  /** Textured sign quad at station s facing −side·f, centred at lateral lc, half width hw, from h0 to h1. */
  private signQuad(s: number, side: number, lc: number, hw: number, h0: number, h1: number, uv: [number, number, number, number]): void {
    const P = this.P;
    // facing −side·f: the viewer looks along +side·f; their right is side·r → left edge at lc − side·hw
    const lL = lc - side * hw, lR = lc + side * hw;
    this.ptS(s, lL, h0, P, 0);
    this.ptS(s, lR, h0, P, 3);
    this.ptS(s, lR, h1, P, 6);
    this.ptS(s, lL, h1, P, 9);
    // viewer-relative BL, BR, TR, TL → CCW as seen by the approaching driver for either side
    this.out.sign.quadUV(P, uv);
  }

  /** Arrow glyph (shaft + head) on a panel facing −side·f. dir: 0 up, ±1 diagonal (+1 = toward the viewer's right). */
  private arrow(s: number, side: number, lc: number, hc: number, dir: number, c: ArrayLike<number>, gb: GeoBuf): void {
    const ang = dir * 0.7;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    // local 2D arrow in (x right, y up) of the viewer
    const shape: [number, number][][] = [
      [[-0.09, -0.42], [0.09, -0.42], [0.09, 0.08], [-0.09, 0.08]],
      [[-0.3, 0.08], [0.3, 0.08], [0.0, 0.46], [0.0, 0.46]],
    ];
    const P = this.P;
    for (const poly of shape) {
      for (let k = 0; k < 4; k++) {
        const [x0, y0] = poly[k];
        const x = x0 * ca + y0 * sa, y = -x0 * sa + y0 * ca;
        // viewer right = side·r (lateral +side)
        this.ptS(s, lc + side * x, hc + y, P, 3 * k);
      }
      gb.quad(P, c); // viewer-relative CCW → faces the approaching driver
    }
  }

  // ───────────────────────────── streetlights ─────────────────────────────
  private streetlights(): void {
    const r = this.r, g = this.out.main, lamp = this.out.lamp, steel = this.pal.steel;
    const f = r.features;
    for (let i = this.i0; i < this.i1; i++) {
      if (i % 8 !== 4) continue;
      const s = this.sOf(i);
      const near = (f.lightsA && s < 650) || (f.lightsB && s > r.L - 650);
      if (!near || r.kind[i] === K_TUNNEL || r.kind[i] === K_GALLERY) continue;
      if (this.style.bridge === 'chain' && r.kind[i] === K_BRIDGE) continue; // R02: the towers' lanterns light it
      this.rowTag(i); // S08: lamps on a breakable deck fall with it
      const fx = r.tx[i], fz = r.tz[i];
      // R02: the style's lamps (lollipops, crystal crowns, glowing mushrooms) stand on both verges
      const lk = this.style.lamps;
      if (lk === 'none') continue;
      if (!this.neon && (lk === 'lollipop' || lk === 'crystalGlow' || lk === 'mushroom')) {
        for (const side of [1, -1]) this.styleLamp(lk, i, side * (this.a2At(i) + 1.6));
        continue;
      }
      if (!this.noMedian(i)) {
        this.pt(i, 0, 6.3, this.t3, 0);
        g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.13, 5.5, 0.13, steel);
        for (const side of [1, -1]) {
          this.pt(i, side * 2.4, 11.6, this.t3, 0);
          g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 2.4, 0.07, 0.07, steel);
          this.pt(i, side * 4.7, 11.45, this.t3, 0);
          if (this.neon) this.neonBox(i, side * 4.7, this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.55, 0.09, 0.3); // R02: neon head
          else lamp.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.5, 0.1, 0.25, [1, 1, 1], 0, false);
        }
      } else {
        for (const side of [1, -1]) {
          const lp = side * (this.a2At(i) + 1.6);
          this.pt(i, lp, 5.6, this.t3, 0);
          g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.13, 5.6, 0.13, steel);
          this.pt(i, lp - side * 1.6, 11.2, this.t3, 0);
          g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 1.6, 0.07, 0.07, steel);
          this.pt(i, lp - side * 3.1, 11.05, this.t3, 0);
          if (this.neon) this.neonBox(i, lp - side * 3.1, this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.55, 0.09, 0.3); // R02: neon head
          else lamp.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.5, 0.1, 0.25, [1, 1, 1], 0, false);
        }
      }
    }
    this.setTag(-1);
  }

  /** R02: one style lamp at sample i, lateral l. */
  private styleLamp(lk: RoadStyle['lamps'], i: number, l: number): void {
    const r = this.r, g = this.out.main, T = this.t3, fx = r.tx[i], fz = r.tz[i], pal = this.pal;
    if (lk === 'lollipop') {
      // a candy-striped stick + a big glowing swirl disc facing the traffic
      this.pt(i, l, 2.7, T, 0);
      this.sBox(i, l, NEON_KIND_SOLID, T[0], T[1], T[2], fx, fz, 0.1, 2.7, 0.1, pal.asph);
      this.pt(i, l, 6.35, T, 0);
      this.sDisc(i, l, NEON_KIND_LAMP, T[0], T[1], T[2], fx, fz, 1.05, 0.14, pal.glow, 10);
      return;
    }
    if (lk === 'crystalGlow') {
      // a slim dark pole crowned with glowing crystals
      this.pt(i, l, 2.6, T, 0);
      g.box(T[0], T[1], T[2], fx, fz, 0.09, 2.6, 0.09, this.pal.post);
      const A = [0, 0, 0], B = [0, 0, 0];
      for (let q = 0; q < 3; q++) {
        const a = (q / 3) * Math.PI * 2 + i;
        const ox = Math.cos(a) * 0.45, oz = Math.sin(a) * 0.45;
        this.pt(i, l, 5.1, A, 0);
        this.pt(i, l, 6.3 + 0.25 * q, B, 0);
        B[0] += ox;
        B[2] += oz;
        this.sPrism(i, l, NEON_KIND_LAMP, A[0], A[1], A[2], B[0], B[1], B[2], fx, fz, 0.17, 0.13, q === 1 ? pal.accent : pal.glow);
      }
      return;
    }
    // mushroom: a cream stem, a wide glowing cap + a small one on top
    this.pt(i, l, 2.2, T, 0);
    g.box(T[0], T[1], T[2], fx, fz, 0.16, 2.2, 0.16, C_CREAM);
    this.pt(i, l, 4.6, T, 0);
    this.sDisc(i, l, NEON_KIND_LAMP, T[0], T[1], T[2], fx, fz, 1.35, 0.22, pal.glow, 8, true);
    this.pt(i, l, 5.05, T, 0);
    this.sDisc(i, l, NEON_KIND_LAMP, T[0], T[1], T[2], fx, fz, 0.7, 0.2, pal.glow, 8, true);
  }

  // ───────────────────────────── kickers ─────────────────────────────
  private kicker(k: Kicker): void {
    const g = this.out.main, P = this.P;
    const side = k.side; // travel direction = side·(+s)
    const steps = 7;
    const col = KICK_COL[k.variant], colS = KICK_SIDE[k.variant];
    const tag: ColTag = { kind: 'road', material: KICK_MAT[k.variant] };
    const l0 = k.l - k.w / 2, l1 = k.l + k.w / 2;
    const prof = (j: number) => {
      const u = j / steps;
      return { s: k.s + side * k.len * u, y: k.h * u * u };
    };
    for (let j = 0; j < steps; j++) {
      const A = prof(j), B = prof(j + 1);
      const sa = Math.min(A.s, B.s), sb = Math.max(A.s, B.s);
      const ya = A.s < B.s ? A.y : B.y, yb = A.s < B.s ? B.y : A.y;
      // top surface (normal up): (sa,l0) (sa,l1) (sb,l1) (sb,l0)
      const stripes = j === steps - 1 ? 6 : 1;
      for (let q = 0; q < stripes; q++) {
        const la = l0 + ((l1 - l0) * q) / stripes, lb = l0 + ((l1 - l0) * (q + 1)) / stripes;
        this.ptS(sa, la, ya + 0.02, P, 0);
        this.ptS(sa, lb, ya + 0.02, P, 3);
        this.ptS(sb, lb, yb + 0.02, P, 6);
        this.ptS(sb, la, yb + 0.02, P, 9);
        g.quad(P, stripes > 1 ? (q % 2 === 0 ? C_YELLOW : C_BLACK) : col);
      }
      // sides
      this.ptS(sa, l1, 0, P, 0);
      this.ptS(sb, l1, 0, P, 3);
      this.ptS(sb, l1, yb + 0.02, P, 6);
      this.ptS(sa, l1, ya + 0.02, P, 9);
      g.quad(P, colS);
      this.ptS(sb, l0, 0, P, 0);
      this.ptS(sa, l0, 0, P, 3);
      this.ptS(sa, l0, ya + 0.02, P, 6);
      this.ptS(sb, l0, yb + 0.02, P, 9);
      g.quad(P, colS);
      // collider hull for this slice
      const pts: number[] = [];
      for (const [ss, yy] of [[sa, ya], [sb, yb]] as [number, number][]) {
        for (const ll of [l0, l1]) {
          this.ptS(ss, ll, yy + 0.02, this.t3, 0);
          pts.push(this.t3[0], this.t3[1], this.t3[2]);
          this.ptS(ss, ll, -0.35, this.t3, 0);
          pts.push(this.t3[0], this.t3[1], this.t3[2]);
        }
      }
      this.out.cols.push({ type: 'hull', pts, tag });
    }
    // lip face (vertical, facing the travel direction)
    const lip = prof(steps);
    if (side > 0) {
      this.ptS(lip.s, l1, 0, P, 0);
      this.ptS(lip.s, l0, 0, P, 3);
      this.ptS(lip.s, l0, lip.y + 0.02, P, 6);
      this.ptS(lip.s, l1, lip.y + 0.02, P, 9);
    } else {
      this.ptS(lip.s, l0, 0, P, 0);
      this.ptS(lip.s, l1, 0, P, 3);
      this.ptS(lip.s, l1, lip.y + 0.02, P, 6);
      this.ptS(lip.s, l0, lip.y + 0.02, P, 9);
    }
    g.quad(P, colS);
    if (k.pocket) {
      // R05: country kicker in its pocket: chevron boards 150 m before, flashing arrows where the pocket opens
      this.chevronBoard(k.s - side * 150, side, k.side * (this.hw + 1.6));
      for (const d of [135, 60]) this.flashArrow(k.s - side * d, side, k.side * (this.hw + 5.4));
      return;
    }
    // approach: painted chevrons on the lane + roadside chevron boards + flashing arrows
    for (let d = 25; d <= 200; d += 25) {
      const s = k.s - side * d;
      this.chevronPaint(s, side, k.l, C_YELLOW);
    }
    for (const d of [200, 110]) this.chevronBoard(k.s - side * d, side, k.side * (this.hw + 1.6));
    for (const d of [170, 80, 25]) this.flashArrow(k.s - side * d, side, k.side * (this.hw + 2.2));
  }

  private chevronPaint(s: number, side: number, lc: number, c: ArrayLike<number>): void {
    const P = this.P, g = this.out.main;
    // "^" pointing along travel: two bars
    for (const sgn of [1, -1]) {
      const la = lc + sgn * 0.15, lb = lc + sgn * 1.3;
      const sa = s, sb = s - side * 1.6;
      const w = 0.22;
      const pts: [number, number][] = [[sa, la], [sa + side * w, la], [sb + side * w, lb], [sb, lb]];
      for (let k = 0; k < 4; k++) this.ptS(pts[k][0], pts[k][1], 0.025, P, 3 * k);
      // ensure upward normal: compute and flip if needed
      const ux = P[3] - P[0], uz = P[5] - P[2], vx = P[6] - P[0], vz = P[8] - P[2];
      const ny = uz * vx - ux * vz;
      if (ny < 0) {
        const Q = [P[9], P[10], P[11], P[6], P[7], P[8], P[3], P[4], P[5], P[0], P[1], P[2]];
        g.quad(Q, c);
      } else g.quad(P, c);
    }
  }

  private chevronBoard(s: number, side: number, l: number): void {
    const g = this.out.main;
    const [fx, fz] = this.tanS(s);
    this.ptS(s, l, 1.1, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.07, 1.1, 0.07, C_STEEL);
    this.ptS(s, l, 2.6, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 1.3, 0.5, 0.05, C_YELLOW);
    for (const off of [-0.7, 0, 0.7]) this.arrowFlat(s - side * 0.07, side, l + off, 2.6, C_BLACK, g);
  }

  /** Small chevron ">" pointing toward the ramp side, facing approaching traffic. */
  private arrowFlat(s: number, side: number, lc: number, hc: number, c: ArrayLike<number>, gb: GeoBuf): void {
    this.arrow(s, side, lc, hc, 0, c, gb);
  }

  private flashArrow(s: number, side: number, l: number): void {
    const g = this.out.main;
    const [fx, fz] = this.tanS(s);
    this.ptS(s, l, 1.3, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.07, 1.3, 0.07, C_STEEL);
    this.ptS(s, l, 2.95, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.75, 0.55, 0.08, C_BLACK);
    this.arrow(s - side * 0.1, side, l, 2.95, 0, [1, 1, 1], this.out.flash);
  }

  // ───────────────────────────── mega jump ─────────────────────────────
  private mega(m: MegaJump): void {
    const r = this.r, g = this.out.main, P = this.P;
    const side = m.side;
    const l0 = m.laneL - m.laneW / 2, l1 = m.laneL + m.laneW / 2;
    const sLo = (a: number, b: number) => Math.min(a, b), sHi = (a: number, b: number) => Math.max(a, b);
    const lane = (sa: number, sb: number, tag: ColTag) => {
      const n = Math.max(1, Math.ceil((sb - sa) / 12));
      const verts: number[] = [], idx: number[] = [];
      for (let k = 0; k <= n; k++) {
        const s = sa + ((sb - sa) * k) / n;
        for (const ll of [Math.min(l0, side * this.hw), Math.max(l1, side * this.hw)]) {
          this.ptS(s, ll, 0, this.t3, 0);
          verts.push(this.t3[0], this.t3[1], this.t3[2]);
        }
        if (k < n) upQuad(verts, idx, 2 * k, 2 * k + 1, 2 * k + 3, 2 * k + 2);
        if (k < n) {
          const s2 = sa + ((sb - sa) * (k + 1)) / n;
          // lane surface + fill between the shoulder edge and the lane
          const la = Math.min(l0, side * this.hw), lb = Math.max(l1, side * this.hw);
          this.ptS(s, la, 0, P, 0);
          this.ptS(s, lb, 0, P, 3);
          this.ptS(s2, lb, 0, P, 6);
          this.ptS(s2, la, 0, P, 9);
          g.quad(P, mulc(C_ASPH, this.jitter(k, 7)));
          // outer skirt
          const lo = side > 0 ? l1 : l0;
          const lo2 = lo + side * 3;
          if (side > 0) {
            this.ptS(s, lo, 0, P, 0);
            this.ptS(s, lo2, -2.4, P, 3);
            this.ptS(s2, lo2, -2.4, P, 6);
            this.ptS(s2, lo, 0, P, 9);
          } else {
            this.ptS(s, lo2, -2.4, P, 0);
            this.ptS(s, lo, 0, P, 3);
            this.ptS(s2, lo, 0, P, 6);
            this.ptS(s2, lo2, -2.4, P, 9);
          }
          g.quad(P, C_SKIRT);
        }
      }
      this.out.cols.push({ type: 'trimesh', verts, idx, tag });
    };
    // approach (up to the kicker toe) and runout (from the landing ramp end)
    lane(sLo(m.sA, m.sKick), sHi(m.sA, m.sKick), TAG_ROAD);
    lane(sLo(m.sLand1, m.sEnd), sHi(m.sLand1, m.sEnd), TAG_ROAD);
    // big kicker (curved), solid sides down to the ground
    const tagK: ColTag = { kind: 'road', material: 'concrete' };
    const steps = 10;
    const kLen = Math.abs(m.sLip - m.sKick);
    for (let j = 0; j < steps; j++) {
      const ua = j / steps, ub = (j + 1) / steps;
      const sa0 = m.sKick + side * kLen * ua, sb0 = m.sKick + side * kLen * ub;
      const ya0 = m.kickH * ua * ua, yb0 = m.kickH * ub * ub;
      const sa = Math.min(sa0, sb0), sb = Math.max(sa0, sb0);
      const ya = sa0 < sb0 ? ya0 : yb0, yb = sa0 < sb0 ? yb0 : ya0;
      const stripes = j === steps - 1 ? 8 : 1;
      for (let q = 0; q < stripes; q++) {
        const la = l0 + ((l1 - l0) * q) / stripes, lb = l0 + ((l1 - l0) * (q + 1)) / stripes;
        this.ptS(sa, la, ya + 0.02, P, 0);
        this.ptS(sa, lb, ya + 0.02, P, 3);
        this.ptS(sb, lb, yb + 0.02, P, 6);
        this.ptS(sb, la, yb + 0.02, P, 9);
        g.quad(P, stripes > 1 ? (q % 2 === 0 ? C_YELLOW : C_BLACK) : j % 2 === 0 ? C_CORAL : C_PEACH);
      }
      const base = m.canyon ? -3 : -1;
      this.ptS(sa, l1, base, P, 0);
      this.ptS(sb, l1, base, P, 3);
      this.ptS(sb, l1, yb, P, 6);
      this.ptS(sa, l1, ya, P, 9);
      g.quad(P, C_CREAM);
      this.ptS(sb, l0, base, P, 0);
      this.ptS(sa, l0, base, P, 3);
      this.ptS(sa, l0, ya, P, 6);
      this.ptS(sb, l0, yb, P, 9);
      g.quad(P, C_CREAM);
      const pts: number[] = [];
      for (const [ss, yy] of [[sa, ya], [sb, yb]] as [number, number][]) {
        for (const ll of [l0, l1]) {
          this.ptS(ss, ll, yy + 0.02, this.t3, 0);
          pts.push(this.t3[0], this.t3[1], this.t3[2]);
          this.ptS(ss, ll, -0.4, this.t3, 0);
          pts.push(this.t3[0], this.t3[1], this.t3[2]);
        }
      }
      this.out.cols.push({ type: 'hull', pts, tag: tagK });
    }
    // lip face
    {
      const base = m.canyon ? -3 : -m.pitDepth - 1;
      const sl = m.sLip;
      if (side > 0) {
        this.ptS(sl, l1, base, P, 0);
        this.ptS(sl, l0, base, P, 3);
        this.ptS(sl, l0, m.kickH, P, 6);
        this.ptS(sl, l1, m.kickH, P, 9);
      } else {
        this.ptS(sl, l0, base, P, 0);
        this.ptS(sl, l1, base, P, 3);
        this.ptS(sl, l1, m.kickH, P, 6);
        this.ptS(sl, l0, m.kickH, P, 9);
      }
      g.quad(P, C_CREAM);
    }
    // landing ramp: front face toward the gap, slope down to the runout
    {
      const sF = m.sLand0, sE = m.sLand1;
      const base = m.canyon ? -3 : -m.pitDepth - 1;
      const n = 6;
      for (let j = 0; j < n; j++) {
        const ua = j / n, ub = (j + 1) / n;
        const sa0 = sF + (sE - sF) * ua, sb0 = sF + (sE - sF) * ub;
        const ya0 = m.landH * (1 - ua), yb0 = m.landH * (1 - ub);
        const sa = Math.min(sa0, sb0), sb = Math.max(sa0, sb0);
        const ya = sa0 < sb0 ? ya0 : yb0, yb = sa0 < sb0 ? yb0 : ya0;
        this.ptS(sa, l0, ya + 0.02, P, 0);
        this.ptS(sa, l1, ya + 0.02, P, 3);
        this.ptS(sb, l1, yb + 0.02, P, 6);
        this.ptS(sb, l0, yb + 0.02, P, 9);
        g.quad(P, j % 2 === 0 ? C_MINT : C_CREAM);
        this.ptS(sa, l1, base, P, 0);
        this.ptS(sb, l1, base, P, 3);
        this.ptS(sb, l1, yb, P, 6);
        this.ptS(sa, l1, ya, P, 9);
        g.quad(P, C_PORTAL);
        this.ptS(sb, l0, base, P, 0);
        this.ptS(sa, l0, base, P, 3);
        this.ptS(sa, l0, ya, P, 6);
        this.ptS(sb, l0, yb, P, 9);
        g.quad(P, C_PORTAL);
        const pts: number[] = [];
        for (const [ss, yy] of [[sa, ya], [sb, yb]] as [number, number][]) {
          for (const ll of [l0, l1]) {
            this.ptS(ss, ll, yy + 0.02, this.t3, 0);
            pts.push(this.t3[0], this.t3[1], this.t3[2]);
            this.ptS(ss, ll, base, this.t3, 0);
            pts.push(this.t3[0], this.t3[1], this.t3[2]);
          }
        }
        this.out.cols.push({ type: 'hull', pts, tag: tagK });
      }
      // front face (faces the kicker: −travel)
      if (side > 0) {
        this.ptS(sF, l0, base, P, 0);
        this.ptS(sF, l1, base, P, 3);
        this.ptS(sF, l1, m.landH, P, 6);
        this.ptS(sF, l0, m.landH, P, 9);
      } else {
        this.ptS(sF, l1, base, P, 0);
        this.ptS(sF, l0, base, P, 3);
        this.ptS(sF, l0, m.landH, P, 6);
        this.ptS(sF, l1, m.landH, P, 9);
      }
      g.quad(P, C_CORAL);
    }
    // separation barrier between the carriageway and the jump lane (kicker → landing end), lane guardrail outside
    const bl = side * (this.hw + 0.8);
    const bA = m.sKick - side * 40, bB = m.sLand1 + side * 40;
    const nB = Math.ceil(Math.abs(bB - bA) / 12);
    const prof: [number, number][] = [[-0.3, 0], [-0.13, 0.24], [-0.09, 0.84], [0.09, 0.84], [0.13, 0.24], [0.3, 0]];
    for (let k = 0; k < nB; k++) {
      const sa = sLo(bA, bB) + (Math.abs(bB - bA) * k) / nB, sb = sLo(bA, bB) + (Math.abs(bB - bA) * (k + 1)) / nB;
      for (let q = 0; q < prof.length - 1; q++) {
        this.ptS(sa, bl + prof[q][0], prof[q][1], P, 0);
        this.ptS(sa, bl + prof[q + 1][0], prof[q + 1][1], P, 3);
        this.ptS(sb, bl + prof[q + 1][0], prof[q + 1][1], P, 6);
        this.ptS(sb, bl + prof[q][0], prof[q][1], P, 9);
        g.quad(P, C_JERSEY);
      }
      this.cuboidAlong(sa, sb, bl, 0.5, 0.32, 0.55, TAG_CONCRETE);
    }
    // outer rail along approach + runout
    const gl = side > 0 ? l1 + 0.4 : l0 - 0.4;
    for (const [a, b] of [[m.sA, m.sKick], [m.sLand1, m.sEnd]] as [number, number][]) {
      const lo = sLo(a, b), hi = sHi(a, b);
      const n = Math.ceil((hi - lo) / 12);
      for (let k = 0; k < n; k++) {
        const sa = lo + ((hi - lo) * k) / n, sb = lo + ((hi - lo) * (k + 1)) / n;
        const pr = side > 0 ? [[0, 0.48], [0, 0.82], [0.12, 0.82], [0.12, 0.48]] : [[-0.12, 0.48], [-0.12, 0.82], [0, 0.82], [0, 0.48]];
        for (let q = 0; q < 3; q++) {
          this.ptS(sa, gl + pr[q][0], pr[q][1], P, 0);
          this.ptS(sa, gl + pr[q + 1][0], pr[q + 1][1], P, 3);
          this.ptS(sb, gl + pr[q + 1][0], pr[q + 1][1], P, 6);
          this.ptS(sb, gl + pr[q][0], pr[q][1], P, 9);
          g.quad(P, C_RAIL);
        }
        this.cuboidAlong(sa, sb, gl + side * 0.55, 0.45, 0.55, 0.75, TAG_METAL);
      }
    }
    // signage: MEGA JUMP banner + flashing arrows + giant chevron boards at the lip
    const sBan = m.sA + side * 30;
    {
      const [fx, fz] = this.tanS(sBan);
      for (const l of [l0 - side * 0.6, l1 + side * 0.6]) {
        this.ptS(sBan, l, 3.6, this.t3, 0);
        g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.2, 3.6, 0.2, C_STEEL);
      }
      this.ptS(sBan, m.laneL, 7.1, this.t3, 0);
      g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, m.laneW / 2 + 0.8, 0.9, 0.1, C_CORAL);
      this.signQuad(sBan - side * 0.12, side, m.laneL, m.laneW / 2 + 0.5, 6.4, 7.8, this.atlas.slot('MEGA JUMP', 2));
    }
    for (const d of [220, 140, 60]) this.flashArrow(m.sKick - side * d, side, side > 0 ? l1 + 1.6 : l0 - 1.6);
    void r;
  }

  // ───────────────────────────── rest stop ─────────────────────────────
  private restStop(rs: RestStop): void {
    const r = this.r, g = this.out.main, P = this.P;
    const side = rs.side;
    const lIn = this.hw, lOut = rs.lOff + rs.w;
    const yEdge = (s: number) => {
      this.ptS(s, side * lIn, 0, this.t3, 0);
      return this.t3[1];
    };
    // pad rows (level across at the road edge height)
    const n = Math.max(2, Math.ceil((rs.s1 - rs.s0) / 12));
    const bands: [number, number, ArrayLike<number>][] = [
      [lIn, rs.lOff + 3, C_SHOULDER], [rs.lOff + 3, rs.lOff + 11, C_ASPH], [rs.lOff + 11, rs.lOff + 18, C_SHOULDER],
      [rs.lOff + 18, lOut - 9, C_ASPH], [lOut - 9, lOut, C_GRASS],
    ];
    const verts: number[] = [], idx: number[] = [];
    const flat = (s: number, l: number, h: number, out: number[], o: number) => {
      const y = yEdge(s);
      this.ptS(s, l, 0, out, o);
      out[o + 1] = y + h;
    };
    for (let k = 0; k <= n; k++) {
      const s = rs.s0 + ((rs.s1 - rs.s0) * k) / n;
      for (const ll of [side * lIn, side * lOut]) {
        flat(s, ll, 0, this.t3, 0);
        verts.push(this.t3[0], this.t3[1], this.t3[2]);
      }
      if (k < n) {
        upQuad(verts, idx, 2 * k, 2 * k + 1, 2 * k + 3, 2 * k + 2);
        const s2 = rs.s0 + ((rs.s1 - rs.s0) * (k + 1)) / n;
        for (const [a, b2, c] of bands) {
          const la = side > 0 ? a : -b2, lb = side > 0 ? b2 : -a;
          const hh = c === C_GRASS ? 0.03 : 0;
          flat(s, la, hh, P, 0);
          flat(s, lb, hh, P, 3);
          flat(s2, lb, hh, P, 6);
          flat(s2, la, hh, P, 9);
          const gore = c === C_SHOULDER && a === lIn && s > rs.s0 + 40 && s2 < rs.s1 - 40 && k % 2 === 0;
          g.quad(P, gore ? C_LINE : c);
        }
        // outer skirt
        const lo = side * lOut, lo2 = side * (lOut + 4);
        if (side > 0) {
          flat(s, lo, 0, P, 0);
          flat(s, lo2, -2.5, P, 3);
          flat(s2, lo2, -2.5, P, 6);
          flat(s2, lo, 0, P, 9);
        } else {
          flat(s, lo2, -2.5, P, 0);
          flat(s, lo, 0, P, 3);
          flat(s2, lo, 0, P, 6);
          flat(s2, lo2, -2.5, P, 9);
        }
        g.quad(P, C_SKIRT);
      }
    }
    this.out.cols.push({ type: 'trimesh', verts, idx, tag: TAG_ROAD });
    // stall lines
    for (let s = rs.s0 + 60; s <= rs.s1 - 60; s += 3.2) {
      const la = side * (rs.lOff + 11.3), lb = side * (rs.lOff + 17.6);
      const l0 = Math.min(la, lb), l1 = Math.max(la, lb);
      flat(s, l0, 0.02, P, 0);
      flat(s, l1, 0.02, P, 3);
      flat(s + 0.14, l1, 0.02, P, 6);
      flat(s + 0.14, l0, 0.02, P, 9);
      g.quad(P, C_LINE);
    }
    const mid = (rs.s0 + rs.s1) / 2;
    const [fx, fz] = this.tanS(mid);
    const yb = yEdge(mid);
    const at = (s: number, l: number, h: number) => {
      this.ptS(s, side * l, 0, this.t3, 0);
      this.t3[1] = yb + h;
      return this.t3;
    };
    // shop building
    {
      const p = at(mid - 38, lOut - 15, 2.4);
      g.box(p[0], p[1], p[2], fx, fz, 4.5, 2.4, 10, C_MINT, 0, false);
      this.out.cols.push({ type: 'cuboid', c: [p[0], p[1], p[2]], h: [4.5, 2.4, 10], fx, fz, pitch: 0, tag: TAG_BUILDING });
      const roof = at(mid - 38, lOut - 15, 5.0);
      g.box(roof[0], roof[1], roof[2], fx, fz, 5.4, 0.25, 10.8, C_CORAL);
      const win = at(mid - 38, lOut - 15 - side * 0 - 4.55, 2.2);
      const wl = side * (lOut - 19.55);
      this.ptS(mid - 38, wl, 0, this.t3, 0);
      g.box(this.t3[0], yb + 2.3, this.t3[2], fx, fz, 0.08, 1.0, 8, C_GLASS);
      void win;
    }
    // S07: the fuel canopy, pumps and buried tank are a chain site (src/features/chain): canopy drops, pumps pop
    {
      const c = at(mid + 30, rs.lOff + 22, 0);
      const cx = c[0], cy = c[1], cz = c[2];
      const q = at(mid + 30, rs.lOff + 32, 0);
      const ol = len2(q[0] - cx, q[2] - cz) || 1;
      this.out.gas.push({ id: `gas:${rs.id}`, x: cx, y: cy, z: cz, fx, fz, ox: (q[0] - cx) / ol, oz: (q[2] - cz) / ol, name: rs.name });
    }
    // picnic tables + trees on the grass strip
    const benches: { x: number; y: number; z: number; yaw: number }[] = [];
    const yawRoad = Math.atan2(fx, fz);
    for (let k = 0; k < 3; k++) {
      const s = rs.s0 + 50 + k * 22;
      const t = at(s, lOut - 4.5, 0.76);
      g.box(t[0], t[1], t[2], fx, fz, 0.45, 0.05, 1.0, C_WOOD);
      for (const dl of [-0.75, 0.75]) {
        const b = at(s, lOut - 4.5 + dl, 0.45);
        g.box(b[0], b[1], b[2], fx, fz, 0.16, 0.04, 1.0, C_WOOD);
        benches.push({ x: b[0], y: b[1], z: b[2], yaw: yawRoad + (dl * side > 0 ? -Math.PI / 2 : Math.PI / 2) });
      }
      const leg = at(s, lOut - 4.5, 0.36);
      g.box(leg[0], leg[1], leg[2], fx, fz, 0.06, 0.36, 0.8, C_TRUNK);
    }
    for (let k = 0; k < 6; k++) {
      const s = rs.s0 + 20 + k * ((rs.s1 - rs.s0 - 40) / 5);
      const p = at(s, lOut - 1.5 - (k % 2) * 2.5, 1.3);
      g.box(p[0], p[1], p[2], fx, fz, 0.18, 1.3, 0.18, C_TRUNK);
      this.cone(p[0], p[1] + 1.2, p[2], 1.6 + (k % 3) * 0.3, 3.6 + (k % 2), k % 2 ? C_LEAF : C_LEAF2);
    }
    // lights
    for (const ds of [-80, 0, 80]) {
      const p = at(mid + ds, rs.lOff + 14.5, 4.5);
      g.box(p[0], p[1], p[2], fx, fz, 0.1, 4.5, 0.1, C_STEEL);
      const hd = at(mid + ds, rs.lOff + 14.5, 9.0);
      this.out.lamp.box(hd[0], hd[1], hd[2], fx, fz, 0.35, 0.12, 0.35, [1, 1, 1], 0, false);
    }
    // outer guardrail + end rails
    const gr = (sa: number, sb: number, la: number, lb: number) => {
      const A = [0, 0, 0], B = [0, 0, 0];
      flat(sa, la, 0.65, A, 0);
      flat(sb, lb, 0.65, B, 0);
      const dx = B[0] - A[0], dz = B[2] - A[2], hl = len2(dx, dz);
      if (hl < 0.1) return;
      g.box((A[0] + B[0]) / 2, A[1], (A[2] + B[2]) / 2, dx / hl, dz / hl, 0.06, 0.17, hl / 2, C_RAIL);
      this.out.cols.push({ type: 'cuboid', c: [(A[0] + B[0]) / 2, A[1] - 0.2, (A[2] + B[2]) / 2], h: [0.4, 0.75, hl / 2], fx: dx / hl, fz: dz / hl, pitch: 0, tag: TAG_METAL });
    };
    const nG = Math.ceil((rs.s1 - rs.s0) / 16);
    for (let k = 0; k < nG; k++) {
      const sa = rs.s0 + ((rs.s1 - rs.s0) * k) / nG, sb = rs.s0 + ((rs.s1 - rs.s0) * (k + 1)) / nG;
      gr(sa, sb, side * (lOut + 0.4), side * (lOut + 0.4));
    }
    gr(rs.s0, rs.s0, side * (rs.lOff + 10), side * (lOut + 0.4));
    gr(rs.s1, rs.s1, side * (rs.lOff + 10), side * (lOut + 0.4));
    // advance + entrance signs (blue service sign)
    const tdir = side; // traffic travels side·(+s)
    for (const sS of [rs.s0 - tdir * 300, tdir > 0 ? rs.s0 - 10 : rs.s1 + 10]) {
      if (sS < 5 || sS > r.L - 5) continue;
      const l = side * (this.hw + 2.2);
      const [sfx, sfz] = this.tanS(sS);
      this.ptS(sS, l, 1.6, this.t3, 0);
      g.box(this.t3[0], this.t3[1], this.t3[2], sfx, sfz, 0.08, 1.6, 0.08, C_STEEL);
      this.ptS(sS, l, 3.6, this.t3, 0);
      g.box(this.t3[0], this.t3[1], this.t3[2], sfx, sfz, 1.9, 0.62, 0.06, C_SIGN_BLUE);
      this.signQuad(sS - side * 0.08, side, l, 1.75, 3.05, 4.15, this.atlas.slot('REST AREA · ' + rs.name, 1));
    }
    // NPCs at the picnic area
    const pc = at((rs.s0 + 50 + rs.s0 + 94) / 2, lOut - 6, 0);
    this.out.ambient.push({ x: pc[0], y: pc[1], z: pc[2], radius: 14, count: 4, benches });
  }

  private cone(x: number, y: number, z: number, rad: number, h: number, c: ArrayLike<number>): void {
    const g = this.out.main;
    const n = 6;
    for (let k = 0; k < n; k++) {
      const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
      const x0 = x + Math.cos(a0) * rad, z0 = z + Math.sin(a0) * rad;
      const x1 = x + Math.cos(a1) * rad, z1 = z + Math.sin(a1) * rad;
      g.tri(x0, y, z0, x, y + h, z, x1, y, z1, c[0] * (0.9 + 0.1 * (k % 2)), c[1], c[2]);
    }
  }

  // ───────────────────────────── R01: country roads ─────────────────────────────
  /** Two-lane pavement: dashed butter centre line, white edge lines, shoulders, gravel verge and a soft skirt. */
  private *countryPavement(): Generator<void, void> {
    const r = this.r, P = this.P, g = this.out.main;
    const a1 = this.a0 + r.lanes * this.laneW, a2 = this.hw;
    const bh = this.bermH() + 0.02;
    // [l0, l1, h0, h1, colour] per side, centre → out (colours per row: R02 blends near the junctions)
    const cols: [number, number, number, number, ArrayLike<number>][] = [
      [0.07, a1 - 0.13, 0, 0, C_ASPH_C], [a1 - 0.13, a1, 0, 0, C_LINE], [a1, a2, 0, 0, C_SHOULDER_C],
      [a2, a2 + 0.6, 0, bh, C_VERGE], [a2 + 0.6, a2 + 3.2, bh, -1.7, C_SKIRT],
    ];
    let asphC: ArrayLike<number> = C_ASPH_C, lineC: ArrayLike<number> = C_LINE_Y;
    const setCols = (pal: Pal) => {
      const def = pal === PAL_DEFAULT;
      asphC = def ? C_ASPH_C : pal.asphC;
      lineC = pal.lineY ?? asphC;
      cols[0][4] = asphC;
      cols[1][4] = pal.line ?? asphC;
      cols[2][4] = def ? C_SHOULDER_C : pal.shoulder;
      cols[3][4] = pal.verge;
      cols[4][4] = pal.skirt;
    };
    setCols(this.pal);
    const tA = r.trimA, tB = r.L - r.trimB;
    for (let i = this.i0; i < this.i1; i++) {
      if ((i - this.i0) % 16 === 15) yield;
      const sa = Math.max(this.sOf(i), tA), sb = Math.min(this.sOf(i + 1), tB);
      if (sb <= sa + 0.01) continue;
      this.rowTag(i); // S08
      const kind = r.kind[i] === r.kind[i + 1] ? r.kind[i] : Math.max(r.kind[i], r.kind[i + 1]);
      if (this.deckVar(i) >= 0) {
        this.styledRow(i); // R02: plank / ice decks on bridges
        continue;
      }
      if (this.palA || this.palB) setCols(this.rowPal(i));
      const jit = this.jit(i, 0);
      const sm = (sa + sb) / 2;
      // centre line: 3 m dashes every 9 m (R02 B22: rows of square pixels on a faint slab checker)
      const px = this.style.dash === 'pixels';
      this.ptS(sa, -0.07, 0, P, 0);
      this.ptS(sa, 0.07, 0, P, 3);
      this.ptS(sb, 0.07, 0, P, 6);
      this.ptS(sb, -0.07, 0, P, 9);
      g.quad(P, !px && ((sm % 9) + 9) % 9 < 3 ? lineC : mulc(asphC, jit));
      if (px && lineC !== asphC) this.pixelDash(sa, sb, 0, lineC);
      for (const side of [1, -1]) {
        const lay = this.laybyAt(sm, side);
        for (let q = 0; q < cols.length; q++) {
          const [l0, l1, h0, h1, c] = cols[q];
          if (q >= 3 && (kind === K_BRIDGE || lay)) continue;
          const A0 = l0 * side, A1 = l1 * side;
          if (side > 0) {
            this.ptS(sa, A0, h0, P, 0);
            this.ptS(sa, A1, h1, P, 3);
            this.ptS(sb, A1, h1, P, 6);
            this.ptS(sb, A0, h0, P, 9);
          } else {
            this.ptS(sa, A1, h1, P, 0);
            this.ptS(sa, A0, h0, P, 3);
            this.ptS(sb, A0, h0, P, 6);
            this.ptS(sb, A1, h1, P, 9);
          }
          g.quad(P, q === 0 || q === 2 ? mulc(c, px && q === 0 ? jit * (i % 2 === 0 ? 1.04 : 0.96) : jit) : c);
        }
      }
    }
    this.setTag(-1);
  }

  /** R05: station s lies along the frontage of a stunt park on that side. */
  private parkAt(s: number, side: number): boolean {
    const P = this.r.features.parks;
    if (!P) return false;
    for (const pk of P) if (pk.side === side && Math.abs(s - pk.s) < PARK.halfU) return true;
    return false;
  }

  private laybyAt(s: number, side: number): Layby | null {
    for (const lb of this.r.features.laybys) if (lb.side === side && s >= lb.s0 && s <= lb.s1) return lb;
    return null;
  }

  /** R02: a country road's roadside marker of the style at sample i (posts every `step` samples). */
  private countryMarker(bk: RoadStyle['barrier'], i: number, side: number, s: number, step: number): void {
    const r = this.r, g = this.out.main, T = this.t3, fx = r.tx[i], fz = r.tz[i], l = this.hw + 0.45;
    switch (bk) {
      case 'snowPoles': {
        this.pt(i, side * l, this.bermH() + 0.75, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.04, 0.85, 0.04, C_POLE);
        g.box(T[0], T[1] + 0.72, T[2], fx, fz, 0.045, 0.13, 0.045, C_BLACK);
        return;
      }
      case 'candyCane':
        this.cane(i, side, l, 0.75);
        return;
      case 'cubes': {
        // R02 (B22): a cream cube post with a red reflector pixel
        this.pt(i, side * l, 0.25, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.25, 0.25, 0.25, mulc(this.pal.white, 0.86));
        this.pt(i, side * l, 0.68, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.18, 0.18, 0.18, this.pal.white);
        this.pt(i, side * (l - 0.19), 0.68, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.05, 0.08, 0.08, this.pal.accent);
        return;
      }
      case 'crystal':
        this.shards(i, side, l + 0.2, 0.7);
        return;
      case 'rib':
        this.rib(i, side, this.hw + 0.2, 0.8);
        return;
      case 'chainRail': {
        this.pt(i, side * l, 0.45, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.07, 0.46, 0.07, C_IRON);
        const i2 = i + step;
        if (i2 <= r.n && r.kind[i2] === K_ROAD && s + step * r.ds < r.L - r.trimB - 6 && !this.laybyAt(s + step * r.ds, side)) this.chainAlong(s, s + step * r.ds, side * l, 0.84, 0.4, 6);
        return;
      }
      case 'flags': {
        this.pt(i, side * l, 0.9, T, 0);
        g.box(T[0], T[1], T[2], fx, fz, 0.03, 0.9, 0.03, this.pal.post);
        const c = (i / step) % 2 === 0 ? this.pal.glow : this.pal.accent;
        const x = T[0], y = T[1] + 0.85, z = T[2];
        g.tri(x, y, z, x - fx * 0.8, y - 0.16, z - fz * 0.8, x, y - 0.38, z, c[0], c[1], c[2]);
        g.tri(x, y, z, x, y - 0.38, z, x - fx * 0.8, y - 0.16, z - fz * 0.8, c[0], c[1], c[2]);
        return;
      }
      default:
        return; // 'none'
    }
  }

  /** White guard posts with a reflector every 24 m; yellow chevron boards on the outside of tight curves. */
  private guardPosts(): void {
    const r = this.r, g = this.out.main;
    const step = Math.max(1, Math.round(24 / r.ds));
    const town = townWindowForRoute(r); // S05: no guard posts / chevrons on a main street (sidewalks, parked cars)
    const pass = !!r.desc.ref.pass; // T5-N09: stone parapets (feature pass) instead of posts; the hairpin chevrons stay
    for (let i = this.i0; i < this.i1; i++) {
      if (i % step !== 0 || r.kind[i] !== K_ROAD) continue;
      const s = this.sOf(i);
      if (s < r.trimA + 6 || s > r.L - r.trimB - 6) continue;
      if (town && s > town[0] - 24 && s < town[1] + 24) continue;
      const fx = r.tx[i], fz = r.tz[i];
      for (const side of [1, -1]) {
        if (pass) break;
        if (this.laybyAt(s, side) || this.parkAt(s, side)) continue; // R05: open frontage of a stunt park
        this.pt(i, side * (this.hw + 0.45), 0.5, this.t3, 0);
        // R02: the style's roadside marker
        const bk = this.style.barrier;
        if (!this.neon && bk !== 'guardrail' && bk !== 'posts') {
          this.countryMarker(bk, i, side, s, step);
          continue;
        }
        if (this.neon) {
          // R02 neon post: dark glass with a glowing cap in the district colour
          g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.06, 0.5, 0.06, this.pal.white);
          this.neonBox(i, side * (this.hw + 0.45), this.t3[0], this.t3[1] + 0.56, this.t3[2], fx, fz, 0.075, 0.07, 0.075);
          continue;
        }
        g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.06, 0.5, 0.06, C_WHITE);
        g.box(this.t3[0], this.t3[1] + 0.36, this.t3[2], fx, fz, 0.065, 0.07, 0.065, C_BLACK);
        g.box(this.t3[0], this.t3[1] + 0.22, this.t3[2], fx, fz, 0.068, 0.05, 0.068, side > 0 ? C_ORANGE : C_WHITE);
      }
      // tight curve (R < 220 m): chevron boards on the outside, one per direction
      if (i % (step * 2) === 0 && i > 1 && i < r.n - 1) {
        const cr = r.tx[i - 1] * r.tz[i + 1] - r.tz[i - 1] * r.tx[i + 1];
        const kap = cr / (2 * r.ds);
        if (Math.abs(kap) > 1 / 220) {
          // positive kap turns toward +l: the outside is −l
          const out = kap > 0 ? -1 : 1;
          const l = out * (this.hw + 1.4);
          this.chevronBoard(s, 1, l);
          this.chevronBoard(s + 0.3, -1, l);
        }
      }
    }
  }

  /** A parking pocket beside the lane: tapered asphalt, a bench, a bin and a blue P sign. */
  private layby(lb: Layby): void {
    const g = this.out.main, P = this.P, pal = this.pal;
    const side = lb.side;
    const n = Math.max(4, Math.ceil((lb.s1 - lb.s0) / 6));
    const verts: number[] = [], idx: number[] = [];
    const wAt = (s: number) => lb.w * Math.min(1, (s - lb.s0) / 14, (lb.s1 - s) / 14);
    for (let k = 0; k <= n; k++) {
      const s = lb.s0 + ((lb.s1 - lb.s0) * k) / n;
      const w = Math.max(0, wAt(s));
      for (const ll of [this.hw, this.hw + w + 0.01]) {
        this.ptS(s, side * ll, 0, this.t3, 0);
        verts.push(this.t3[0], this.t3[1], this.t3[2]);
      }
      if (k < n) {
        upQuad(verts, idx, 2 * k, 2 * k + 1, 2 * k + 3, 2 * k + 2);
        const s2 = lb.s0 + ((lb.s1 - lb.s0) * (k + 1)) / n;
        const w2 = Math.max(0, wAt(s2));
        const bands: [number, number, number, number, ArrayLike<number>][] = [
          [this.hw, this.hw + w + 0.01, this.hw + w2 + 0.01, 0, pal.asphC],
          [this.hw + w + 0.01, this.hw + w + 0.6, this.hw + w2 + 0.6, -0.1, pal.verge],
          [this.hw + w + 0.6, this.hw + w + 3.2, this.hw + w2 + 3.2, -1.7, pal.skirt],
        ];
        for (const [la, lbA, lbB, hOut, c] of bands) {
          const lb0 = la === this.hw ? this.hw : la, lb02 = la === this.hw ? this.hw : la - (w - w2);
          const hIn = c === pal.skirt ? -0.1 : 0;
          if (side > 0) {
            this.ptS(s, lb0, hIn, P, 0);
            this.ptS(s, lbA, c === pal.asphC ? 0 : hOut, P, 3);
            this.ptS(s2, lbB, c === pal.asphC ? 0 : hOut, P, 6);
            this.ptS(s2, lb02, hIn, P, 9);
          } else {
            this.ptS(s, -lbA, c === pal.asphC ? 0 : hOut, P, 0);
            this.ptS(s, -lb0, hIn, P, 3);
            this.ptS(s2, -lb02, hIn, P, 6);
            this.ptS(s2, -lbB, c === pal.asphC ? 0 : hOut, P, 9);
          }
          g.quad(P, c);
        }
      }
    }
    this.out.cols.push({ type: 'trimesh', verts, idx, tag: TAG_ROAD });
    if (lb.kick) return; // R05: a kicker pocket has no furniture
    // furniture: bench, bin, P sign (facing the lay-by)
    const mid = (lb.s0 + lb.s1) / 2;
    const [fx, fz] = this.tanS(mid);
    const lo = side * (this.hw + lb.w + 1.6);
    this.ptS(mid, lo, 0.45, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.25, 0.05, 1.0, C_WOOD);
    this.ptS(mid, lo, 0.22, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.06, 0.22, 0.8, C_TRUNK);
    this.ptS(mid + 4, lo, 0.45, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.25, 0.45, 0.25, C_MINT);
    const sS = lb.s0 + 8;
    this.ptS(sS, lo, 1.2, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.05, 1.2, 0.05, C_STEEL);
    this.ptS(sS, lo, 2.6, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.5, 0.5, 0.04, C_SIGN_BLUE);
    this.ptS(sS, lo, 2.6, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.2, 0.32, 0.05, C_WHITE);
  }

  /** Junction ends (side roads, T-junctions): a flat patch just under the crossing road fills the corner gaps. */
  private trimPads(): void {
    const r = this.r, P = this.P, g = this.out.main;
    const w = this.hw + 1.2;
    for (const [trim, s0, s1, own] of [[r.trimA, 0, r.trimA + 3, this.i0 === 0], [r.trimB, r.L - r.trimB - 3, r.L, this.i1 === r.n]] as [number, number, number, boolean][]) {
      if (!(trim > 0) || !own) continue;
      this.ptS(s0, -w, -0.03, P, 0);
      this.ptS(s0, w, -0.03, P, 3);
      this.ptS(s1, w, -0.03, P, 6);
      this.ptS(s1, -w, -0.03, P, 9);
      const ux = P[3] - P[0], uz = P[5] - P[2], vx = P[6] - P[0], vz = P[8] - P[2];
      if (uz * vx - ux * vz < 0) {
        const Q = [P[9], P[10], P[11], P[6], P[7], P[8], P[3], P[4], P[5], P[0], P[1], P[2]];
        g.quad(Q, this.pal.asphC);
      } else g.quad(P, this.pal.asphC);
    }
  }

  // ───────────────────────────── R01-c: site spurs ─────────────────────────────
  /**
   * The gate end (s = 0) of a spur to a wonder / landmark viewpoint (EdgeRef.vista): a paved turning circle behind
   * the road end (route.ts gives it a flat formation), a cream kerb, a low stone parapet on the site side with two
   * coin telescopes aimed at the site, a bench facing it, and a brown VIEWPOINT board for arriving drivers.
   */
  private vistaEnd(): void {
    const r = this.r, v = r.desc.ref.vista;
    if (!v || this.i0 !== 0 || r.n < 2) return;
    const g = this.out.main;
    const tx = r.tx[0], tz = r.tz[0];
    const y0 = r.y[0];
    const R = VISTA_R, N = 28;
    const cx = r.x[0] - tx * VISTA_OFF, cz = r.z[0] - tz * VISTA_OFF;
    // toward the site (≈ −t: the spur leaves the site)
    let sx = v.x - cx, sz = v.z - cz;
    const sl = len2(sx, sz) || 1;
    sx /= sl;
    sz /= sl;
    // pavement: a fan just under the road surface (the road's own pavement wins where they overlap) + its collider
    const yd = y0 - 0.03;
    const verts: number[] = [cx, yd, cz];
    const idx: number[] = [];
    for (let k = 0; k < N; k++) {
      const a = (k / N) * Math.PI * 2;
      verts.push(cx + Math.sin(a) * R, yd, cz + Math.cos(a) * R);
    }
    for (let k = 0; k < N; k++) {
      const a = 1 + k, b = 1 + ((k + 1) % N);
      idx.push(0, a, b); // increasing angle: CCW seen from above (normal up)
      g.tri(cx, yd, cz, verts[3 * a], yd, verts[3 * a + 2], verts[3 * b], yd, verts[3 * b + 2], C_ASPH_C[0], C_ASPH_C[1], C_ASPH_C[2]);
    }
    this.out.cols.push({ type: 'trimesh', verts, idx, tag: TAG_ROAD });
    // rim: kerb all round except the road entry, a parapet (with a collider) on the site-facing arc
    const half = (Math.PI * R) / N + 0.05;
    for (let k = 0; k < N; k++) {
      const am = ((k + 0.5) / N) * Math.PI * 2;
      const dx = Math.sin(am), dz = Math.cos(am);
      const fx = Math.cos(am), fz = -Math.sin(am); // tangent
      if (dx * tx + dz * tz > 0 && Math.abs(R * (-dx * tz + dz * tx)) < this.hw + 0.6) continue; // the road comes in here
      if (dx * sx + dz * sz > 0.34) {
        const rp = R + 0.35;
        const px = cx + dx * rp, pz = cz + dz * rp;
        g.box(px, y0 + 0.37, pz, fx, fz, 0.22, 0.4, half, C_PARAPET);
        g.box(px, y0 + 0.8, pz, fx, fz, 0.28, 0.04, half + 0.02, C_CREAM);
        this.out.cols.push({ type: 'cuboid', c: [px, y0 + 0.4, pz], h: [0.25, 0.45, half], fx, fz, pitch: 0, tag: TAG_CONCRETE });
      } else g.box(cx + dx * (R + 0.15), y0 + 0.03, cz + dz * (R + 0.15), fx, fz, 0.15, 0.09, half, C_CREAM);
    }
    // two coin telescopes by the parapet, aimed at the site
    for (const th of [-0.32, 0.32]) {
      const c = Math.cos(th), sn = Math.sin(th);
      const dx = sx * c - sz * sn, dz = sx * sn + sz * c;
      const px = cx + dx * (R - 1.1), pz = cz + dz * (R - 1.1);
      g.box(px, y0 + 0.5, pz, sx, sz, 0.07, 0.5, 0.07, C_STEEL);
      g.box(px, y0 + 1.15, pz, sx, sz, 0.14, 0.14, 0.38, C_MINT, 0.12);
      g.box(px - sx * 0.42, y0 + 1.1, pz - sz * 0.42, sx, sz, 0.07, 0.07, 0.06, C_BLACK);
    }
    // a bench to one side, facing the site
    {
      const th = 1.2, c = Math.cos(th), sn = Math.sin(th);
      const dx = sx * c - sz * sn, dz = sx * sn + sz * c;
      const px = cx + dx * (R - 2.4), pz = cz + dz * (R - 2.4);
      g.box(px, y0 + 0.45, pz, sx, sz, 1.0, 0.05, 0.25, C_WOOD);
      g.box(px, y0 + 0.22, pz, sx, sz, 0.8, 0.22, 0.06, C_TRUNK);
      g.box(px - sx * 0.24, y0 + 0.78, pz - sz * 0.24, sx, sz, 1.0, 0.22, 0.04, C_WOOD);
    }
    // the board: on the right of arriving drivers (they travel −s), facing them
    const sB = R - VISTA_OFF + 10;
    if (sB < r.L - 20) this.board(sB, `VIEWPOINT · ${r.desc.a.name || 'Lookout'}`, 3);
  }

  /** Every site spur: a board 22 m in from its junction, facing drivers turning in ("<site> · 2.4 km"). */
  private siteSign(): void {
    const r = this.r;
    const sS = r.L - r.trimB - 22;
    if (sS < 40 || !this.ownsStation(sS)) return;
    const name = r.desc.a.name;
    if (!name) return;
    this.board(sS, `${name} · ${(sS / 1000).toFixed(1)} km`, r.desc.ref.vista ? 3 : 1);
  }

  /** A roadside board on the right of drivers travelling dir·s (−1: toward the gate), facing them: two posts + panel. */
  private board(s: number, text: string, style: number, dir = -1): void {
    const g = this.out.main;
    const l = dir * (this.hw + 2.6);
    const [fx, fz] = this.tanS(s);
    for (const dl of [-1.7, 1.7]) {
      this.ptS(s, l + dl, 1.15, this.t3, 0);
      g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 0.07, 1.15, 0.07, C_STEEL);
    }
    this.ptS(s, l, 2.25, this.t3, 0);
    g.box(this.t3[0], this.t3[1], this.t3[2], fx, fz, 2.05, 0.6, 0.05, style === 3 ? C_SIGN_BROWN : style === 0 ? C_SIGN_GREEN : C_SIGN_BLUE);
    this.signQuad(s - dir * 0.08, dir, l, 1.95, 1.72, 2.78, this.atlas.slot(text, style));
  }

  // ───────────────────────────── R01-b: Narrows cable-stayed main span ─────────────────────────────
  /**
   * Two A-frame pylons at the ends of the main span (no piers between them): legs rise from the water outside the
   * parapets, lean in to a crown hp m over the deck (a blinking beacon on top), a cross beam carries the deck; fans of
   * stays run from each leg to the parapet line on both sides of the pylon.
   */
  private skyPylons(): void {
    const r = this.r;
    if (r.pylons.length < 2) return;
    if (isSuspension(r)) {
      this.suspension();
      return;
    }
    const g = this.out.main;
    const hp = pylonHeightOf(r);
    const main = r.pylons[1] - r.pylons[0];
    const N = Math.max(4, Math.min(14, Math.round((main / 2 - 24) / 22)));
    const gap = (main / 2 - 24) / N;
    const A = [0, 0, 0], B = [0, 0, 0];
    const plan = bridgePlanOf(r);
    for (let k = 0; k < 2; k++) {
      const sP = r.pylons[k];
      if (!this.ownsStation(sP)) continue;
      // S08-b: a breakable pylon = a pier of its bridge run: legs, stays, beams and crown fall with it
      const pj = plan.pylonPier[k] ?? -1;
      const ptag = this.bp && pj >= 0 && plan.runs[plan.pierRun[pj]]?.breakable ? PIER_TAG + pj : -1;
      this.setTag(ptag);
      const toMid = k === 0 ? 1 : -1;
      const [fx, fz] = this.tanS(sP);
      const i = Math.max(0, Math.min(r.n, Math.round(sP / r.ds)));
      this.ptS(sP, 0, 0, A, 0);
      const yD = A[1];
      const wl = r.wl[i];
      const foot = Math.min(r.g[i], (wl === wl ? wl : CONFIG.world.waterLevel) - 3) - 2;
      const yK = yD - 3.4, yT = yD + hp;
      const lb = this.hw + 2.6, lt = 1.6;
      const lat = (y: number) => lb + ((lt - lb) * (y - yK)) / (yT - yK);
      for (const side of [1, -1]) {
        // lower leg (vertical, out of the water) + its collider
        this.ptS(sP, side * lb, 0, A, 0);
        const cx = A[0], cz = A[2];
        g.box(cx, (foot + yK) / 2, cz, fx, fz, 1.8, (yK - foot) / 2, 2.3, C_PYLON);
        this.out.cols.push({ type: 'cuboid', c: [cx, (foot + yK) / 2, cz], h: [1.8, (yK - foot) / 2, 2.3], fx, fz, pitch: 0, tag: TAG_CONCRETE, ...(ptag >= 0 ? { seg: ptag } : {}) });
        // upper leg, leaning in to the crown
        this.ptS(sP, side * lt, 0, B, 0);
        this.prism(cx, yK, cz, B[0], yT, B[2], fx, fz, 2.0, 1.4, side > 0 ? C_PYLON : C_PYLON_SHADE);
        // stays: a fan on each side of the pylon (the farthest deck anchor to the top of the leg)
        for (const dir of [toMid, -toMid]) {
          for (let j = 0; j < N; j++) {
            const sd = sP + dir * (24 + j * gap);
            this.ptS(sd, side * (this.hw + 0.4), 1.0, A, 0);
            const ya = yT - 4 - (N - 1 - j) * ((hp * 0.5) / N);
            const l = side * lat(ya);
            this.ptS(sP, l, 0, B, 0);
            this.prism(A[0], A[1], A[2], B[0], ya, B[2], fx, fz, 0.09, 0.09, C_CABLE);
          }
        }
      }
      // cross beam under the deck, mid beam, crown (+ the beacon on top: blinking flash material)
      this.ptS(sP, 0, 0, A, 0);
      g.box(A[0], yK, A[2], fx, fz, lb + 1.8, 1.5, 2.4, C_PYLON);
      const ym = yD + hp * 0.42;
      g.box(A[0], ym, A[2], fx, fz, lat(ym) + 1.2, 1.1, 1.6, C_PYLON_SHADE);
      g.box(A[0], yT, A[2], fx, fz, lt + 2.2, 2.2, 2.4, C_PYLON);
      g.box(A[0], yT + 2.6, A[2], fx, fz, 0.9, 0.4, 0.9, C_CORAL);
      this.out.flash.box(A[0], yT + 3.6, A[2], fx, fz, 0.55, 0.6, 0.55, [1, 0.25, 0.2], 0, false);
      this.setTag(-1);
    }
  }

  // ───────────────────────────── S08-b: suspension main span ─────────────────────────────
  /**
   * Two portal towers (twin legs rising from the water outside the parapets, three cross beams, a crown + beacon),
   * main cables hung as parabolas from the tower tops to 3 m over the deck at mid-span, self-anchored back-stays down
   * to the deck 0.35 × span outside each tower, vertical hangers every 12 m. Everything of tower k is tagged with its
   * pylon pier (S08 bridgePlan): it falls with the tower, and so does the main span it carried.
   */
  private suspension(): void {
    const r = this.r;
    const g = this.out.main;
    const hp = pylonHeightOf(r);
    const span = r.pylons[1] - r.pylons[0];
    const sMid = (r.pylons[0] + r.pylons[1]) / 2;
    const plan = bridgePlanOf(r);
    const A = [0, 0, 0], B = [0, 0, 0];
    for (let k = 0; k < 2; k++) {
      const sP = r.pylons[k];
      if (!this.ownsStation(sP)) continue;
      const pj = plan.pylonPier[k] ?? -1;
      const ptag = this.bp && pj >= 0 && plan.runs[plan.pierRun[pj]]?.breakable ? PIER_TAG + pj : -1;
      this.setTag(ptag);
      const out = k === 0 ? -1 : 1; // away from mid-span
      const [fx, fz] = this.tanS(sP);
      const i = Math.max(0, Math.min(r.n, Math.round(sP / r.ds)));
      this.ptS(sP, 0, 0, A, 0);
      const yD = A[1];
      const wl = r.wl[i];
      const foot = Math.min(r.g[i], (wl === wl ? wl : CONFIG.world.waterLevel) - 3) - 2;
      const yK = yD - 3.4, yT = yD + hp;
      const lb = this.hw + 3.2;
      for (const side of [1, -1]) {
        // a leg: wide caisson below the deck (+ collider), tapering shaft above
        this.ptS(sP, side * lb, 0, A, 0);
        const cx = A[0], cz = A[2];
        g.box(cx, (foot + yK) / 2, cz, fx, fz, 2.6, (yK - foot) / 2, 3.4, C_PYLON);
        this.out.cols.push({ type: 'cuboid', c: [cx, (foot + yK) / 2, cz], h: [2.6, (yK - foot) / 2, 3.4], fx, fz, pitch: 0, tag: TAG_CONCRETE, ...(ptag >= 0 ? { seg: ptag } : {}) });
        this.prism(cx, yK, cz, cx, yT, cz, fx, fz, 2.4, 1.7, side > 0 ? C_PYLON : C_PYLON_SHADE);
        this.ptS(sP, side * lb, 0, A, 0);
        g.box(A[0], yT + 1.6, A[2], fx, fz, 2.8, 1.6, 2.4, C_PYLON); // saddle
        // main cable (parabola, tower top → 3 m over the deck at mid-span) + hangers every 12 m
        const yC = yT + 2.4;
        // S08-b: the main cable + its hangers carry their own tag (both halves vanish when either tower goes: verlet
        // ropes whip in their place)
        if (ptag >= 0) this.setTag(CABLE_TAG + pj);
        const cableY = (s: number): number => {
          this.ptS(s, side * (this.hw + 0.6), 0, B, 0);
          const t = (s - sMid) / (sP - sMid);
          return B[1] + 3 + (yC - (yD + 3)) * t * t;
        };
        const NS = 18;
        let px = 0, py = 0, pz = 0;
        for (let j = 0; j <= NS; j++) {
          const s = sP + ((sMid - sP) * j) / NS;
          const y = cableY(s);
          this.ptS(s, side * (lb + ((this.hw + 0.6 - lb) * j) / NS), 0, B, 0);
          if (j > 0) this.prism(px, py, pz, B[0], y, B[2], fx, fz, 0.42, 0.42, C_CABLE);
          px = B[0];
          py = y;
          pz = B[2];
        }
        for (let sh = 12; sh < Math.abs(sMid - sP) - 2; sh += 12) {
          const s = sP - out * sh;
          const y = cableY(s);
          this.ptS(s, side * (this.hw + 0.6), 0.6, B, 0);
          this.prism(B[0], B[1], B[2], B[0], y, B[2], fx, fz, 0.08, 0.08, C_CABLE);
        }
        this.setTag(ptag);
        // back-stay: tower top down to the deck 0.35 × span outside (self-anchored), with its own hangers
        const back = Math.min(span * 0.35, 260);
        const sA = sP + out * back;
        this.ptS(sA, side * (this.hw + 0.6), 1.2, B, 0);
        const yA = B[1];
        const stayY = (s: number): number => {
          const t = (s - sA) / (sP - sA);
          this.ptS(s, side * (this.hw + 0.6), 1.2, B, 0);
          return Math.max(B[1], yA + (yC - yA) * t * t * 0.55 + (yC - yA) * t * 0.45);
        };
        px = 0;
        for (let j = 0; j <= 10; j++) {
          const s = sP + ((sA - sP) * j) / 10;
          const y = stayY(s);
          this.ptS(s, side * (lb + ((this.hw + 0.6 - lb) * j) / 10), 0, B, 0);
          if (j > 0) this.prism(px, py, pz, B[0], y, B[2], fx, fz, 0.42, 0.42, C_CABLE);
          px = B[0];
          py = y;
          pz = B[2];
        }
        for (let sh = 12; sh < back - 6; sh += 12) {
          const s = sP + out * sh;
          const y = stayY(s);
          this.ptS(s, side * (this.hw + 0.6), 0.6, B, 0);
          if (y > B[1] + 1.5) this.prism(B[0], B[1], B[2], B[0], y, B[2], fx, fz, 0.08, 0.08, C_CABLE);
        }
        // anchor block on the deck edge
        this.ptS(sA, side * (this.hw + 0.9), 0.9, B, 0);
        g.box(B[0], B[1], B[2], fx, fz, 0.9, 0.9, 2.2, C_PYLON_SHADE);
      }
      // portal beams: under the deck, at 55 %, at the top; crown + beacon
      this.ptS(sP, 0, 0, A, 0);
      g.box(A[0], yK, A[2], fx, fz, lb + 2.6, 1.6, 3.0, C_PYLON);
      g.box(A[0], yD + hp * 0.55, A[2], fx, fz, lb, 2.0, 1.8, C_PYLON_SHADE);
      g.box(A[0], yT - 2, A[2], fx, fz, lb, 2.4, 2.0, C_PYLON);
      g.box(A[0], yT + 3.4, A[2], fx, fz, 1.0, 0.5, 1.0, C_CORAL);
      this.out.flash.box(A[0], yT + 4.4, A[2], fx, fz, 0.6, 0.6, 0.6, [1, 0.25, 0.2], 0, false);
      this.setTag(-1);
    }
  }

  /** Prism from A to B (absolute): cross axes p = f made ⟂ to B − A and q = u × p, half sizes hp × hq; sides + end cap. */
  private prism(ax: number, ay: number, az: number, bx: number, by: number, bz: number, fx: number, fz: number, hp: number, hq: number, c: ArrayLike<number>, gb: GeoBuf = this.out.main): void {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const L = len3(dx, dy, dz);
    if (L < 1e-3) return;
    const ux = dx / L, uy = dy / L, uz = dz / L;
    const fu = fx * ux + fz * uz;
    let px = fx - ux * fu, py = -uy * fu, pz = fz - uz * fu;
    let pl = len3(px, py, pz);
    if (pl < 1e-4) {
      px = -uz;
      py = 0;
      pz = ux;
      pl = len2(px, pz) || 1;
    }
    px /= pl;
    py /= pl;
    pz /= pl;
    const qx = uy * pz - uz * py, qy = uz * px - ux * pz, qz = ux * py - uy * px;
    const P = this.P;
    const cs = [hp, hq, -hp, hq, -hp, -hq, hp, -hq];
    for (let k = 0; k < 4; k++) {
      const a = cs[2 * k], b = cs[2 * k + 1], a2 = cs[(2 * k + 2) % 8], b2 = cs[(2 * k + 3) % 8];
      P[0] = ax + px * a + qx * b;
      P[1] = ay + py * a + qy * b;
      P[2] = az + pz * a + qz * b;
      P[3] = ax + px * a2 + qx * b2;
      P[4] = ay + py * a2 + qy * b2;
      P[5] = az + pz * a2 + qz * b2;
      P[6] = bx + px * a2 + qx * b2;
      P[7] = by + py * a2 + qy * b2;
      P[8] = bz + pz * a2 + qz * b2;
      P[9] = bx + px * a + qx * b;
      P[10] = by + py * a + qy * b;
      P[11] = bz + pz * a + qz * b;
      gb.quad(P, c);
    }
    for (let k = 0; k < 4; k++) {
      P[3 * k] = bx + px * cs[2 * k] + qx * cs[2 * k + 1];
      P[3 * k + 1] = by + py * cs[2 * k] + qy * cs[2 * k + 1];
      P[3 * k + 2] = bz + pz * cs[2 * k] + qz * cs[2 * k + 1];
    }
    gb.quad(P, c);
  }

  // ───────────────────────────── road collider ─────────────────────────────
  private roadCollider(): void {
    const r = this.r;
    const verts: number[] = [], idx: number[] = [];
    let n = 0;
    for (let i = this.i0; i <= this.i1; i++) {
      const e = this.a2At(i) + 0.45;
      for (const l of [-e, 0, e]) {
        this.pt(i, l, 0, this.t3, 0);
        verts.push(this.t3[0], this.t3[1], this.t3[2]);
      }
      // (S08: rows of breakable bridge pieces get their own trimesh below: it goes off while the piece falls)
      if (i < this.i1 && this.pieceOf(i) < 0) {
        const b = 3 * n;
        // two quads per row (left, right); CCW from above
        idx.push(b, b + 1, b + 4, b, b + 4, b + 3, b + 1, b + 2, b + 5, b + 1, b + 5, b + 4);
      }
      n++;
    }
    if (idx.length) this.out.cols.push({ type: 'trimesh', verts, idx, tag: this.roadTag });
    const bp = this.bp;
    if (!bp) return;
    // S08: one trimesh per breakable piece (the same vertices: no seam at the joints)
    for (let k = 0; k < bp.p0.length; k++) {
      const p0 = bp.p0[k], p1 = bp.p1[k];
      if (p0 < this.i0 || p1 > this.i1) continue;
      const pv: number[] = [], pi: number[] = [];
      for (let i = p0; i <= p1; i++) {
        const o = 3 * (i - this.i0) * 3;
        for (let q = 0; q < 9; q++) pv.push(verts[o + q]);
        if (i < p1) {
          const b = 3 * (i - p0);
          pi.push(b, b + 1, b + 4, b, b + 4, b + 3, b + 1, b + 2, b + 5, b + 1, b + 5, b + 4);
        }
      }
      this.out.cols.push({ type: 'trimesh', verts: pv, idx: pi, tag: this.roadTag, seg: k });
    }
    void r;
  }
}
