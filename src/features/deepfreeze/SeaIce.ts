import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { InstancedPool } from '../../core/InstancedPool';
import { hash32 } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo } from '../../terrain/gen/water';
import { SEA_ICE } from '../../world/env/seaIce';
import { addIceGripLayer, removeIceGripLayer } from '../thinice/hook';
import { DF } from './config';
import { FREEZE_SEA, FREEZE_TOP } from './hooks';
import { boomSound } from './sound';

/**
 * T4-N09 · the frozen sea. The PICTURE is the ocean grid itself (hooks.ts `FREEZE_SEA` disc: B08's sea-ice shading,
 * still and lifted). The PHYSICS is here:
 *  - a toroidal grid of flat cuboid tiles (24 m, 13 × 13 around the player; phones 9 × 9) whose top is the ice
 *    (water level + 0.35) wherever the tile touches frozen sea / lake water: drive, land, crash on it;
 *  - `SEA_ICE.solidAt / groundAt` (B08's hooks, chained in front of the arctic module's) so buoyancy, the water feature
 *    and the car's deep-water reset see solid ice; `terrain.surfaceAt` then says 'snow';
 *  - a thin-ice grip layer (0.35) on the tiles;
 *  - pressure ridges: seeded lines (ABSOLUTE lattice) of tumbled ice blocks (ONE pool) with a prism collider each,
 *    a deep boom when one rises as the front passes near you.
 */

const WI = newWaterInfo();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _bp = new THREE.Vector3();
const _pos = { x: 0, y: 0, z: 0 };

interface Ridge {
  key: number;
  ax: number;
  az: number;
  ang: number;
  len: number;
  h: number;
  level: number;
  slots: number[];
  col: number;
}

export class SeaIce {
  // ── tiles ──
  private N = 13;
  private T = 24;
  private ci: Int32Array;
  private cj: Int32Array;
  /** water level of the tile (NaN = no frozen water under it) */
  private lvl: Float32Array;
  private on: Uint8Array;
  private colH: Float64Array;
  private pend: Uint8Array;
  private pi = 1e9;
  private pj = 1e9;
  private made = false;
  // ── state from the freeze ──
  /** ABSOLUTE centre, front radius (m), amount 0..1 */
  cax = 0;
  caz = 0;
  f = 0;
  amount = 0;
  active = false;
  // ── hooks ──
  private prevSolid: ((x: number, z: number) => boolean) | null = null;
  private prevGround: ((x: number, z: number) => number | null) | null = null;
  private hooked = false;
  private readonly solidFn = (x: number, z: number): boolean => this.frozenAt(x, z) || !!this.prevSolid?.(x, z);
  private readonly groundFn = (x: number, z: number): number | null => {
    if (this.frozenAt(x, z)) {
      try {
        const I = this.ctx.terrain?.waterInfo?.(x, z, WI);
        if (I && (I.kind === 'sea' || I.kind === 'lake') && I.depth > 0.2) return I.level + FREEZE_TOP;
      } catch {
        /* fall through */
      }
    }
    return this.prevGround ? this.prevGround(x, z) : null;
  };
  private readonly gripFn = (x: number, y: number, z: number): number => {
    if (!this.active || this.amount < 0.5) return 0;
    const o = this.ctx.origin.offset;
    const i = Math.floor((x + o.x) / this.T), j = Math.floor((z + o.z) / this.T);
    const s = this.slotOf(i, j);
    if (this.ci[s] === i && this.cj[s] === j && this.on[s] && Math.abs(y - (this.lvl[s] + FREEZE_TOP)) < 1.6) return DF.grip;
    // packed snow on every road inside the freeze
    const dx = x + o.x - this.cax, dz = z + o.z - this.caz;
    return dx * dx + dz * dz < this.f * this.f ? DF.snowGrip : 0;
  };
  // ── ridges ──
  readonly ridgePool: InstancedPool;
  private ridges = new Map<number, Ridge>();
  private verdict = new Map<number, boolean>();
  private rT = 0;
  private rCell = { i: 1e9, j: 1e9 };
  stats = { tiles: 0, ridges: 0 };

