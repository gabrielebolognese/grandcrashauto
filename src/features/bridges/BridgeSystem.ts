import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { LiveMarks } from '../../world/liveMarks';
import { BRIDGE_HOOK, type BridgeChunk, type BridgeHooks } from '../../highway/bridgeHook';
import { CABLE_TAG, PIER_TAG, SUP_PIER, type BridgePlan, type BridgeRun } from '../../highway/net/bridgePlan';
import { halfPavedAt, isSuspension, pylonHeightOf, type EdgeRoute } from '../../highway/net/route';
import { CONFIG } from '../../config';
import { isMinor } from '../../highway/net/lattice';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import type { DamageHit, DamageMaterial, DestructibleHandle } from '../damage/types';
import { chainHeightAt, roadStyle } from '../../highway/style/styles';
import { crackRoads } from '../../highway/style/neonMaterial';
import type { ShipInfo } from '../ships/types';
import { BRIDGES } from './config';
import { StandIns } from './StandIns';
import { ROPE_N, Ropes } from './Ropes';
import { len2 } from '../../core/math';
import { addUpdateRange } from '../../core/nogc';
import { earthHidden } from '../../world/flat';
import { leakWatch } from '../../core/leakWatch';

/** Segment kinds of a section: a deck piece, a pier (drawn by this chunk), a pier of a neighbour chunk (invisible copy:
 * it breaks when the real one does), a land / pylon support (invisible, never breaks). */
const K_DECK = 0, K_PIER = 1, K_COPY = 2, K_ABUT = 3;

interface Seg {
  kind: number;
  /** geometry / collider tag (bridgePlan: piece k, PIER_TAG + pier), −1 for supports without geometry */
  tag: number;
  /** its vertices are hidden in the chunk meshes */
  hidden: boolean;
  /** stand-in batch ids (−1 = none) */
  geoId: number;
  inst: number;
  /** deck rows [r0, r1) (pier: its row) */
  r0: number;
  r1: number;
  /** water surface under it (NaN = dry) and its last written centre height (splash when it crosses the surface) */
  wl: number;
  lastY: number;
  /** S08-b: a deck piece of a pylon-to-pylon main span: held by its hangers / stays (not by its neighbours) */
  hang: boolean;
  /** deck: index of the support on its left in run.supRow */
  span: number;
}

export interface Section {
  bc: BridgeChunk;
  cu: ChunkUser;
  run: number;
  h: StructureHandle;
  segs: Seg[];
  alive: boolean;
  /** ABSOLUTE centre, length (m), deck height over the ground / water below (m), over water */
  ax: number;
  az: number;
  len: number;
  height: number;
  water: boolean;
  /** pieces down (fallen / falling / broken) */
  down: number;
  name: string;
  /** R02: the road style's debris look / colour; crystal arches shatter into glittering shards */
  look: DamageMaterial;
  col: number;
  crystal: boolean;
  /** R02 chain bridges: the D01 chain targets of this section (span, side ±1) + cut bits per span (1 = +l, 2 = −l) */
  chains: { h: DestructibleHandle; span: number; side: number }[] | null;
  cut: Map<number, number> | null;
}

/** R02: D01 hit points of one chain of a chain-bridge bay (a rocket or a burst of gunfire cuts it). */
const CHAIN_HP = 90;

/** R02: debris look + colour of a bridge in a road style. */
function styleDebris(id: string): { look: DamageMaterial; col: number; crystal: boolean } {
  const st = roadStyle(id);
  switch (st.bridge) {
    case 'crystalArch':
      return { look: 'crystal', col: st.pavement[0], crystal: true };
    case 'boneArch':
      return { look: 'bone', col: st.structure, crystal: false };
    case 'ice':
      return { look: 'ice', col: st.pavement[0], crystal: false };
    case 'chain':
    case 'plank':
      return { look: 'wood', col: 0x8a5e3a, crystal: false };
    default:
      if (st.look === 'neon') return { look: 'neon', col: 0x16122a, crystal: false };
      if (st.look === 'candy') return { look: 'candy', col: st.pavement[0], crystal: false };
      return { look: 'concrete', col: 0xd8d2c6, crystal: false };
  }
}

interface ChunkUser {
  sections: Section[];
  /** tag → per chunk mesh: vertex runs [start, count, start, count, …] */
  runs: Map<number, number[][]>;
  /** tag → original positions per chunk mesh while hidden */
  saved: Map<number, (Float32Array | null)[]>;
  /** S08-b: cable tags hidden in this chunk (a suspension tower went: ropes whip in their place) */
  cables: Set<number>;
}
/** Z08-f: what a dropped Section points at instead of its chunk's state (empty, never written: readers check alive). */
const DEAD_CU: ChunkUser = { sections: [], runs: new Map(), saved: new Map(), cables: new Set() };

/** Pier propagation: every registered segment standing for pier `routeKey|pierId` (one real, copies elsewhere). */
interface PierEntry {
  sec: Section;
  i: number;
  real: boolean;
}

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qy = new THREE.Quaternion();
const _qx = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const RIGHT = new THREE.Vector3(1, 0, 0);
const _seg = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };
const _splashV = new THREE.Vector3(0, -22, 0);
const NEON_DARK = [0.012, 0.012, 0.02];

/**
 * S08 slice A · breakable bridges. Every streamed highway / country chunk that holds breakable bridge pieces
 * (bridgePlan.ts) registers them with D03 (`ctx.collapse.register`) as ONE structure per bridge run in that chunk:
 * deck pieces (≤ 26 m, chained to their neighbours inside a span: lose a support and the whole span goes), its piers
 * (D01 hp `pierHp`) and the supports of its end spans that stand in the neighbour chunks (invisible copies that break
 * when the real pier does, so a span cut by a chunk boundary still swings as one). D03 runs the support solve and the
 * falls; this system hides a piece's vertices in the chunk meshes the moment it goes, draws it as a stand-in (the real
 * geometry, one BatchedMesh) at D03's matrices, marks its rows `down` (road queries, respawns and D03's own ground
 * samples see the valley / sea below), kicks the traffic on it physical, and throws spray when a span hits the water.
 * Restore: D01 restoreAll (`bridges reset`) or the chunk streaming out and back.
 */
export class BridgeSystem implements FeatureSystem, BridgeHooks {
  readonly name = 'bridges';
  readonly sections: Section[] = [];
  readonly stand: StandIns;
  readonly ropes: Ropes;
  private pending = new Set<BridgeChunk>();
  private piers = new Map<string, PierEntry[]>();
  /** pier keys whose real pier just went (their copies break in update: never re-enter D03 from its own write) */
  private propagate: string[] = [];
  private ready = false;
  private marks: LiveMarks;
  private toastT = 0;
  private momentT = 0;
  private clock = 0;
  readonly stats = { sections: 0, pieces: 0, piers: 0, down: 0, falls: 0, splashes: 0, standIns: 0, ropes: 0, snaps: 0, rams: 0 };

  constructor(private ctx: GameContext) {
    this.stand = new StandIns(ctx);
    this.ropes = new Ropes(ctx);
    this.marks = new LiveMarks(ctx, 1, 6);
    // chunks built at warm-up (before init) are queued: the hook must be in place before the first chunk builds
    BRIDGE_HOOK.h = this;
  }

  init(): void {
    this.stand.init();
    this.ropes.init();
    this.ctx.events.on('originShift', (e) => this.ropes.onOriginShift(e.delta.x, e.delta.z));
    this.ctx.events.on('shipImpact', (e) => this.onShipImpact(e.shipId, e.position, e.velocity, e.energy));
    this.ctx.events.on('explosion', (e) => this.crystalBlast(e.position, e.radius)); // R02: crystal bridges crack
    this.ready = true;
    for (const bc of this.pending) this.attach(bc);
    this.pending.clear();
  }

  dispose(): void {
    if (BRIDGE_HOOK.h === this) BRIDGE_HOOK.h = null;
    if (this.slowT > 0) this.ctx.game.holdTimeScale('bridges', null);
    this.slowT = 0;
    for (const s of [...this.sections]) this.dropSection(s);
    this.sections.length = 0;
    this.piers.clear();
    this.marks.clearAll();
    this.stand.dispose();
    this.ropes.dispose();
    this.ready = false;
  }

  // ───────────────────────────── Highways hooks ─────────────────────────────
  built(bc: BridgeChunk): void {
    if (!this.ready) {
      this.pending.add(bc);
      return;
    }
    this.attach(bc);
  }

  body(bc: BridgeChunk): void {
    if (!this.ready) return; // (attach binds when it runs)
    this.bind(bc);
  }

