import * as THREE from 'three';
import { RAPIER, G, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { addUpdateRange } from '../../core/nogc';
import { hash32 } from '../../core/rng';
import { len2 } from '../../core/math';
import type { TaskHandle } from '../../core/Tasks';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Highways } from '../../highway/Highways';
import type { EdgeRoute } from '../../highway/net/route';
import { KNOT, knotModelGen, knotTopo, type KnotModel, type KnotRamp, type KnotTopo } from '../../highway/net/knot';
import type { StructureHandle } from '../collapse/types';
import type { TrafficSystem } from '../traffic/TrafficSystem';
import { patchChainMaterial } from '../chain/farMaterial';
import { LiveMarks } from '../../world/liveMarks';
import { earthHidden } from '../../world/flat';
import { blankHandoff } from '../../game/control/carPlayable';
import { knotFarGeo, knotGeoGen, type KnotGeo } from './KnotMesh';
import { KNOTS } from './config';

/**
 * T5-N01 · The Knot runtime: streams the stack interchanges around the player.
 *  - every knot node seen at a routed highway end within `farRadius` gets its model (pure `knotModelGen` over the
 *    REAL arm routes, one ctx.tasks slice) and a far silhouette (all far knots merged in ONE draw, W04 squash);
 *  - within `nearRadius`: the full knot = ONE merged mesh (decks, parapets, piers, sodium lamps, the Ramp to
 *    Nowhere), a D03 chain per ramp (deck pieces on piers: a lost pier swings / drops its spans, riders ride them),
 *    colliders per ~170 m of ramp through the Z05 collider streamer (bound to their D03 piece), R04 ramp roads
 *    between the arms' cut junctions and one-way nav edges;
 *  - the cascade: a falling span breaks the knot deck under it (≤ maxDrop below, > cascadeMJ) after a seeded stage
 *    delay, level by level, each stage a dust ring, a shake, the first one a slow-motion breath near you.
 * Falling / fallen pieces are hidden in the merged mesh and drawn as boxes (ONE shared InstancedMesh) at D03's frames.
 */

const NAME = 'knots';

interface RampRt {
  idx: number;
  ramp: KnotRamp;
  key: string;
  h: StructureHandle | null;
  nDeck: number;
  nPier: number;
  /** per D03 segment (deck pieces, then piers): 1 = hidden / moving / gone */
  down: Uint8Array;
  /** per deck piece: a cascade break is already scheduled */
  sched: Uint8Array;
  /** stand-in slot per segment (−1 = none) */
  slot: Int32Array;
  colIds: number[];
  /** parapet collider handle per piece side (piece·2 + 0 left / 1 right), −1 = none; punched walls */
  parCol: number[];
  punched: Uint8Array;
  closDirty: boolean;
  closed: boolean;
  road: boolean;
  /** nav polyline (LOCAL, refreshed in place before every sync) + ABSOLUTE source */
  nav: { x: number; y: number; z: number }[];
  navAbs: number[];
}

export interface KnotRt {
  key: string;
  topo: KnotTopo;
  model: KnotModel | null;
  /** waiting for routes / a job */
  busy: boolean;
  retryT: number;
  dist: number;
  near: boolean;
  nearReady: boolean;
  geo: KnotGeo | null;
  mesh: THREE.Mesh | null;
  orig: Float32Array | null;
  dirty0: number;
  dirty1: number;
  ramps: RampRt[];
  far: { pos: Float32Array; col: Float32Array } | null;
  /** cascade */
  levelsDown: number;
  stage: number;
  fallen: number;
  firstDropT: number;
  barricadeDown: boolean;
  trafficTry: number;
}

interface PendBreak {
  k: KnotRt;
  rr: RampRt;
  i: number;
  t: number;
}

const _seg = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _lv = new THREE.Vector3();
const _pv = new THREE.Vector3();
const _pp = new THREE.Vector3();

export class KnotSystem implements FeatureSystem {
  readonly name = NAME;
  readonly knots = new Map<string, KnotRt>();
  /** the same knots as a list (per-frame loops: no Map iterator) */
  private list: KnotRt[] = [];
  private routeMap = new Map<string, EdgeRoute>();
  private jobs: { k: KnotRt; gen: Generator<unknown, void> }[] = [];
  private task: TaskHandle | null = null;
  private scanT = 0;
  private clock = 0;
  private pend: PendBreak[] = [];
  private mat: THREE.MeshStandardMaterial | null = null;
  private stand: THREE.InstancedMesh | null = null;
  private standFree: number[] = [];
  private standTop = 0;
  private standDirty = false;
  private farMesh: THREE.Mesh | null = null;
  farDirty = false;
  private slowT = 0;
  private toastT = -99;
  private marks: LiveMarks;
  private offs: (() => void)[] = [];
  private hidden = false;
  /** the Ramp to Nowhere launch assist (context button) */
  assist = false;
  private assistKick = false;
  private nearLip: KnotRt | null = null;
  private anyNear = false;
  private prevV = new THREE.Vector3();
  private prevSpeed = 0;
  /** `knot go …` waiting for the near build */
  pendingGo: { key: string; what: 'ramp' | 'seaview' | 'deck'; until: number } | null = null;
  readonly stats = { knots: 0, near: 0, ramps: 0, fallen: 0, cascades: 0, tris: 0, builds: 0 };

  constructor(private ctx: GameContext) {
    this.marks = new LiveMarks(ctx, 2, 6);
    ctx.ui.addButton({
      id: 'knots.ramp', slot: 'context', label: 'RAMP', icon: '🚧', modes: ['car'], priority: 4,
      visible: () => !!this.nearLip && !this.assist,
      onPress: () => {
        this.assist = true;
        this.assistKick = false;
        ctx.events.emit('toast', { text: '🚧 Ramp to Nowhere: launch assist ON · floor it', ms: 2200 });
      },
    });
  }

  private hw(): Highways | null {
    return (this.ctx.highways as unknown as Highways | undefined) ?? null;
  }
  private traffic(): TrafficSystem | null {
    const t = this.ctx.features.traffic as unknown as TrafficSystem | undefined;
    return t && t.net ? t : null;
  }

