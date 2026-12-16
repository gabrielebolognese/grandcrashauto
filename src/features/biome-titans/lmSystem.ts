import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { TITAN, titanLandmarkCell, titanLandmarkCellKnown, type TitanLandmarkSite } from '../../terrain/titans/gen';
import { bridgeCrest, KIND_BRIDGE, KIND_GATE, KIND_STUMP, LANDMARK_KINDS, ROOTGATE, roadY, STUMP, type LandmarkKind } from '../../terrain/titans/landmarks';
import { TITANS } from './config';
import { buildBridge, BRIDGE_DECK } from './lmBridge';
import { buildRootGate } from './lmGate';
import { LandmarkModel, type PartSpec } from './lmModel';
import { buildStump } from './lmStump';

/**
 * B16-b · The titan forest's landmarks, live (owned by the titans system): the fallen titan bridge, the hollow stump
 * arena and the Root Gate (pure sites: src/terrain/titans/landmarks.ts + gen.ts `titanLandmarkCell`). The titans'
 * sliced lattice scan reports every landmark in reach (`scanCell`); the nearest ones within `lmNear` get a model built
 * in a sliced job (geometry in steps, then the BatchedMesh, then the colliders: no frame does it all), disposed beyond
 * `lmKeep`. Their ground (gorge, benches, floor, road) is the terrain's (the B16 def); their road ends are R01 spur
 * gates (src/terrain/titans/spurs.ts), so the network leads into each of them.
 */

export interface LmRec {
  site: TitanLandmarkSite;
  /** Horizontal distance from the focus (m, refreshed 4×/s). */
  d: number;
  model: LandmarkModel | null;
  building: boolean;
  /** Seconds it stays built whatever the distance (teleports, commands). */
  pin: number;
  /** Scan generation that last saw it. */
  seen: number;
}

export const KIND_LABEL: Record<LandmarkKind, string> = { 0: 'Fallen titan bridge', 1: 'Hollow stump arena', 2: 'Root Gate' };
export const KIND_ICON: Record<LandmarkKind, string> = { 0: '🌉', 1: '🏟️', 2: '⛩️' };

/** A kind word → kind ('bridge', 'fallen', 'stump', 'arena', 'hollow', 'gate', 'rootgate', 'root'). */
export function kindOfWord(w: string | undefined): LandmarkKind | -1 {
  if (!w) return -1;
  if (w === 'bridge' || w === 'fallen' || w === 'fall' || w === 'log') return KIND_BRIDGE;
  if (w === 'stump' || w === 'arena' || w === 'hollow' || w === 'bowl') return KIND_STUMP;
  if (w === 'gate' || w === 'rootgate' || w === 'root' || w === 'arch') return KIND_GATE;
  return -1;
}

const _o = new THREE.Vector3();

export class TitanLandmarks {
  readonly recs = new Map<string, LmRec>();
  private material: THREE.Material | null = null;
  private building: LmRec | null = null;
  private nearT = 0;
  private readonly want: LmRec[] = [];

  constructor(private ctx: GameContext) {}

  init(material: THREE.Material): void {
    this.material = material;
  }

  // ─────────────────────────────── scan (inside the titans' sliced scan) ───────────────────────────────
  /** A titan-less lattice cell within the scan: its landmark, if any (true = it cost a fresh biome / water test). */
  scanCell(i: number, j: number, x: number, z: number, reach: number, gen: number): boolean {
    const seed = CONFIG.game.seed;
    const fresh = titanLandmarkCellKnown(i, j, seed) === undefined;
    const L = titanLandmarkCell(i, j, seed);
    if (!L) return fresh;
    const d = Math.hypot(L.ax - x, L.az - z);
    if (d > reach) return fresh;
    let r = this.recs.get(L.key);
    if (!r || r.site !== L) {
      r?.model?.dispose();
      r = { site: L, d, model: null, building: false, pin: 0, seen: gen };
      this.recs.set(L.key, r);
    }
    r.d = d;
    r.seen = gen;
    return fresh;
  }

  /** The scan finished: drop what it no longer saw (unless built near you or pinned). */
  endScan(gen: number): void {
    for (const [k, r] of this.recs) {
      if (r.seen === gen || r.pin > 0 || r.model || r.building) continue;
      this.recs.delete(k);
    }
  }