  unload(bc: BridgeChunk): void {
    this.pending.delete(bc);
    const cu = bc.user as ChunkUser | null;
    if (!cu) return;
    for (const s of cu.sections) this.dropSection(s);
    cu.sections.length = 0;
    cu.saved.clear();
    // Z08-f: a dropped Section can stay reachable a while from D01 / D03 scratch arrays (stale query slots → the
    // structure's onFall / onLand closures): let go of the heavy per-chunk data here so it never rides along
    cu.runs.clear();
    cu.cables.clear();
    bc.meshes.length = 0;
    bc.cols = null;
    bc.user = null;
    leakWatch.released(cu);
  }

  // ───────────────────────────── registration ─────────────────────────────
  private attach(bc: BridgeChunk): void {
    const col = this.ctx.collapse;
    if (!col || bc.user) return;
    const cu: ChunkUser = { sections: [], runs: scanRuns(bc), saved: new Map(), cables: new Set() };
    bc.user = leakWatch.track(cu, 'bridges.chunk');
    const plan = bc.plan;
    const list: number[] = [];
    for (let ri = 0; ri < plan.runs.length; ri++) {
      if (!plan.runs[ri].breakable) continue;
      list.length = 0;
      for (let k = 0; k < plan.p0.length; k++) if (plan.pRun[k] === ri && plan.p0[k] >= bc.i0 && plan.p1[k] <= bc.i1) list.push(k);
      if (!list.length) continue;
      try {
        const s = this.makeSection(bc, cu, ri, list);
        if (s) cu.sections.push(s);
      } catch (err) {
        reportError('[bridges] section failed', err);
      }
    }
    if (bc.cols) this.bind(bc);
  }

  /** The chunk's body exists: hand each piece its colliders (D03 turns them off while it falls / is gone). */
  private bind(bc: BridgeChunk): void {
    const cu = bc.user as ChunkUser | null;
    const cols = bc.cols;
    if (!cu || !cols) return;
    for (const s of cu.sections) {
      if (!s.alive) continue;
      for (let i = 0; i < s.segs.length; i++) {
        const g = s.segs[i];
        if (g.kind !== K_DECK && g.kind !== K_PIER) continue;
        const hs = cols.get(g.tag);
        if (hs?.length) s.h.bindColliders?.(i, hs);
      }
    }
  }

  private makeSection(bc: BridgeChunk, cu: ChunkUser, ri: number, pieces: number[]): Section | null {
    const col = this.ctx.collapse;
    if (!col) return null;
    const r = bc.r, plan = bc.plan, run = plan.runs[ri];
    const o = this.ctx.origin.offset;
    const ds = r.ds;
    const segments: SegmentDef[] = [];
    const links: LinkDef[] = [];
    const segs: Seg[] = [];
    const sd = styleDebris(r.style);
    const sec = { bc, cu, run: ri, segs, alive: true, down: 0, look: sd.look, col: sd.col, crystal: sd.crystal, chains: null, cut: null } as unknown as Section;
    const write = (i: number, m: THREE.Matrix4 | null) => this.onWrite(sec, i, m);
    let minY = Infinity, maxH = 0, water = false, len = 0;
    // 1 · deck pieces (box: road surface down to the deck soffit, as wide as the fascias)
    for (const k of pieces) {
      const p0 = plan.p0[k], p1 = plan.p1[k];
      const W = Math.max(halfPavedAt(r, p0 * ds), halfPavedAt(r, p1 * ds)) + 0.65;
      _a.set(r.x[p0] - o.x, r.y[p0] - 1.1, r.z[p0] - o.z);
      _b.set(r.x[p1] - o.x, r.y[p1] - 1.1, r.z[p1] - o.z);
      _d.subVectors(_b, _a);
      const L = Math.max(0.5, _d.length());
      _d.multiplyScalar(1 / L);
      _qy.setFromAxisAngle(UP, Math.atan2(_d.x, _d.z));
      _qx.setFromAxisAngle(RIGHT, -Math.asin(Math.max(-1, Math.min(1, _d.y))));
      segments.push({
        center: new THREE.Vector3().addVectors(_a, _b).multiplyScalar(0.5), half: new THREE.Vector3(W, 1.1, L / 2 + 0.02),
        quat: _qy.clone().multiply(_qx), mass: Math.max(1000, BRIDGES.deckKgM2 * 2 * W * L), hp: BRIDGES.deckHp, material: 'concrete', write,
      });
      const mid = (p0 + p1) >> 1;
      const wl = r.wl ? r.wl[mid] : NaN;
      const sp = plan.pSpan[k];
      segs.push({ kind: K_DECK, tag: k, hidden: false, geoId: -1, inst: -1, r0: p0, r1: p1, wl, lastY: Infinity, hang: mainSpan(plan, run, sp), span: sp });
      len += L;
      for (const i of [p0, mid, p1]) {
        const below = r.wl && r.wl[i] === r.wl[i] ? Math.max(r.g[i], r.wl[i]) : r.g[i];
        maxH = Math.max(maxH, r.y[i] - below);
        if (r.wl && r.wl[i] === r.wl[i]) water = true;
      }
      minY = Math.min(minY, r.y[p0], r.y[p1]);
    }
    // 2 · the supports these pieces' spans rest on
    const need: number[] = [];
    for (const k of pieces) {
      const sp = plan.pSpan[k];
      if (!need.includes(sp)) need.push(sp);
      if (!need.includes(sp + 1)) need.push(sp + 1);
    }
    need.sort((x, y) => x - y);
    const supSeg = new Map<number, number>();
    for (const u of need) {
      const row = run.supRow[u];
      const idx = segments.length;
      if (run.supKind[u] === SUP_PIER) {
        const pj = run.supPier[u];
        const real = row >= bc.i0 && row < bc.i1;
        const pylon = (plan.pierPylon[pj] ?? -1) >= 0;
        const box = pylon ? pylonBox(r, row, o.x, o.z) : pierBox(r, row, o.x, o.z);
        segments.push({
          center: box.center, half: real ? box.half : new THREE.Vector3(0.6, Math.max(0.5, box.half.y), 0.6), quat: box.quat,
          mass: Math.max(1000, BRIDGES.pierKgM3 * 8 * box.half.x * box.half.y * box.half.z * (pylon ? 0.35 : 1)),
          hp: real ? (pylon ? BRIDGES.pylonHp : BRIDGES.pierHp) : Infinity,
          material: 'concrete', write,
        });
        segs.push({ kind: real ? K_PIER : K_COPY, tag: PIER_TAG + pj, hidden: false, geoId: -1, inst: -1, r0: row, r1: row, wl: r.wl ? r.wl[row] : NaN, lastY: Infinity, hang: false, span: -1 });
        const key = r.key + '|' + pj;
        let l = this.piers.get(key);
        if (!l) this.piers.set(key, (l = []));
        l.push({ sec, i: idx, real });
      } else {
        // land abutment / pylon anchor: a small invisible support at the deck soffit (never breaks)
        _qy.setFromAxisAngle(UP, Math.atan2(r.tx[row], r.tz[row]));
        segments.push({
          center: new THREE.Vector3(r.x[row] - o.x, r.y[row] - 2.7, r.z[row] - o.z), half: new THREE.Vector3(0.5, 0.5, 0.5), quat: _qy.clone(),
          mass: 1, hp: Infinity, material: 'concrete', write,
        });
        segs.push({ kind: K_ABUT, tag: -1, hidden: false, geoId: -1, inst: -1, r0: row, r1: row, wl: NaN, lastY: Infinity, hang: false, span: -1 });
      }
      supSeg.set(u, idx);
      links.push({ a: -1, b: idx, strength: 1 });
    }
    // 3 · a span is a chain: each piece rests on its neighbours (the end ones on the span's supports), 0.4 a side,
    //     so a lost pier or a shot-out piece fails the span (a hole in the middle folds it in a V about its piers)
    for (let d = 0; d < pieces.length; d++) {
      const k = pieces[d], sp = plan.pSpan[k];
      if (segs[d].hang) {
        // S08-b: hung from the cables / stays: it only goes when they do (towerDown unzips it) or when it is shot out
        links.push({ a: -1, b: d, strength: 1 });
        continue;
      }
      const prev = d > 0 && plan.pSpan[pieces[d - 1]] === sp && plan.p1[pieces[d - 1]] === plan.p0[k];
      const next = d + 1 < pieces.length && plan.pSpan[pieces[d + 1]] === sp && plan.p0[pieces[d + 1]] === plan.p1[k];
      links.push({ a: prev ? d - 1 : supSeg.get(sp)!, b: d, strength: 0.4 });
      links.push({ a: next ? d + 1 : supSeg.get(sp + 1)!, b: d, strength: 0.4 });
    }
    const name = bridgeName(r, run.a, run.b);
    const h = col.register({
      name, kind: 'bridge', segments, links, mode: 'auto', damageKind: 'structure', debrisLook: sd.look, color: sd.col,
      group: `${r.key}#${ri}`, riders: true,
      onFall: (s) => this.onFall(sec, s),
      onLand: (p, e) => this.onLand(sec, p, e),
    });
    const mi = (run.a + run.b) >> 1;
    Object.assign(sec, {
      h, name, ax: r.x[mi], az: r.z[mi], len: (run.b - run.a) * ds, height: Math.max(0, maxH), water,
    });
    void len;
    void minY;
    this.sections.push(sec);
    if (roadStyle(r.style).bridge === 'chain') {
      try {
        this.addChains(sec, pieces);
      } catch (err) {
        reportError('[bridges] chain targets failed', err);
      }
    }
    this.stats.sections = this.sections.length;
    for (const g of segs) {
      if (g.kind === K_DECK) this.stats.pieces++;
      else if (g.kind === K_PIER) this.stats.piers++;
    }
    // copies of piers that are already down elsewhere go now
    for (let i = 0; i < segs.length; i++) {
      if (segs[i].kind !== K_COPY) continue;
      const l = this.piers.get(r.key + '|' + (segs[i].tag - PIER_TAG));
      const realE = l?.find((e) => e.real && e.sec.alive);
      if (realE && !realE.sec.h.alive(realE.i)) this.propagate.push(r.key + '|' + (segs[i].tag - PIER_TAG));
    }
    return sec;
  }

