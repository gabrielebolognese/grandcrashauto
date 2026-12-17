import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import { reportError } from '../../core/debugOverlay';
import { ICECFG, range } from './config';
import { Front, PS, type FrontHost, type FrontMem, type Piece } from './Front';
import { cellSeed, drain, EGG_KINDS, EGG_NAMES, layoutJob, naturalId, toShore, type EggKind, type FrontDef } from './gen';
import { makeClearMaterial, makeCrackMaterial, makeIceMaterial } from './material';
import { crackleSound, crackSound, groanSound, roarSound } from './sound';

/**
 * E06 · the ice system: streams glacier fronts around the focus (the arctic lattice + raised ones), builds them in
 * ≤ 2 ms slices (ctx.tasks 'ice'), runs the calving / iceberg / shelf-collapse moments, ambient calving in the arctic,
 * the tier caps (physical bergs → kinematic floes → sink), restore, and the video-maker commands.
 */

declare module '../../core/events' {
  interface GameEvents {
    /** E06: a column calved into the sea / a shelf broke up. LOCAL position, volume m³. */
    iceBreak: { kind: 'calve' | 'shelf'; position: THREE.Vector3; volume: number };
  }
}

export interface IceApi {
  calve(target?: string, count?: number): string;
  collapse(target?: string): string;
  raise(o?: { shelf?: boolean; egg?: EggKind | null }): string;
  status(): IceStatus;
}

export interface IceStatus {
  fronts: number;
  known: number;
  shelves: number;
  bergs: number;
  physical: number;
  floes: number;
  collapsing: number;
  secretFound: number;
}

interface Timer {
  at: number;
  fn: () => void;
}

const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _vel = new THREE.Vector3();
const PIECES: Piece[] = [];
const ABS = { x: 0, z: 0, y: 0 };

export class IceSystem implements FeatureSystem, FrontHost, IceApi {
  readonly name = 'ice';
  material!: THREE.MeshStandardMaterial;
  crackMaterial!: THREE.ShaderMaterial;
  clearMaterial!: THREE.MeshStandardMaterial;
  readonly fronts = new Map<string, Front>();
  /** layouts done (null = the cell has no front after all) */
  readonly defs = new Map<string, FrontDef | null>();
  readonly raised: FrontDef[] = [];
  readonly secrets: { id: string; name: string; ax: number; az: number }[] = [];
  private memo = new Map<string, FrontMem>();
  private job: Generator<void, void> | null = null;
  private jobQueued = false;
  private scanAt = -99;
  private lastX = NaN;
  private lastZ = NaN;
  private keep = new Map<string, number>();
  /** fronts as an array (no Map iterator per frame) */
  private flist: Front[] = [];
  private listDirty = false;
  private bergs: { f: Front; p: Piece }[] = [];
  private timers: Timer[] = [];
  private time = 0;
  private ambientT = 60;
  private slowAt = -99;
  private offs: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {}

