import { CONFIG } from '../../config';
import { BIOMES, mixOn } from '../biomes/registry';
import type { BiomeDef, ClusterRule, FarmlandSpec, GenSample, ScatterRule } from '../biomes/types';
import { climate, cropOf, CROP_FALLOW, CROP_PASTURE, CROP_WHEAT, farmMaskAt, FIELD_BLOCK, fieldAt, fieldBlock, forestAt, type FieldBlock } from './biome';
import { CorridorSet } from './carve';
import { beginGenRect, endGenRect, features, genFromInfo, newGen, newInfo, sampleTerrain, SEA_WALL_Z, type TerrainInfo } from './height';
import { hash2, mix, noiseFor, sstep } from './noise';
import { MODEL_COUNT, modelIndex, ST, ST_MAT, type ScatterData } from './scatterTypes';
import { farmMaskW, ORCHARD, orchardField, TEMPERATE_SCATTER } from './temperate';
import { len2 } from '../../core/math';
import { installForestSites } from './forestSitesSampler';
import { installVioletSites } from './violetSitesSampler';
import { jungleClear } from './jungleSites';
import { installJungleSites } from './jungleSitesSampler';
import { installAlpineSites } from './alpineSitesSampler';

// B03: the forest def's masks keep its lookout clearings / logging camps free (gen/forestSites.ts needs a sampler)
installForestSites();
// B14-b: the violet def's masks keep its walkways / lodges / domes / arches / pillar gardens clear (gen/violetSites.ts)
installVioletSites();
// B06-rope: the jungle keeps a clear strip under every rope bridge (gen/jungleSites.ts needs a sampler)
installJungleSites();
// B04: the alpine def's masks keep its ski resorts (chalets, street, ski jump, cable-car stations / pylons) clear
installAlpineSites();

/**
 * Seeded scatter for one 128 m chunk (runs in a worker): trees, bushes, rocks, fences, farmsteads, suburb houses,
 * cabins, wind turbines on ridges, power lines (pylons + cable spans), palms, boulders, hay bales.
 * W03: every candidate belongs to a biome (the W02 mix's dominant, dithered toward the others across borders by
 * hash 499); temperate defs run the legacy generator below, other defs run their ScatterRules (fine 26×26 grid and
 * coarse 8×8 grid, one cascade per grid on a single hash) and ClusterRules (≤ 1 per chunk each).
 * Point-evaluated against the exact terrain function (+ corridor carving), so results never depend on LOD and every
 * chunk is generated identically in any order. Every instance carries a `rank` (0..1): the renderer keeps instances
 * with rank < quality.treeDensity, so quality changes don't need regeneration.
 */

const CH = 128;
const INFO = newInfo();
const PROBE = newInfo();
const CEN = newInfo();

class Out {
  m: number[][] = [];
  c: number[][] = [];
  constructor() {
    for (let i = 0; i < MODEL_COUNT; i++) {
      this.m.push([]);
      this.c.push([]);
    }
  }
  trs(t: number, x: number, y: number, z: number, yaw: number, sx: number, sy: number, sz: number, r: number, g: number, b: number, rank: number): void {
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    this.m[t].push(c * sx, 0, -s * sx, 0, 0, sy, 0, 0, s * sz, 0, c * sz, 0, x, y, z, 1);
    this.c[t].push(r, g, b, rank);
  }
  /** W03: yaw, then a tilt about the local X axis (leaning trees, crystals, voxel blocks). */
  trsTilt(t: number, x: number, y: number, z: number, yaw: number, tilt: number, sx: number, sy: number, sz: number, r: number, g: number, b: number, rank: number): void {
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    this.m[t].push(c * sx, 0, -s * sx, 0, s * st * sy, ct * sy, c * st * sy, 0, s * ct * sz, -st * sz, c * ct * sz, 0, x, y, z, 1);
    this.c[t].push(r, g, b, rank);
  }
  /** Affine span: local x ∈ [0,1] along the chord p0→p1, y up (m), z along `side` (m). */
  span(t: number, x: number, y: number, z: number, dx: number, dy: number, dz: number, rank: number): void {
    const l = len2(dx, dz) || 1;
    const sx = -dz / l;
    const sz = dx / l;
    this.m[t].push(dx, dy, dz, 0, 0, 1, 0, 0, sx, 0, sz, 0, x, y, z, 1);
    this.c[t].push(1, 1, 1, rank);
  }
  pack(cx: number, cz: number): ScatterData {
    const counts = new Int32Array(MODEL_COUNT);
    const offsets = new Int32Array(MODEL_COUNT);
    let total = 0;
    for (let t = 0; t < MODEL_COUNT; t++) {
      offsets[t] = total;
      counts[t] = this.m[t].length / ST_MAT;
      total += counts[t];
    }
    const mats = new Float32Array(total * ST_MAT);
    const cols = new Float32Array(total * 3);
    const ranks = new Float32Array(total);
    for (let t = 0; t < MODEL_COUNT; t++) {
      const n = counts[t];
      if (!n) continue;
      const M = this.m[t];
      const Cc = this.c[t];
      // sort by rank (ties on index → deterministic)
      const order: number[] = [];
      for (let i = 0; i < n; i++) order.push(i);
      order.sort((a, b) => Cc[a * 4 + 3] - Cc[b * 4 + 3] || a - b);
      for (let k = 0; k < n; k++) {
        const i = order[k];
        const dst = offsets[t] + k;
        for (let e = 0; e < 16; e++) mats[dst * 16 + e] = M[i * 16 + e];
        cols[dst * 3] = Cc[i * 4];
        cols[dst * 3 + 1] = Cc[i * 4 + 1];
        cols[dst * 3 + 2] = Cc[i * 4 + 2];
        ranks[dst] = Cc[i * 4 + 3];
      }
    }
    return { cx, cz, counts, offsets, mats, cols, ranks };
  }
}

const PASTELS = [
  [1.0, 0.62, 0.55], [1.0, 0.78, 0.62], [1.0, 0.9, 0.62], [0.68, 0.9, 0.8], [0.6, 0.85, 0.9], [0.8, 0.74, 0.95], [1.0, 0.96, 0.88],
];

function groundAt(corr: CorridorSet, ax: number, az: number, info: TerrainInfo, seed: number): number {
  let h = sampleTerrain(ax, az, info, seed);
  if (!corr.empty && info.flat >= 0) h = corr.carve(h, ax, az);
  return h;
}

/** Feature exclusion (lighthouse, pier root, summit platform, sea wall strip). */
function excluded(ax: number, az: number, info: TerrainInfo, seed: number, pad: number): boolean {
  const F = features(seed);
  const lx = ax - F.lighthouseX;
  const lz = az - F.lighthouseZ;
  if (lx * lx + lz * lz < (45 + pad) * (45 + pad)) return true;
  const sx = ax - F.summitX;
  const sz = az - F.summitZ;
  if (sx * sx + sz * sz < (60 + pad) * (60 + pad)) return true;
  if (Math.abs(ax - F.pierX) < 18 + pad && info.coast < 60) return true;
  if (info.zone > 0.3 && az > SEA_WALL_Z - 25) return true;
  if (info.riverLevel === info.riverLevel && info.river < 90 + pad) return true; // W01: river channels + banks
  if (JUNGLE_CHUNK && jungleClear(ax, az, seed) < 0.5) return true; // B06-rope: rope bridge strips
  return false;
}

/** B06-rope: the jungle is one of the biomes at this chunk's centre (only then the bridge strips are looked up). */
let JUNGLE_CHUNK = false;
let JUNGLE_INDEX = -2;