  constructor(private ctx: GameContext, chunkGeo: THREE.BufferGeometry, solidMat: THREE.Material) {
    const mob = ctx.quality.isMobile;
    this.N = Math.max(5, (mob ? DF.tilesPhone : DF.tiles) | 1);
    this.T = Math.max(8, DF.tile);
    const nn = this.N * this.N;
    this.ci = new Int32Array(nn).fill(2147483647);
    this.cj = new Int32Array(nn).fill(2147483647);
    this.lvl = new Float32Array(nn).fill(NaN);
    this.on = new Uint8Array(nn);
    this.colH = new Float64Array(nn).fill(NaN);
    this.pend = new Uint8Array(nn);
    this.ridgePool = new InstancedPool({
      owner: 'deepfreeze',
      name: 'deepfreeze.ridges',
      geometry: chunkGeo,
      material: solidMat,
      capacity: Math.max(64, mob ? DF.ridgeChunksPhone : DF.ridgeChunks),
      colors: true,
      castShadow: !mob,
      maxDistance: 1400,
      ctx,
    });
  }

  init(): void {
    this.ctx.engine.scene.add(this.ridgePool.object);
  }

  /** Frozen water at a LOCAL point (the disc; water or not is the caller's business). */
  frozenAt(x: number, z: number): boolean {
    if (!this.active || this.amount < 0.5 || !DF.sea) return false;
    const o = this.ctx.origin.offset;
    const dx = x + o.x - this.cax, dz = z + o.z - this.caz;
    return dx * dx + dz * dz < this.f * this.f;
  }

  /** Ice top under a LOCAL point if a live tile holds it, else NaN. */
  topAt(x: number, z: number): number {
    const o = this.ctx.origin.offset;
    const i = Math.floor((x + o.x) / this.T), j = Math.floor((z + o.z) / this.T);
    const s = this.slotOf(i, j);
    return this.ci[s] === i && this.cj[s] === j && this.on[s] ? this.lvl[s] + FREEZE_TOP : NaN;
  }

  private slotOf(i: number, j: number): number {
    const N = this.N;
    return (((i % N) + N) % N) + N * (((j % N) + N) % N);
  }

  private hook(on: boolean): void {
    if (on === this.hooked) return;
    this.hooked = on;
    if (on) {
      if (SEA_ICE.solidAt !== this.solidFn) {
        this.prevSolid = SEA_ICE.solidAt;
        SEA_ICE.solidAt = this.solidFn;
      }
      if (SEA_ICE.groundAt !== this.groundFn) {
        this.prevGround = SEA_ICE.groundAt;
        SEA_ICE.groundAt = this.groundFn;
      }
      addIceGripLayer(this.gripFn);
    } else {
      if (SEA_ICE.solidAt === this.solidFn) SEA_ICE.solidAt = this.prevSolid;
      if (SEA_ICE.groundAt === this.groundFn) SEA_ICE.groundAt = this.prevGround;
      this.prevSolid = null;
      this.prevGround = null;
      removeIceGripLayer(this.gripFn);
    }
  }

  private makeColliders(): void {
    if (this.made) return;
    this.made = true;
    const world = this.ctx.physics.world;
    const grp = groups(G.WORLD, G.ALL);
    const h = this.T / 2;
    for (let s = 0; s < this.N * this.N; s++) {
      const desc = RAPIER.ColliderDesc.cuboid(h, 1, h).setTranslation(0, -500, 0).setCollisionGroups(grp).setFriction(0.08);
      const c = world.createCollider(desc);
      this.ctx.physics.tag(c, { kind: 'ground', material: 'snow' });
      c.setEnabled(false);
      this.colH[s] = c.handle;
    }
  }

  private collider(s: number): RAPIER_T.Collider | null {
    return this.ctx.physics.world.getCollider(this.colH[s]);
  }