  init(): void {
    this.material = makeIceMaterial(this.ctx);
    this.crackMaterial = makeCrackMaterial();
    this.clearMaterial = makeClearMaterial();
    this.warm();
    // ?icetest: the whole chain after autostart (a raised glacier with a shelf + a secret, the collapse, calvings)
    if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('icetest')) {
      const run = (c: string) => {
        try {
          console.info(`[icetest] ${c} → ${this.ctx.commands.exec(c)}`);
        } catch (err) {
          reportError(`[icetest] ${c}`, err);
        }
      };
      this.later(2, () => run('glacier raise shelf ufo'));
      this.later(3, () => run('glacier goto shelf air 260'));
      this.later(8, () => run('shelf collapse nearest'));
      this.later(11, () => run('calve nearest 4'));
      this.later(30, () => run('glacier status'));
    }
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        this.restoreAll();
      }),
      ev.on('physicsBudget.cleanup', () => this.cleanup()),
    );
  }

  /** Hidden opt-in warm-up meshes (drawn in the boot warm frames): the batched ice program (+ colour texture,
   *  shadow depth), the crack ribbons and the clear-ice block compile behind the loading bar, not at the first crack. */
  private warmObjs: THREE.Object3D[] = [];
  private warm(): void {
    const scene = this.ctx.engine.scene;
    const g = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(g.getAttribute('position').count * 3).fill(1), 3));
    const b = new THREE.BatchedMesh(1, g.getAttribute('position').count, 0, this.material);
    b.addInstance(b.addGeometry(g));
    b.setColorAt(0, new THREE.Vector4(1, 1, 1, 1));
    b.castShadow = true;
    g.dispose();
    const cg = new THREE.BufferGeometry();
    cg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    cg.setAttribute('aT', new THREE.BufferAttribute(new Float32Array(3), 1));
    cg.setAttribute('aL', new THREE.BufferAttribute(new Float32Array(3), 1));
    const c = new THREE.Mesh(cg, this.crackMaterial);
    const s = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), this.clearMaterial);
    for (const o of [b, c, s]) {
      o.visible = false;
      o.frustumCulled = false;
      o.userData.warmup = true;
      o.userData.noOriginShift = true;
      o.userData.owner = 'ice';
      o.position.set(0, -5000, 0);
      scene.add(o);
      this.warmObjs.push(o);
    }
  }

  // ─────────────────────────────── FrontHost ───────────────────────────────

  mem(id: string): FrontMem {
    let m = this.memo.get(id);
    if (!m) {
      m = { calved: new Set(), shelfGone: false, secretFound: false, secretAbs: null };
      this.memo.set(id, m);
    }
    return m;
  }

  cellsWanted(): number {
    const l = this.ctx.quality.level;
    return l === 'high' ? ICECFG.cells.high : l === 'low' ? ICECFG.cells.low : ICECFG.cells.medium;
  }

  physCellsWanted(): number {
    const l = this.ctx.quality.level;
    const n = l === 'high' ? ICECFG.cellsPhysHigh : l === 'low' ? ICECFG.cellsPhysLow : ICECFG.cellsPhysMedium;
    return this.ctx.quality.isMobile ? Math.min(n, 4) : n;
  }

  private bergCap(): number {
    const l = this.ctx.quality.level;
    const n = l === 'high' ? ICECFG.bergsHigh : l === 'low' ? ICECFG.bergsLow : ICECFG.bergsMedium;
    return this.ctx.quality.isMobile ? Math.min(n, 3) : n;
  }

  playerLocal(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    return out.copy(f);
  }

  private camDist(p: THREE.Vector3): number {
    return this.ctx.engine.camera.position.distanceTo(p);
  }

  onCalve(f: Front, p: Piece, phase: 'crack' | 'fall'): void {
    const ctx = this.ctx;
    const s = f.def.seracs[p.idx];
    if (phase === 'crack') {
      f.toWorld(f.frameToMesh(s.u, s.y1, s.v0, _p), _v);
      crackSound(ctx, _v, 0.6 + Math.min(1.2, p.vol / 120000));
      ctx.fx.dust(_v, 2.2, 0xf2f8ff);
      ctx.damage?.debris.burst(_v, { count: 6, size: 1.6, look: 'ice', speed: 6 });
      const d = this.camDist(_v);
      if (d < 4000) ctx.cameraRig.shake(0.12 * (1 - d / 4000), 0.5);
      f.toWorld(p.rest, _v);
      groanSound(ctx, _v, 4 + p.dur);
      try {
        ctx.director?.request({ position: _v.clone(), kind: 'calving', prefer: 'wide', duration: 6, predictedAt: p.dur + 5.5, radius: s.y1 - s.y0 });
      } catch {
        /* director optional */
      }
      return;
    }
    // ── the fall: splash, roar, wave, shake ──
    const vol = p.vol;
    const big = Math.min(1, vol / 150000);
    // the top of the column, where it slaps the water
    _v.set(0, p.half.y * 0.8, 0).applyQuaternion(p.q).add(p.pos);
    f.toWorld(_v, _p);
    _p.y = f.def.level;
    const vtop = p.omega * p.half.y * 2;
    const c = Math.cos(f.def.yaw);
    const sn = Math.sin(f.def.yaw);
    _vel.set(sn * vtop * 0.6, -vtop, c * vtop * 0.6);
    const size = Math.min(130, Math.cbrt(vol) * 1.6);
    if (ctx.fx.waterImpact) ctx.fx.waterImpact({ position: _p, velocity: _vel, size, cls: 'huge', energy: 0.5 * vol * 917 * vtop * vtop, source: 'ice.calve' });
    else ctx.fx.splash?.({ position: _p, velocity: _vel, size });
    ctx.fx.mist?.(_p, _vel.set(sn * 6, 10, c * 6), size * 0.8);
    roarSound(ctx, _p, big);
    const d = this.camDist(_p);
    if (d < 5000) ctx.cameraRig.shake(Math.max(0.15, 0.7 * (1 - d / 5000) * (0.4 + big)), 1.6);
    if (d < 1600 && this.time - this.slowAt > 15) {
      this.slowAt = this.time;
      ctx.game.slowMo(0.45, 1.3);
    }
    // the wave (E04)
    const ts = ctx.features.tsunami;
    if (ts) {
      try {
        ts.spawn({ x: _p.x + sn * 40, z: _p.z + c * 40, A0: range(ICECFG.waveA0, big), R0: 40, source: 'ice.calve' });
      } catch (err) {
        reportError('[ice] tsunami.spawn failed', err);
      }
    }
    ctx.events.emit('iceBreak', { kind: 'calve', position: _p.clone(), volume: vol });
    // 3 calvings within 60 s on a front with a shelf: the shelf goes too
    f.calveTimes.push(this.time);
    while (f.calveTimes.length && this.time - f.calveTimes[0] > 60) f.calveTimes.shift();
    if (f.calveTimes.length >= ICECFG.calvesForShelf && !f.collapsing && f.cells.length) this.later(1.5, () => f.collapse(null));
  }

  onBerg(f: Front, p: Piece): void {
    this.bergs.push({ f, p });
    this.enforceCaps();
  }

  private enforceCaps(): void {
    // drop stale entries
    for (let i = this.bergs.length - 1; i >= 0; i--) {
      const b = this.bergs[i];
      if (!b.f.mesh || b.p.state === PS.Gone || b.p.state === PS.Sink) this.bergs.splice(i, 1);
    }
    let phys = 0;
    for (const b of this.bergs) if (b.p.state === PS.Berg) phys++;
    const cap = this.bergCap();
    for (let i = 0; i < this.bergs.length && phys > cap; i++) {
      const b = this.bergs[i];
      if (b.p.state !== PS.Berg) continue;
      b.f.demote(b.p);
      phys--;
    }
    let n = this.bergs.length;
    for (let i = 0; i < this.bergs.length && n > ICECFG.bergsTotal; i++) {
      this.bergs[i].f.sink(this.bergs[i].p);
      n--;
    }
  }

  onCollapse(f: Front, at: THREE.Vector3): void {
    const ctx = this.ctx;
    const n = f.cells.length;
    crackSound(ctx, at, 2);
    crackleSound(ctx, at, Math.min(40, n), 4);
    const d = this.camDist(at);
    if (d < 6000) ctx.cameraRig.shake(Math.max(0.2, 0.9 * (1 - d / 6000)), 2.5);
    if (d < 3000 && this.time - this.slowAt > 10) {
      this.slowAt = this.time;
      ctx.game.slowMo(0.4, 1.8);
    }
    try {
      ctx.director?.request({ position: at.clone(), kind: 'shelf', prefer: 'wide', duration: 6, radius: 600, score: 9 });
    } catch {
      /* optional */
    }
    const sh = f.def.shelf!;
    const area = (sh.u1 - sh.u0) * (sh.v1 - sh.v0);
    ctx.events.emit('iceBreak', { kind: 'shelf', position: at.clone(), volume: area * (sh.y1 - sh.y0) });
    ctx.events.emit('toast', { text: `🧊 ${f.def.name}: the ice shelf is breaking up!`, ms: 2600 });
    const wave = new THREE.Vector3();
    f.toWorld(f.frameToMesh((sh.u0 + sh.u1) / 2, f.def.level, (sh.v0 + sh.v1) / 2, wave), wave);
    this.later(1.5, () => {
      const ts = ctx.features.tsunami;
      if (!ts) return;
      try {
        ts.spawn({ x: wave.x, z: wave.z, A0: range(ICECFG.shelfWaveA0, Math.min(1, n / 60)), R0: Math.min(600, (sh.v1 - sh.v0) * 0.3), source: 'ice.shelf' });
      } catch (err) {
        reportError('[ice] tsunami.spawn failed', err);
      }
    });
    // splashes along the seaward edge as the floes drop and rock
    for (let k = 0; k < 6; k++) {
      this.later(1.2 + k * 0.5, () => {
        if (!f.mesh) return;
        const u = sh.u0 + (sh.u1 - sh.u0) * Math.random();
        const v = sh.v0 + (sh.v1 - sh.v0) * (0.2 + 0.8 * Math.random());
        f.toWorld(f.frameToMesh(u, f.def.level, v, _p), _p);
        if (ctx.fx.waterImpact) ctx.fx.waterImpact({ position: _p, velocity: _vel.set(0, -25, 0), size: 20, cls: 'big', source: 'ice.shelf', events: false });
        else ctx.fx.splash?.({ position: _p, velocity: _vel.set(0, -25, 0), size: 12 });
      });
    }
  }

  onSecret(f: Front, p: Piece): void {
    const m = this.mem(f.def.id);
    m.secretFound = true;
    f.toWorld(p.pos, _v);
    const off = this.ctx.origin.offset;
    m.secretAbs = { x: _v.x + off.x, z: _v.z + off.z };
    const kind = f.def.egg ?? 'ufo';
    const name = `${EGG_NAMES[kind]} (${f.def.name})`;
    if (!this.secrets.some((s) => s.id === f.def.id)) this.secrets.push({ id: f.def.id, name, ax: m.secretAbs.x, az: m.secretAbs.z });
    this.ctx.events.emit('toast', { text: `❄️ Something was frozen in the ice for a very long time… ${EGG_NAMES[kind]}!`, ms: 4200 });
    crackSound(this.ctx, _v, 1.4);
    try {
      this.ctx.director?.request({ position: _v.clone(), kind: 'secret', prefer: 'wide', duration: 6, predictedAt: 4, radius: 80, score: 8 });
    } catch {
      /* optional */
    }
  }

  private later(s: number, fn: () => void): void {
    this.timers.push({ at: this.time + s, fn });
  }

  // ─────────────────────────────── streaming ───────────────────────────────

  private readonly fAbs = { x: 0, z: 0 };
  focusAbs(): { x: number; z: number } {
    const f = this.playerLocal(_v);
    const o = this.ctx.origin.offset;
    this.fAbs.x = f.x + o.x;
    this.fAbs.z = f.z + o.z;
    return this.fAbs;
  }

  private *scanJob(fx: number, fz: number): Generator<void, void> {
    const C = ICECFG.cell;
    const R = ICECFG.scanRadius;
    const seed = CONFIG.game.seed;
    const i0 = Math.floor((fx - R) / C);
    const i1 = Math.floor((fx + R) / C);
    const j0 = Math.floor((fz - R) / C);
    const j1 = Math.floor((fz + R) / C);
    const want: FrontDef[] = [];
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const s = cellSeed(i, j, seed);
        yield;
        if (!s) continue;
        const dd = Math.sqrt((s.x - fx) ** 2 + (s.z - fz) ** 2);
        if (dd > ICECFG.buildRadius) continue;
        const id = naturalId(i, j);
        if (!this.defs.has(id)) {
          const def = yield* layoutJob({ id, natural: true, x: s.x, z: s.z, nx: s.nx, nz: s.nz, hash: s.hash, seed });
          this.defs.set(id, def);
        }
        const def = this.defs.get(id);
        if (def) want.push(def);
      }
    }
    for (const def of this.raised) if (Math.sqrt((def.ax - fx) ** 2 + (def.az - fz) ** 2) <= ICECFG.buildRadius) want.push(def);
    for (const def of want) {
      let f = this.fronts.get(def.id);
      if (!f) {
        f = new Front(def, this);
        this.fronts.set(def.id, f);
        this.listDirty = true;
      }
      while (!f.step()) yield;
    }
  }

  private pump(): boolean {
    const j = this.job;
    if (!j) return true;
    try {
      if (j.next().done) {
        this.job = null;
        return true;
      }
    } catch (err) {
      reportError('[ice] scan failed', err);
      this.job = null;
      return true;
    }
    return false;
  }

  private dropFar(fx: number, fz: number): void {
    for (const [id, f] of this.fronts) {
      const d = Math.sqrt((f.def.ax - fx) ** 2 + (f.def.az - fz) ** 2);
      if (d <= ICECFG.dropRadius || (this.keep.get(id) ?? -1) > this.time) continue;
      if (!f.built && f.job) continue; // the scan is building it
      f.dispose();
      this.fronts.delete(id);
      this.listDirty = true;
    }
  }

  // ─────────────────────────────── loop ───────────────────────────────

  fixedUpdate(dt: number): void {
    for (let i = 0; i < this.flist.length; i++) if (this.flist[i].built) this.flist[i].fixedUpdate(dt);
  }

  update(dt: number): void {
    this.time += dt;
    const ctx = this.ctx;
    // timers
    for (let i = this.timers.length - 1; i >= 0; i--) {
      if (this.timers[i].at > this.time) continue;
      const t = this.timers[i];
      this.timers.splice(i, 1);
      try {
        t.fn();
      } catch (err) {
        reportError('[ice] timer', err);
      }
    }
    // scan
    const fa = this.focusAbs();
    const moved = !(Math.abs(fa.x - this.lastX) < 600 && Math.abs(fa.z - this.lastZ) < 600);
    if (!this.job && (this.time - this.scanAt > 1.5 || moved)) {
      this.scanAt = this.time;
      this.lastX = fa.x;
      this.lastZ = fa.z;
      this.dropFar(fa.x, fa.z);
      this.job = this.scanJob(fa.x, fa.z);
      if (!this.jobQueued) {
        this.jobQueued = true;
        ctx.tasks.enqueue('ice', () => {
          const done = this.pump();
          if (done) this.jobQueued = false;
          return done;
        });
      }
    }
    if (this.listDirty) {
      this.listDirty = false;
      this.flist.length = 0;
      for (const f of this.fronts.values()) this.flist.push(f);
    }
    for (let i = 0; i < this.flist.length; i++) if (this.flist[i].built) this.flist[i].update(dt);
    // ambient calving (arctic fronts near you)
    if ((this.ambientT -= dt) <= 0) {
      this.ambientT = range(ICECFG.ambient, Math.random());
      const pl = this.playerLocal(_p);
      let best: Front | null = null;
      let bd = ICECFG.ambientReach;
      for (let i = 0; i < this.flist.length; i++) {
        const f = this.flist[i];
        if (!f.built || !f.def.natural || !f.mesh) continue;
        const d = f.mesh.position.distanceTo(pl);
        if (d < bd) {
          bd = d;
          best = f;
        }
      }
      if (best) {
        best.faceColumns(PIECES);
        if (PIECES.length) best.requestCalve(PIECES[(Math.random() * PIECES.length) | 0], 0);
      }
    }
    if (this.bergs.length) this.enforceCaps();
  }

  // ─────────────────────────────── restore / cleanup ───────────────────────────────

  restoreAll(): void {
    for (const f of this.fronts.values()) f.dispose();
    this.fronts.clear();
    this.flist.length = 0;
    this.listDirty = false;
    this.memo.clear();
    this.bergs.length = 0;
    this.secrets.length = 0;
    this.timers.length = 0;
    this.job?.return(undefined);
    this.job = null;
    this.scanAt = -99;
  }

  private cleanup(): void {
    for (const b of this.bergs) b.f.sink(b.p);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.restoreAll();
    this.ctx.tasks.cancel('ice');
    for (const o of this.warmObjs) {
      o.removeFromParent();
      if (o instanceof THREE.BatchedMesh) o.dispose();
      else if (o instanceof THREE.Mesh) o.geometry.dispose();
    }
    this.warmObjs.length = 0;
    this.material?.dispose();
    this.crackMaterial?.dispose();
    this.clearMaterial?.dispose();
  }

  // ─────────────────────────────── targets (commands, god menu, places) ───────────────────────────────

  private nearestBuilt(pred: (f: Front) => boolean): Front | null {
    const pl = this.playerLocal(_p);
    let best: Front | null = null;
    let bd = Infinity;
    for (const f of this.fronts.values()) {
      if (!f.built || !f.mesh || !pred(f)) continue;
      const d = f.mesh.position.distanceTo(pl);
      if (d < bd) {
        bd = d;
        best = f;
      }
    }
    return best && bd < ICECFG.buildRadius * 1.5 ? best : null;
  }

  private nearestDef(pred: (d: FrontDef) => boolean, maxD = 60000): FrontDef | null {
    const fa = this.focusAbs();
    let best: FrontDef | null = null;
    let bd = maxD;
    const all: FrontDef[] = [...this.raised];
    for (const d of this.defs.values()) if (d) all.push(d);
    for (const d of all) {
      if (!pred(d)) continue;
      const dd = Math.sqrt((d.ax - fa.x) ** 2 + (d.az - fa.z) ** 2);
      if (dd < bd) {
        bd = dd;
        best = d;
      }
    }
    return best;
  }

  /** Build a front now (commands, arrivals): sync, kept 20 s even if the focus is far. */
  ensure(def: FrontDef): Front {
    let f = this.fronts.get(def.id);
    if (!f) {
      f = new Front(def, this);
      this.fronts.set(def.id, f);
        this.listDirty = true;
    }
    this.keep.set(def.id, this.time + 20);
    f.drain();
    return f;
  }

  raiseDef(o: { shelf?: boolean; egg?: EggKind | null } = {}): FrontDef | string {
    const fa = this.focusAbs();
    const seed = CONFIG.game.seed;
    const s = toShore(fa.x, fa.z, seed, 2500, 40);
    if (!s) return 'error: no sea shore within reach of here (open land all round)';
    const B = CONFIG.world.cityBounds;
    for (let k = 0; k < 7; k++) {
      const along = k === 0 ? 0 : (k & 1 ? 1 : -1) * Math.ceil(k / 2) * 700;
      let x = s.x + s.nz * along;
      let z = s.z - s.nx * along;
      const t = toShore(x, z, seed, 400, 12);
      if (!t) continue;
      x = t.x;
      z = t.z;
      if (x > B.minX - 500 && x < B.maxX + 500 && z > B.minZ - 500 && z < B.maxZ + 500) continue;
      const id = `gr:${this.raised.length}`;
      const hash = hash32(seed, Math.round(x), Math.round(z), 77);
      const def = drain(layoutJob({ id, natural: false, x, z, nx: t.nx, nz: t.nz, hash, seed, shelf: o.shelf, egg: o.egg }));
      if (!def) continue;
      if (o.shelf && !def.shelf) continue;
      def.name = `${def.name} (raised)`;
      this.raised.push(def);
      return def;
    }
    return 'error: the shore here is too broken for a glacier front (try another stretch of coast)';
  }

  /** Nearest front for a command: built → known → raised at the nearest shore. */
  private pick(word: string | undefined, wantShelf: boolean): Front | string {
    const ok = (d: FrontDef) => !wantShelf || (!!d.shelf && !this.mem(d.id).shelfGone);
    if (word && word !== 'nearest') {
      const d = this.raised.find((r) => r.id === word) ?? this.defs.get(word);
      if (!d) return `error: no front "${word}" (glacier list)`;
      if (!ok(d)) return `error: ${d.name} has no standing ice shelf`;
      return this.ensure(d);
    }
    const b = this.nearestBuilt((f) => ok(f.def) && (!wantShelf || !f.collapsing));
    if (b) return b;
    const d = this.nearestDef(ok, ICECFG.buildRadius * 1.5);
    if (d) return this.ensure(d);
    const r = this.raiseDef({ shelf: wantShelf || undefined });
    if (typeof r === 'string') return r;
    return this.ensure(r);
  }

  hasFrontNear(): boolean {
    return !!this.nearestBuilt(() => true);
  }

  /** LOCAL centre of the nearest built front's sea face. */
  nearestFace(out: THREE.Vector3): boolean {
    const f = this.nearestBuilt(() => true);
    if (!f) return false;
    f.faceAbs(ABS);
    const o = this.ctx.origin.offset;
    out.set(ABS.x - o.x, f.def.level + f.def.H * 0.5, ABS.z - o.z);
    return true;
  }

  // ─────────────────────────────── API ───────────────────────────────

  calve(target?: string, count = 1): string {
    const f = this.pick(target, false);
    if (typeof f === 'string') return f;
    f.faceColumns(PIECES);
    if (!PIECES.length) return `error: ${f.def.name} has no standing sea-face column left (glacier restore)`;
    // the columns nearest the camera first, staggered
    const cam = this.ctx.engine.camera.position;
    PIECES.sort((a, b) => f.toWorld(a.rest, _v).distanceToSquared(cam) - f.toWorld(b.rest, _vel).distanceToSquared(cam));
    const n = Math.max(1, Math.min(16, count | 0, PIECES.length));
    let k = 0;
    for (let i = 0; i < n; i++) if (f.requestCalve(PIECES[i], i === 0 ? 0 : -1)) k++;
    return `ok: ${k} column${k === 1 ? '' : 's'} of ${f.def.name} calving (crack now, in the sea in ~7 s) · id ${f.def.id}`;
  }

  collapse(target?: string): string {
    const f = this.pick(target, true);
    if (typeof f === 'string') return f;
    if (!f.collapse(null)) return `error: ${f.def.name}'s shelf is already gone (glacier restore)`;
    return `ok: ${f.def.name}'s ice shelf (${f.cells.length} cells) is breaking up · id ${f.def.id}`;
  }

  raise(o: { shelf?: boolean; egg?: EggKind | null } = {}): string {
    const r = this.raiseDef(o);
    if (typeof r === 'string') return r;
    this.ensure(r);
    const fa = this.focusAbs();
    const d = Math.sqrt((r.ax - fa.x) ** 2 + (r.az - fa.z) ** 2);
    return `ok: ${r.name} rose on the shore ${(d / 1000).toFixed(1)} km away (${r.cols} columns, ${Math.round(r.H)} m${r.shelf ? `, a ${(((r.shelf.v1 - r.shelf.v0) / 1000)).toFixed(1)} km ice shelf` : ''}) · id ${r.id}`;
  }

  status(): IceStatus {
    const c = { bergs: 0, phys: 0, floes: 0 };
    let shelves = 0;
    let collapsing = 0;
    let built = 0;
    for (const f of this.fronts.values()) {
      if (!f.built) continue;
      built++;
      f.counts(c);
      if (f.cells.length && !f.collapsing) shelves++;
      if (f.collapsing && f.collapseT < 40) collapsing++;
    }
    let known = this.raised.length;
    for (const d of this.defs.values()) if (d) known++;
    let found = 0;
    for (const m of this.memo.values()) if (m.secretFound) found++;
    return { fronts: built, known, shelves, bergs: c.bergs, physical: c.phys, floes: c.floes, collapsing, secretFound: found };
  }

  list(): string {
    const fa = this.focusAbs();
    const all: FrontDef[] = [...this.raised];
    for (const d of this.defs.values()) if (d) all.push(d);
    if (!all.length) return 'no glacier front known yet: they stand on arctic shores (teleport biome arctic) · glacier raise puts one on the nearest shore';
    all.sort((a, b) => (a.ax - fa.x) ** 2 + (a.az - fa.z) ** 2 - ((b.ax - fa.x) ** 2 + (b.az - fa.z) ** 2));
    return all
      .slice(0, 12)
      .map((d) => {
        const dist = Math.sqrt((d.ax - fa.x) ** 2 + (d.az - fa.z) ** 2);
        const f = this.fronts.get(d.id);
        const m = this.memo.get(d.id);
        return `${d.id} · ${d.name} · ${(dist / 1000).toFixed(1)} km · ${Math.round(d.H)} m${d.shelf ? (m?.shelfGone ? ' · shelf GONE' : ' · shelf') : ''}${f?.built ? ' · built' : ''} · abs ${Math.round(d.ax)} ${Math.round(d.az)}`;
      })
      .join('\n');
  }

  /** `glacier goto [front|shelf] [air|ground|along] [agl N] [as X]` */
  goto(what: 'front' | 'shelf', how: 'air' | 'ground' | 'along', agl: number, as: string): string {
    const f = this.pick(undefined, what === 'shelf');
    if (typeof f === 'string') return f;
    const d = f.def;
    const exec = (cmd: string): string => this.ctx.commands.exec(cmd);
    const P = { x: 0, z: 0 };
    const abs = (u: number, v: number) => {
      const c = Math.cos(d.yaw);
      const s = Math.sin(d.yaw);
      P.x = d.ax + u * c + v * s;
      P.z = d.az - u * s + v * c;
      return P;
    };
    const head = (x0: number, z0: number, x1: number, z1: number) => Math.round((((Math.atan2(x1 - x0, -(z1 - z0)) * 180) / Math.PI) + 360) % 360);
    f.faceAbs(ABS);
    const fx = ABS.x;
    const fz = ABS.z;
    let face = 0;
    for (const s of d.seracs) if (s.row === 0) face = Math.max(face, s.v1);
    this.keep.set(d.id, this.time + 30);
    if (what === 'shelf' && d.shelf) {
      const sh = d.shelf;
      if (how === 'ground') {
        const p = abs(0, sh.v0 + (sh.v1 - sh.v0) * 0.35);
        const x = p.x;
        const z = p.z;
        const r = exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact y ${(sh.y1 + 1.5).toFixed(1)} heading ${head(x, z, fx, fz)}${as ? ` as ${as}` : ''}`);
        return r.startsWith('error') ? r : `on ${d.name}'s ice shelf, facing the ice cliff · ${r}`;
      }
      const p = abs(0, sh.v1 + 900);
      const x = p.x;
      const z = p.z;
      const r = exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(agl || 200)} heading ${head(x, z, fx, fz)} as ${as || 'jet'}`);
      return r.startsWith('error') ? r : `${d.name}'s ice shelf dead ahead, ${((sh.v1 - sh.v0 + 900) / 1000).toFixed(1)} km of ice before the cliff · ${r}`;
    }
    if (how === 'ground') {
      // on top of the glacier tongue, facing the sea: drive off the cliff
      let v = 0;
      let y = d.level + d.H;
      for (const s of d.seracs) {
        if (s.row !== 3 || Math.abs(s.u) > d.L * 0.2) continue;
        v = s.v1 - 30;
        y = s.y1 - (s.y1 - s.yBack) * (30 / (s.v1 - s.v0)) + 2;
        break;
      }
      const p = abs(0, v);
      const x = p.x;
      const z = p.z;
      const r = exec(`teleport at ${Math.round(x)} ${Math.round(z)} exact y ${y.toFixed(1)} heading ${head(x, z, fx, fz)}${as ? ` as ${as}` : ''}`);
      return r.startsWith('error') ? r : `on top of ${d.name}, the ice cliff ahead · ${r}`;
    }
    if (how === 'along') {
      // low along the face: the seracs fall behind you
      const p = abs(-d.L / 2 - 1400, face + 140);
      const x = p.x;
      const z = p.z;
      const e = abs(d.L / 2, face + 140);
      const r = exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(agl || 60)} heading ${head(x, z, e.x, e.z)} as ${as || 'jet'}`);
      return r.startsWith('error') ? r : `low along ${d.name}'s ice front, ${Math.round(d.H)} m of ice on your side · ${r}`;
    }
    const p = abs(0, face + 1500);
    const x = p.x;
    const z = p.z;
    const r = exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(agl || 150)} heading ${head(x, z, fx, fz)} as ${as || 'jet'}`);
    return r.startsWith('error') ? r : `${d.name} dead ahead, 1.5 km out · ${r}`;
  }

  stateJson(): IceStatus & { secrets: string[] } {
    return { ...this.status(), secrets: this.secrets.map((s) => s.name) };
  }

  eggKindOf(w?: string): EggKind | null | undefined {
    if (!w) return undefined;
    return (EGG_KINDS as readonly string[]).includes(w) ? (w as EggKind) : undefined;
  }

  /** Every built / known front with PK info for places. */
  placeList(): { id: string; name: string; ax: number; az: number; ay: number; heading: number; shelf: boolean }[] {
    const out: { id: string; name: string; ax: number; az: number; ay: number; heading: number; shelf: boolean }[] = [];
    const all: FrontDef[] = [...this.raised];
    for (const d of this.defs.values()) if (d) all.push(d);
    for (const d of all) {
      const v = (d.shelf ? d.shelf.v1 : 0) + 1500;
      const c = Math.cos(d.yaw);
      const s = Math.sin(d.yaw);
      const ax = d.ax + v * s;
      const az = d.az + v * c;
      out.push({ id: d.id, name: d.name, ax, az, ay: 0, heading: Math.round((((Math.atan2(d.ax - ax, -(d.az - az)) * 180) / Math.PI) + 360) % 360), shelf: !!d.shelf });
    }
    return out;
  }

}