// ─────────────────────────────── W03 · rule-driven scatter ───────────────────────────────

/** Fine grid: 26×26 candidates per 128 m chunk (24.2 m² each); coarse grid: 8×8 (256 m²). */
const FINE = 26;
const COARSE = 8;
const FINE_AREA = (CH / FINE) * (CH / FINE);
const COARSE_AREA = (CH / COARSE) * (CH / COARSE);
/** Salts: rules 2000 + 7·index (+0 brightness, +1 scale, +2 yaw, +3 tint, +4 rank, +5 y-scale, +6 tilt); the coarse grid's
 * own candidate hashes 2996–2999; clusters 3000 + 7·index (+1 x, +2 z, +3 yaw, +4 rank). */
const SALT_RULE = 2000;
const SALT_CLUSTER = 3000;

interface CRule {
  rule: ScatterRule;
  salt: number;
  type: number;
  /** B02: companion models placed with every instance (type, offset in model space). */
  attach: { type: number; at: [number, number, number] }[] | null;
  /** density × cell area / 10000 (probability at mask 1) */
  p: number;
  tints: number[] | null; // r, g, b triples 0..1
  slo: number;
  shi: number;
  alo: number;
  ahi: number;
  clear: number;
}
interface CCluster {
  rule: ClusterRule;
  salt: number;
  parts: { type: number; at: [number, number]; yaw: number; scale: number }[];
}
interface CDef {
  /** Runs the legacy temperate generator (the temperate default, or a B02-style farmland def under its own rules). */
  temperate: boolean;
  /** B02: the def's own farmland (farm weight, field top, orchards, farmsteads, silos); null = today's fields. */
  fields: FarmlandSpec | null;
  /** B02: silo model type (−1 = none), orchard tints (rgb triples 0..1). */
  siloType: number;
  orchardTints: number[] | null;
  fine: CRule[];
  coarse: CRule[];
  fineMax: number;
  coarseMax: number;
  clusters: CCluster[];
}

function compileDef(d: BiomeDef): CDef {
  const fields = d.farmland ?? null;
  const temperate = d.scatter === TEMPERATE_SCATTER || !!fields;
  const fine: CRule[] = [];
  const coarse: CRule[] = [];
  const rules = d.scatter === TEMPERATE_SCATTER ? [] : d.scatter;
  for (let k = 0; k < rules.length; k++) {
    const r = rules[k];
    const type = modelIndex(d.key, r.model);
    if (type < 0) {
      console.warn(`[biomes] ${d.id} ${d.key}: scatter rule ${k} uses unknown model "${r.model}", skipped`);
      continue;
    }
    const coarseGrid = r.grid === 'coarse';
    // B03: raw linear multipliers (autumn leaves > 1) win over the hex tints
    const tints = r.tintsLin?.length
      ? r.tintsLin.flatMap((t) => [t[0], t[1], t[2]])
      : r.tints?.length
        ? r.tints.flatMap((h) => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255])
        : null;
    let attach: CRule['attach'] = null;
    for (const a of r.attach ?? []) {
      const at = modelIndex(d.key, a.model);
      if (at < 0) console.warn(`[biomes] ${d.id} ${d.key}: scatter rule ${k} attaches unknown model "${a.model}", skipped`);
      else (attach ??= []).push({ type: at, at: a.at });
    }
    const c: CRule = {
      rule: r,
      salt: SALT_RULE + 7 * k,
      type,
      attach,
      p: (Math.max(0, r.density) * (coarseGrid ? COARSE_AREA : FINE_AREA)) / 10000,
      tints,
      slo: r.slope?.[0] ?? 0.6,
      shi: r.slope?.[1] ?? 1.01,
      alo: r.alt?.[0] ?? 0.6,
      ahi: r.alt?.[1] ?? 1e9,
      clear: r.clear ?? 6,
    };
    (coarseGrid ? coarse : fine).push(c);
  }
  const clusters: CCluster[] = [];
  d.clusters.forEach((cl, k) => {
    const parts: CCluster['parts'] = [];
    for (const p of cl.parts) {
      const type = modelIndex(d.key, p.model);
      if (type < 0) console.warn(`[biomes] ${d.id} ${d.key}: cluster ${cl.id} uses unknown model "${p.model}", part skipped`);
      else parts.push({ type, at: p.at, yaw: p.yaw ?? 0, scale: p.scale ?? 1 });
    }
    if (parts.length) clusters.push({ rule: cl, salt: SALT_CLUSTER + 7 * k, parts });
  });
  const sum = (l: CRule[]) => l.reduce((a, c) => a + c.p, 0);
  const siloType = fields?.silos ? modelIndex(d.key, fields.silos.model) : -1;
  if (fields?.silos && siloType < 0) console.warn(`[biomes] ${d.id} ${d.key}: farmland silo model "${fields.silos.model}" unknown`);
  const orchardTints = fields?.orchardTints?.length ? fields.orchardTints.flatMap((h) => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255]) : null;
  return { temperate, fields, siloType, orchardTints, fine, coarse, fineMax: sum(fine), coarseMax: sum(coarse), clusters };
}

/** Compiled defs (same order as BIOMES; identical in every worker). */
const CDEFS: CDef[] = BIOMES.map(compileDef);
const GEN: GenSample = newGen();

/** The candidate's biome: the dominant one, dithered toward b / c across borders (hash `salt`). */
function pickBiome(info: TerrainInfo, seed: number, gx: number, gz: number, salt: number): number {
  if (info.bt <= 0 && info.bu <= 0) return info.ba;
  const r = hash2(seed, gx, gz, salt);
  if (r < info.bt) return info.bb;
  if (r < info.bt + info.bu) return info.bc;
  return info.ba;
}

/** Does the dominant biome at this sampled point scatter the legacy temperate set (farms, houses, pylons…)? */
const temperateAt = (info: TerrainInfo) => CDEFS[info.ba]?.temperate ?? true;

/**
 * One candidate of a rule cascade: the first rule (in def order) whose cumulative probability covers r0 places its
 * model. Masks see the GenSample at the point, the ground height and the normal Y (2 probes).
 */
function ruleCandidate(out: Out, corr: CorridorSet, rules: CRule[], max: number, ax: number, az: number, h: number, gx: number, gz: number, r0: number, x0: number, z0: number, seed: number): boolean {
  if (r0 >= max || INFO.flat < 6) return false;
  if (INFO.lake === INFO.lake && h < INFO.lake + 0.5) return false;
  if (INFO.riverLevel === INFO.riverLevel && h < INFO.riverLevel + 0.9) return false;
  if (excluded(ax, az, INFO, seed, 0)) return false;
  const e = corr.empty ? 1e9 : corr.edgeDistance(ax, az);
  const hx = groundAt(corr, ax + 1.5, az, PROBE, seed);
  const hz = groundAt(corr, ax, az + 1.5, PROBE, seed);
  const gxs = (hx - h) / 1.5;
  const gzs = (hz - h) / 1.5;
  const ny = 1 / Math.sqrt(1 + gxs * gxs + gzs * gzs);
  const g = genFromInfo(GEN, ax, az, INFO, seed);
  let acc = 0;
  for (let k = 0; k < rules.length; k++) {
    const c = rules[k];
    if (ny < c.slo || ny > c.shi || h < c.alo || h > c.ahi || e < c.clear) continue;
    let p = c.p;
    if (c.rule.mask) {
      const m = c.rule.mask(g, h, ny);
      p *= m > 1 ? 1 : m > 0 ? m : 0;
    }
    if (p <= 0) continue;
    if (r0 < acc + p) {
      placeRule(out, c, ax - x0, h, az - z0, gx, gz, seed);
      return true;
    }
    acc += p;
  }
  return false;
}