  private dropSection(s: Section): void {
    if (!s.alive) return;
    s.alive = false;
    if (s.chains) for (const c of s.chains) c.h.unregister(); // R02
    s.chains = null;
    for (let k = this.zip.length - 1; k >= 0; k--) if (this.zip[k].sec === s) this.zip.splice(k, 1);
    for (const g of s.segs) {
      if (g.inst >= 0 || g.geoId >= 0) this.stand.remove(g.geoId, g.inst);
      g.inst = g.geoId = -1;
      if (g.kind === K_DECK && g.hidden) this.markRows(s.bc.r, g, 0);
      if (g.kind === K_PIER || g.kind === K_COPY) {
        const key = s.bc.r.key + '|' + (g.tag - PIER_TAG);
        const l = this.piers.get(key);
        if (l) {
          for (let j = l.length - 1; j >= 0; j--) if (l[j].sec === s) l.splice(j, 1);
          if (!l.length) this.piers.delete(key);
        }
      }
    }
    try {
      s.h.unregister();
    } catch {
      /* D03 gone */
    }
    const k = this.sections.indexOf(s);
    if (k >= 0) this.sections.splice(k, 1);
    this.stats.sections = this.sections.length;
    for (const g of s.segs) {
      if (g.kind === K_DECK) this.stats.pieces--;
      else if (g.kind === K_PIER) this.stats.piers--;
      if (g.hidden) this.stats.down = Math.max(0, this.stats.down - 1);
    }
    // Z08-f: dead sections may still be reachable from stale D01 / D03 scratch slots: not their chunk state
    // (every reader of sec.cu is behind sec.alive)
    s.cu = DEAD_CU;
    s.cut = null;
  }

  // ───────────────────────────── D03 → visuals ─────────────────────────────
  /** D03 hands segment i's frame (LOCAL, no scale) or null (gone). Intact again = restored. */
  private onWrite(sec: Section, i: number, m: THREE.Matrix4 | null): void {
    if (!sec.alive) return;
    const g = sec.segs[i];
    if (!g || g.kind === K_ABUT || g.kind === K_COPY) return; // invisible supports
    if (sec.h.alive(i)) {
      // back at rest (restore)
      if (g.hidden) this.unhide(sec, g);
      if (g.inst >= 0 || g.geoId >= 0) this.stand.remove(g.geoId, g.inst);
      g.inst = g.geoId = -1;
      g.lastY = Infinity;
      return;
    }
    if (!g.hidden) {
      this.hide(sec, g);
      if (g.kind === K_PIER) this.propagate.push(sec.bc.r.key + '|' + (g.tag - PIER_TAG));
    }
    if (!m) {
      if (g.inst >= 0 || g.geoId >= 0) this.stand.remove(g.geoId, g.inst);
      g.inst = g.geoId = -1;
      return;
    }
    if (g.inst < 0) this.makeStandIn(sec, g, i);
    if (g.inst >= 0) this.stand.setMatrix(g.inst, m);
    // spray where a falling piece goes through the water surface
    const y = m.elements[13];
    if (g.wl === g.wl && g.lastY > g.wl && y <= g.wl && g.lastY !== Infinity) this.splash(m.elements[12], g.wl, m.elements[14], g.kind === K_DECK ? 1 : 0.6);
    g.lastY = y;
  }

  /** Degenerate the piece's vertices in the chunk meshes (originals kept for the restore) + its road rows go down. */
  private hide(sec: Section, g: Seg): void {
    g.hidden = true;
    sec.down++;
    this.stats.down++;
    this.hideTag(sec.cu, sec.bc, g.tag);
    if (g.kind === K_DECK) this.markRows(sec.bc.r, g, 1);
  }

  /** Degenerate every vertex of `tag` in the chunk meshes (originals kept in cu.saved). */
  private hideTag(cu: ChunkUser, bc: BridgeChunk, tag: number): void {
    const runs = cu.runs.get(tag);
    if (runs && !cu.saved.has(tag)) {
      const saved: (Float32Array | null)[] = [];
      for (let mi = 0; mi < bc.meshes.length; mi++) {
        const rr = runs[mi];
        if (!rr || !rr.length) {
          saved.push(null);
          continue;
        }
        const attr = bc.meshes[mi].mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
        const arr = attr.array as Float32Array;
        let total = 0;
        for (let q = 1; q < rr.length; q += 2) total += rr[q];
        const buf = new Float32Array(total * 3);
        let w = 0;
        for (let q = 0; q < rr.length; q += 2) {
          const s0 = rr[q] * 3, n = rr[q + 1] * 3;
          buf.set(arr.subarray(s0, s0 + n), w);
          w += n;
          // every vertex onto the run's first one: zero-area triangles draw nothing (no shadow either)
          const x = arr[s0], y = arr[s0 + 1], z = arr[s0 + 2];
          for (let v = s0 + 3; v < s0 + n; v += 3) {
            arr[v] = x;
            arr[v + 1] = y;
            arr[v + 2] = z;
          }
          addUpdateRange(attr, s0, n);
        }
        attr.needsUpdate = true;
        saved.push(buf);
      }
      cu.saved.set(tag, saved);
    }
  }

  private unhide(sec: Section, g: Seg): void {
    g.hidden = false;
    sec.down = Math.max(0, sec.down - 1);
    this.stats.down = Math.max(0, this.stats.down - 1);
    this.unhideTag(sec.cu, sec.bc, g.tag);
    if (g.kind === K_DECK) this.markRows(sec.bc.r, g, 0);
    // a suspension tower stands again: its cables are back too (and the unzip of its span stops)
    else if (g.kind === K_PIER && this.isPylonSeg(sec, g)) this.restoreCables(sec.bc.r);
  }

  private unhideTag(cu: ChunkUser, bc: BridgeChunk, tag: number): void {
    const runs = cu.runs.get(tag), saved = cu.saved.get(tag);
    if (runs && saved) {
      for (let mi = 0; mi < bc.meshes.length; mi++) {
        const rr = runs[mi], buf = saved[mi];
        if (!rr || !buf) continue;
        const attr = bc.meshes[mi].mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
        const arr = attr.array as Float32Array;
        let w = 0;
        for (let q = 0; q < rr.length; q += 2) {
          const s0 = rr[q] * 3, n = rr[q + 1] * 3;
          arr.set(buf.subarray(w, w + n), s0);
          w += n;
          addUpdateRange(attr, s0, n);
        }
        attr.needsUpdate = true;
      }
    }
    cu.saved.delete(tag);
  }

  private markRows(r: EdgeRoute, g: Seg, v: number): void {
    if (!r.down) {
      if (!v) return;
      r.down = new Uint8Array(Math.max(1, r.n));
    }
    for (let i = g.r0; i < g.r1 && i < r.down.length; i++) r.down[i] = v;
    this.dirtyRoutes.add(r);
  }

  /** Routes whose `down` rows changed this frame (traffic re-closes its lanes once per frame). */
  private dirtyRoutes = new Set<EdgeRoute>();