  /** Per frame: tile window around the LOCAL focus, ridges, the ocean disc. */
  update(dt: number, fx: number, fz: number, fy: number): void {
    const o = this.ctx.origin.offset;
    // the ocean disc (LOCAL)
    const vis = this.active && DF.sea ? this.amount : 0;
    FREEZE_SEA.set(this.cax - o.x, this.caz - o.z, this.f, vis);
    const want = this.active && DF.sea && this.amount > 0.001;
    this.hook(want);
    if (!want) {
      if (this.made && this.pi !== 1e9) this.disableAll();
      if (this.ridges.size) this.clearRidges();
      return;
    }
    this.makeColliders();
    const N = this.N, T = this.T, H = (N - 1) / 2;
    const pi = Math.floor((fx + o.x) / T), pj = Math.floor((fz + o.z) / T);
    if (pi !== this.pi || pj !== this.pj) {
      this.pi = pi;
      this.pj = pj;
      for (let sj = 0; sj < N; sj++) {
        const j = pj - H + ((((sj - (pj - H)) % N) + N) % N);
        for (let si = 0; si < N; si++) {
          const i = pi - H + ((((si - (pi - H)) % N) + N) % N);
          const s = si + N * sj;
          if (this.ci[s] !== i || this.cj[s] !== j) {
            this.ci[s] = i;
            this.cj[s] = j;
            this.pend[s] = 1;
            this.lvl[s] = NaN;
            if (this.on[s]) this.setOn(s, false);
          }
        }
      }
    }
    // evaluate pending tiles (water under them), nearest rows first is not needed: ≤ 14 per frame
    let budget = 14;
    for (let s = 0; s < N * N && budget > 0; s++) {
      if (!this.pend[s]) continue;
      this.pend[s] = 0;
      budget--;
      this.lvl[s] = this.waterLevelOfTile(this.ci[s], this.cj[s]);
    }
    // enable / disable by the front
    const fa = this.amount >= 0.5;
    const f2 = this.f * this.f;
    let n = 0;
    for (let s = 0; s < N * N; s++) {
      const l = this.lvl[s];
      let want2 = false;
      if (fa && l === l && !this.pend[s]) {
        const cx = (this.ci[s] + 0.5) * T - this.cax, cz = (this.cj[s] + 0.5) * T - this.caz;
        want2 = cx * cx + cz * cz < f2;
      }
      if (want2 !== !!this.on[s]) this.setOn(s, want2);
      if (this.on[s]) n++;
    }
    this.stats.tiles = n;
    // ridges (≤ 1 s cadence or on a new ridge cell)
    this.rT -= dt;
    const RC = DF.ridgeCell;
    const ri = Math.floor((fx + o.x) / RC), rj = Math.floor((fz + o.z) / RC);
    if (this.rT <= 0 || ri !== this.rCell.i || rj !== this.rCell.j) {
      this.rT = 1;
      this.rCell.i = ri;
      this.rCell.j = rj;
      this.ridgeScan(ri, rj, fx, fy, fz);
    }
  }

  private setOn(s: number, on: boolean): void {
    const c = this.collider(s);
    this.on[s] = on ? 1 : 0;
    if (!c) return;
    try {
      if (on) {
        const o = this.ctx.origin.offset;
        _pos.x = (this.ci[s] + 0.5) * this.T - o.x;
        _pos.y = this.lvl[s] + FREEZE_TOP - 1;
        _pos.z = (this.cj[s] + 0.5) * this.T - o.z;
        c.setTranslation(_pos);
      }
      c.setEnabled(on);
    } catch (err) {
      reportError('[deepfreeze] ice tile', err);
    }
  }

  private disableAll(): void {
    for (let s = 0; s < this.N * this.N; s++) if (this.on[s]) this.setOn(s, false);
    this.pi = this.pj = 1e9;
    this.ci.fill(2147483647);
    this.cj.fill(2147483647);
  }