function placeRule(out: Out, c: CRule, lx: number, h: number, lz: number, gx: number, gz: number, seed: number): void {
  const R = c.rule;
  const s0 = c.salt;
  const sc = mix(R.scale[0], R.scale[1], hash2(seed, gx, gz, s0 + 1));
  const yaw = hash2(seed, gx, gz, s0 + 2) * Math.PI * 2;
  const ys = R.yScale ? mix(R.yScale[0], R.yScale[1], hash2(seed, gx, gz, s0 + 5)) : 1;
  const tilt = R.tilt ? (hash2(seed, gx, gz, s0 + 6) - 0.5) * 2 * R.tilt : 0;
  const k = 0.9 + 0.2 * hash2(seed, gx, gz, s0); // brightness jitter
  let r = k;
  let gg = k;
  let b = k;
  const T = c.tints;
  if (T) {
    const ti = Math.min(T.length / 3 - 1, Math.floor(hash2(seed, gx, gz, s0 + 3) * (T.length / 3))) * 3;
    r *= T[ti];
    gg *= T[ti + 1];
    b *= T[ti + 2];
  }
  // B10: floating things (lily pads) sit on the water where the ground is under it
  const y = R.float && h < CONFIG.world.waterLevel ? CONFIG.world.waterLevel + 0.01 : h - (R.sink ?? 0) * sc;
  // things with companions keep rank 0: structures ignore the quality density, their companions' buckets must too
  const rank = c.attach ? 0 : hash2(seed, gx, gz, s0 + 4);
  out.trsTilt(c.type, lx, y, lz, yaw, tilt, sc, sc * ys, sc, r, gg, b, rank);
  if (c.attach) {
    // B02 companions (windmill sails): same yaw / scale / tint / rank, so instance i of each type pairs up after pack
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    for (const A of c.attach) {
      const [ox, oy, oz] = A.at;
      out.trs(A.type, lx + (cy * ox + sy * oz) * sc, y + oy * sc * ys, lz + (-sy * ox + cy * oz) * sc, yaw, sc, sc * ys, sc, r, gg, b, rank);
    }
  }
}

/** ClusterRules of the biomes present at the chunk centre: ≤ 1 per rule per chunk, on fairly flat ground. */
function clusters(out: Out, corr: CorridorSet, cx: number, cz: number, seed: number): void {
  const x0 = cx * CH;
  const z0 = cz * CH;
  const seen: number[] = [];
  const slots = [CEN.ba, CEN.bt > 0 ? CEN.bb : -1, CEN.bu > 0 ? CEN.bc : -1];
  for (const bi of slots) {
    if (bi < 0 || seen.includes(bi)) continue;
    seen.push(bi);
    const D = CDEFS[bi];
    if (!D || !D.clusters.length) continue;
    for (const C of D.clusters) {
      const R = C.rule;
      if (hash2(seed, cx, cz, C.salt) >= R.chance) continue;
      const fp = Math.max(4, R.footprint);
      const m = Math.min(60, fp);
      const px = x0 + m + (CH - 2 * m) * hash2(seed, cx, cz, C.salt + 1);
      const pz = z0 + m + (CH - 2 * m) * hash2(seed, cx, cz, C.salt + 2);
      const h = groundAt(corr, px, pz, INFO, seed);
      if (INFO.ba !== bi || INFO.flat < fp + 10 || h < 0.8) continue;
      if (INFO.lake === INFO.lake && h < INFO.lake + 1.5) continue;
      if (INFO.riverLevel === INFO.riverLevel && h < INFO.riverLevel + 2) continue;
      if (excluded(px, pz, INFO, seed, fp)) continue;
      const e = corr.empty ? 1e9 : corr.edgeDistance(px, pz);
      if (e < fp + 4) continue;
      if (R.accept && !R.accept(genFromInfo(GEN, px, pz, INFO, seed), h)) continue;
      let ok = true;
      for (let k = 0; k < 4 && ok; k++) {
        const a = (k * Math.PI) / 2 + 0.6;
        const hk = groundAt(corr, px + Math.cos(a) * fp, pz + Math.sin(a) * fp, PROBE, seed);
        if (Math.abs(hk - h) > R.flatTol) ok = false;
      }
      if (!ok) continue;
      const yaw = hash2(seed, cx, cz, C.salt + 3) * Math.PI * 2;
      const rank = hash2(seed, cx, cz, C.salt + 4) * 0.3;
      const c = Math.cos(yaw);
      const s = Math.sin(yaw);
      for (const P of C.parts) {
        const qx = px + P.at[0] * c + P.at[1] * s;
        const qz = pz - P.at[0] * s + P.at[1] * c;
        const y = groundAt(corr, qx, qz, PROBE, seed);
        out.trs(P.type, qx - x0, y - 0.1, qz - z0, yaw + P.yaw, P.scale, P.scale, P.scale, 1, 1, 1, rank);
      }
    }
  }
}

/**
 * O02 · one fine candidate on an island (INFO holds its sample): the island type's own cover. Resort / archipelago =
 * palms + bushes (never on the resort's runway strip), cliff = wind-bent pines, heather and rim rocks, volcanic = palms
 * and broadleaves on the green apron, dark lava boulders on the ash; sandbars stay bare.
 */