  /** The piece's real geometry out of the chunk meshes (saved originals), in its D03 rest frame → a batch instance. */
  private makeStandIn(sec: Section, g: Seg, i: number): void {
    const cu = sec.cu, bc = sec.bc;
    const runs = cu.runs.get(g.tag), saved = cu.saved.get(g.tag);
    if (!runs || !saved || !sec.h.segment?.(i, _seg)) return;
    _qi.copy(_seg.quat).invert();
    let nv = 0;
    for (let mi = 0; mi < bc.meshes.length; mi++) {
      if (bc.meshes[mi].kind === 'lamp' || !saved[mi]) continue;
      nv += saved[mi]!.length / 3;
    }
    if (nv < 3) return;
    const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), colr = new Float32Array(nv * 3);
    let w = 0;
    for (let mi = 0; mi < bc.meshes.length; mi++) {
      const cm = bc.meshes[mi], buf = saved[mi], rr = runs[mi];
      if (cm.kind === 'lamp' || !buf || !rr) continue;
      const geo = cm.mesh.geometry;
      const nA = geo.getAttribute('normal') as THREE.BufferAttribute;
      const cA = geo.getAttribute('color') as THREE.BufferAttribute | undefined;
      const eA = cm.kind === 'neon' ? (geo.getAttribute('aNeon') as THREE.BufferAttribute | undefined) : undefined;
      const mp = cm.mesh.position;
      let b = 0;
      for (let q = 0; q < rr.length; q += 2) {
        const s0 = rr[q], n = rr[q + 1];
        for (let v = 0; v < n; v++, b++, w++) {
          // R02 shatter road: crystal arch blocks burst (shards) instead of riding the deck down: collapsed triangles
          if (eA && (Math.round(eA.getW(s0 + v)) | 4) === 55) {
            pos[w * 3] = pos[w * 3 + 1] = pos[w * 3 + 2] = 0;
            nor[w * 3 + 1] = 1;
            continue;
          }
          // chunk-relative → LOCAL → the segment's rest frame
          _c.set(buf[b * 3] + mp.x, buf[b * 3 + 1] + mp.y, buf[b * 3 + 2] + mp.z).sub(_seg.center).applyQuaternion(_qi);
          pos[w * 3] = _c.x;
          pos[w * 3 + 1] = _c.y;
          pos[w * 3 + 2] = _c.z;
          _c.set(nA.getX(s0 + v), nA.getY(s0 + v), nA.getZ(s0 + v)).applyQuaternion(_qi);
          nor[w * 3] = _c.x;
          nor[w * 3 + 1] = _c.y;
          nor[w * 3 + 2] = _c.z;
          if (eA && Math.round(eA.getW(s0 + v)) < 16 && (Math.round(eA.getW(s0 + v)) & 3) === 0) {
            // neon glass pavement (the shader's lines don't come along): dark glass (R02 pattern looks keep their colour)
            colr[w * 3] = NEON_DARK[0];
            colr[w * 3 + 1] = NEON_DARK[1];
            colr[w * 3 + 2] = NEON_DARK[2];
          } else if (cA) {
            colr[w * 3] = cA.getX(s0 + v);
            colr[w * 3 + 1] = cA.getY(s0 + v);
            colr[w * 3 + 2] = cA.getZ(s0 + v);
          } else colr[w * 3] = colr[w * 3 + 1] = colr[w * 3 + 2] = 0.8;
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colr, 3));
    const ids = this.stand.add(geo);
    geo.dispose();
    if (!ids) return;
    g.geoId = ids.geoId;
    g.inst = ids.inst;
    this.stats.standIns = this.stand.count;
  }

  // ───────────────────────────── falls ─────────────────────────────
  private onFall(sec: Section, segIdx: number[]): void {
    if (!sec.alive) return;
    // S08-b: a cable-stayed / suspension tower went: its span unzips outward, cut cables whip
    for (const i of segIdx) {
      if (!this.isPylon(sec, i)) continue;
      try {
        this.towerDown(sec, i);
      } catch (err) {
        reportError('[bridges] tower fall failed', err);
      }
    }
    // the falling pieces leave the road NOW: D03 samples the ground under them on its very next step, and the ground
    // there must be the valley / sea floor, not their own deck (World.groundHeightAt asks Highways.roadHeightAt)
    for (const i of segIdx) {
      const g = sec.segs[i];
      if (g && g.kind === K_DECK && !g.hidden) this.hide(sec, g);
    }
    let nDeck = 0;
    let cx = 0, cy = 0, cz = 0, n = 0;
    let first = -1, last = -1;
    for (const i of segIdx) {
      const g = sec.segs[i];
      if (!g || g.kind !== K_DECK) continue;
      nDeck++;
      if (first < 0 || g.r0 < sec.segs[first].r0) first = i;
      if (last < 0 || g.r0 > sec.segs[last].r0) last = i;
      if (sec.h.segment?.(i, _seg)) {
        cx += _seg.center.x;
        cy += _seg.center.y;
        cz += _seg.center.z;
        n++;
      }
    }
    if (!nDeck || !n) return;
    this.stats.falls++;
    _c.set(cx / n, cy / n, cz / n);
    const reach = Math.max(16, nDeck * 14);
    // traffic on the span: physical, so it rides the span down / drops (out of physics range: gone)
    const traffic = this.ctx.features.traffic;
    try {
      if (traffic?.dropCars) traffic.dropCars(_c, reach, BRIDGES.trafficKick);
      else traffic?.blast(_c, reach, BRIDGES.trafficKick);
    } catch (err) {
      reportError('[bridges] traffic kick failed', err);
    }
    // concrete chunks and dust off both fracture lines
    const dmg = this.ctx.damage;
    for (const [i, sgn] of [[first, -1], [last, 1]] as const) {
      if (i < 0 || !sec.h.segment?.(i, _seg)) continue;
      _b.set(0, 0, sgn * _seg.half.z).applyQuaternion(_seg.quat).add(_seg.center);
      try {
        dmg?.debris.burst(_b, { count: 7, size: 1.1, look: sec.look, color: sec.col, speed: 5 });
        this.ctx.fx.dust(_b, 1.6);
      } catch {
        /* pools */
      }
    }
    // R02 · shatter road: a crystal-arch span bursts into a cloud of glittering shards that rain into the gorge
    if (sec.crystal) this.shatter(sec, segIdx, reach);
    // the deck under YOU goes: a breath of slow motion
    const f = this.ctx.control?.active?.focus;
    if (f && len2(f.x - _c.x, f.z - _c.z) < reach + 10 && Math.abs(f.y - _c.y) < 8 && this.slowT <= 0) {
      this.slowT = BRIDGES.slowmoS;
      this.ctx.game.holdTimeScale('bridges', Math.max(0.05, BRIDGES.slowmo));
      this.ctx.events.emit('toast', { text: '⚠️ THE DECK IS GOING', ms: 1800 });
      this.ctx.events.emit('vibrate', { pattern: [60, 40, 160] });
    }
    this.ctx.events.emit('bridges.fall', { position: _c, pieces: nDeck, height: sec.height, water: sec.water });
    const o = this.ctx.origin.offset;
    this.marks.ring('collapse', _c.x + o.x, _c.z + o.z, Math.max(40, nDeck * 16), '🌉 Bridge down');
    const cam = this.ctx.engine.camera.position;
    const d = len2(cam.x - _c.x, cam.z - _c.z);
    if (this.clock - this.toastT > BRIDGES.toastS && d < 2500) {
      this.toastT = this.clock;
      const what = sec.water ? 'into the water' : sec.height > 40 ? `${Math.round(sec.height)} m down` : 'down';
      this.ctx.events.emit('toast', { text: `🌉 BRIDGE DOWN · ${nDeck > 1 ? `${nDeck} pieces` : 'a span'} ${what}`, ms: 2600 });
    }
    // a big fall near you: the director's side shot (spans are flat: D03 only frames tall falls itself)
    if (this.clock - this.momentT > 3 && d < 900) {
      this.momentT = this.clock;
      const eta = Math.sqrt((2 * Math.max(4, sec.height)) / 9.81);
      this.ctx.events.emit('bigMoment', { position: _c.clone(), score: Math.min(2.4, 1.1 + sec.height / 60 + nDeck * 0.05), kind: 'collapse', radius: Math.max(30, nDeck * 12), predictedAt: eta });
    }
  }

  /** R02: the crystal arch under the falling pieces bursts: glass shards along every piece, a flare of the fracture
   * net over the rest of the bridge, pink / cyan crystal debris, a ringing crash. */
  private shatter(sec: Section, segIdx: number[], reach: number): void {
    const o = this.ctx.origin.offset;
    const dmg = this.ctx.damage;
    let n = 0;
    for (const i of segIdx) {
      const g = sec.segs[i];
      if (!g || g.kind !== K_DECK || !sec.h.segment?.(i, _seg)) continue;
      for (const u of [-0.35, 0.35]) {
        if (n >= 8) break;
        _b.set(0, -3.5, u * 2 * _seg.half.z).applyQuaternion(_seg.quat).add(_seg.center);
        this.ctx.events.emit('glassBreak', { position: _b.clone(), shattered: true });
        try {
          dmg?.debris.burst(_b, { count: 12, size: 0.9, look: 'crystal', color: n % 2 ? 0x6fe2f5 : 0xf59fd4, speed: 9 });
        } catch {
          /* pools */
        }
        n++;
      }
    }
    crackRoads(_c.x + o.x, _c.z + o.z, Math.max(40, reach * 1.6), 1.6);
    const cam = this.ctx.engine.camera.position;
    if (len2(cam.x - _c.x, cam.z - _c.z) < 1500 && this.clock - this.toastT > 2) {
      this.toastT = this.clock;
      this.ctx.events.emit('toast', { text: '💎 THE CRYSTAL ARCH SHATTERS', ms: 2400 });
    }
  }

