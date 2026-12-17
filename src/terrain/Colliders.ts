import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../config';
import { G, groups, RAPIER as R, type Physics, type SurfaceMaterial } from '../core/Physics';
import { CHUNK, CHUNK_CELL, CHUNK_V, type ChunkData } from './gen/chunk';
import { SURF_NAMES } from './gen/biome';
import { genKey, genOf, KEY_CHUNK, needsRegen, type WorkerPool } from './WorkerPool';
import { modsTouch, modsVersion } from './gen/mods';
import { len2 } from '../core/math';

/**
 * 128 m query/collider chunks (2 m samples, identical to the L0 render tiles). Heightfield colliders (G.WORLD, tagged
 * 'ground' + dominant surface) exist only within CONFIG.terrain.colliderRadius of the focus, created/removed
 * progressively (≤ 1–2 per frame). The sample data also answers heightAt/surfaceAt/biomeAt exactly (same triangles).
 */

interface ChunkRec {
  cx: number;
  cz: number;
  data: ChunkData | null;
  collider: RAPIER.Collider | null;
  lastWanted: number;
  lastUsed: number;
  /** W03: generation version of the data (reality wave). */
  gen: number;
  /** W06 Slice C: runtime-modifier version of the data (a newer crater / trench reaching it = rebuild + swap). */
  modV: number;
}

const ck = (cx: number, cz: number) => (cx + 32768) * 65536 + (cz + 32768);

export class ColliderChunks {
  private recs = new Map<number, ChunkRec>();
  private frame = 0;
  private colliderCount = 0;
  private cand: ChunkRec[] = [];
  /** remote areas to prefetch (teleport targets), absolute, with expiry frame */
  private prefetch: { x: number; z: number; r: number; until: number; pri: number }[] = [];
  // single-entry cache for hot queries
  private lastKey = -1;
  private lastRec: ChunkRec | null = null;
  stats = { chunks: 0, colliders: 0, created: 0, removed: 0, buildMsMax: 0 };
  /** 1 per frame in game (smooth), more during warm-up */
  maxBuildsPerFrame = 1;
  private offX = 0;
  private offZ = 0;

  constructor(private physics: Physics, private pool: WorkerPool) {}

  get count(): number {
    return this.colliderCount;
  }

  /** Request + build colliders around the focus (ABSOLUTE coords). */
  update(focusX: number, focusZ: number, offsetX: number, offsetZ: number, deadline: number, priorityBoost = 0): void {
    this.frame++;
    this.offX = offsetX;
    this.offZ = offsetZ;
    const T = CONFIG.terrain;
    const rad = T.colliderRadius;
    this.want(focusX, focusZ, rad, -1e6 + priorityBoost);
    // prefetch areas (teleport targets) — requested with top priority
    for (let i = this.prefetch.length - 1; i >= 0; i--) {
      const p = this.prefetch[i];
      if (this.frame > p.until) {
        this.prefetch.splice(i, 1);
        continue;
      }
      this.want(p.x, p.z, p.r, p.pri);
    }
    // build colliders for wanted chunks that have data (nearest first)
    let built = 0;
    const cand = this.cand;
    cand.length = 0;
    for (const r of this.recs.values()) if (r.data && !r.collider && r.lastWanted === this.frame && !r.data.inside) cand.push(r);
    if (cand.length) {
      cand.sort((a, b) => dist2(a, focusX, focusZ) - dist2(b, focusX, focusZ));
      for (const r of cand) {
        if (built >= this.maxBuildsPerFrame || (built >= 1 && performance.now() > deadline)) break;
        const tb = performance.now();
        this.build(r, offsetX, offsetZ);
        const bm = performance.now() - tb;
        if (bm > this.stats.buildMsMax) this.stats.buildMsMax = +bm.toFixed(2);
        built++;
      }
    }
    // drop far colliders
    const drop = T.colliderDrop;
    for (const r of this.recs.values()) {
      if (!r.collider) continue;
      if (r.lastWanted === this.frame) continue;
      const d = Math.sqrt(dist2(r, focusX, focusZ));
      let keep = d < drop;
      for (const p of this.prefetch) if (len2(chunkCx(r) - p.x, chunkCz(r) - p.z) < p.r + CHUNK) keep = true;
      if (!keep) {
        this.physics.removeCollider(r.collider);
        r.collider = null;
        this.colliderCount--;
        this.stats.removed++;
      }
    }
    // LRU on data (every 30 frames)
    if (this.frame % 30 === 0 && this.recs.size > T.cacheChunks) {
      const list = [...this.recs.values()].filter((r) => !r.collider && r.lastWanted !== this.frame);
      list.sort((a, b) => a.lastUsed - b.lastUsed);
      const n = this.recs.size - T.cacheChunks;
      for (let i = 0; i < n && i < list.length; i++) {
        this.recs.delete(ck(list[i].cx, list[i].cz));
        if (this.lastRec === list[i]) {
          this.lastRec = null;
          this.lastKey = -1;
        }
      }
    }
    this.stats.chunks = this.recs.size;
    this.stats.colliders = this.colliderCount;
  }