function islandCandidate(out: Out, corr: CorridorSet, ax: number, az: number, h: number, gx: number, gz: number, r0: number, x0: number, z0: number, seed: number): void {
  const code = INFO.isle;
  if (code === 3 || r0 > 0.16) return;
  const q = INFO.isleQ;
  const k = INFO.isleK;
  const coast = INFO.coast;
  const hx = groundAt(corr, ax + 1.5, az, PROBE, seed);
  const hz = groundAt(corr, ax, az + 1.5, PROBE, seed);
  const gxs = (hx - h) / 1.5;
  const gzs = (hz - h) / 1.5;
  const ny = 1 / Math.sqrt(1 + gxs * gxs + gzs * gzs);
  if (ny < 0.6) return;
  const rank = hash2(seed, gx, gz, 506);
  const yaw = hash2(seed, gx, gz, 507) * Math.PI * 2;
  const sc = 0.72 + 0.6 * hash2(seed, gx, gz, 508);
  const tint = 0.88 + 0.24 * hash2(seed, gx, gz, 509);
  const lx = ax - x0;
  const lz = az - z0;
  let acc = 0;
  if (code === 1 || code === 5) {
    if (code === 5 && k > 0.05) return; // the runway strip stays clear
    const pPalm = coast > 5 && ny > 0.8 ? (code === 5 ? 0.04 + 0.06 * (1 - sstep(50, 170, coast)) : 0.09) : 0;
    acc += pPalm;
    if (r0 < acc) {
      out.trs(ST.palm, lx, h - 0.2, lz, yaw, sc, sc * (0.9 + 0.45 * hash2(seed, gx, gz, 512)), sc, 1, 1, 1, rank);
      return;
    }
    acc += ny > 0.7 ? 0.03 : 0;
    if (r0 < acc) {
      const bs = 0.7 + 0.7 * hash2(seed, gx, gz, 513);
      out.trs(ST.bush, lx, h - 0.15, lz, yaw, bs, bs * 0.8, bs, tint * 1.05, tint, tint * 0.9, rank);
      return;
    }
    if (code === 1 && r0 < acc + 0.006) {
      const rs = 0.6 + 1.2 * hash2(seed, gx, gz, 515);
      out.trs(ST.rock, lx, h - rs * 0.25, lz, yaw, rs, rs * 0.7, rs, tint, tint, tint, rank);
    }
    return;
  }
  if (code === 4) {
    if (q < 0.86 && ny > 0.8) {
      acc += 0.07;
      if (r0 < acc) {
        const sy = sc * (0.62 + 0.25 * hash2(seed, gx, gz, 511)); // wind-bent, squat
        out.trs(ST.pine, lx, h - 0.25, lz, yaw, sc, sy, sc, tint * 0.95, tint, tint * 0.95, rank);
        return;
      }
      acc += 0.045;
      if (r0 < acc) {
        const bs = 0.6 + 0.6 * hash2(seed, gx, gz, 513);
        out.trs(ST.bush, lx, h - 0.15, lz, yaw, bs, bs * 0.7, bs, tint * 1.08, tint * 0.86, tint * 1.08, rank); // heather
        return;
      }
    }
    if (r0 < acc + 0.02) {
      const rs = 0.6 + 1.6 * hash2(seed, gx, gz, 515);
      out.trs(ST.rock, lx, h - rs * 0.25, lz, yaw, rs, rs * 0.7, rs, tint, tint, tint, rank);
    }
    return;
  }
  // volcanic: vegetation only on the apron, below the ash line
  if (q > 0.7) {
    const veg = sstep(0.7, 0.86, q);
    acc += coast > 8 && coast < 160 && ny > 0.82 ? 0.05 * veg : 0;
    if (r0 < acc) {
      out.trs(ST.palm, lx, h - 0.2, lz, yaw, sc, sc * (0.9 + 0.4 * hash2(seed, gx, gz, 512)), sc, 1, 1, 1, rank);
      return;
    }
    acc += ny > 0.75 ? 0.05 * veg : 0;
    if (r0 < acc) {
      const sy = sc * (0.9 + 0.3 * hash2(seed, gx, gz, 511));
      out.trs(ST.round, lx, h - 0.25, lz, yaw, sc, sy, sc, tint * 0.9, tint, tint * 0.85, rank);
      return;
    }
  }
  if (r0 < acc + 0.012) {
    const big = hash2(seed, gx, gz, 514) < 0.15;
    const rs = big ? 2 + 2.5 * hash2(seed, gx, gz, 515) : 0.6 + 1.4 * hash2(seed, gx, gz, 515);
    const d = 0.42 + 0.1 * hash2(seed, gx, gz, 516); // dark lava rock
    out.trs(big ? ST.boulder : ST.rock, lx, h - rs * 0.25, lz, yaw, rs, rs * 0.65, rs * 0.9, d, d * 0.95, d * 0.95, rank);
  }
}

export function buildScatter(cx: number, cz: number, seed: number): ScatterData {
  const out = new Out();
  const x0 = cx * CH;
  const z0 = cz * CH;
  sampleTerrain(x0 + CH / 2, z0 + CH / 2, CEN, seed);
  // whole chunk inside the city/airport, or open sea far from any islet → nothing
  if (CEN.flat < -120 || CEN.coast < -2400) return out.pack(cx, cz);
  // W03: one biome around the whole chunk (incl. probes) → no per-sample biome lookups
  beginGenRect(x0 - 100, z0 - 100, x0 + CH + 100, z0 + CH + 100, seed);
  try {
    scatterChunk(out, cx, cz, seed);
  } finally {
    endGenRect();
  }
  return out.pack(cx, cz);
}