  /** Highest frozen-able water level under a tile (centre + 4 inner corners), NaN when none. ABSOLUTE cell. */
  private waterLevelOfTile(i: number, j: number): number {
    const T = this.T;
    const o = this.ctx.origin.offset;
    let best = NaN;
    for (let k = 0; k < 5; k++) {
      const fx = k === 0 ? 0.5 : k === 1 || k === 3 ? 0.1 : 0.9;
      const fz = k === 0 ? 0.5 : k <= 2 ? 0.1 : 0.9;
      try {
        const I = this.ctx.terrain?.waterInfo?.((i + fx) * T - o.x, (j + fz) * T - o.z, WI);
        if (I && (I.kind === 'sea' || I.kind === 'lake') && I.depth > 0.25 && !(I.level <= best)) best = I.level;
      } catch {
        /* no terrain */
      }
    }
    if (best !== best && this.ctx.world.isDeepWater) {
      // the start city's beach sea (world-owned) answers isDeepWater only
      try {
        if (this.ctx.world.isDeepWater((i + 0.5) * T - o.x, (j + 0.5) * T - o.z)) best = CONFIG.world.waterLevel;
      } catch {
        /* keep */
      }
    }
    return best;
  }

  // ─────────────────────────────── pressure ridges ───────────────────────────────

  private ridgeScan(ri: number, rj: number, fx: number, fy: number, fz: number): void {
    const RC = DF.ridgeCell;
    const seed = CONFIG.game.seed;
    const keep = new Set<number>();
    const o = this.ctx.origin.offset;
    for (let dj = -2; dj <= 2; dj++) {
      for (let di = -2; di <= 2; di++) {
        const i = ri + di, j = rj + dj;
        const key = hash32(seed, i, j, 9091);
        const r0 = (hash32(seed, i, j, 9092) >>> 0) / 4294967296;
        if (r0 > DF.ridgeChance) continue;
        const ax = (i + 0.2 + 0.6 * ((hash32(seed, i, j, 9093) >>> 0) / 4294967296)) * RC;
        const az = (j + 0.2 + 0.6 * ((hash32(seed, i, j, 9094) >>> 0) / 4294967296)) * RC;
        const ang = ((hash32(seed, i, j, 9095) >>> 0) / 4294967296) * Math.PI;
        const len = 50 + 90 * ((hash32(seed, i, j, 9096) >>> 0) / 4294967296);
        const h = 1.2 + 1.4 * ((hash32(seed, i, j, 9097) >>> 0) / 4294967296);
        // inside the frozen disc (both ends)
        const ux = Math.cos(ang) * len * 0.5, uz = Math.sin(ang) * len * 0.5;
        const f2 = (this.f - 30) * (this.f - 30);
        if ((ax + ux - this.cax) ** 2 + (az + uz - this.caz) ** 2 > f2 || (ax - ux - this.cax) ** 2 + (az - uz - this.caz) ** 2 > f2) continue;
        keep.add(key);
        if (this.ridges.has(key)) continue;
        let ok = this.verdict.get(key);
        let level = 0;
        if (ok === undefined || ok) {
          ok = true;
          for (let k = 0; k < 3 && ok; k++) {
            const t = k - 1;
            try {
              const I = this.ctx.terrain?.waterInfo?.(ax + ux * t - o.x, az + uz * t - o.z, WI);
              if (!I || (I.kind !== 'sea' && I.kind !== 'lake') || I.depth < 2.5) ok = false;
              else level = I.level;
            } catch {
              ok = false;
            }
          }
          if (this.verdict.size > 400) this.verdict.clear();
          this.verdict.set(key, ok);
        }
        if (!ok) continue;
        this.addRidge({ key, ax, az, ang, len, h, level, slots: [], col: NaN }, fx, fy, fz);
      }
    }
    for (const [k, r] of this.ridges) if (!keep.has(k)) this.removeRidge(r);
    this.stats.ridges = this.ridges.size;
  }