  /**
   * R02 · chain bridges: each bay's two main chains (over this section's pieces) are D01 targets. Cut one: sparks, a
   * clank, a warning; cut both: every deck piece of that bay lets go (D03 breakSegment) and the span drops.
   */
  private addChains(sec: Section, pieces: number[]): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const r = sec.bc.r, plan = sec.bc.plan, run = plan.runs[sec.run];
    const o = this.ctx.origin.offset;
    const spans = new Map<number, [number, number]>();
    for (const k of pieces) {
      const sp = plan.pSpan[k];
      const cur = spans.get(sp);
      if (!cur) spans.set(sp, [plan.p0[k], plan.p1[k]]);
      else {
        cur[0] = Math.min(cur[0], plan.p0[k]);
        cur[1] = Math.max(cur[1], plan.p1[k]);
      }
    }
    sec.chains = [];
    sec.cut = new Map();
    for (const [sp, [r0, r1]] of spans) {
      const a = run.supRow[sp], b = run.supRow[sp + 1];
      if (a === undefined || b === undefined || b <= a) continue;
      const m = (r0 + r1) >> 1;
      // chain heights over r0 … r1 (lowest mid-bay)
      let yLo = Infinity, yHi = -Infinity;
      for (const k of [r0, m, r1, (a + b) >> 1]) {
        if (k < r0 || k > r1) continue;
        const y = chainHeightAt((k - a) / (b - a));
        yLo = Math.min(yLo, y);
        yHi = Math.max(yHi, y);
      }
      const len = (r1 - r0) * r.ds;
      const e = halfPavedAt(r, m * r.ds) + 0.6;
      const yaw = Math.atan2(r.tx[m], r.tz[m]);
      for (const side of [1, -1]) {
        const lx = r.x[m] - r.tz[m] * side * e, lz = r.z[m] + r.tx[m] * side * e;
        const h = dmg.register({
          kind: 'structure', material: 'metal', hp: CHAIN_HP,
          center: new THREE.Vector3(lx - o.x, r.y[m] + (yLo + yHi) / 2, lz - o.z),
          half: new THREE.Vector3(0.45, (yHi - yLo) / 2 + 0.5, len / 2 + 0.5), yaw,
          resist: { fire: 0.1 },
          onHit: () => {},
          onDestroyed: (_h, hit) => this.chainCut(sec, sp, side, hit),
          onRestore: () => {
            const c = sec.cut?.get(sp) ?? 0;
            sec.cut?.set(sp, c & ~(side > 0 ? 1 : 2));
          },
        });
        sec.chains.push({ h, span: sp, side });
      }
    }
  }

  private chainCut(sec: Section, span: number, side: number, hit: DamageHit | null): void {
    if (!sec.alive || !sec.cut) return;
    const bits = (sec.cut.get(span) ?? 0) | (side > 0 ? 1 : 2);
    sec.cut.set(span, bits);
    const c = sec.chains?.find((x) => x.span === span && x.side === side);
    const at = hit?.point ?? c?.h.spec.center;
    if (at) {
      try {
        this.ctx.damage?.debris.burst(at, { count: 8, size: 0.35, look: 'metal', color: 0x3d424a, speed: 7 });
        this.ctx.fx.dust(at, 0.6);
      } catch {
        /* pools */
      }
    }
    const cam = this.ctx.engine.camera.position;
    const near = at ? len2(cam.x - at.x, cam.z - at.z) < 1500 : false;
    if (bits !== 3) {
      if (near) this.ctx.events.emit('toast', { text: '⛓️ CHAIN CUT · cut the other one to drop the span', ms: 2200 });
      return;
    }
    // both chains gone: the bay's deck lets go
    for (let i = 0; i < sec.segs.length; i++) {
      const g = sec.segs[i];
      if (g.kind !== K_DECK || g.span !== span || !sec.h.alive(i)) continue;
      try {
        sec.h.breakSegment(i, hit ?? undefined);
      } catch (err) {
        reportError('[bridges] chain drop failed', err);
      }
    }
    if (near) this.ctx.events.emit('toast', { text: '⛓️ BOTH CHAINS CUT · THE SPAN DROPS', ms: 2400 });
  }

  /** R02: a blast near a crystal bridge cracks it: a glowing fracture net spreads through its blocks (they burst when
   * the span goes). */
  private crystalBlast(pos: THREE.Vector3, radius: number): void {
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x, az = pos.z + o.z;
    for (const s of this.sections) {
      if (!s.alive || !s.crystal) continue;
      if (len2(s.ax - ax, s.az - az) > radius + s.len / 2 + 40) continue;
      crackRoads(ax, az, Math.max(30, radius * 2.2), 1.5);
      return;
    }
  }

  private onLand(sec: Section, p: THREE.Vector3, energy: number): void {
    if (!sec.alive) return;
    void energy;
    // the far end of a span hit the water: a wall of spray (the pieces sink to the bottom)
    const t = this.ctx.terrain;
    if (!t) return;
    try {
      const w = t.waterAt(p.x, p.z);
      if (w !== null && w - t.heightAt(p.x, p.z) > BRIDGES.splashDepth) this.splash(p.x, w, p.z, 1.6);
    } catch {
      /* terrain */
    }
    void sec;
  }

  private splash(x: number, y: number, z: number, k: number): void {
    const fx = this.ctx.fx;
    if (!fx.splash) return;
    try {
      fx.splash({ position: _d.set(x, y, z), velocity: _splashV, size: 6 * k });
      this.stats.splashes++;
    } catch {
      /* fx */
    }
  }

  // ───────────────────────────── loop ─────────────────────────────
  private slowT = 0;

  /** Real time (every state): the slow-motion breath ends. */
  ui(realDt: number): void {
    if (this.slowT <= 0) return;
    this.slowT -= Math.min(0.1, Math.max(0, realDt));
    if (this.slowT <= 0) {
      this.slowT = 0;
      this.ctx.game.holdTimeScale('bridges', null);
    }
  }

  update(dt: number): void {
    this.clock += dt;
    // G07 flat worlds: fallen spans stay with the hidden Earth (Highways hides the decks themselves, T2 hook)
    const flat = earthHidden(this.ctx);
    if (this.stand.root.visible === flat) this.stand.root.visible = !flat;
    this.stand.update();
    this.ropes.update(dt);
    this.stats.ropes = this.ropes.count;
    this.pollShips(dt);
    if (this.rams.length) {
      const list = this.rams.splice(0, this.rams.length);
      for (const r of list) this.ram(r);
    }
    this.marks.update();
    // `bridge unzip`: the queued piers go one by one
    for (let k = this.zip.length - 1; k >= 0; k--) {
      const z = this.zip[k];
      if (z.at > this.clock) continue;
      this.zip.splice(k, 1);
      if (z.snap) this.snap(z.sec, z.i);
      else this.blow(z.sec, z.i);
    }
    if (this.propagate.length) {
      const keys = this.propagate.splice(0, this.propagate.length);
      for (const key of keys) {
        const l = this.piers.get(key);
        if (!l) continue;
        for (const e of l) if (!e.real && e.sec.alive && e.sec.h.alive(e.i)) e.sec.h.breakSegment(e.i);
      }
    }
    if (this.dirtyRoutes.size) {
      const tr = this.ctx.features.traffic;
      const hw = this.ctx.highways as unknown as { setRouteClosed?: (key: string, closed: boolean) => void } | undefined;
      for (const r of this.dirtyRoutes) {
        try {
          // traffic queues at the gap; nav goes round (the whole edge: A* has no idea of half a road)
          tr?.bridgeChanged?.(r);
          let any = false;
          const dn = r.down;
          if (dn) for (let i = 0; i < dn.length && !any; i++) any = dn[i] === 1;
          hw?.setRouteClosed?.(r.key, any);
        } catch (err) {
          reportError('[bridges] road closure failed', err);
        }
      }
      this.dirtyRoutes.clear();
    }
    this.stats.standIns = this.stand.count;
  }

  // ───────────────────────────── API (commands) ─────────────────────────────
  /** Sections sorted by distance (LOCAL point). */
  nearest(p: THREE.Vector3, max = 1e9): Section | null {
    const o = this.ctx.origin.offset;
    let best: Section | null = null, bd = max;
    for (const s of this.sections) {
      if (!s.alive) continue;
      const d = len2(s.ax - o.x - p.x, s.az - o.z - p.z);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    return best;
  }

  /** A real blast at segment i of s (D01: debris, sound, the director) and the segment goes. */
  blow(s: Section, i: number): void {
    if (!s.alive || !s.h.alive(i)) return;
    if (s.h.segment?.(i, _seg)) {
      try {
        this.ctx.damage?.apply({ position: _seg.center.clone(), radius: 9, impulse: 60, kind: 'explosion', source: 'bridges.break', damage: 1, legacyEvent: true });
      } catch {
        /* D01 */
      }
    }
    s.h.breakSegment(i);
  }

  /** The pier ahead of LOCAL point p along the horizontal direction f (within 30 … maxD m, ≤ 40 m off the line). */
  pierAhead(p: THREE.Vector3, fx: number, fz: number, maxD = 420): { sec: Section; i: number; d: number } | null {
    let best: { sec: Section; i: number; d: number } | null = null;
    for (const s of this.sections) {
      if (!s.alive) continue;
      for (let i = 0; i < s.segs.length; i++) {
        if (s.segs[i].kind !== K_PIER || !s.h.alive(i) || !s.h.segment?.(i, _seg)) continue;
        const dx = _seg.center.x - p.x, dz = _seg.center.z - p.z;
        const along = dx * fx + dz * fz, side = Math.abs(dx * fz - dz * fx);
        if (along < 30 || along > maxD || side > 40) continue;
        if (!best || along < best.d) best = { sec: s, i, d: along };
      }
    }
    return best;
  }

  // ───────────────────────────── S08-b: towers, hangers, cables ─────────────────────────────
  private isPylonSeg(s: Section, g: Seg): boolean {
    return g.kind === K_PIER && (s.bc.plan.pierPylon[g.tag - PIER_TAG] ?? -1) >= 0;
  }

  /**
   * Tower i of s fell: the main-span pieces it carried go one by one from the tower outward (`unzipS` apart: hangers /
   * stays snapping), the whole span on a suspension bridge (its cables are cut), the tower's half on a cable-stayed one
   * (the other pylon's stays keep theirs).
   */
  private towerDown(sec: Section, i: number): void {
    const g = sec.segs[i];
    const r = sec.bc.r, run = sec.bc.plan.runs[sec.run];
    const pj = g.tag - PIER_TAG;
    const row = g.r0;
    const susp = isSuspension(r);
    const list: { sec: Section; i: number; d: number }[] = [];
    for (const t of this.sections) {
      if (!t.alive || t.bc.r !== r || t.run !== sec.run) continue;
      for (let k = 0; k < t.segs.length; k++) {
        const q = t.segs[k];
        if (q.kind !== K_DECK || !q.hang || !t.h.alive(k)) continue;
        const a = run.supPier[q.span], b = run.supPier[q.span + 1];
        if (a !== pj && b !== pj) continue;
        const other = a === pj ? run.supRow[q.span + 1] : run.supRow[q.span];
        const mid = (q.r0 + q.r1) * 0.5;
        const d = Math.abs(mid - row);
        if (!susp && d > Math.abs(mid - other)) continue;
        if (this.zip.some((z) => z.sec === t && z.i === k)) continue;
        list.push({ sec: t, i: k, d });
      }
    }
    list.sort((x, y) => x.d - y.d);
    const step = Math.max(0.05, BRIDGES.unzipS);
    for (let k = 0; k < list.length; k++) this.zip.push({ sec: list[k].sec, i: list[k].i, at: this.clock + 0.25 + k * step, snap: true });
    if (susp) this.cutCables(sec, pj);
  }

  /** A hung main-span piece lets go (its hangers snap): straight down, sparks off the hanger heads. */
  private snap(s: Section, i: number): void {
    if (!s.alive || !s.h.alive(i)) return;
    if (s.h.segment?.(i, _seg)) {
      try {
        _b.set(_seg.half.x, 1.2, 0).applyQuaternion(_seg.quat).add(_seg.center);
        this.ctx.fx.sparks(_b, UP, 0.7);
        _b.set(-_seg.half.x, 1.2, 0).applyQuaternion(_seg.quat).add(_seg.center);
        this.ctx.fx.sparks(_b, UP, 0.7);
      } catch {
        /* fx */
      }
    }
    this.stats.snaps++;
    s.h.breakSegment(i);
  }

  // ───────────────────────────── SH05: ships ram piers ─────────────────────────────
  private shipT = 0;
  private rams: { sec: Section; i: number; id: string; dx: number; dz: number; e: number; px: number; py: number; pz: number }[] = [];
  private readonly ramHit = {
    input: { position: new THREE.Vector3(), radius: 14, impulse: 0, kind: 'impact', dir: new THREE.Vector3(), source: 'bridges.ram' },
    seq: 0, amount: 1e9, falloff: 1, point: new THREE.Vector3(), dir: new THREE.Vector3(), part: 0,
  };

  /** A pier whose box (grown by `m` m) holds LOCAL point (x, y, z): its section + segment, else null. */
  private pierAt(x: number, y: number, z: number, m: number): { sec: Section; i: number } | null {
    for (const s of this.sections) {
      if (!s.alive || !s.water) continue;
      for (let i = 0; i < s.segs.length; i++) {
        const g = s.segs[i];
        if (g.kind !== K_PIER || !s.h.alive(i) || !s.h.segment?.(i, _seg)) continue;
        const c = _seg.center, h = _seg.half;
        if (Math.abs(x - c.x) > h.x + h.z + m || Math.abs(z - c.z) > h.x + h.z + m) continue;
        _qi.copy(_seg.quat).invert();
        _d.set(x - c.x, y - c.y, z - c.z).applyQuaternion(_qi);
        if (Math.abs(_d.x) <= h.x + m && Math.abs(_d.z) <= h.z + m && Math.abs(_d.y) <= h.y + m) return { sec: s, i };
      }
    }
    return null;
  }

  /** SH02 contact: a free / driven hull hit something hard near a pier (≥ shipRamJ): that pier goes. */
  private onShipImpact(id: string, p: THREE.Vector3, v: THREE.Vector3, energy: number): void {
    if (!this.sections.length || energy < BRIDGES.shipRamJ) return;
    const hit = this.pierAt(p.x, p.y, p.z, 8);
    if (!hit) return;
    const l = len2(v.x, v.z) || 1;
    this.queueRam(hit.sec, hit.i, id, v.x / l, v.z / l, energy, p.x, p.y, p.z);
  }

  private queueRam(sec: Section, i: number, id: string, dx: number, dz: number, e: number, px: number, py: number, pz: number): void {
    if (this.rams.some((r) => r.sec === sec && r.i === i)) return;
    this.rams.push({ sec, i, id, dx, dz, e, px, py, pz });
  }

  /** 4 Hz: ships off their lanes (ramming, driven, adrift) whose bow reaches a pier of a sea / river bridge. */
  private pollShips(dt: number): void {
    this.shipT -= dt;
    if (this.shipT > 0) return;
    this.shipT = 0.25;
    const ships = this.ctx.ships;
    if (!ships || !this.sections.length) return;
    let wet = false;
    for (const s of this.sections) if (s.alive && s.water) wet = true;
    if (!wet) return;
    const o = this.ctx.origin.offset;
    let list: readonly ShipInfo[];
    try {
      list = ships.list();
    } catch {
      return;
    }
    for (const si of list) {
      if (si.state !== 'ramming' && si.state !== 'driven' && si.state !== 'adrift' && si.state !== 'spawned') continue;
      if (si.speedKn < 2) continue;
      const L = ships.specs[si.type]?.L ?? 60;
      const h = (si.heading * Math.PI) / 180;
      const fx = Math.sin(h), fz = -Math.cos(h);
      // bow, and a point a quarter-length back (a fast ship can step over a thin pier between two polls)
      for (const k of [0.48, 0.25]) {
        const x = si.ax + fx * L * k - o.x, z = si.az + fz * L * k - o.z;
        let y = CONFIG.world.waterLevel + 2;
        try {
          const I = this.ctx.terrain?.waterInfo?.(x, z);
          if (I && I.kind !== 'none') y = I.level + 2;
        } catch {
          /* terrain */
        }
        const hit = this.pierAt(x, y, z, 2 + Math.min(12, si.speedKn * 0.25));
        if (!hit) continue;
        const sp = this.ctx.ships?.specs[si.type];
        const mT = sp?.displacement ?? 2000;
        const v = si.speedKn * 0.5144;
        this.queueRam(hit.sec, hit.i, si.id, fx, fz, 0.5 * mT * 1000 * v * v, x, y, z);
        break;
      }
    }
  }

  /** The ram: the pier goes over away from the bow, the hull is holed, concrete and spray everywhere, a breath of slow-mo. */
  private ram(r: { sec: Section; i: number; id: string; dx: number; dz: number; e: number; px: number; py: number; pz: number }): void {
    const { sec, i } = r;
    if (!sec.alive || !sec.h.alive(i)) return;
    this.stats.rams++;
    const H = this.ramHit;
    H.input.position.set(r.px, r.py, r.pz);
    H.point.copy(H.input.position);
    H.input.dir.set(r.dx, 0, r.dz);
    H.dir.copy(H.input.dir);
    H.input.impulse = Math.min(5e7, r.e * 0.02);
    H.part = i;
    sec.h.breakSegment(i, H as unknown as DamageHit);
    const p = _c.set(r.px, r.py, r.pz);
    const dmg = this.ctx.damage;
    try {
      dmg?.debris.burst(p, { count: 14, size: 1.6, look: 'concrete', color: 0xd8d2c6, speed: 12 });
      this.ctx.fx.dust(p, 2.2);
      this.ctx.fx.sparks(p, UP, 1.4);
      this.splash(r.px, r.py - 2, r.pz, 1.8);
    } catch {
      /* fx */
    }
    const ships = this.ctx.ships;
    const info = ships?.get(r.id) ?? null;
    try {
      ships?.damage?.(r.id, { point: p.clone(), area: 18 + Math.min(40, r.e / 5e7), energy: r.e });
    } catch {
      /* ships */
    }
    this.ctx.events.emit('collapse.impact', { position: p.clone(), energy: Math.min(4000, r.e / 1e6), size: 40, kind: 'concrete' });
    this.ctx.events.emit('bridges.ram', { position: p.clone(), shipId: r.id, bridge: sec.name });
    const cam = this.ctx.engine.camera.position;
    const d = cam.distanceTo(p);
    if (d < 2500) {
      this.ctx.cameraRig.shake(Math.max(0.2, 0.8 - d / 3000), 0.8);
      this.ctx.events.emit('toast', { text: `🚢 ${info ? info.name.toUpperCase() : 'A SHIP'} RAMMED ${sec.name.toUpperCase()}`, ms: 2800 });
      this.ctx.events.emit('bigMoment', { position: p.clone(), score: 2.2, kind: 'collapse', radius: 60, predictedAt: 0 });
      if (this.slowT <= 0) {
        this.slowT = 1.4;
        this.ctx.game.holdTimeScale('bridges', 0.3);
      }
    }
  }

  /** `bridge ram`: the nearest standing pier over water (LOCAL p) → LOCAL centre, its run tangent, a name. */
  waterPier(p: THREE.Vector3): { sec: Section; i: number; c: THREE.Vector3; tx: number; tz: number; d: number } | null {
    let best: { sec: Section; i: number; c: THREE.Vector3; tx: number; tz: number; d: number } | null = null;
    for (const s of this.sections) {
      if (!s.alive || !s.water) continue;
      for (let i = 0; i < s.segs.length; i++) {
        const g = s.segs[i];
        if (g.kind !== K_PIER || !(g.wl === g.wl) || !s.h.alive(i) || !s.h.segment?.(i, _seg)) continue;
        const r = s.bc.r;
        if (g.wl - r.g[g.r0] < 5) continue; // a ship needs water under its keel
        const d = len2(_seg.center.x - p.x, _seg.center.z - p.z);
        if (best && d >= best.d) continue;
        best = { sec: s, i, c: _seg.center.clone(), tx: r.tx[g.r0], tz: r.tz[g.r0], d };
      }
    }
    return best;
  }

  /** The main cables of route r (both halves) vanish from the chunk meshes; four verlet ropes whip in their place. */
  private cutCables(sec: Section, pjDown: number): void {
    const r = sec.bc.r, plan = sec.bc.plan;
    if (r.pylons.length < 2) return;
    let any = false;
    const seen = new Set<ChunkUser>();
    for (const t of this.sections) {
      if (!t.alive || t.bc.r !== r || seen.has(t.cu)) continue;
      seen.add(t.cu);
      for (const pj of plan.pylonPier) {
        if (pj < 0) continue;
        const tag = CABLE_TAG + pj;
        if (!t.cu.runs.has(tag) || t.cu.cables.has(tag)) continue;
        this.hideTag(t.cu, t.bc, tag);
        t.cu.cables.add(tag);
        any = true;
      }
    }
    if (!any) return;
    const o = this.ctx.origin.offset;
    const hp = pylonHeightOf(r);
    const sMid = (r.pylons[0] + r.pylons[1]) / 2;
    const hw = halfPavedAt(r, sMid);
    const lb = hw + 3.2;
    const iMid = Math.max(0, Math.min(r.n, Math.round(sMid / r.ds)));
    const wl = r.wl ? r.wl[iMid] : NaN;
    let floor = Infinity;
    for (const s of [r.pylons[0], sMid, r.pylons[1]]) floor = Math.min(floor, r.g[Math.max(0, Math.min(r.n, Math.round(s / r.ds)))]);
    floor = (floor === Infinity ? 0 : floor) + 0.6;
    const pts = this.ropePts;
    for (let k = 0; k < 2; k++) {
      const sP = r.pylons[k];
      const pj = plan.pylonPier[k] ?? -1;
      const standing = pj !== pjDown && this.pylonStanding(r.key, pj);
      routePt(r, sP, 0, _a);
      const yD = _a.y, yC = yD + hp + 2.4;
      for (const side of [1, -1]) {
        for (let j = 0; j < ROPE_N; j++) {
          const t = j / (ROPE_N - 1);
          const s = sP + (sMid - sP) * t;
          routePt(r, s, side * (hw + 0.6), _b);
          const u = (s - sMid) / (sP - sMid);
          const y = _b.y + 3 + (yC - (yD + 3)) * u * u;
          routePt(r, s, side * (lb + (hw + 0.6 - lb) * t), _b);
          pts[j * 3] = _b.x - o.x;
          pts[j * 3 + 1] = y;
          pts[j * 3 + 2] = _b.z - o.z;
        }
        const ax = pts[0], ay = pts[1], az = pts[2];
        this.ropes.spawn(pts, standing, BRIDGES.ropeRadius, floor, wl, (j, out) => {
          const t = j / (ROPE_N - 1);
          const x = pts[j * 3], y = pts[j * 3 + 1], z = pts[j * 3 + 2];
          const dx = ax - x, dy = ay - y, dz = az - z;
          const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
          // the cut end recoils toward its saddle (tension let go) and flicks up: the whip
          const v = (standing ? 42 : 12) * Math.pow(t, 1.4);
          out.set((dx / L) * v, (dy / L) * v + (standing ? 10 : 2) * t, (dz / L) * v);
        });
      }
    }
    // the snap at mid-span: sparks, a crack of steel, the camera feels it
    routePt(r, sMid, 0, _c);
    _c.set(_c.x - o.x, _c.y + 4, _c.z - o.z);
    try {
      this.ctx.fx.sparks(_c, UP, 1.6);
      this.ctx.events.emit('collapse.impact', { position: _c.clone(), energy: 60, size: 30, kind: 'steel' });
      const cam = this.ctx.engine.camera.position;
      if (cam.distanceTo(_c) < 1500) this.ctx.cameraRig.shake(0.45, 0.6);
      if (this.clock - this.toastT > 1) this.ctx.events.emit('toast', { text: '🪢 CABLES SNAPPED · the deck is unzipping', ms: 2400 });
    } catch {
      /* fx */
    }
  }

  private readonly ropePts = new Float64Array(ROPE_N * 3);

  /** Is the real pylon pier pj of route `key` standing (true when its chunk is not loaded)? */
  private pylonStanding(key: string, pj: number): boolean {
    if (pj < 0) return true;
    const l = this.piers.get(key + '|' + pj);
    const e = l?.find((x) => x.real && x.sec.alive);
    return e ? e.sec.h.alive(e.i) : true;
  }

  /** A tower of route r stands again (restore): the hidden cables come back, the queued snaps stop. */
  private restoreCables(r: EdgeRoute): void {
    for (const t of this.sections) {
      if (t.bc.r !== r || !t.cu.cables.size) continue;
      for (const tag of t.cu.cables) this.unhideTag(t.cu, t.bc, tag);
      t.cu.cables.clear();
    }
    for (let k = this.zip.length - 1; k >= 0; k--) if (this.zip[k].sec.bc.r === r && this.zip[k].snap) this.zip.splice(k, 1);
  }

  /** S08-b: is segment i of s a cable-stayed pylon (Narrows / Halcyon)? */
  isPylon(s: Section, i: number): boolean {
    const g = s.segs[i];
    return !!g && g.kind === K_PIER && (s.bc.plan.pierPylon[g.tag - PIER_TAG] ?? -1) >= 0;
  }

  /** S08-b: the nearest standing breakable pylon to LOCAL point p. */
  nearestPylon(p: THREE.Vector3): { sec: Section; i: number; d: number } | null {
    let best: { sec: Section; i: number; d: number } | null = null;
    for (const s of this.sections) {
      if (!s.alive) continue;
      for (let i = 0; i < s.segs.length; i++) {
        if (!this.isPylon(s, i) || !s.h.alive(i) || !s.h.segment?.(i, _seg)) continue;
        const d = len2(_seg.center.x - p.x, _seg.center.z - p.z);
        if (!best || d < best.d) best = { sec: s, i, d };
      }
    }
    return best;
  }

  /** Blow every pier of the bridge run s belongs to (all its loaded chunks), from the end nearer to p, 0.35 s apart. */
  unzip(s: Section, p: THREE.Vector3): number {
    const list: { sec: Section; i: number; row: number }[] = [];
    for (const t of this.sections) {
      if (!t.alive || t.bc.r !== s.bc.r || t.run !== s.run) continue;
      for (let i = 0; i < t.segs.length; i++) if (t.segs[i].kind === K_PIER && t.h.alive(i)) list.push({ sec: t, i, row: t.segs[i].r0 });
    }
    if (!list.length) return 0;
    list.sort((a, b) => a.row - b.row);
    const r = s.bc.r, o = this.ctx.origin.offset;
    const first = list[0].row, last = list[list.length - 1].row;
    const dA = len2(r.x[first] - o.x - p.x, r.z[first] - o.z - p.z), dB = len2(r.x[last] - o.x - p.x, r.z[last] - o.z - p.z);
    if (dB < dA) list.reverse();
    for (let k = 0; k < list.length; k++) this.zip.push({ sec: list[k].sec, i: list[k].i, at: this.clock + 0.15 + k * 0.35, snap: false });
    return list.length;
  }

  private zip: { sec: Section; i: number; at: number; snap: boolean }[] = [];

  /** Break the pier nearest to LOCAL point p on section s (or its middle deck piece when it has no pier). */
  breakAt(s: Section, p: THREE.Vector3 | null): string {
    let best = -1, bd = Infinity;
    for (let i = 0; i < s.segs.length; i++) {
      const g = s.segs[i];
      if (g.kind !== K_PIER || !s.h.alive(i)) continue;
      if (!p) {
        best = i;
        break;
      }
      if (!s.h.segment?.(i, _seg)) continue;
      const d = _seg.center.distanceTo(p);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0) {
      // no pier left here: shoot out the middle deck piece (the span folds)
      const decks = s.segs.map((g, i) => (g.kind === K_DECK && s.h.alive(i) ? i : -1)).filter((i) => i >= 0);
      if (!decks.length) return `${s.name} is already down`;
      best = decks[decks.length >> 1];
    }
    this.blow(s, best);
    return `${s.name}: ${s.segs[best].kind === K_PIER ? 'pier' : 'deck piece'} blown`;
  }

  /** Every section's pieces back (D03 restore = our write → unhide). */
  resetAll(): number {
    this.zip.length = 0;
    this.ropes.clear();
    let n = 0;
    for (const s of this.sections) {
      if (!s.alive || !s.h.broken) continue;
      s.h.restore();
      n++;
    }
    this.marks.clearAll();
    return n;
  }

  describe(s: Section): string {
    const o = this.ctx.origin.offset;
    const c = this.ctx.engine.camera.position;
    const d = len2(s.ax - o.x - c.x, s.az - o.z - c.z);
    let piers = 0, decks = 0, pDown = 0, dDown = 0;
    for (let i = 0; i < s.segs.length; i++) {
      const g = s.segs[i];
      if (g.kind === K_PIER) {
        piers++;
        if (!s.h.alive(i)) pDown++;
      } else if (g.kind === K_DECK) {
        decks++;
        if (!s.h.alive(i)) dDown++;
      }
    }
    const kind = isMinor(s.bc.r.cls) ? 'country bridge' : s.height > 60 ? 'viaduct' : s.water ? 'sea bridge' : 'girder bridge';
    const state = dDown ? `${dDown}/${decks} deck pieces down, ${pDown}/${piers} piers gone` : 'intact';
    return `${s.name} · ${kind} · ${Math.round(s.len)} m long, ${Math.round(s.height)} m up · ${Math.round(d)} m away · ${state}`;
  }
}