function scatterChunk(out: Out, cx: number, cz: number, seed: number): void {
  const x0 = cx * CH;
  const z0 = cz * CH;
  const n = noiseFor(seed);
  const S = CONFIG.terrain.scatter;
  const corr = CorridorSet.forRect(x0 - 30, z0 - 30, x0 + CH + 30, z0 + CH + 30);
  const mixed = mixOn();
  if (JUNGLE_INDEX === -2) JUNGLE_INDEX = BIOMES.findIndex((d) => d.key === 'jungle');
  const J = JUNGLE_INDEX;
  JUNGLE_CHUNK = mixed && J >= 0 && (CEN.ba === J || (CEN.bt > 0 && CEN.bb === J) || (CEN.bu > 0 && CEN.bc === J));

  // ── natural cover: jittered candidate grid ──
  const G = FINE;
  const step = CH / G;
  const area = step * step;
  const dens = (S.forestDensity / 100) * area;
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G; i++) {
      const gx = cx * G + i;
      const gz = cz * G + j;
      const r0 = hash2(seed, gx, gz, 501);
      const ax = x0 + (i + 0.1 + 0.8 * hash2(seed, gx, gz, 502)) * step;
      const az = z0 + (j + 0.1 + 0.8 * hash2(seed, gx, gz, 503)) * step;
      const h = groundAt(corr, ax, az, INFO, seed);
      // O02: island vegetation by island type, whatever the biome (palms on resorts / islets, wind-bent pines on
      // cliff islands, a green apron + lava boulders on a volcano, bare sandbars)
      if (INFO.isle !== 0) {
        if (h > 0.5) islandCandidate(out, corr, ax, az, h, gx, gz, r0, x0, z0, seed);
        continue;
      }
      let FD: FarmlandSpec | null = null;
      if (mixed) {
        // W03: this candidate's biome; non-temperate defs run their own rule cascade
        const D = CDEFS[pickBiome(INFO, seed, gx, gz, 499)];
        if (D && !D.temperate) {
          if (D.fine.length) ruleCandidate(out, corr, D.fine, D.fineMax, ax, az, h, gx, gz, r0, x0, z0, seed);
          continue;
        }
        // B02: a farmland def's own rules first (their own hash), then today's cover with its fields
        if (D && D.fine.length && ruleCandidate(out, corr, D.fine, D.fineMax, ax, az, h, gx, gz, hash2(seed, gx, gz, 498), x0, z0, seed)) continue;
        if (D) FD = D.fields;
      }
      if (INFO.flat < 6 || h < 0.6) continue;
      if (INFO.lake === INFO.lake && h < INFO.lake + 0.5) continue;
      if (INFO.riverLevel === INFO.riverLevel && h < INFO.riverLevel + 0.9) continue; // W01: no trees in riverbeds
      const cl = climate(ax, az, h, INFO.coast, seed);
      const f = forestAt(ax, az, cl.moist, seed);
      const pineT = sstep(0.44, 0.24, cl.temp + (hash2(seed, gx, gz, 504) - 0.5) * 0.12);
      // cheap upper bound before slope probes
      if (r0 > 0.28) continue;
      const e = corr.empty ? 1e9 : corr.edgeDistance(ax, az);
      if (e < 6) continue;
      if (excluded(ax, az, INFO, seed, 0)) continue;
      const hx = groundAt(corr, ax + 1.5, az, PROBE, seed);
      const hz = groundAt(corr, ax, az + 1.5, PROBE, seed);
      const gxs = (hx - h) / 1.5;
      const gzs = (hz - h) / 1.5;
      const ny = 1 / Math.sqrt(1 + gxs * gxs + gzs * gzs);
      const sub = 1 - sstep(450, 1700, INFO.city);
      const farm = FD
        ? farmMaskW(ax, az, seed, FD.farm) * sstep(0.955, 0.985, ny) * (1 - sstep(FD.fieldTop[0], FD.fieldTop[1], h)) * sstep(110, 260, INFO.coast) * (1 - INFO.mtn * FD.fieldMtn) * (1 - sub)
        : farmMaskAt(ax, az, seed) * sstep(0.955, 0.985, ny) * (1 - sstep(70, 170, h)) * sstep(110, 260, INFO.coast) * (1 - INFO.mtn) * (1 - sub);
      const treeLine = sstep(760, 640, h + (hash2(seed, gx, gz, 505) - 0.5) * 60);
      const steep = sstep(0.8, 0.6, ny);
      const rocky = Math.max(steep, sstep(700, 860, h)) + sstep(0.4, 0.24, cl.moist) * sstep(70, 210, h) * 0.5;
      const rank = hash2(seed, gx, gz, 506);
      const yaw = hash2(seed, gx, gz, 507) * Math.PI * 2;
      const sc = 0.72 + 0.6 * hash2(seed, gx, gz, 508);
      const tint = 0.88 + 0.24 * hash2(seed, gx, gz, 509);
      const beachy = INFO.coast < 200 && INFO.dune > 0.2;

      // trees
      let pTree = 0;
      if (ny > 0.74 && treeLine > 0) {
        pTree = dens * Math.pow(f, 1.4) * (1 - farm * 0.97) * (1 - sub * 0.5);
        pTree += 0.006 * (1 - farm) + sub * 0.022;
        if (farm > 0.5) {
          const fi = fieldAt(ax, az, seed);
          if (fi.hedge && fi.edge < 3) pTree += 0.07;
        }
        pTree *= treeLine * sstep(25, 90, INFO.coast);
      }
      if (r0 < pTree) {
        const isPine = pineT > 0.5 || h > 520;
        const autumn = !isPine && hash2(seed, gx, gz, 510) < 0.1;
        const t = isPine ? ST.pine : ST.round;
        const sy = sc * (0.9 + 0.3 * hash2(seed, gx, gz, 511));
        out.trs(t, ax - x0, h - 0.25, az - z0, yaw, sc, sy, sc, autumn ? tint * 1.18 : tint, autumn ? tint * 0.98 : tint, autumn ? tint * 0.72 : tint * (0.95 + 0.1 * pineT), rank);
        continue;
      }
      let acc = pTree;
      // palms on warm beaches / dunes
      const pPalm = INFO.coast > 18 && INFO.coast < 170 && cl.temp > 0.45 && INFO.zone < 0.3 && ny > 0.85 ? 0.02 + 0.03 * INFO.dune : 0;
      if (r0 < acc + pPalm) {
        out.trs(ST.palm, ax - x0, h - 0.2, az - z0, yaw, sc, sc * (0.85 + 0.4 * hash2(seed, gx, gz, 512)), sc, 1, 1, 1, rank);
        continue;
      }
      acc += pPalm;
      // bushes
      let pBush = 0;
      if (ny > 0.7 && treeLine > 0) pBush = 0.05 * sstep(0.05, 0.25, f) * (1 - sstep(0.45, 0.8, f)) + 0.012 * (1 - farm) + (beachy ? 0.05 : 0) + 0.02 * sstep(450, 600, h);
      if (r0 < acc + pBush) {
        const bs = 0.7 + 0.7 * hash2(seed, gx, gz, 513);
        out.trs(ST.bush, ax - x0, h - 0.15, az - z0, yaw, bs, bs * 0.8, bs, tint * (beachy ? 1.1 : 1), tint, tint * (beachy ? 0.85 : 1), rank);
        continue;
      }
      acc += pBush;
      // rocks / boulders
      const pRock = 0.06 * rocky + (INFO.coast < 60 && INFO.cliff > 0.4 ? 0.04 : 0) + (beachy ? 0.004 : 0);
      if (r0 < acc + pRock) {
        const big = hash2(seed, gx, gz, 514) < 0.08 && ny > 0.6;
        const rs = big ? 2.2 + 2.5 * hash2(seed, gx, gz, 515) : 0.5 + 1.4 * hash2(seed, gx, gz, 515);
        out.trs(big ? ST.boulder : ST.rock, ax - x0, h - rs * 0.25, az - z0, yaw, rs, rs * (0.6 + 0.4 * hash2(seed, gx, gz, 516)), rs * (0.8 + 0.4 * hash2(seed, gx, gz, 517)), tint, tint, tint, rank);
      }
    }
  }

  if (mixed) {
    // ── W03: coarse grid (big things: giant mushrooms, crystal spires, lantern trees…) + clusters ──
    for (let j = 0; j < COARSE; j++) {
      for (let i = 0; i < COARSE; i++) {
        const gx = cx * COARSE + i;
        const gz = cz * COARSE + j;
        const r0 = hash2(seed, gx, gz, 2999);
        if (r0 >= 0.9) continue; // no def packs more than ~35 big things per hectare
        const ax = x0 + (i + 0.15 + 0.7 * hash2(seed, gx, gz, 2998)) * (CH / COARSE);
        const az = z0 + (j + 0.15 + 0.7 * hash2(seed, gx, gz, 2997)) * (CH / COARSE);
        const h = groundAt(corr, ax, az, INFO, seed);
        if (INFO.isle !== 0) continue; // O02: islands keep their own cover
        const D = CDEFS[pickBiome(INFO, seed, gx, gz, 2996)];
        if (D && D.coarse.length) ruleCandidate(out, corr, D.coarse, D.coarseMax, ax, az, h, gx, gz, r0, x0, z0, seed);
      }
    }
    if (CEN.isle === 0) clusters(out, corr, cx, cz, seed);
  }
  // O02: no farmsteads / fences / cabins / turbines / power lines on islands
  if (CEN.isle !== 0) return;

  // ── farmsteads (house + barn + yard fence + hay; B02 farmland: more of them, with a row of silos) ──
  const CD = mixed ? CDEFS[CEN.ba] : undefined;
  const CF = CD?.fields ?? null;
  if (hash2(seed, cx, cz, 520) < (CF ? CF.farmsteads : 0.17) && CEN.coast > 260 && (CF ? CEN.mtn * CF.fieldMtn : CEN.mtn) < 0.2 && CEN.flat > 300) {
    const px = x0 + 34 + 60 * hash2(seed, cx, cz, 521);
    const pz = z0 + 34 + 60 * hash2(seed, cx, cz, 522);
    const fm = CF ? farmMaskW(px, pz, seed, CF.farm) : farmMaskAt(px, pz, seed);
    const h = groundAt(corr, px, pz, INFO, seed);
    const hx = groundAt(corr, px + 12, pz, PROBE, seed);
    const hz = groundAt(corr, px, pz + 12, PROBE, seed);
    const flatOk = Math.abs(hx - h) < 1.2 && Math.abs(hz - h) < 1.2;
    const e = corr.empty ? 1e9 : corr.edgeDistance(px, pz);
    if (fm > 0.55 && flatOk && e > 30 && h > 1 && h < (CF ? CF.fieldTop[1] : 170) && INFO.lake !== INFO.lake && temperateAt(INFO) && !excluded(px, pz, INFO, seed, 20)) {
      const fi = fieldAt(px, pz, seed);
      const yaw = fi.block.angle + (hash2(seed, cx, cz, 523) < 0.5 ? 0 : Math.PI / 2);
      const c = Math.cos(yaw);
      const s = Math.sin(yaw);
      const loc = (lx: number, lz: number) => [px + lx * c + lz * s, pz - lx * s + lz * c];
      const rank = hash2(seed, cx, cz, 524) * 0.3;
      out.trs(ST.farmhouse, px - x0, h - 0.1, pz - z0, yaw, 1, 1, 1, 1, 1, 1, rank);
      const [bx, bz] = loc(22, 4);
      out.trs(ST.barn, bx - x0, groundAt(corr, bx, bz, PROBE, seed) - 0.1, bz - z0, yaw + Math.PI / 2, 1, 1, 1, 1, 1, 1, rank);
      // B02: a row of silos just outside the yard fence, behind the barn (18–32 m: the grain-dust chain of the farm)
      const SL = CF?.silos;
      if (SL && CD && CD.siloType >= 0) {
        const cnt = SL.count[0] + Math.floor(hash2(seed, cx, cz, 526) * (SL.count[1] - SL.count[0] + 1));
        let sz = -9;
        let prevR = 0;
        for (let k = 0; k < cnt; k++) {
          const ss = SL.scale[0] + (SL.scale[1] - SL.scale[0]) * hash2(seed, cx, cz, 527 + k);
          const r = 3.2 * ss; // silo radius at scale 1 ≈ 3.2 m (incl. its base ring)
          sz += (k ? prevR + 1.1 : 0) + r;
          prevR = r;
          const [qx, qz] = loc(36 + r, sz);
          const qy = groundAt(corr, qx, qz, PROBE, seed);
          if (PROBE.flat < 30 || qy < 1 || (PROBE.lake === PROBE.lake && qy < PROBE.lake + 1)) break;
          if (!corr.empty && corr.edgeDistance(qx, qz) < r + 4) break;
          const tint = 0.94 + 0.1 * hash2(seed, cx, cz, 532 + k);
          out.trs(CD.siloType, qx - x0, qy - 0.15, qz - z0, yaw + k * 1.3, ss, ss, ss, tint, tint, tint * 1.01, rank);
        }
      }
      // yard trees
      for (let k = 0; k < 3; k++) {
        const [tx, tz] = loc(-14 + 8 * k + 4 * hash2(seed, cx, cz, 530 + k), -15 - 4 * hash2(seed, cx, cz, 540 + k));
        const ts = 0.9 + 0.4 * hash2(seed, cx, cz, 550 + k);
        out.trs(ST.round, tx - x0, groundAt(corr, tx, tz, PROBE, seed) - 0.25, tz - z0, k * 2.1, ts, ts, ts, 1, 1, 1, rank);
      }
      // yard fence (rectangle 46 × 34 around the buildings, gap at the front)
      const fx0 = -14;
      const fx1 = 34;
      const fz0 = -12;
      const fz1 = 22;
      const edges: [number, number, number, number][] = [[fx0, fz0, fx1, fz0], [fx1, fz0, fx1, fz1], [fx1, fz1, fx0, fz1], [fx0, fz1, fx0, fz0]];
      for (let ei = 0; ei < 4; ei++) {
        const [ax0, az0, ax1, az1] = edges[ei];
        const len = len2(ax1 - ax0, az1 - az0);
        const segs = Math.round(len / 4);
        for (let k = 0; k < segs; k++) {
          if (ei === 0 && (k === 5 || k === 6)) continue; // gate
          const t0 = k / segs;
          const t1 = (k + 1) / segs;
          const [p0x, p0z] = loc(ax0 + (ax1 - ax0) * t0, az0 + (az1 - az0) * t0);
          const [p1x, p1z] = loc(ax0 + (ax1 - ax0) * t1, az0 + (az1 - az0) * t1);
          const y0 = groundAt(corr, p0x, p0z, PROBE, seed);
          const y1 = groundAt(corr, p1x, p1z, PROBE, seed);
          out.span(ST.fence, p0x - x0, y0, p0z - z0, p1x - p0x, y1 - y0, p1z - p0z, rank);
        }
      }
      // hay bales in the field beyond
      const nh = 3 + Math.floor(hash2(seed, cx, cz, 560) * 5);
      for (let k = 0; k < nh; k++) {
        const [hx2, hz2] = loc(-30 - 40 * hash2(seed, cx, cz, 570 + k), -10 + 50 * hash2(seed, cx, cz, 580 + k));
        const hy = groundAt(corr, hx2, hz2, PROBE, seed);
        if (PROBE.flat < 30 || hy < 0.8) continue;
        out.trs(ST.hay, hx2 - x0, hy, hz2 - z0, hash2(seed, cx, cz, 590 + k) * 6.28, 1, 1, 1, 1, 1, 1, rank);
      }
    }
  }

  // ── suburb houses near the city (pastel, on a loose lattice) ──
  if (CEN.city < 1900 && CEN.city > -100) {
    const L = 30;
    const i0 = Math.ceil(x0 / L);
    const i1 = Math.floor((x0 + CH - 0.001) / L);
    const j0 = Math.ceil(z0 / L);
    const j1 = Math.floor((z0 + CH - 0.001) / L);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const ax = i * L + (hash2(seed, i, j, 601) - 0.5) * 8;
        const az = j * L + (hash2(seed, i, j, 602) - 0.5) * 8;
        if (ax < x0 || ax >= x0 + CH || az < z0 || az >= z0 + CH) continue;
        const h = groundAt(corr, ax, az, INFO, seed);
        const p = 0.62 * (1 - sstep(400, 1750, INFO.city));
        if (hash2(seed, i, j, 603) > p || INFO.flat < 25 || h < 0.8 || !temperateAt(INFO)) continue;
        const e = corr.empty ? 1e9 : corr.edgeDistance(ax, az);
        if (e < 16 || excluded(ax, az, INFO, seed, 10)) continue;
        const h2 = groundAt(corr, ax + 6, az + 6, PROBE, seed);
        if (Math.abs(h2 - h) > 1.6) continue;
        const col = PASTELS[Math.floor(hash2(seed, i, j, 604) * PASTELS.length)];
        const yaw = Math.floor(hash2(seed, i, j, 605) * 4) * (Math.PI / 2);
        const s = 0.9 + 0.25 * hash2(seed, i, j, 606);
        out.trs(ST.house, ax - x0, h - 0.1, az - z0, yaw, s, s * (0.9 + 0.3 * hash2(seed, i, j, 607)), s, col[0], col[1], col[2], hash2(seed, i, j, 608) * 0.4);
      }
    }
  }

  // ── cabins in pine forests / by lakes ──
  {
    const lakeNear = CEN.lake === CEN.lake || CEN.lakeR < 2.5;
    const pc = lakeNear ? 0.35 : 0.05;
    if (hash2(seed, cx, cz, 620) < pc && CEN.coast > 400 && CEN.flat > 600) {
      for (let k = 0; k < 6; k++) {
        const ax = x0 + 15 + 98 * hash2(seed, cx, cz, 621 + k);
        const az = z0 + 15 + 98 * hash2(seed, cx, cz, 631 + k);
        const h = groundAt(corr, ax, az, INFO, seed);
        if (h < 2 || (INFO.lake === INFO.lake && h < INFO.lake + 1) || !temperateAt(INFO)) continue;
        if (INFO.riverLevel === INFO.riverLevel && h < INFO.riverLevel + 1.5) continue;
        const cl = climate(ax, az, h, INFO.coast, seed);
        if (!lakeNear && forestAt(ax, az, cl.moist, seed) < 0.3) continue;
        const h2 = groundAt(corr, ax + 7, az + 5, PROBE, seed);
        if (Math.abs(h2 - h) > 1.4) continue;
        const e = corr.empty ? 1e9 : corr.edgeDistance(ax, az);
        if (e < 18) continue;
        out.trs(ST.cabin, ax - x0, h - 0.15, az - z0, hash2(seed, cx, cz, 640) * 6.28, 1, 1, 1, 1, 1, 1, 0.2);
        break;
      }
    }
  }

  // ── wind turbines on ridges ──
  {
    const L = 110;
    const i0 = Math.ceil(x0 / L);
    const i1 = Math.floor((x0 + CH - 0.001) / L);
    const j0 = Math.ceil(z0 / L);
    const j1 = Math.floor((z0 + CH - 0.001) / L);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const ax = i * L + (hash2(seed, i, j, 701) - 0.5) * 30;
        const az = j * L + (hash2(seed, i, j, 702) - 0.5) * 30;
        if (ax < x0 || ax >= x0 + CH || az < z0 || az >= z0 + CH) continue;
        const wind = n.n(ax / 5200 + 333.3, az / 5200 - 111.1);
        if (wind < 0.3 || hash2(seed, i, j, 703) > 0.75) continue;
        const h = groundAt(corr, ax, az, INFO, seed);
        if (h < 30 || h > 620 || INFO.coast < 350 || INFO.flat < 900 || !temperateAt(INFO)) continue;
        let mean = 0;
        for (let k = 0; k < 4; k++) {
          const a = (k * Math.PI) / 2 + 0.4;
          mean += groundAt(corr, ax + Math.cos(a) * 85, az + Math.sin(a) * 85, PROBE, seed);
        }
        mean /= 4;
        if (h < mean + 4) continue;
        const e = corr.empty ? 1e9 : corr.edgeDistance(ax, az);
        if (e < 40 || excluded(ax, az, INFO, seed, 30)) continue;
        const s = 0.9 + 0.25 * hash2(seed, i, j, 704);
        const yaw = -2.2 + (hash2(seed, i, j, 705) - 0.5) * 0.2;
        out.trs(ST.turbine, ax - x0, h - 0.5, az - z0, yaw, s, s, s, 1, 1, 1, 0);
        // rotor hub: 62 m up, 3.2 m in front of the tower axis
        const fx = Math.sin(yaw) * 3.2 * s;
        const fz = Math.cos(yaw) * 3.2 * s;
        out.trs(ST.rotor, ax - x0 + fx, h - 0.5 + 62 * s, az - z0 + fz, yaw, s, s, s, hash2(seed, i, j, 706), 1, 1, 0);
      }
    }
  }

  // ── power lines (pylons + cable spans) ──
  powerLines(out, corr, cx, cz, seed);

  // ── B02: orchards (rows of fruit trees in a share of the fields) ──
  if (CF && CF.orchards > 0 && CEN.coast > 150 && CEN.flat > 200) orchards(out, corr, x0, z0, seed, CF);

  // ── pasture fences along field borders ──
  if (CEN.coast > 150 && (CF ? CEN.mtn * CF.fieldMtn : CEN.mtn) < 0.3 && CEN.flat > 200) fences(out, corr, x0, z0, seed);
}