  private addRidge(r: Ridge, fx: number, fy: number, fz: number): void {
    const o = this.ctx.origin.offset;
    const ca = Math.cos(r.ang), sa = Math.sin(r.ang);
    const top = r.level + FREEZE_TOP;
    const lx = r.ax - o.x, lz = r.az - o.z;
    // tumbled blocks: 2–3 per 2 m, biggest on the spine, smaller toward the flanks and the ends
    let rs = (r.key >>> 0) || 1;
    const rnd = (): number => {
      rs = (Math.imul(rs, 1664525) + 1013904223) >>> 0;
      return rs / 4294967296;
    };
    for (let t = -r.len / 2; t <= r.len / 2; t += 2) {
      const endK = 1 - Math.pow(Math.abs(t) / (r.len / 2), 3);
      const n = 2 + (rnd() < 0.5 ? 1 : 0);
      for (let k = 0; k < n; k++) {
        const side = (rnd() - 0.5) * r.h * 2.2;
        const sz = (0.8 + 1.4 * rnd()) * r.h * (1 - Math.abs(side) / (r.h * 2.4)) * Math.max(0.3, endK);
        _p.set(lx + ca * t - sa * side, top + sz * 0.25, lz + sa * t + ca * side);
        _e.set(rnd() * 1.2 - 0.6, rnd() * 6.28, rnd() * 1.2 - 0.6);
        _q.setFromEuler(_e);
        _s.set(sz, sz * (0.6 + 0.5 * rnd()), sz);
        _m.compose(_p, _q, _s);
        const v = 0.85 + 0.15 * rnd();
        _c.setRGB(v * 0.92, v * 0.97, 1);
        const sl = this.ridgePool.add(_m, _c);
        if (sl < 0) break;
        r.slots.push(sl);
      }
    }
    // the prism collider (a ramp both ways)
    try {
      const w = r.h * 2.2;
      const hl = r.len / 2;
      const pts = new Float32Array(18);
      let k = 0;
      for (const t of [-hl, hl]) {
        for (const [side, y] of [[-w, 0], [w, 0], [0, r.h * 0.9]] as const) {
          pts[k++] = lx + ca * t - sa * side;
          pts[k++] = top - 0.3 + y;
          pts[k++] = lz + sa * t + ca * side;
        }
      }
      const desc = RAPIER.ColliderDesc.convexHull(pts);
      if (desc) {
        desc.setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.3);
        const c = this.ctx.physics.world.createCollider(desc);
        this.ctx.physics.tag(c, { kind: 'ground', material: 'snow' });
        r.col = c.handle;
      }
    } catch (err) {
      reportError('[deepfreeze] ridge collider', err);
    }
    this.ridges.set(r.key, r);
    // the front just passed near you: the ridge rises with a deep boom
    const d = Math.sqrt((r.ax - fx - o.x) ** 2 + (r.az - fz - o.z) ** 2);
    const dc = Math.sqrt((r.ax - this.cax) ** 2 + (r.az - this.caz) ** 2);
    if (d < 900 && this.f - dc < 220) boomSound(this.ctx, _bp.set(lx, fy, lz), 0.8);
  }

  private removeRidge(r: Ridge): void {
    for (const s of r.slots) this.ridgePool.remove(s);
    r.slots.length = 0;
    const c = this.ctx.physics.world.getCollider(r.col);
    if (c) {
      try {
        this.ctx.physics.world.removeCollider(c, false);
      } catch {
        /* gone */
      }
    }
    this.ridges.delete(r.key);
  }

  clearRidges(): void {
    for (const r of [...this.ridges.values()]) this.removeRidge(r);
    this.stats.ridges = 0;
  }

  dispose(): void {
    this.active = false;
    FREEZE_SEA.set(0, 0, 0, 0);
    this.hook(false);
    this.clearRidges();
    const world = this.ctx.physics.world;
    for (let s = 0; s < this.colH.length; s++) {
      const c = world.getCollider(this.colH[s]);
      if (c) {
        try {
          world.removeCollider(c, false);
        } catch {
          /* gone */
        }
      }
    }
    this.made = false;
    this.ridgePool.object.removeFromParent();
    this.ridgePool.dispose();
  }
}