  /** Everything is new (seed / forced biome change, a far teleport out of the forest). */
  clear(): void {
    for (const r of this.recs.values()) r.model?.dispose();
    this.recs.clear();
    this.ctx.tasks.cancel('titans.lm');
    this.building = null;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  private hidden = false;
  /** G07 flat worlds: nothing stands in the void (models kept, hidden). */
  hide(on: boolean): void {
    if (on === this.hidden) return;
    this.hidden = on;
    for (const r of this.recs.values()) if (r.model) r.model.mesh.visible = !on;
  }

  update(dt: number): void {
    this.hide(false);
    for (const r of this.recs.values()) if (r.pin > 0) r.pin -= dt;
    this.nearT -= dt;
    if (this.nearT > 0) return;
    this.nearT = 0.25;
    const f = this.focusAbs();
    const q = this.ctx.quality.level ?? 'medium';
    const near = TITANS.lmNear[q] ?? TITANS.lmNear.medium;
    const keep = near * 1.3;
    const want = this.want;
    want.length = 0;
    for (const r of this.recs.values()) {
      r.d = Math.hypot(r.site.ax - f.x, r.site.az - f.z);
      if (r.model && r.d > keep && r.pin <= 0) {
        r.model.dispose();
        r.model = null;
        continue;
      }
      if (!r.model && !r.building && (r.d < near || r.pin > 0)) want.push(r);
    }
    if (this.building || !want.length || !this.material) return;
    want.sort((a, b) => (b.pin > 0 ? 1 : 0) - (a.pin > 0 ? 1 : 0) || a.d - b.d);
    this.build(want[0], false);
  }

  private focusAbs(): { x: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    return { x: f.x + this.ctx.origin.offset.x, z: f.z + this.ctx.origin.offset.z };
  }

  /** Build a landmark's model (sliced; `now` = drain it this frame: teleports / commands). */
  build(r: LmRec, now: boolean): LandmarkModel | null {
    if (r.model) return r.model;
    if (r.building) {
      if (now) this.ctx.tasks.flush('titans.lm');
      return r.model;
    }
    const mat = this.material;
    if (!mat) return null;
    r.building = true;
    this.building = r;
    const job = this.buildJob(r, mat);
    const step = (): boolean => {
      if (this.recs.get(r.site.key) !== r) {
        job.return(undefined);
        r.building = false;
        if (this.building === r) this.building = null;
        return true;
      }
      const t0 = performance.now();
      for (;;) {
        let done = false;
        try {
          done = !!job.next().done;
        } catch (err) {
          console.error('[titans] landmark build failed', r.site.key, err);
          done = true;
        }
        if (done) {
          r.building = false;
          if (this.building === r) this.building = null;
          return true;
        }
        if (!now && performance.now() - t0 > 1.5) return false;
      }
    };
    if (now) step();
    else this.ctx.tasks.enqueue('titans.lm', step, 1);
    return r.model;
  }

  private *buildJob(r: LmRec, mat: THREE.Material): Generator<void, void, void> {
    const L = r.site;
    const specs: PartSpec[] = L.kind === KIND_BRIDGE ? yield* buildBridge(L) : L.kind === KIND_STUMP ? yield* buildStump(L) : yield* buildRootGate(L);
    yield;
    const o = this.ctx.origin.offset;
    const m = new LandmarkModel(this.ctx, mat, _o.set(L.ax - o.x, L.y0, L.az - o.z), specs, L.key);
    let ok = false;
    try {
      yield;
      // colliders a few parts per step (a stump has ~30 wall hulls)
      for (let k = 0; k < m.parts.length; k++) {
        m.addColliders(m.parts[k]);
        if (k % 6 === 5) yield;
      }
      r.model = m;
      ok = true;
    } finally {
      if (!ok) m.dispose();
    }
  }

  /** Make sure a landmark's model exists now (teleports, commands). */
  prepare(L: TitanLandmarkSite, pin = 30): LandmarkModel | null {
    let r = this.recs.get(L.key);
    if (!r || r.site !== L) {
      r?.model?.dispose();
      const f = this.focusAbs();
      r = { site: L, d: Math.hypot(L.ax - f.x, L.az - f.z), model: null, building: false, pin: 0, seen: -1 };
      this.recs.set(L.key, r);
    }
    r.pin = Math.max(r.pin, pin);
    return this.build(r, true);
  }

  // ─────────────────────────────── queries ───────────────────────────────
  /** Known landmarks, nearest first (kind -1 = any). */
  list(kind: LandmarkKind | -1 = -1, n = 12): LmRec[] {
    const f = this.focusAbs();
    const out: LmRec[] = [];
    for (const r of this.recs.values()) {
      if (kind >= 0 && r.site.kind !== kind) continue;
      r.d = Math.hypot(r.site.ax - f.x, r.site.az - f.z);
      out.push(r);
    }
    out.sort((a, b) => a.d - b.d);
    if (out.length > n) out.length = n;
    return out;
  }

  /**
   * The nearest landmark of a kind to an ABSOLUTE point: scanned records first, else a ring search of the titan lattice
   * around it (commands only: may test a few dozen cells).
   */
  nearest(kind: LandmarkKind | -1, x: number, z: number, maxKm = 40): TitanLandmarkSite | null {
    let best: TitanLandmarkSite | null = null;
    let bd = Infinity;
    for (const r of this.recs.values()) {
      if (kind >= 0 && r.site.kind !== kind) continue;
      const d = Math.hypot(r.site.ax - x, r.site.az - z);
      if (d < bd) {
        bd = d;
        best = r.site;
      }
    }
    if (best && bd < 12000) return best;
    const C = TITAN.cell;
    const seed = CONFIG.game.seed;
    const R = Math.ceil((maxKm * 1000) / C);
    const ci = Math.floor(x / C), cj = Math.floor(z / C);
    for (let ring = 0; ring <= R; ring++) {
      for (let i = ci - ring; i <= ci + ring; i++)
        for (let j = cj - ring; j <= cj + ring; j++) {
          if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== ring) continue;
          const L = titanLandmarkCell(i, j, seed);
          if (!L || (kind >= 0 && L.kind !== kind)) continue;
          const d = Math.hypot(L.ax - x, L.az - z);
          if (d < bd) {
            bd = d;
            best = L;
          }
        }
      if (best && bd < (ring - 1) * C) break;
    }
    return best;
  }