  init(): void {
    const ctx = this.ctx;
    this.mat = deckMaterial();
    // stand-ins: unit boxes (asphalt top) scaled to each falling piece / pier
    const box = unitBox();
    const sm = sharedMaterial('knots.stand', () => new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.92, metalness: 0, side: THREE.DoubleSide }));
    const cap = Math.max(64, KNOTS.standins);
    this.stand = new THREE.InstancedMesh(box, sm, cap);
    this.stand.count = 0;
    this.stand.frustumCulled = false;
    this.stand.castShadow = true;
    this.stand.userData.owner = NAME;
    this.stand.name = 'knots.standins';
    ctx.engine.scene.add(this.stand);
    for (let i = cap - 1; i >= 0; i--) this.standFree.push(i);
    const farMat = farMaterial();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9), 3));
    warmMaterials(ctx, [
      { material: this.mat, geometry: g, shadow: true },
      { material: sm, instanced: true, geometry: box, shadow: true },
      { material: farMat, geometry: g },
    ]);
    this.offs.push(
      ctx.events.on('originShift', () => {
        // stand-in matrices are LOCAL minus the (shifted) root: nothing to do; nav points re-derive from ABSOLUTE
      }),
      ctx.events.on('physicsBudget.cleanup', () => {
        /* D03 owns its landed pieces */
      }),
      // a fast car into a parapet goes THROUGH it (the wall bursts): the fall past the lit decks below
      ctx.events.on('impact', (e) => {
        const d = e.other?.data as { knot?: string; parapet?: number; ramp?: number; piece?: number; side?: number } | undefined;
        if (!d?.parapet || ctx.game.mode !== 'car' || this.prevSpeed < 22) return;
        const k = this.knots.get(d.knot ?? '');
        const rr = k?.nearReady ? k.ramps[d.ramp ?? -1] : undefined;
        if (!k || !rr) return;
        this.punch(k, rr, d.piece ?? 0, d.side ?? 1, e.position);
      }),
    );
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const rdt = ctx.engine.realDt;
    this.clock += rdt;
    if (earthHidden(ctx)) {
      if (!this.hidden) this.setHidden(true);
      return;
    }
    if (this.hidden) this.setHidden(false);
    this.scanT -= rdt;
    if (this.scanT <= 0) {
      this.scanT = 1;
      try {
        this.scan();
      } catch (err) {
        reportError('[knots] scan failed', err);
      }
    }
    // cascade breaks due
    if (this.pend.length) this.flushPending();
    // slow-mo breath
    if (this.slowT > 0) {
      this.slowT -= rdt;
      if (this.slowT <= 0) ctx.game.holdTimeScale(NAME, null);
    }
    // uploads
    const L = this.list;
    for (let q = 0; q < L.length; q++) if (L[q].dirty1 > L[q].dirty0) this.upload(L[q]);
    if (this.standDirty && this.stand) {
      this.standDirty = false;
      this.stand.instanceMatrix.needsUpdate = true;
    }
    if (this.farDirty) this.rebuildFar();
    this.nearLipCheck(dt);
    // the car's velocity before this frame's contacts (a parapet punch keeps most of it)
    const ch = this.nearLip !== null || this.anyNear ? ctx.vehicle?.chassis : null;
    if (ch && ctx.game.mode === 'car') {
      const v = ch.linvel(_pv as never) as unknown as THREE.Vector3;
      this.prevV.copy(v);
      this.prevSpeed = len2(v.x, v.z);
    } else this.prevSpeed = 0;
    this.marks.update();
  }

  private setHidden(on: boolean): void {
    this.hidden = on;
    for (const k of this.knots.values()) if (k.mesh) k.mesh.visible = !on;
    if (this.stand) this.stand.visible = !on;
    if (this.farMesh) this.farMesh.visible = !on;
  }

  /** Focus (ABSOLUTE x/z): the camera (it is where the player looks from, in every mode). */
  private focusAbs(out: { x: number; z: number }): void {
    const c = this.ctx.engine.camera.position, o = this.ctx.origin.offset;
    out.x = c.x + o.x;
    out.z = c.z + o.z;
  }

  private scan(): void {
    const hw = this.hw();
    if (!hw || !KNOT.on) return;
    const f = { x: 0, z: 0 };
    this.focusAbs(f);
    this.routeMap.clear();
    for (const r of hw.trafficRoutes()) this.routeMap.set(r.key, r);
    // knots at the ends of the routed highways
    const seen = new Set<string>();
    for (const r of this.routeMap.values()) {
      for (const key of [r.desc.a.key, r.desc.b.key]) {
        if (seen.has(key) || this.knots.has(key)) continue;
        seen.add(key);
        const t = knotTopo(key);
        if (!t) continue;
        if (len2(t.x - f.x, t.z - f.z) > KNOTS.farRadius) continue;
        this.knots.set(key, {
          key, topo: t, model: null, busy: false, retryT: 0, dist: Infinity, near: false, nearReady: false, geo: null, mesh: null, orig: null,
          dirty0: 0, dirty1: 0, ramps: [], far: null, levelsDown: 0, stage: 0, fallen: 0, firstDropT: -99, barricadeDown: false, trafficTry: 0,
        });
        this.list = [...this.knots.values()];
      }
    }
    let nNear = 0, nRamps = 0, fallen = 0, tris = 0;
    for (const k of [...this.knots.values()]) {
      k.dist = len2(k.topo.x - f.x, k.topo.z - f.z);
      if (k.dist > KNOTS.dropRadius) {
        this.unload(k);
        continue;
      }
      if (!k.model) {
        if (!k.busy && (k.retryT -= 1) <= 0) this.queue(k, this.modelJob(k));
        continue;
      }
      const wantNear = k.dist < KNOTS.nearRadius || (k.near && k.dist < KNOTS.nearRadius + KNOTS.hysteresis);
      if (wantNear && !k.near && !k.busy) {
        k.near = true;
        this.queue(k, this.nearJob(k));
      } else if (!wantNear && k.near && !k.busy) this.unnear(k);
      if (k.nearReady) {
        nNear++;
        nRamps += k.ramps.length;
        fallen += k.fallen;
        tris += k.geo?.tris ?? 0;
        this.syncTraffic(k, hw);
      }
    }
    Object.assign(this.stats, { knots: this.knots.size, near: nNear, ramps: nRamps, fallen, tris });
    let anyNear = false;
    for (const k of this.list) if (k.nearReady && k.dist < 2500) anyNear = true;
    this.anyNear = anyNear;
    // knot go: placed once the near build is done
    const pg = this.pendingGo;
    if (pg) {
      const k = this.knots.get(pg.key);
      if (k?.nearReady) {
        this.pendingGo = null;
        this.go(k, pg.what);
      } else if (this.clock > pg.until) this.pendingGo = null;
    }
  }

  // ───────────────────────────── jobs ─────────────────────────────
  private queue(k: KnotRt, gen: Generator<unknown, void>): void {
    k.busy = true;
    this.jobs.push({ k, gen });
    if (!this.task || this.task.done || this.task.cancelled) this.task = this.ctx.tasks.enqueue(NAME, this.runJobs);
  }

  private readonly runJobs = (): boolean => {
    const t0 = performance.now();
    const budget = KNOTS.budgetMs;
    while (this.jobs.length) {
      const j = this.jobs[0];
      let done = true;
      try {
        done = !!j.gen.next().done;
      } catch (err) {
        reportError(`[knots] ${j.k.key} build failed`, err);
        done = true;
      }
      if (done) {
        this.jobs.shift();
        j.k.busy = false;
      }
      if (performance.now() - t0 > budget) return false;
    }
    this.task = null;
    return true;
  };

  /** Finish every queued job now (commands behind the fade). */
  flushJobs(maxMs = 1500): void {
    const t0 = performance.now();
    while (this.jobs.length && performance.now() - t0 < maxMs) {
      const j = this.jobs[0];
      let done = true;
      try {
        done = !!j.gen.next().done;
      } catch (err) {
        reportError(`[knots] ${j.k.key} build failed`, err);
      }
      if (done) {
        this.jobs.shift();
        j.k.busy = false;
      }
    }
  }

  private *modelJob(k: KnotRt): Generator<unknown, void> {
    const g = knotModelGen(k.topo, (e) => this.routeMap.get(e) ?? null);
    let st = g.next();
    while (!st.done) {
      yield;
      st = g.next();
    }
    if (!st.value) {
      k.retryT = 2;
      return;
    }
    k.model = st.value;
    this.stats.builds++;
    yield;
    const ax = Math.round(k.topo.x), az = Math.round(k.topo.z);
    k.far = knotFarGeo(k.model, ax, az);
    this.farDirty = true;
    if (k.dist < KNOTS.nearRadius + 600) this.ctx.events.emit('perf.prewarm', { key: 'knots' });
  }

  private *nearJob(k: KnotRt): Generator<unknown, void> {
    const ctx = this.ctx;
    const m = k.model!;
    const detail = ctx.quality.isMobile || ctx.quality.level === 'low' ? 0 : ctx.quality.level === 'high' ? 2 : 1;
    const gg = knotGeoGen(m, detail);
    let st = gg.next();
    while (!st.done) {
      yield;
      if (!k.near) return;
      st = gg.next();
    }
    const geo = st.value;
    k.geo = geo;
    k.orig = geo.pos.slice();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(geo.pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(geo.col, 3));
    g.computeBoundingSphere();
    const mesh = new THREE.Mesh(g, this.mat!);
    const o = ctx.origin.offset;
    mesh.position.set(geo.ax - o.x, 0, geo.az - o.z);
    mesh.castShadow = !!ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false; // W04 squash: never cull by the real distance
    mesh.userData.owner = NAME;
    mesh.name = `knot:${k.key}`;
    mesh.visible = !this.hidden;
    ctx.engine.scene.add(mesh);
    k.mesh = mesh;
    this.farDirty = true;
    yield;
    // D03 chains, one per ramp
    k.ramps = [];
    for (let ri = 0; ri < m.ramps.length; ri++) {
      if (!k.near) return;
      const r = m.ramps[ri];
      const nDeck = r.points.length - 1, nPier = r.piers.length;
      const rr: RampRt = {
        idx: ri, ramp: r, key: `kr:${r.key}`, h: null, nDeck, nPier, down: new Uint8Array(nDeck + nPier), sched: new Uint8Array(nDeck),
        slot: new Int32Array(nDeck + nPier).fill(-1), colIds: [], closDirty: false, closed: false, road: false, nav: [], navAbs: [],
        parCol: new Array<number>(nDeck * 2).fill(-1), punched: new Uint8Array(nDeck * 2),
      };
      k.ramps.push(rr);
      try {
        this.registerChain(k, rr);
      } catch (err) {
        reportError('[knots] chain failed', err);
      }
      yield;
      try {
        this.registerColliders(k, rr);
      } catch (err) {
        reportError('[knots] colliders failed', err);
      }
      yield;
    }
    k.nearReady = true;
    this.syncTraffic(k, this.hw());
  }

  // ───────────────────────────── D03 ─────────────────────────────
  private registerChain(k: KnotRt, rr: RampRt): void {
    const col = this.ctx.collapse;
    if (!col) return;
    const r = rr.ramp, o = this.ctx.origin.offset, th = KNOT.thick;
    const pts = r.points.map((i) => new THREE.Vector3(r.x[i] - o.x, r.y[i] - th / 2, r.z[i] - o.z));
    const lv = r.kind === 'nowhere' ? 'Ramp to Nowhere' : `level ${r.level}`;
    rr.h = col.chain({
      points: pts, width: r.width, thickness: th, piers: r.piers, material: 'concrete', massPerM: KNOTS.massPerM, maxSeg: 40, hp: KNOTS.deckHp,
      name: `${k.topo.name} · ${lv}`, riders: true, group: `knot:${k.key}`,
      write: (i, mm) => this.write(k, rr, i, mm),
      onFall: (s) => this.onFall(k, rr, s),
      onLand: (p, e) => this.onLand(k, p, e),
      onRestore: () => this.onRestore(k, rr),
    });
  }

  private write(k: KnotRt, rr: RampRt, i: number, m: THREE.Matrix4 | null): void {
    const geo = k.geo;
    if (!geo || !k.mesh) return;
    const nD = rr.nDeck;
    if (i >= nD + rr.nPier) return; // abutments
    const rng = i < nD ? geo.deck[rr.idx] : geo.pier[rr.idx];
    const q = i < nD ? i : i - nD;
    const v0 = rng[q * 2], v1 = rng[q * 2 + 1];
    if (!m) {
      this.hideRange(k, v0, v1, true);
      this.freeStand(rr, i);
      this.setDown(k, rr, i, true);
      return;
    }
    if (this.atRest(rr, i, m)) {
      this.hideRange(k, v0, v1, false);
      this.freeStand(rr, i);
      this.setDown(k, rr, i, false);
      return;
    }
    this.hideRange(k, v0, v1, true);
    this.setStand(rr, i, m);
    this.setDown(k, rr, i, true);
  }

  private atRest(rr: RampRt, i: number, m: THREE.Matrix4): boolean {
    if (!rr.h?.segment?.(i, _seg)) return false;
    _m.compose(_seg.center, _seg.quat, _one);
    const a = _m.elements, b = m.elements;
    for (let k = 0; k < 16; k++) if (Math.abs(a[k] - b[k]) > (k >= 12 ? 0.03 : 1e-3)) return false;
    return true;
  }

  private setDown(k: KnotRt, rr: RampRt, i: number, down: boolean): void {
    const v = down ? 1 : 0;
    if (rr.down[i] === v) return;
    rr.down[i] = v;
    if (i < rr.nDeck) {
      k.fallen += down ? 1 : -1;
      rr.closDirty = true;
    }
  }

  private hideRange(k: KnotRt, v0: number, v1: number, hide: boolean): void {
    const pos = k.geo!.pos, orig = k.orig!;
    if (v1 <= v0) return;
    if (hide) {
      const x = orig[v0 * 3], y = orig[v0 * 3 + 1], z = orig[v0 * 3 + 2];
      if (pos[v0 * 3 + 3] === x && pos[v0 * 3 + 4] === y && pos[v0 * 3 + 5] === z && v1 - v0 > 1) return; // already
      for (let v = v0; v < v1; v++) {
        pos[v * 3] = x;
        pos[v * 3 + 1] = y;
        pos[v * 3 + 2] = z;
      }
    } else pos.set(orig.subarray(v0 * 3, v1 * 3), v0 * 3);
    if (k.dirty1 <= k.dirty0) {
      k.dirty0 = v0;
      k.dirty1 = v1;
    } else {
      k.dirty0 = Math.min(k.dirty0, v0);
      k.dirty1 = Math.max(k.dirty1, v1);
    }
  }

  private upload(k: KnotRt): void {
    const attr = k.mesh?.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (attr) {
      addUpdateRange(attr, k.dirty0 * 3, (k.dirty1 - k.dirty0) * 3);
      attr.needsUpdate = true;
    }
    k.dirty0 = k.dirty1 = 0;
  }

  private setStand(rr: RampRt, i: number, m: THREE.Matrix4): void {
    const st = this.stand;
    if (!st || !rr.h?.segment?.(i, _seg)) return;
    let slot = rr.slot[i];
    if (slot < 0) {
      if (!this.standFree.length) return;
      slot = this.standFree.pop()!;
      rr.slot[i] = slot;
      if (slot + 1 > this.standTop) this.standTop = slot + 1;
      st.count = this.standTop;
    }
    _s.set(_seg.half.x * 2, _seg.half.y * 2, _seg.half.z * 2);
    _m2.makeScale(_s.x, _s.y, _s.z);
    _m.copy(m).multiply(_m2);
    _m.elements[12] -= st.position.x;
    _m.elements[13] -= st.position.y;
    _m.elements[14] -= st.position.z;
    st.setMatrixAt(slot, _m);
    this.standDirty = true;
  }

  private freeStand(rr: RampRt, i: number): void {
    const slot = rr.slot[i];
    if (slot < 0 || !this.stand) return;
    rr.slot[i] = -1;
    _m.makeScale(0, 0, 0);
    this.stand.setMatrixAt(slot, _m);
    this.standFree.push(slot);
    this.standDirty = true;
  }

  /** The parapet wall of piece p (side ±1) and its neighbours burst: colliders off, walls hidden, concrete flies. */
  private punch(k: KnotRt, rr: RampRt, p: number, side: number, at: THREE.Vector3): void {
    const geo = k.geo;
    if (!geo) return;
    const w = this.ctx.physics.world;
    let any = false;
    for (let q = Math.max(0, p - 1); q <= Math.min(rr.nDeck - 1, p + 1); q++) {
      const pk = q * 2 + (side < 0 ? 0 : 1);
      if (rr.punched[pk]) continue;
      rr.punched[pk] = 1;
      any = true;
      const h = rr.parCol[pk];
      if (h >= 0 || h !== -1) {
        const c = w.getCollider(h);
        if (c) c.setEnabled(false);
      }
      const par = geo.parapet[rr.idx];
      const o = side < 0 ? 0 : 2;
      if (!rr.down[q]) this.hideRange(k, par[q * 4 + o], par[q * 4 + o + 1], true);
    }
    if (!any) return;
    const ctx = this.ctx;
    _pp.copy(at);
    try {
      ctx.damage?.debris.burst(_pp, { count: 14, size: 0.7, look: 'concrete', speed: 7, velocity: this.prevV });
      ctx.fx.dust(_pp, 1.2);
    } catch {
      /* pools */
    }
    // keep the car's momentum: it goes through, not back
    const ch = ctx.vehicle?.chassis;
    if (ch) ch.setLinvel({ x: this.prevV.x * 0.82, y: this.prevV.y, z: this.prevV.z * 0.82 }, true);
    const drop = at.y - (k.topo.y - 0);
    if (drop > 18 && this.slowT <= 0) {
      this.slowT = 0.9;
      ctx.game.holdTimeScale(NAME, 0.4);
    }
    ctx.events.emit('toast', { text: `💥 THROUGH THE PARAPET · ${Math.round(drop)} m to the ground`, ms: 1800 });
    ctx.events.emit('vibrate', { pattern: [90, 30, 60] });
  }

  private onRestore(k: KnotRt, rr: RampRt): void {
    rr.sched.fill(0);
    if (rr.punched.some((v) => v === 1)) {
      const w = this.ctx.physics.world;
      const par = k.geo?.parapet[rr.idx];
      for (let pk = 0; pk < rr.punched.length; pk++) {
        if (!rr.punched[pk]) continue;
        rr.punched[pk] = 0;
        const c = rr.parCol[pk] !== -1 ? w.getCollider(rr.parCol[pk]) : null;
        if (c) c.setEnabled(true);
        const q = pk >> 1, o = pk & 1 ? 2 : 0;
        if (par && !rr.down[q]) this.hideRange(k, par[q * 4 + o], par[q * 4 + o + 1], false);
      }
    }
    for (let i = this.pend.length - 1; i >= 0; i--) if (this.pend[i].rr === rr) this.pend.splice(i, 1);
    for (let i = 0; i < rr.down.length; i++) {
      if (!rr.down[i]) continue;
      // D03 re-posed it (write at rest) already; make sure
      const geo = k.geo;
      if (!geo) continue;
      const rng = i < rr.nDeck ? geo.deck[rr.idx] : geo.pier[rr.idx];
      const q = i < rr.nDeck ? i : i - rr.nDeck;
      this.hideRange(k, rng[q * 2], rng[q * 2 + 1], false);
      this.freeStand(rr, i);
      this.setDown(k, rr, i, false);
    }
    k.levelsDown = 0;
    k.stage = 0;
    if (k.barricadeDown) this.barricade(k, false);
  }

  /** A block of this ramp starts to fall: traffic rides / drops, dust, the cascade onto the decks below. */
  private onFall(k: KnotRt, rr: RampRt, segs: number[]): void {
    if (!k.nearReady || !rr.h) return;
    const ctx = this.ctx;
    let n = 0;
    _c.set(0, 0, 0);
    for (const i of segs) {
      if (i >= rr.nDeck || !rr.h.segment?.(i, _seg)) continue;
      _c.add(_seg.center);
      n++;
      this.cascadeFrom(k, rr, i);
    }
    if (!n) return;
    _c.multiplyScalar(1 / n);
    this.stats.fallen += n;
    const reach = Math.max(18, n * 12);
    try {
      const tr = ctx.features.traffic;
      if (tr?.dropCars) tr.dropCars(_c, reach, 0.05);
    } catch (err) {
      reportError('[knots] traffic drop failed', err);
    }
    try {
      ctx.fx.dust(_c, 1.8);
      ctx.damage?.debris.burst(_c, { count: Math.min(12, 4 + n), size: 1.2, look: 'concrete', speed: 6 });
    } catch {
      /* pools */
    }
    // a new level goes: the stage beat
    const bit = 1 << Math.min(6, rr.ramp.level);
    if (!(k.levelsDown & bit)) {
      k.levelsDown |= bit;
      this.stageBeat(k, rr, _c);
    }
    const o = ctx.origin.offset;
    this.marks.ring('collapse', _c.x + o.x, _c.z + o.z, Math.max(60, reach), `🏗️ ${k.topo.name}`);
  }

  private stageBeat(k: KnotRt, rr: RampRt, c: THREE.Vector3): void {
    const ctx = this.ctx;
    k.stage++;
    if (k.stage === 1) this.stats.cascades++;
    const cam = ctx.engine.camera.position;
    const d = len2(cam.x - c.x, cam.z - c.z);
    try {
      ctx.features.shockwave?.spawn({ position: c.clone().setY(c.y - rr.ramp.level * 4), tier: 'medium', reach: KNOTS.ringR, strength: 0.35, damage: false, source: 'knots' });
    } catch {
      /* F02 off */
    }
    if (d < 1500) ctx.cameraRig.shake(Math.max(0.15, 0.9 - d / 1800), 0.9);
    const f = ctx.control?.active?.focus;
    if (k.stage === 1 && f && len2(f.x - c.x, f.z - c.z) < KNOTS.slowmoR && this.slowT <= 0) {
      this.slowT = KNOTS.slowmoS;
      k.firstDropT = this.clock;
      ctx.game.holdTimeScale(NAME, Math.max(0.05, KNOTS.slowmo));
      ctx.events.emit('vibrate', { pattern: [80, 40, 200] });
    }
    if (d < 3000 && this.clock - this.toastT > 0.8) {
      this.toastT = this.clock;
      const lv = rr.ramp.kind === 'nowhere' ? 'THE RAMP TO NOWHERE' : `LEVEL ${rr.ramp.level}`;
      ctx.events.emit('toast', { text: `🏗️ ${k.topo.name.toUpperCase()} · ${lv} DOWN${k.stage > 1 ? ` · STAGE ${k.stage}` : ''}`, ms: 2200 });
    }
    if (d < 1600) {
      const eta = Math.sqrt((2 * Math.max(6, c.y - k.topo.y)) / 9.81);
      ctx.events.emit('bigMoment', { position: c.clone(), score: Math.min(2.6, 1.3 + k.stage * 0.3), kind: 'collapse', radius: 90, predictedAt: eta });
    }
  }

  /** Deck pieces of other ramps of this knot under falling piece i of rr: schedule them (seeded stage delay). */
  private cascadeFrom(k: KnotRt, rr: RampRt, i: number): void {
    if (!rr.h?.segment?.(i, _seg)) return;
    const cx = _seg.center.x, cy = _seg.center.y, cz = _seg.center.z;
    const hA = Math.max(_seg.half.x, _seg.half.z);
    const mass = KNOTS.massPerM * _seg.half.z * 2;
    const [a, b] = KNOTS.stageDelay;
    for (const q of k.ramps) {
      if (q === rr || !q.h) continue;
      const r = q.ramp;
      // quick reject by the ramp's bbox (LOCAL)
      const o = this.ctx.origin.offset;
      if (cx + o.x < r.minX - 30 || cx + o.x > r.maxX + 30 || cz + o.z < r.minZ - 30 || cz + o.z > r.maxZ + 30) continue;
      for (let p = 0; p < q.nDeck; p++) {
        if (q.sched[p] || q.down[p]) continue;
        const s = r.points[p], e = r.points[p + 1];
        const mi = (s + e) >> 1;
        const px = r.x[mi] - o.x, pz = r.z[mi] - o.z, py = r.y[mi] - KNOT.thick / 2;
        const dy = cy - py;
        if (dy < 3 || dy > KNOTS.maxDrop) continue;
        const hB = Math.max(r.width / 2, ((e - s) * r.ds) / 2);
        if (len2(px - cx, pz - cz) > hA + hB * 0.8) continue;
        const mj = (mass * 9.81 * dy) / 1e6;
        if (mj < KNOTS.cascadeMJ) continue;
        q.sched[p] = 1;
        const u = hash32(k.stage, p, q.idx, i) / 4294967296;
        this.pend.push({ k, rr: q, i: p, t: this.clock + a + (b - a) * u });
      }
    }
  }

  private flushPending(): void {
    for (let n = this.pend.length - 1; n >= 0; n--) {
      const p = this.pend[n];
      if (p.t > this.clock) continue;
      this.pend.splice(n, 1);
      if (!p.k.nearReady || !p.rr.h || !p.rr.h.alive(p.i)) continue;
      try {
        p.rr.h.breakSegment(p.i);
      } catch (err) {
        reportError('[knots] cascade break failed', err);
      }
    }
  }

  private onLand(k: KnotRt, p: THREE.Vector3, e: number): void {
    const ctx = this.ctx;
    try {
      ctx.fx.dust(p, Math.min(3, 1 + e / 40));
    } catch {
      /* */
    }
    const cam = ctx.engine.camera.position;
    const d = len2(cam.x - p.x, cam.z - p.z);
    if (d < 900 && e > 20) ctx.cameraRig.shake(Math.min(0.7, e / 400) * (1 - d / 900), 0.6);
    void k;
  }

  // ───────────────────────────── colliders ─────────────────────────────
  private registerColliders(k: KnotRt, rr: RampRt): void {
    const st = this.ctx.colliders;
    if (!st) return;
    const r = rr.ramp;
    const per = 8;
    for (let p0 = 0; p0 < rr.nDeck; p0 += per) {
      const p1 = Math.min(rr.nDeck, p0 + per);
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = r.points[p0]; i <= r.points[p1]; i++) {
        minX = Math.min(minX, r.x[i]);
        maxX = Math.max(maxX, r.x[i]);
        minZ = Math.min(minZ, r.z[i]);
        maxZ = Math.max(maxZ, r.z[i]);
        minY = Math.min(minY, r.y[i] - 60);
        maxY = Math.max(maxY, r.y[i] + 3);
      }
      const pad = r.width / 2 + 3;
      const id = st.addStatic(NAME, { minX: minX - pad, minY, minZ: minZ - pad, maxX: maxX + pad, maxY, maxZ: maxZ + pad }, () => this.buildColliders(k, rr, p0, p1));
      rr.colIds.push(id);
    }
  }

  private buildColliders(k: KnotRt, rr: RampRt, p0: number, p1: number): RAPIER.Collider[] {
    const out: RAPIER.Collider[] = [];
    const { physics } = this.ctx;
    const w = physics.world;
    const r = rr.ramp, o = this.ctx.origin.offset;
    const grp = groups(G.WORLD);
    const hw = r.width / 2, ph = KNOT.parapet;
    for (let p = p0; p < p1; p++) {
      const i0 = r.points[p], i1 = r.points[p + 1];
      const n = i1 - i0;
      if (n < 1) continue;
      const bx = r.x[i0] - o.x, by = r.y[i0], bz = r.z[i0] - o.z;
      const v = new Float32Array((n + 1) * 6);
      const idx = new Uint32Array(n * 6);
      for (let q = 0; q <= n; q++) {
        const i = i0 + q;
        const rx = -r.tz[i], rz = r.tx[i];
        const x = r.x[i] - o.x - bx, y = r.y[i] - by, z = r.z[i] - o.z - bz;
        v.set([x - rx * hw, y, z - rz * hw, x + rx * hw, y, z + rz * hw], q * 6);
        if (q < n) idx.set([q * 2, q * 2 + 1, q * 2 + 3, q * 2, q * 2 + 3, q * 2 + 2], q * 6);
      }
      const handles: number[] = [];
      const deck = w.createCollider(RAPIER.ColliderDesc.trimesh(v, idx, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES).setTranslation(bx, by, bz).setCollisionGroups(grp).setFriction(1));
      physics.tag(deck, { kind: 'road', material: 'asphalt', data: { knot: k.key } });
      out.push(deck);
      handles.push(deck.handle);
      // a slab under the surface (things falling from below / the side hit concrete, not a sheet)
      {
        const dx = r.x[i1] - r.x[i0], dz = r.z[i1] - r.z[i0], dy = r.y[i1] - r.y[i0];
        const hl = len2(dx, dz);
        const yaw = Math.atan2(dx, dz), pitch = Math.atan2(dy, hl);
        _e.set(-pitch, yaw, 0, 'YXZ');
        _q.setFromEuler(_e);
        const cx = (r.x[i0] + r.x[i1]) / 2 - o.x, cy = (r.y[i0] + r.y[i1]) / 2, cz = (r.z[i0] + r.z[i1]) / 2 - o.z;
        const slab = w.createCollider(
          RAPIER.ColliderDesc.cuboid(hw * 0.92, KNOT.thick * 0.42, hl / 2).setTranslation(cx, cy - KNOT.thick * 0.55, cz).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp),
        );
        physics.tag(slab, { kind: 'staticProp', material: 'concrete', data: { knot: k.key } });
        out.push(slab);
        handles.push(slab.handle);
        const sm = ((i0 + i1) / 2) * r.ds;
        const gore = sm < KNOT.gore || (r.cutB !== null && r.L - sm < KNOT.gore);
        for (const sd of [-1, 1]) {
          if (sd < 0 && gore) continue; // the gore: open toward the carriageway
          // parapet along the chord of the piece's outer side
          const lx = -r.tz[i0] * sd * (hw - 0.17), lz = r.tx[i0] * sd * (hw - 0.17);
          const lx1 = -r.tz[i1] * sd * (hw - 0.17), lz1 = r.tx[i1] * sd * (hw - 0.17);
          const ax = r.x[i0] + lx - o.x, az = r.z[i0] + lz - o.z, ex = r.x[i1] + lx1 - o.x, ez = r.z[i1] + lz1 - o.z;
          const pl = len2(ex - ax, ez - az);
          const pyaw = Math.atan2(ex - ax, ez - az);
          _e.set(-pitch, pyaw, 0, 'YXZ');
          _q.setFromEuler(_e);
          const pc = w.createCollider(
            RAPIER.ColliderDesc.cuboid(0.2, ph / 2, pl / 2 + 0.1).setTranslation((ax + ex) / 2, cy + ph / 2, (az + ez) / 2).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp).setFriction(0.4),
          );
          physics.tag(pc, { kind: 'staticProp', material: 'concrete', data: { knot: k.key, parapet: 1, ramp: rr.idx, piece: p, side: sd } });
          out.push(pc);
          handles.push(pc.handle);
          const pk = p * 2 + (sd < 0 ? 0 : 1);
          rr.parCol[pk] = pc.handle;
          if (rr.punched[pk]) pc.setEnabled(false);
        }
      }
      rr.h?.bindColliders?.(p, handles);
    }
    // piers standing under these pieces
    const h = rr.h;
    for (let q = 0; q < rr.nPier; q++) {
      const pi = r.piers[q];
      if (pi < p0 || pi > p1 || (pi === p1 && p1 !== rr.nDeck)) continue;
      const si = rr.nDeck + q;
      if (!h?.segment?.(si, _seg)) continue;
      const c = w.createCollider(
        RAPIER.ColliderDesc.cuboid(Math.max(0.6, _seg.half.x * 0.6), _seg.half.y, Math.max(0.6, _seg.half.z * 0.6))
          .setTranslation(_seg.center.x, _seg.center.y, _seg.center.z)
          .setRotation({ x: _seg.quat.x, y: _seg.quat.y, z: _seg.quat.z, w: _seg.quat.w })
          .setCollisionGroups(grp),
      );
      physics.tag(c, { kind: 'staticProp', material: 'concrete', data: { knot: k.key, pier: 1 } });
      out.push(c);
      h.bindColliders?.(si, [c.handle]);
    }
    return out;
  }

  // ───────────────────────────── traffic + nav ─────────────────────────────
  private syncTraffic(k: KnotRt, hw: Highways | null): void {
    if (!k.nearReady) return;
    const tr = this.traffic();
    const o = this.ctx.origin.offset;
    if (tr) {
      for (const rr of k.ramps) {
        const r = rr.ramp;
        if (!rr.road && r.cutB) {
          rr.road = !!tr.net.addKnotRoad(rr.key, k.key, r.x, r.y, r.z, r.n, r.ds, r.lanes, KNOTS.rampKmh / 3.6, r.cutA, r.cutB, KNOTS.dens);
          rr.closDirty = true;
        }
        if (rr.road && rr.closDirty) {
          rr.closDirty = false;
          const ranges: number[] = [];
          let any = false;
          for (let p = 0; p < rr.nDeck; p++) {
            if (!rr.down[p]) continue;
            any = true;
            ranges.push(r.points[p] * r.ds - 24, r.points[p + 1] * r.ds + 24);
          }
          rr.closed = any;
          tr.net.setKnotClosures(rr.key, ranges);
        }
      }
    }
    if (!hw) return;
    const list: Parameters<Highways['syncKnotEdges']>[0][number][] = [];
    for (const rr of k.ramps) {
      const r = rr.ramp;
      if (!r.cutB) continue;
      if (!rr.navAbs.length) {
        for (let i = 0; i <= r.n; i += i + 5 < r.n ? 5 : Math.max(1, r.n - i)) {
          rr.navAbs.push(r.x[i], r.y[i], r.z[i]);
          rr.nav.push({ x: 0, y: 0, z: 0 });
          if (i === r.n) break;
        }
      }
      for (let q = 0; q < rr.nav.length; q++) {
        const p = rr.nav[q];
        p.x = rr.navAbs[q * 3] - o.x;
        p.y = rr.navAbs[q * 3 + 1];
        p.z = rr.navAbs[q * 3 + 2] - o.z;
      }
      const route = k.topo.arms[r.from].edge;
      list.push({ key: r.key, route, cutA: r.cutA, cutB: r.cutB, pts: rr.nav, kmh: KNOTS.rampKmh, lanes: r.lanes, width: r.width, closed: rr.closed || rr.down.some((d) => d === 1) });
    }
    try {
      hw.syncKnotEdges(list);
    } catch (err) {
      reportError('[knots] nav edges failed', err);
    }
  }

  // ───────────────────────────── unload ─────────────────────────────
  private unnear(k: KnotRt): void {
    k.near = false;
    k.nearReady = false;
    for (const rr of k.ramps) {
      for (const id of rr.colIds) this.ctx.colliders?.remove(id);
      rr.colIds.length = 0;
      for (let i = 0; i < rr.slot.length; i++) this.freeStand(rr, i);
      try {
        rr.h?.unregister();
      } catch {
        /* D03 gone */
      }
      rr.h = null;
    }
    for (let i = this.pend.length - 1; i >= 0; i--) if (this.pend[i].k === k) this.pend.splice(i, 1);
    this.traffic()?.net.removeKnotRoads(k.key);
    k.ramps = [];
    if (k.mesh) {
      k.mesh.removeFromParent();
      k.mesh.geometry.dispose();
      k.mesh = null;
    }
    k.geo = null;
    k.orig = null;
    k.fallen = 0;
    k.levelsDown = 0;
    k.stage = 0;
    k.barricadeDown = false;
    this.farDirty = true;
  }

  private unload(k: KnotRt): void {
    for (let i = this.jobs.length - 1; i >= 0; i--) if (this.jobs[i].k === k && i > 0) this.jobs.splice(i, 1);
    if (this.jobs[0]?.k === k) {
      k.near = false; // the running job notices and stops
      return;
    }
    if (k.near || k.mesh) this.unnear(k);
    this.knots.delete(k.key);
    this.list = [...this.knots.values()];
    this.farDirty = true;
  }

  // ───────────────────────────── far silhouettes ─────────────────────────────
  private rebuildFar(): void {
    this.farDirty = false;
    const parts: { pos: Float32Array; col: Float32Array; ax: number; az: number }[] = [];
    for (const k of this.knots.values()) {
      if (!k.far || k.mesh) continue;
      parts.push({ pos: k.far.pos, col: k.far.col, ax: Math.round(k.topo.x), az: Math.round(k.topo.z) });
    }
    if (this.farMesh) {
      this.farMesh.removeFromParent();
      this.farMesh.geometry.dispose();
      this.farMesh = null;
    }
    if (!parts.length) return;
    const ax = parts[0].ax, az = parts[0].az;
    let nv = 0;
    for (const p of parts) nv += p.pos.length;
    const pos = new Float32Array(nv), col = new Float32Array(nv);
    let off = 0;
    for (const p of parts) {
      const dx = p.ax - ax, dz = p.az - az;
      for (let i = 0; i < p.pos.length; i += 3) {
        pos[off + i] = p.pos[i] + dx;
        pos[off + i + 1] = p.pos[i + 1];
        pos[off + i + 2] = p.pos[i + 2] + dz;
      }
      col.set(p.col, off);
      off += p.pos.length;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, farMaterial());
    const o = this.ctx.origin.offset;
    m.position.set(ax - o.x, 0, az - o.z);
    m.frustumCulled = false;
    m.userData.owner = NAME;
    m.name = 'knots.far';
    m.visible = !this.hidden;
    this.ctx.engine.scene.add(m);
    this.farMesh = m;
  }

  // ───────────────────────────── the Ramp to Nowhere ─────────────────────────────
  private nearLipCheck(dt: number): void {
    void dt;
    const ctx = this.ctx;
    this.nearLip = null;
    const f = ctx.control?.active?.focus;
    if (!f || ctx.game.state !== 'driving') return;
    const o = ctx.origin.offset;
    const L = this.list;
    for (let q = 0; q < L.length; q++) {
      const k = L[q];
      const lip = k.model?.lip;
      if (!lip || !k.nearReady || k.dist > 2200) continue;
      const lx = lip.x - o.x, lz = lip.z - o.z;
      const d = len2(f.x - lx, f.z - lz);
      // barricade (~60 m before the lip): smash it at speed
      const b = k.geo?.barricade;
      if (b && !k.barricadeDown && len2(f.x - (b.x - o.x), f.z - (b.z - o.z)) < 4.5 && Math.abs(f.y - b.y) < 3) {
        const ch = ctx.vehicle?.chassis;
        let v = 0;
        if (ch && ctx.game.mode === 'car') {
          const lv = ch.linvel(_lv as never) as unknown as THREE.Vector3;
          v = len2(lv.x, lv.z);
        }
        if (v > KNOTS.barricadeV || ctx.game.mode !== 'car') this.barricade(k, true);
      }
      if (d < 600 && f.y > lip.y - 25) this.nearLip = k;
      // launch assist: hold ≥ 160 km/h toward the lip, a lift at the edge
      if (this.assist && ctx.game.mode === 'car' && d < 420) {
        const ch = ctx.vehicle?.chassis;
        if (!ch) continue;
        const lv = ch.linvel(_lv as never) as unknown as THREE.Vector3;
        const along = lv.x * lip.dx + lv.z * lip.dz;
        const toLip = (lx - f.x) * lip.dx + (lz - f.z) * lip.dz;
        if (toLip > 0 && along > 8 && along < 44.5) ch.setLinvel({ x: lv.x + lip.dx * (44.5 - along) * 0.08, y: lv.y, z: lv.z + lip.dz * (44.5 - along) * 0.08 }, true);
        if (toLip < 2 && toLip > -6 && !this.assistKick) {
          this.assistKick = true;
          ch.setLinvel({ x: lv.x, y: lv.y + 5, z: lv.z }, true);
          ctx.events.emit('toast', { text: '🚀 OFF THE RAMP TO NOWHERE', ms: 1800 });
        }
        if (toLip < -40) this.assist = false;
      }
    }
  }

  private barricade(k: KnotRt, down: boolean): void {
    const b = k.geo?.barricade;
    if (!b || !k.geo) return;
    k.barricadeDown = down;
    this.hideRange(k, b.v0, b.v1, down);
    if (!down) return;
    const o = this.ctx.origin.offset;
    _v.set(b.x - o.x, b.y, b.z - o.z);
    try {
      this.ctx.damage?.debris.burst(_v, { count: 14, size: 0.45, look: 'wood', color: 0xff5a10, speed: 9 });
      this.ctx.fx.dust(_v, 0.8);
    } catch {
      /* */
    }
    this.ctx.events.emit('toast', { text: '🚧 ROAD CLOSED · not for you', ms: 1600 });
  }

  // ───────────────────────────── commands API ─────────────────────────────
  /** `knot go …` far away: put the car on the knot once it has streamed in (gives up after 45 s). */
  armGo(key: string, what: 'ramp' | 'seaview' | 'deck'): void {
    this.pendingGo = { key, what, until: this.clock + 45 };
  }

  /** Nearest knot (built or known) to the focus; hero = Seaview. */
  pick(which: string): KnotRt | null {
    if (which === 'seaview' || which === 'hero' || which === 'ramp') {
      const k = this.knots.get('jCE');
      if (k || which !== 'ramp') return k ?? null;
    }
    let best: KnotRt | null = null;
    for (const k of this.knots.values()) if (!best || k.dist < best.dist) best = k;
    return best;
  }

  /** Place the car (behind a fade): on the Ramp to Nowhere ~420 m before the lip / on the top deck / at the node. */
  go(k: KnotRt, what: 'ramp' | 'seaview' | 'deck'): string {
    const ctx = this.ctx;
    const m = k.model;
    if (!m) return 'error: that knot is not built yet';
    let r: KnotRamp | undefined;
    let i = 0;
    if (what === 'ramp') {
      r = m.ramps.find((q) => q.kind === 'nowhere');
      if (r) i = Math.max(0, r.n - Math.round(420 / r.ds));
    } else {
      r = [...m.ramps].filter((q) => q.kind !== 'nowhere').sort((a, b) => b.level - a.level)[0];
      if (r) i = Math.round(r.n * 0.35);
    }
    if (!r) return 'error: no ramp';
    const rr = r;
    const place = () => {
      const yaw = Math.atan2(rr.tx[i], rr.tz[i]);
      const hd = blankHandoff();
      const oo = ctx.origin.offset;
      hd.position.set(rr.x[i] - oo.x, rr.y[i] + 0.9, rr.z[i] - oo.z);
      hd.yaw = yaw;
      hd.grounded = false; // on the deck (grounded = the lowest surface: the road under the knot)
      hd.agl = 0;
      hd.velocity.set(0, 0, 0);
      ctx.control.place(hd);
      ctx.fx.clearAll();
      if (what === 'ramp') this.assist = false;
    };
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.mode === 'plane') ctx.planes.backToCar();
    else if (ctx.game.mode !== 'car') void ctx.control.become('car');
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      try {
        place();
      } catch (err) {
        reportError('[knots] go failed', err);
      }
    };
    ctx.ui.fade(once);
    window.setTimeout(once, 1500);
    const lv = rr.kind === 'nowhere' ? `the Ramp to Nowhere, ${Math.round(rr.y[rr.n] - k.topo.y)} m up, 420 m before its lip` : `level ${rr.level} (${Math.round(rr.y[i] - k.topo.y)} m up)`;
    return `🏗️ ${k.topo.name}: on ${lv}`;
  }

  /** Charge every pier of the top level (or of level n), 0.4 s apart: the top decks drop onto the ones below and the
   *  cascade takes it from there. Returns how many. */
  collapse(k: KnotRt, level = -1): number {
    if (!k.nearReady) return 0;
    let lv = level;
    if (lv < 0) {
      lv = -1;
      for (const rr of k.ramps) if (rr.nPier) lv = Math.max(lv, rr.ramp.level);
    }
    let n = 0;
    for (const rr of k.ramps) {
      if (rr.ramp.level !== lv || !rr.h) continue;
      for (let q = 0; q < rr.nPier; q++) {
        const si = rr.nDeck + q;
        if (!rr.h.alive(si)) continue;
        const t = this.clock + 0.2 + n * KNOTS.chargeGap;
        this.pend.push({ k, rr, i: si, t });
        n++;
      }
    }
    if (n) this.ctx.events.emit('toast', { text: `🧨 ${k.topo.name}: ${n} piers of level ${lv} charged`, ms: 2200 });
    return n;
  }

  /** Rebuild every knot (D03 restore). */
  restoreAll(): number {
    let n = 0;
    for (const k of this.knots.values())
      for (const rr of k.ramps)
        if (rr.h?.broken) {
          rr.h.restore();
          n++;
        }
    this.pend.length = 0;
    return n;
  }

  /** Rush hour: jams on every ramp of a knot. */
  rush(k: KnotRt): number {
    const tr = this.traffic();
    if (!tr || !k.nearReady) return 0;
    let placed = 0;
    for (const rr of k.ramps) {
      const road = tr.net.roadByKey(rr.key);
      if (!road) continue;
      for (const lane of road.lanes) {
        for (let p = road.L - 30; p > 30; p -= 9 + Math.random() * 4) {
          const kind = Math.floor(Math.random() * 6);
          if (tr.sim.spawnAt(lane, p, kind, 2 + Math.random() * 4, 1.2) >= 0) placed++;
        }
      }
    }
    return placed;
  }

  /** Cars currently on knot ramps. */
  carsOnDecks(): number {
    const tr = this.traffic();
    if (!tr) return 0;
    let n = 0;
    for (const k of this.knots.values())
      for (const rr of k.ramps) {
        const road = tr.net.roadByKey(rr.key);
        if (road) for (const l of road.lanes) n += l.n;
      }
    return n;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel(NAME);
    for (const k of [...this.knots.values()]) {
      if (k.near || k.mesh) this.unnear(k);
    }
    this.knots.clear();
    this.list = [];
    if (this.farMesh) {
      this.farMesh.removeFromParent();
      this.farMesh.geometry.dispose();
    }
    if (this.stand) {
      this.stand.removeFromParent();
      this.stand.geometry.dispose();
    }
    this.marks.clearAll();
    this.ctx.game.holdTimeScale(NAME, null);
  }
}