/** Vertex runs per tag in each chunk mesh (one scan at build). */
function scanRuns(bc: BridgeChunk): Map<number, number[][]> {
  const out = new Map<number, number[][]>();
  const nm = bc.meshes.length;
  for (let mi = 0; mi < nm; mi++) {
    const t = bc.meshes[mi].tags;
    let start = 0;
    for (let v = 1; v <= t.length; v++) {
      if (v < t.length && t[v] === t[start]) continue;
      const tag = t[start];
      if (tag >= 0) {
        let l = out.get(tag);
        if (!l) {
          l = [];
          for (let k = 0; k < nm; k++) l.push([]);
          out.set(tag, l);
        }
        l[mi].push(start, v - start);
      }
      start = v;
    }
  }
  return out;
}

/** The pier at row `row` (chunkBuild.pier): cap + columns from the footing to the deck soffit, LOCAL. */
function pierBox(r: EdgeRoute, row: number, ox: number, oz: number): { center: THREE.Vector3; half: THREE.Vector3; quat: THREE.Quaternion } {
  const e = halfPavedAt(r, row * r.ds);
  const top = r.y[row] - 2.2;
  const ground = Math.min(r.g[row], top - 1) - 1.5;
  const hgt = Math.max(1, top - ground);
  const minor = isMinor(r.cls);
  const cw = (minor ? 0.8 : 1.1) + Math.min(0.9, hgt * 0.012);
  const across = Math.max(e - 0.5, minor ? cw : e * 0.45 + cw);
  const q = new THREE.Quaternion().setFromAxisAngle(UP, Math.atan2(r.tx[row], r.tz[row]));
  return {
    center: new THREE.Vector3(r.x[row] - ox, ground + hgt / 2, r.z[row] - oz),
    half: new THREE.Vector3(across, hgt / 2, 1.4),
    quat: q,
  };
}