// ─────────────────────────────── B02 · orchards ───────────────────────────────

const OB: FieldBlock = { bi: 0, bj: 0, angle: 0, cos: 1, sin: 0, W: 50, L: 90, salt: 0 };
/** Fruit trees (the round tree, small) on the ORCHARD lattice (7 × 8 m) in the orchard fields of a farmland def's blocks. */
function orchards(out: Out, corr: CorridorSet, x0: number, z0: number, seed: number, CF: FarmlandSpec): void {
  const bi0 = Math.floor(x0 / FIELD_BLOCK);
  const bi1 = Math.floor((x0 + CH) / FIELD_BLOCK);
  const bj0 = Math.floor(z0 / FIELD_BLOCK);
  const bj1 = Math.floor((z0 + CH) / FIELD_BLOCK);
  const { du, dv, inset } = ORCHARD;
  for (let bj = bj0; bj <= bj1; bj++) {
    for (let bi = bi0; bi <= bi1; bi++) {
      const B = fieldBlock(seed, bi, bj, OB);
      let umin = 1e18, umax = -1e18, vmin = 1e18, vmax = -1e18;
      for (const [x, z] of [[x0, z0], [x0 + CH, z0], [x0, z0 + CH], [x0 + CH, z0 + CH]]) {
        const u = x * B.cos + z * B.sin;
        const v = -x * B.sin + z * B.cos;
        if (u < umin) umin = u;
        if (u > umax) umax = u;
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
      }
      const nu = Math.max(0, Math.floor((B.W - 2 * inset) / du));
      const nv = Math.max(0, Math.floor((B.L - 2 * inset) / dv));
      for (let fj = Math.floor(vmin / B.L); fj <= Math.floor(vmax / B.L); fj++) {
        for (let fi = Math.floor(umin / B.W); fi <= Math.floor(umax / B.W); fi++) {
          // cheap field test first (the chunk centre's farmland); each tree re-checks the def at its own point
          if (!orchardField(seed, B, fi, fj, CF.orchards)) continue;
          for (let kv = 0; kv <= nv; kv++) {
            const v = fj * B.L + inset + kv * dv;
            if (v < vmin - 1 || v > vmax + 1) continue;
            for (let ku = 0; ku <= nu; ku++) {
              const u = fi * B.W + inset + ku * du;
              const px = u * B.cos - v * B.sin;
              const pz = u * B.sin + v * B.cos;
              if (px < x0 || px >= x0 + CH || pz < z0 || pz >= z0 + CH) continue;
              if (Math.floor(px / FIELD_BLOCK) !== bi || Math.floor(pz / FIELD_BLOCK) !== bj) continue;
              const h = groundAt(corr, px, pz, INFO, seed);
              const D = CDEFS[INFO.ba];
              const F = D?.fields;
              if (!F || !orchardField(seed, B, fi, fj, F.orchards)) continue;
              if (INFO.flat < 200 || h < 1 || h > F.fieldTop[0] + 40 || INFO.coast < 150) continue;
              if (INFO.lake === INFO.lake && h < INFO.lake + 1) continue;
              if (INFO.riverLevel === INFO.riverLevel && h < INFO.riverLevel + 1.5) continue;
              if (farmMaskW(px, pz, seed, F.farm) < 0.6) continue;
              const e = corr.empty ? 1e9 : corr.edgeDistance(px, pz);
              if (e < 7 || excluded(px, pz, INFO, seed, 0)) continue;
              const g1 = hash2(seed, Math.floor(px * 4), Math.floor(pz * 4), 940);
              const sc = (F.orchardScale?.[0] ?? 0.42) + ((F.orchardScale?.[1] ?? 0.52) - (F.orchardScale?.[0] ?? 0.42)) * g1;
              const T = D.orchardTints;
              let r = 1, g = 1, b = 1;
              if (T) {
                const ti = Math.min(T.length / 3 - 1, Math.floor(hash2(seed, fi, fj, 941 + B.salt) * (T.length / 3))) * 3;
                const k = 0.92 + 0.16 * hash2(seed, Math.floor(px * 4), Math.floor(pz * 4), 942);
                r = T[ti] * k;
                g = T[ti + 1] * k;
                b = T[ti + 2] * k;
              }
              out.trs(ST.round, px - x0, h - 0.15, pz - z0, g1 * 6.28, sc, sc * 0.95, sc, r, g, b, hash2(seed, Math.floor(px * 4), Math.floor(pz * 4), 943));
            }
          }
        }
      }
    }
  }
}