// ───────────────────────────── materials / geometry ─────────────────────────────
/** The near deck material: vertex colours, flat, double-sided; SODIUM vertices glow (more at night); W04 squash. */
function deckMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('knots.deck', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.9, metalness: 0, side: THREE.DoubleSide });
    m.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
#ifdef USE_COLOR
  if (vColor.r > 0.99 && vColor.b < 0.21 && vColor.g > 0.55 && vColor.g < 0.65) totalEmissiveRadiance += vec3(1.0, 0.56, 0.16) * (0.25 + 3.2 * uNight);
#endif`,
      );
    };
    m.customProgramCacheKey = () => 'knots.deck';
    patchChainMaterial(m, 'knots.deck'); // declares uNight + the far squash + W04 haze
    return m;
  });
}

function farMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('knots.far', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 1, metalness: 0, side: THREE.DoubleSide });
    patchChainMaterial(m, 'knots.far');
    return m;
  });
}

/** Unit box (−0.5 … 0.5) with an asphalt top, concrete sides (non-indexed, position + colour). */
function unitBox(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  const n = g.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  // BoxGeometry face order: +x, −x, +y, −y, +z, −z (6 vertices each, non-indexed)
  for (let v = 0; v < n; v++) {
    const face = Math.floor(v / 6);
    const c = face === 2 ? [0.09, 0.095, 0.11] : face === 3 ? [0.42, 0.41, 0.43] : [0.66, 0.63, 0.58];
    col.set(c, v * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

void GLOBAL_UNIFORMS;