  private want(x: number, z: number, rad: number, basePriority: number): void {
    const c0 = Math.floor((x - rad) / CHUNK);
    const c1 = Math.floor((x + rad) / CHUNK);
    const r0 = Math.floor((z - rad) / CHUNK);
    const r1 = Math.floor((z + rad) / CHUNK);
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const dx = Math.max(cx * CHUNK - x, 0, x - (cx + 1) * CHUNK);
        const dz = Math.max(cz * CHUNK - z, 0, z - (cz + 1) * CHUNK);
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d > rad) continue;
        const r = this.get(cx, cz);
        r.lastWanted = this.frame;
        r.lastUsed = this.frame;
        // W03: missing, or an older generation the reality wave has passed (the collider swaps when it arrives);
        // W06: or a newer runtime modifier (crater, trench) reaches it
        if (!r.data || needsRegen(r.gen, chunkCx(r), chunkCz(r)) || this.modStale(r)) this.pool.wantJob(genKey(KEY_CHUNK + ck(cx, cz), CONFIG.terrain.biomes.genVersion), basePriority + d, 'chunk', cx, cz);
      }
    }
  }

  /** W06 Slice C: a newer runtime modifier reaches this chunk's data (checked once per modifier change). */
  private modStale(r: ChunkRec): boolean {
    if (r.modV >= modsVersion()) return false;
    const x0 = r.cx * CHUNK;
    const z0 = r.cz * CHUNK;
    if (modsTouch(r.modV, x0 - 4, z0 - 4, x0 + CHUNK + 4, z0 + CHUNK + 4)) return true;
    r.modV = modsVersion();
    return false;
  }

  private get(cx: number, cz: number): ChunkRec {
    const k = ck(cx, cz);
    let r = this.recs.get(k);
    if (!r) {
      r = { cx, cz, data: null, collider: null, lastWanted: -1, lastUsed: -1, gen: CONFIG.terrain.biomes.genVersion, modV: modsVersion() };
      this.recs.set(k, r);
    }
    return r;
  }

  onChunk(data: ChunkData, key = -1, modV = modsVersion()): void {
    const r = this.recs.get(ck(data.cx, data.cz));
    if (!r) return;
    const gen = key >= 0 ? genOf(key, CONFIG.terrain.biomes.genVersion) : CONFIG.terrain.biomes.genVersion;
    if (r.data && gen < r.gen) return; // an older generation never replaces a newer one
    if (r.data && gen === r.gen && modV < r.modV) return; // W06: nor older runtime modifiers
    // W06: a crater / trench cut since the old data → the collider swaps in place too
    const modSwap = !!r.data && modV > r.modV && modsTouch(r.modV, r.cx * CHUNK - 4, r.cz * CHUNK - 4, (r.cx + 1) * CHUNK + 4, (r.cz + 1) * CHUNK + 4);
    const swap = !!r.data && (gen !== r.gen || modSwap) && !!r.collider;
    r.data = data;
    r.gen = gen;
    r.modV = modV;
    if (this.lastRec === r) this.lastKey = -1;
    if (swap) {
      // W03 reality wave: the ground changes under you, collider swapped in place at once
      this.physics.removeCollider(r.collider!);
      r.collider = null;
      this.colliderCount--;
      if (!data.inside) this.build(r, this.offX, this.offZ);
    }
  }

  private build(r: ChunkRec, ox: number, oz: number): void {
    const d = r.data!;
    const N = CHUNK_V - 1;
    const desc = R.ColliderDesc.heightfield(N, N, d.heights, { x: CHUNK, y: 1, z: CHUNK }, R.HeightFieldFlags.FIX_INTERNAL_EDGES)
      .setTranslation(r.cx * CHUNK + CHUNK / 2 - ox, 0, r.cz * CHUNK + CHUNK / 2 - oz)
      .setCollisionGroups(groups(G.WORLD))
      .setFriction(0.9);
    const col = this.physics.world.createCollider(desc);
    this.physics.tag(col, { kind: 'ground', material: SURF_NAMES[d.surface] as SurfaceMaterial });
    r.collider = col;
    this.colliderCount++;
    this.stats.created++;
  }

  /**
   * Teleport target: request colliders there with top priority for a few seconds. Z09 (T1): `pri` = a lower priority
   * (a god-menu / map hover warming a destination up: behind what the player needs now).
   */
  requestArea(x: number, z: number, r: number, pri = -2e6): void {
    for (const p of this.prefetch) {
      if (Math.abs(p.x - x) < 1 && Math.abs(p.z - z) < 1 && p.r >= r) {
        p.until = this.frame + 600;
        p.pri = Math.min(p.pri, pri);
        return;
      }
    }
    this.prefetch.push({ x, z, r, until: this.frame + 600, pri });
    if (this.prefetch.length > 4) this.prefetch.shift();
  }

  /** All chunks overlapping the square around (x, z) have colliders (or need none). ABSOLUTE. */
  isReady(x: number, z: number, r: number): boolean {
    const c0 = Math.floor((x - r) / CHUNK);
    const c1 = Math.floor((x + r) / CHUNK);
    const r0 = Math.floor((z - r) / CHUNK);
    const r1 = Math.floor((z + r) / CHUNK);
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const rec = this.recs.get(ck(cx, cz));
        if (!rec || !rec.data) return false;
        if (!rec.collider && !rec.data.inside) return false;
      }
    }
    return true;
  }

  private rec(ax: number, az: number): ChunkRec | null {
    const cx = Math.floor(ax / CHUNK);
    const cz = Math.floor(az / CHUNK);
    const k = ck(cx, cz);
    if (k === this.lastKey) return this.lastRec;
    const r = this.recs.get(k) ?? null;
    this.lastKey = k;
    this.lastRec = r;
    return r;
  }

  /** Exact surface height (same triangles as the collider) or NaN when the chunk isn't loaded. ABSOLUTE. */
  heightAt(ax: number, az: number): number {
    const r = this.rec(ax, az);
    if (!r || !r.data) return NaN;
    // W06 Slice C: a crater / trench newer than this chunk's data → NaN (callers take the exact function) until the
    // regenerated chunk arrives (~0.1 s)
    if (r.modV < modsVersion() && this.modStale(r)) return NaN;
    r.lastUsed = this.frame;
    const H = r.data.heights;
    const lx = (ax - r.cx * CHUNK) / CHUNK_CELL;
    const lz = (az - r.cz * CHUNK) / CHUNK_CELL;
    let i = Math.floor(lx);
    let j = Math.floor(lz);
    if (i > CHUNK_V - 2) i = CHUNK_V - 2;
    if (j > CHUNK_V - 2) j = CHUNK_V - 2;
    if (i < 0) i = 0;
    if (j < 0) j = 0;
    const fu = lx - i;
    const fv = lz - j;
    const V = CHUNK_V;
    const h00 = H[j + i * V];
    const h10 = H[j + (i + 1) * V];
    const h01 = H[j + 1 + i * V];
    const h11 = H[j + 1 + (i + 1) * V];
    // diagonal (x1,z0)–(x0,z1), matching Rapier's heightfield and the render tiles
    if (fu + fv < 1) return h00 + (h10 - h00) * fu + (h01 - h00) * fv;
    return h11 + (h01 - h11) * (1 - fu) + (h10 - h11) * (1 - fv);
  }

  /** Nearest-sample codes (surface, biome, flatness 0..255) or null. ABSOLUTE. */
  sampleCodes(ax: number, az: number): { surf: number; biome: number; flat: number; region: number; style: number } | null {
    const r = this.rec(ax, az);
    if (!r || !r.data) return null;
    let i = Math.round((ax - r.cx * CHUNK) / CHUNK_CELL);
    let j = Math.round((az - r.cz * CHUNK) / CHUNK_CELL);
    i = i < 0 ? 0 : i >= CHUNK_V ? CHUNK_V - 1 : i;
    j = j < 0 ? 0 : j >= CHUNK_V ? CHUNK_V - 1 : j;
    const v = j + i * CHUNK_V;
    CODES.surf = r.data.surf[v];
    CODES.biome = r.data.biome[v];
    CODES.flat = r.data.flat[v];
    CODES.region = r.data.region?.[v] ?? -1;
    CODES.style = r.data.style?.[v] ?? 0;
    return CODES;
  }

  /** Remove every heightfield collider (sample data stays cached); update() rebuilds the wanted ones. */
  clearColliders(): void {
    for (const r of this.recs.values()) {
      if (!r.collider) continue;
      this.physics.removeCollider(r.collider);
      r.collider = null;
      this.colliderCount--;
      this.stats.removed++;
    }
    this.stats.colliders = this.colliderCount;
  }

  dispose(): void {
    for (const r of this.recs.values()) if (r.collider) this.physics.removeCollider(r.collider);
    this.recs.clear();
    this.colliderCount = 0;
  }
}

const CODES = { surf: 0, biome: 0, flat: 255, region: -1, style: 0 };
const chunkCx = (r: ChunkRec) => r.cx * CHUNK + CHUNK / 2;
const chunkCz = (r: ChunkRec) => r.cz * CHUNK + CHUNK / 2;
function dist2(r: ChunkRec, x: number, z: number): number {
  const dx = chunkCx(r) - x;
  const dz = chunkCz(r) - z;
  return dx * dx + dz * dz;
}