// ─────────────────────────────── power lines ───────────────────────────────

// T5 hook (S11): exported for the power feature (line lookup for `power go line`, places); values unchanged.
export const PL_CELL = 4600;
export const PL_SPAN = 290;
const PYLON_ATTACH = 27;

export function powerNode(seed: number, i: number, j: number): { x: number; z: number } | null {
  if (hash2(seed, i, j, 801) > 0.72) return null;
  const x = (i + 0.5 + (hash2(seed, i, j, 802) - 0.5) * 0.55) * PL_CELL;
  const z = (j + 0.5 + (hash2(seed, i, j, 803) - 0.5) * 0.55) * PL_CELL;
  sampleTerrain(x, z, PROBE, seed);
  if (PROBE.coast < 500 || PROBE.flat < 400 || PROBE.h > 700) return null;
  return { x, z };
}

function pylonValid(corr: CorridorSet, x: number, z: number, info: TerrainInfo, seed: number): number {
  const h = groundAt(corr, x, z, info, seed);
  if (info.flat < 30 || h < 1 || info.coast < 120 || !temperateAt(info)) return NaN;
  if (info.lake === info.lake && h < info.lake + 1) return NaN;
  if (info.riverLevel === info.riverLevel && h < info.riverLevel + 2) return NaN;
  const e = corr.empty ? 1e9 : corr.edgeDistance(x, z);
  if (e < 10) return NaN;
  return h;
}