/** S08-b: the D03 box of a cable-stayed pylon (chunkBuild.skyPylons): from its feet in the water to the crown. */
function pylonBox(r: EdgeRoute, row: number, ox: number, oz: number): { center: THREE.Vector3; half: THREE.Vector3; quat: THREE.Quaternion } {
  const e = halfPavedAt(r, row * r.ds);
  const wl = r.wl ? r.wl[row] : NaN;
  const foot = Math.min(r.g[row], (wl === wl ? wl : CONFIG.world.waterLevel) - 3) - 2;
  const top = r.y[row] + pylonHeightOf(r) + 2;
  const hgt = Math.max(4, top - foot);
  const q = new THREE.Quaternion().setFromAxisAngle(UP, Math.atan2(r.tx[row], r.tz[row]));
  return {
    center: new THREE.Vector3(r.x[row] - ox, foot + hgt / 2, r.z[row] - oz),
    half: new THREE.Vector3(e + (isSuspension(r) ? 6 : 4.4), hgt / 2, isSuspension(r) ? 3.4 : 2.4),
    quat: q,
  };
}

/** S08-b: is span sp of the run a pylon-to-pylon main span (pieces hung from cables / stays)? */
function mainSpan(plan: BridgePlan, run: BridgeRun, sp: number): boolean {
  if (sp < 0 || sp + 1 >= run.supKind.length) return false;
  if (run.supKind[sp] !== SUP_PIER || run.supKind[sp + 1] !== SUP_PIER) return false;
  return (plan.pierPylon[run.supPier[sp]] ?? -1) >= 0 && (plan.pierPylon[run.supPier[sp + 1]] ?? -1) >= 0;
}