  /**
   * Where a car arrives at a landmark (ABSOLUTE x/z, height y, heading deg 0 = north): bridge = on the deck at the
   * base-side end facing across; stump = on the entrance road facing in; gate = on the road 120 m before the arch.
   */
  carPose(L: TitanLandmarkSite, inside = false): { x: number; y: number; z: number; heading: number } {
    const hd = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) + 360) % 360;
    if (L.kind === KIND_BRIDGE) {
      const s = -(L.sD - 20);
      return { x: L.ax + L.fx * s, y: bridgeCrest(L, s) + BRIDGE_DECK.lift + 0.7, z: L.az + L.fz * s, heading: hd(L.fx, L.fz) };
    }
    if (L.kind === KIND_STUMP) {
      if (inside) {
        // on the floor by the bowl, facing round it (counter-clockwise): the wall ride
        const th = Math.PI * 0.75, R = STUMP.ri - STUMP.bowl - 18;
        const dx = L.fx * Math.cos(th) + L.rx * Math.sin(th), dz = L.fz * Math.cos(th) + L.rz * Math.sin(th);
        const tx = L.fx * -Math.sin(th) + L.rx * Math.cos(th), tz = L.fz * -Math.sin(th) + L.rz * Math.cos(th);
        return { x: L.ax + dx * R, y: L.y0 + 0.8, z: L.az + dz * R, heading: hd(tx, tz) };
      }
      const s = L.ro + STUMP.keyhole - 60;
      return { x: L.ax + L.fx * s, y: roadY(L) + 0.7, z: L.az + L.fz * s, heading: hd(-L.fx, -L.fz) };
    }
    const s = -(ROOTGATE.road - 20);
    return { x: L.ax + L.fx * s, y: roadY(L) + 0.7, z: L.az + L.fz * s, heading: hd(L.fx, L.fz) };
  }

  /** A viewpoint in the air facing the landmark (ABSOLUTE x/z, AGL, heading). */
  airPose(L: TitanLandmarkSite): { x: number; z: number; agl: number; heading: number } {
    const hd = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) + 360) % 360;
    // from the side (across r) for the bridge and the gate, from the entrance side for the stump
    const back = L.kind === KIND_STUMP ? 1500 : 1300;
    const ux = L.kind === KIND_STUMP ? L.fx : L.rx, uz = L.kind === KIND_STUMP ? L.fz : L.rz;
    const x = L.ax + ux * back, z = L.az + uz * back;
    const agl = L.kind === KIND_BRIDGE ? 140 : L.kind === KIND_STUMP ? 260 : 220;
    return { x, z, agl, heading: hd(L.ax - x, L.az - z) };
  }

  /** Aim point (ABSOLUTE x/z + height): the span's middle, the arena's centre over its walls, the arch's crown. */
  aim(L: TitanLandmarkSite): { x: number; y: number; z: number } {
    if (L.kind === KIND_BRIDGE) return { x: L.ax, y: L.y0 - L.R0 * 0.4, z: L.az };
    if (L.kind === KIND_STUMP) return { x: L.ax + L.fx * STUMP.ri, y: L.y0 + L.hw * 0.5, z: L.az + L.fz * STUMP.ri };
    return { x: L.ax, y: L.y0 + L.apex * 0.85, z: L.az };
  }

  describe(L: TitanLandmarkSite): string {
    if (L.kind === KIND_BRIDGE) return `a ${Math.round(L.R0 * 0.9)} m-thick fallen trunk spanning a ${Math.round(L.wg * 2)} m gorge ${Math.round(L.dg)} m deep, a road on its spine`;
    if (L.kind === KIND_STUMP) return `a hollow stump ${Math.round(STUMP.ri * 2)} m across inside, walls ${Math.round(L.hw)} m, a wall-ride bowl`;
    return `a ${ROOTGATE.span} m root arch ${Math.round(L.apex)} m high over a forest road`;
  }

  get counts(): Record<string, number> {
    const c: Record<string, number> = { bridge: 0, stump: 0, gate: 0, built: 0 };
    for (const r of this.recs.values()) {
      c[LANDMARK_KINDS[r.site.kind]]++;
      if (r.model) c.built++;
    }
    return c;
  }

  dispose(): void {
    this.clear();
  }
}