const PYL = newInfo();
function powerLines(out: Out, corr: CorridorSet, cx: number, cz: number, seed: number): void {
  const x0 = cx * CH;
  const z0 = cz * CH;
  const ci = Math.floor((x0 + CH / 2) / PL_CELL);
  const cj = Math.floor((z0 + CH / 2) / PL_CELL);
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const i = ci + di;
      const j = cj + dj;
      const A = powerNode(seed, i, j);
      if (!A) continue;
      for (let dir = 0; dir < 2; dir++) {
        const ni = dir === 0 ? i + 1 : i;
        const nj = dir === 0 ? j : j + 1;
        if (hash2(seed, i, j, 810 + dir) > (dir === 0 ? 0.55 : 0.45)) continue;
        const B = powerNode(seed, ni, nj);
        if (!B) continue;
        const dx = B.x - A.x;
        const dz = B.z - A.z;
        const len = len2(dx, dz);
        // bbox reject
        const m = 20;
        if (Math.max(A.x, B.x) < x0 - m || Math.min(A.x, B.x) > x0 + CH + m || Math.max(A.z, B.z) < z0 - m || Math.min(A.z, B.z) > z0 + CH + m) continue;
        const spans = Math.max(1, Math.round(len / PL_SPAN));
        const yaw = Math.atan2(dx, dz) + Math.PI / 2; // arms across the line
        for (let k = 0; k <= spans; k++) {
          const px = A.x + (dx * k) / spans;
          const pz = A.z + (dz * k) / spans;
          if (px < x0 || px >= x0 + CH || pz < z0 || pz >= z0 + CH) continue;
          const y = pylonValid(corr, px, pz, PYL, seed);
          if (y !== y) continue;
          out.trs(ST.pylon, px - x0, y - 0.3, pz - z0, yaw, 1, 1, 1, 1, 1, 1, 0);
          if (k < spans) {
            const qx = A.x + (dx * (k + 1)) / spans;
            const qz = A.z + (dz * (k + 1)) / spans;
            const y2 = pylonValid(corr, qx, qz, PYL, seed);
            if (y2 === y2) out.span(ST.cable, px - x0, y + PYLON_ATTACH, pz - z0, qx - px, y2 - y, qz - pz, 0);
          }
        }
      }
    }
  }
}

// ─────────────────────────────── fences ───────────────────────────────

const FB: FieldBlock = { bi: 0, bj: 0, angle: 0, cos: 1, sin: 0, W: 50, L: 90, salt: 0 };
function fenced(seed: number, B: FieldBlock, fi: number, fj: number): boolean {
  const crop = cropOf(seed, B, fi, fj);
  if (crop !== CROP_PASTURE && crop !== CROP_FALLOW && crop !== CROP_WHEAT) return false;
  return hash2(seed, fi, fj, 906 + B.salt) < (crop === CROP_PASTURE ? 0.85 : 0.18);
}

function fences(out: Out, corr: CorridorSet, x0: number, z0: number, seed: number): void {
  const bi0 = Math.floor(x0 / FIELD_BLOCK);
  const bi1 = Math.floor((x0 + CH) / FIELD_BLOCK);
  const bj0 = Math.floor(z0 / FIELD_BLOCK);
  const bj1 = Math.floor((z0 + CH) / FIELD_BLOCK);
  const SEG = 4;
  for (let bj = bj0; bj <= bj1; bj++) {
    for (let bi = bi0; bi <= bi1; bi++) {
      const B = fieldBlock(seed, bi, bj, FB);
      // chunk corners in (u, v)
      let umin = 1e18, umax = -1e18, vmin = 1e18, vmax = -1e18;
      for (const [x, z] of [[x0, z0], [x0 + CH, z0], [x0, z0 + CH], [x0 + CH, z0 + CH]]) {
        const u = x * B.cos + z * B.sin;
        const v = -x * B.sin + z * B.cos;
        if (u < umin) umin = u;
        if (u > umax) umax = u;
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
      }
      for (let axis = 0; axis < 2; axis++) {
        const Wl = axis === 0 ? B.W : B.L; // spacing of border lines
        const Ws = axis === 0 ? B.L : B.W; // field size along the line
        const a0 = axis === 0 ? umin : vmin;
        const a1 = axis === 0 ? umax : vmax;
        const b0 = axis === 0 ? vmin : umin;
        const b1 = axis === 0 ? vmax : umax;
        for (let k = Math.ceil(a0 / Wl); k <= Math.floor(a1 / Wl); k++) {
          const a = k * Wl;
          for (let b = Math.floor(b0 / SEG) * SEG; b < b1; b += SEG) {
            const bm = b + SEG / 2;
            const fAlong = Math.floor(bm / Ws);
            // fields on both sides of this border segment
            const fa = axis === 0 ? fenced(seed, B, k - 1, fAlong) || fenced(seed, B, k, fAlong) : fenced(seed, B, fAlong, k - 1) || fenced(seed, B, fAlong, k);
            if (!fa) continue;
            const u0 = axis === 0 ? a : b;
            const v0 = axis === 0 ? b : a;
            const u1 = axis === 0 ? a : b + SEG;
            const v1 = axis === 0 ? b + SEG : a;
            const px = u0 * B.cos - v0 * B.sin;
            const pz = u0 * B.sin + v0 * B.cos;
            const qx = u1 * B.cos - v1 * B.sin;
            const qz = u1 * B.sin + v1 * B.cos;
            const mx = (px + qx) / 2;
            const mz = (pz + qz) / 2;
            if (mx < x0 || mx >= x0 + CH || mz < z0 || mz >= z0 + CH) continue;
            if (Math.floor(mx / FIELD_BLOCK) !== bi || Math.floor(mz / FIELD_BLOCK) !== bj) continue;
            const y0 = groundAt(corr, px, pz, INFO, seed);
            const FF = CDEFS[INFO.ba]?.fields; // B02: the farmland's own fields reach higher and further
            const fm = FF ? farmMaskW(mx, mz, seed, FF.farm) : farmMaskAt(mx, mz, seed);
            if (fm < 0.6 || INFO.flat < 200 || y0 < 1 || y0 > (FF ? FF.fieldTop[1] - 5 : 165) || INFO.coast < 120 || !temperateAt(INFO)) continue;
            const e = corr.empty ? 1e9 : corr.edgeDistance(mx, mz);
            if (e < 5) continue;
            const y1 = groundAt(corr, qx, qz, PROBE, seed);
            if (Math.abs(y1 - y0) > 2.5) continue;
            out.span(ST.fence, px - x0, y0, pz - z0, qx - px, y1 - y0, qz - pz, 0);
          }
        }
      }
    }
  }
}