/** chunkBuild.ptS: ABSOLUTE point at station s, lateral l (right of travel = −l… as chunkBuild), on the banked deck. */
function routePt(r: EdgeRoute, s: number, l: number, out: THREE.Vector3): THREE.Vector3 {
  const f = Math.max(0, Math.min(r.n, s / r.ds));
  const i = Math.min(r.n - 1, Math.floor(f));
  const u = f - i;
  let tx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, tz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
  const tl = len2(tx, tz) || 1;
  tx /= tl;
  tz /= tl;
  const bank = r.bank[i] + (r.bank[i + 1] - r.bank[i]) * u;
  return out.set(r.x[i] + (r.x[i + 1] - r.x[i]) * u - tz * l, r.y[i] + (r.y[i + 1] - r.y[i]) * u - bank * l, r.z[i] + (r.z[i + 1] - r.z[i]) * u + tx * l);
}

/** "Viaduct 3.2 km E of Lake City" style name: the run's ABSOLUTE midpoint. */
function bridgeName(r: EdgeRoute, a: number, b: number): string {
  const m = (a + b) >> 1;
  const x = r.x[m], z = r.z[m];
  const km = len2(x, z) / 1000;
  const dir = Math.abs(x) > Math.abs(z) ? (x > 0 ? 'E' : 'W') : z > 0 ? 'S' : 'N';
  const kind = isMinor(r.cls) ? 'Country bridge' : 'Bridge';
  return `${kind} ${km < 0.5 ? 'downtown' : `${km.toFixed(1)} km ${dir}`} #${(Math.abs(Math.round(x * 7 + z * 13)) % 900) + 100}`;
}

void _q;
