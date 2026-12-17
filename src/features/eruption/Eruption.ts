import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { CELL, RAMP } from '../../fx/textures';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import { fxKit } from '../meteors/util';
import { AshPuffs } from './AshPuffs';
import { CraterDive } from './craterDive';
import { BombKind, Bombs } from './Bombs';
import { EC, type EruptionScale, type RaiseSize, type ScaleCfg } from './config';
import { Flows } from './Flows';
import { PumiceRafts } from './Pumice';
import { RingWave } from './RingWave';
import { FlankSlide } from './Slide';
import type { EruptionApi, EruptionStage, EruptionStatus, VolcanoRec, VolcanoSource } from './types';
import { B09Volcanoes, LocalVolcanoes, O02Volcanoes, flatZoneDist, groundAbs, waterDepthAbs } from './volcanoes';

/**
 * E01 · Volcano eruption (T4). One state machine per eruption: unrest (tremors, steam, rockfall, the crater glow
 * swelling) → blast (F01 ash blast + F02 shock ring + D01 at the crater, slow-mo, director) → plinian (the ash column
 * punching up to Hc and mushrooming into the umbrella, violet lightning inside it, a 300–600 m lava fountain, lava
 * bombs on burning trails) → collapse (pyroclastic flows down the fall lines) → waning → cooldown. A paroxysm adds 3 s
 * of silence, a white-out and the summit detonating (B09 blowApart / a W06 caldera on raised cones) with 40 huge
 * ejecta chunks and a collapse-dust ring. Everything keyed to the volcano's ABSOLUTE record (floating-origin safe),
 * GAME time (slow-mo slows the mountain), quality-scaled. ctx.features.eruption = this (EruptionApi).
 */

interface Run {
  key: number;
  rec: VolcanoRec;
  src: VolcanoSource;
  scale: EruptionScale;
  cfg: ScaleCfg;
  stage: EruptionStage;
  /** Seconds since the start / in the current stage (game time). */
  t: number;
  st: number;
  unrestS: number;
  /** t of the blast (-1 before). */
  blastT: number;
  flowsT: number;
  plume: number;
  H: number;
  hc: number;
  top: number;
  bombsLeft: number;
  bombsTotal: number;
  bombAcc: number;
  fountAcc: number;
  colAcc: number;
  steamAcc: number;
  dustAcc: number;
  rockLeft: number;
  rockAcc: number;
  boltT: number;
  groanT: number;
  shakeT: number;
  /** Will detonate (paroxysm) / already did. */
  parox: boolean;
  detonated: boolean;
  flowsStarted: boolean;
  /** Emission share 0..1 (waning tapers it). */
  k: number;
  /** Flank vents (ABSOLUTE x, y, z), cached at the start. */
  vents: number[];
  /** Column base height (m): eases down to a new caldera rim instead of jumping. */
  baseY: number;
  refreshT: number;
  directed: boolean;
  ended: boolean;
}

const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _ev = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const rr = (a: number, b: number): number => a + Math.random() * (b - a);

export class EruptionSystem implements FeatureSystem, EruptionApi {
  readonly name = 'eruption';
  readonly local: LocalVolcanoes;
  readonly b09: B09Volcanoes;
  readonly o02: O02Volcanoes;
  readonly puffs: AshPuffs;
  readonly bombs: Bombs;
  readonly flows: Flows;
  /** E01-b: the island surprise (flank into the sea), its tsunami (local ring until E04), the pumice rafts. */
  readonly slide: FlankSlide;
  readonly wave: RingWave;
  readonly pumice: PumiceRafts;
  /** E02: dive into the volcano (crater zone, updraft, heat, lava lakes, lava contact, the answer, `craterdive`). */
  readonly dive: CraterDive;
  private runs: Run[] = [];
  private pending: { at: number; id: string; scale: EruptionScale; unrestS?: number }[] = [];
  /** Volcano id → game time it may wake again by itself (random / chaos triggers). */
  private rest = new Map<string, number>();
  private time = 0;
  private seq = 0;
  private sky: SkyOverrideHandle | null = null;
  private skyW = 0;
  private white: HTMLDivElement | null = null;
  private whiteT = -1;
  private offs: (() => void)[] = [];
  private perfId = -1;
  readonly wind = new THREE.Vector3(6, 0, 2);
  /** The island the current flank slide comes off (ABSOLUTE): pumice drifts away from it. */
  private slideFromX = 0;
  private slideFromZ = 0;

  constructor(readonly ctx: GameContext) {
    this.local = new LocalVolcanoes(ctx);
    this.b09 = new B09Volcanoes(ctx);
    this.o02 = new O02Volcanoes(ctx);
    this.puffs = new AshPuffs(ctx, EC.puffCap.high);
    this.bombs = new Bombs(ctx, this.puffs);
    this.flows = new Flows(ctx, this.puffs);
    this.slide = new FlankSlide(ctx, this.puffs);
    this.wave = new RingWave(ctx, this.puffs);
    this.pumice = new PumiceRafts(ctx, this.wind);
    this.dive = new CraterDive(ctx, this);
  }

  init(): void {
    const ctx = this.ctx;
    this.puffs.init();
    this.bombs.init();
    this.flows.init();
    this.slide.init();
    this.wave.init();
    this.pumice.init();
    this.dive.init();
    this.slide.onWave = (ax, az, A0, level) => this.launchWave(ax, az, A0, level);
    this.slide.onEntry = (ax, az) => {
      // a few rafts right where the slab went in (the rest ring the island after the blast)
      for (let k = 0; k < 3; k++) this.pumice.spawn(ax + rr(-500, 500), az + rr(-500, 500), this.slideFromX, this.slideFromZ);
    };
    // T4 (E04): the rafts ride E04's tsunamis too
    this.pumice.waveAt = (ax, az) => this.wave.heightAt(ax, az) + (this.ctx.features.tsunami?.heightAt(ax, az) ?? 0);
    this.applyQuality();
    this.perfId = ctx.perf?.id?.('eruption.sim') ?? -1;
    const ev = ctx.events;
    this.offs.push(
      ev.on('qualityChanged', () => this.applyQuality()),
      // a full world restore heals the terrain (W06 clearModifiers): raised cones vanish, eruptions end
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        this.restore('all');
      }),
      ev.on('damage.hit', (e) => this.onHit(e.input.position, e.input.radius, e.input.kind, e.input.source ?? '')),
      ev.on('meteorImpact', (e) => {
        if (e.size === 'small' || e.fragment) return;
        this.onHit(e.position, e.size === 'big' ? EC.hitEruption + 1 : EC.hitParoxysm + 1, 'explosion', 'meteor');
      }),
    );
    if (typeof document !== 'undefined') {
      const el = document.createElement('div');
      el.className = 'e01-whiteout';
      el.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:6;background:#fff8ec;opacity:0;display:none';
      document.body.appendChild(el);
      this.white = el;
    }
  }

  private applyQuality(): void {
    const l = this.ctx.quality.level;
    this.puffs.setCap(EC.puffCap[l === 'low' ? 'low' : l === 'medium' ? 'medium' : 'high'] ?? 200);
    this.dive.applyQuality();
  }

  // ─────────────────────────────── volcano lookup ───────────────────────────────

  private focusAbs(out: THREE.Vector3): THREE.Vector3 {
    const off = this.ctx.origin.offset;
    const c = this.ctx.engine.camera.position;
    return out.set(c.x + off.x, c.y, c.z + off.z);
  }

  volcanoes(ax: number, az: number, r: number): VolcanoRec[] {
    const a = this.b09.available ? this.b09.near(ax, az, r) : [];
    const c = this.o02.available ? this.o02.near(ax, az, Math.min(r, 60000)) : [];
    const b = this.local.near(ax, az, r);
    if (!a.length && !c.length) return b;
    if (!b.length && !c.length) return a;
    return [...a, ...c, ...b].sort((p, q) => (p.ax - ax) ** 2 + (p.az - az) ** 2 - ((q.ax - ax) ** 2 + (q.az - az) ** 2));
  }

  /** A volcano by id ('nearest' = the nearest within 30 km of the camera), or null. */
  getVolcano(id: string): VolcanoRec | null {
    return this.find(id);
  }

  private find(id: string): VolcanoRec | null {
    if (!id || id === 'nearest' || id === 'near') {
      const f = this.focusAbs(_a);
      return this.volcanoes(f.x, f.z, EC.raise.searchR)[0] ?? null;
    }
    return this.local.get(id) ?? this.o02.get(id) ?? (this.b09.available ? this.b09.get(id) : null);
  }

  private srcOf(rec: VolcanoRec): VolcanoSource {
    return rec.local ? this.local : rec.source === 'o02' ? this.o02 : this.b09;
  }

  /** A good spot for a raised volcano ahead of the camera (ABSOLUTE), or null. */
  raiseSpot(size: RaiseSize = 'big', dist?: number): { ax: number; az: number } | null {
    if (size === 'island') return this.seaSpot(dist);
    const ctx = this.ctx;
    const [R] = EC.raise[size] ?? EC.raise.big;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_fwd);
    _fwd.y = 0;
    if (_fwd.lengthSq() < 1e-6) _fwd.set(0, 0, -1);
    _fwd.normalize();
    const f = this.focusAbs(_b);
    const flying = cam.position.y - groundAbs(ctx, f.x, f.z) > 150;
    const base = dist ?? (flying ? EC.raise.ahead[1] : EC.raise.ahead[0]) * (R / EC.raise.big[0]) ** 0.5;
    const tries = [0, 25, -25, 50, -50, 80, -80, 120, -120, 180];
    for (const deg of tries) {
      for (const k of [1, 1.35, 0.8]) {
        const a = (deg * Math.PI) / 180;
        const c = Math.cos(a), s = Math.sin(a);
        const dx = _fwd.x * c - _fwd.z * s, dz = _fwd.x * s + _fwd.z * c;
        const d = Math.max(R + 700, base * k);
        const ax = f.x + dx * d, az = f.z + dz * d;
        if (flatZoneDist(ax, az) < R * 1.05) continue;
        if (this.local.near(ax, az, R * 2).length) continue;
        return { ax, az };
      }
    }
    return null;
  }

  raise(ax: number, az: number, size: RaiseSize = 'big'): VolcanoRec | null {
    const rec = this.local.raise(ax, az, size);
    if (!rec) return null;
    // the ground heaves: a dust ring rolls off the new cone (out of the sea: the water boils white), a deep groan
    const off = this.ctx.origin.offset;
    const lx = ax - off.x, lz = az - off.z;
    const n = Math.round(14 * this.qShare());
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + Math.random() * 0.3;
      const r = rec.coneR * rr(0.55, 0.95);
      const x = lx + Math.cos(a) * r, z = lz + Math.sin(a) * r;
      const g = groundAbs(this.ctx, x + off.x, z + off.z);
      const wet = waterDepthAbs(this.ctx, x + off.x, z + off.z) > 1;
      const y = wet ? Math.max(g, CONFIG.world.waterLevel) : g;
      this.puffs.puff(x, y + 60, z, Math.cos(a) * 18, wet ? 9 : 4, Math.sin(a) * 18, rr(260, 480), 6, rr(16, 26), wet ? 0.7 : 0.6, wet ? 0.05 : 0.45, 0, 0.3, wet ? 1.2 : 0.4);
    }
    const d = this.camDist(lx, lz);
    if (d < 15000) this.ctx.cameraRig.shake(0.5 * (1 - d / 15000), 1.4);
    _ev.set(lx, rec.peakY, lz);
    this.ctx.events.emit('wonders.sfx', { kind: 'groan', position: _ev.clone(), size: 2600 });
    this.ctx.events.emit('toast', { text: rec.island ? `🌋 ${rec.name} rises out of the sea` : `🌋 ${rec.name} rises out of the ground`, ms: 2600 });
    // fall lines start computing now (sliced), so the flows are ready when the column collapses
    this.local.fallLines(rec.id);
    return rec;
  }

  /**
   * E01-b: a spot in the sea (or a big lake) for a volcanic island, ABSOLUTE: the cone's footprint must be water
   * all round (centre + 8 points at 0.75 R deeper than 2 m), clear of the flat zones and other cones. Ahead of the
   * camera first (3.5–10 km fan), then rings out to 30 km. Null when there is no sea that big near.
   */
  seaSpot(dist?: number): { ax: number; az: number } | null {
    const ctx = this.ctx;
    const [R] = EC.raise.island;
    const f = this.focusAbs(_b);
    const fx = f.x, fz = f.z;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_fwd);
    _fwd.y = 0;
    if (_fwd.lengthSq() < 1e-6) _fwd.set(0, 0, -1);
    _fwd.normalize();
    const ok = (ax: number, az: number): boolean => {
      if (flatZoneDist(ax, az) < R * 1.05) return false;
      if (this.local.near(ax, az, R * 2.2).length) return false;
      if (waterDepthAbs(ctx, ax, az) < 6) return false;
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        if (waterDepthAbs(ctx, ax + Math.sin(a) * R * 0.75, az + Math.cos(a) * R * 0.75) < 2) return false;
      }
      return true;
    };
    const dists = dist ? [dist, dist * 1.3, dist * 0.8] : [4500, 6000, 3500, 8000, 10000];
    for (const d of dists) {
      for (const deg of [0, 20, -20, 40, -40, 65, -65]) {
        const a = (deg * Math.PI) / 180;
        const c = Math.cos(a), sn = Math.sin(a);
        const dx = _fwd.x * c - _fwd.z * sn, dz = _fwd.x * sn + _fwd.z * c;
        const ax = fx + dx * d, az = fz + dz * d;
        if (ok(ax, az)) return { ax, az };
      }
    }
    // then rings all round (a bounded number of probes: far terrain samples are not free)
    for (const d of [3000, 5000, 7500, 10000, 13000, 17000, 22000, 28000]) {
      const n = 16;
      const a0 = Math.random() * Math.PI * 2;
      for (let k = 0; k < n; k++) {
        const a = a0 + (k / n) * Math.PI * 2;
        const ax = fx + Math.cos(a) * d, az = fz + Math.sin(a) * d;
        if (ok(ax, az)) return { ax, az };
      }
    }
    return null;
  }

  eruptIsland(scale: EruptionScale = 'paroxysm', delayS = 0): string {
    const f = this.focusAbs(_a);
    let rec = this.volcanoes(f.x, f.z, EC.raise.searchR).find((v) => v.island && !(scale === 'paroxysm' && v.state === 'blown')) ?? null;
    if (!rec) {
      const spot = this.seaSpot();
      rec = spot ? this.raise(spot.ax, spot.az, 'island') : null;
      if (!rec) return 'error: no sea within 30 km wide enough for a volcanic island (try near a coast or a big lake)';
      // let the new island settle a moment (its terrain tiles stream in) before it blows
      delayS = Math.max(delayS, 3);
    }
    return this.erupt(rec.id, scale, delayS);
  }

  /** E01-b: drop a volcano's sea-facing flank now (toward an ABSOLUTE direction hint, else the camera's side). */
  flank(id: string, towardX = 0, towardZ = 0): string {
    const rec = this.find(id);
    if (!rec) return `error: no volcano "${id}" near (try: erupt island)`;
    if (rec.local) this.local.heal(rec.id);
    if (!this.slide.start(rec, towardX, towardZ, true)) return 'error: a flank is already sliding';
    this.slideFromX = rec.ax;
    this.slideFromZ = rec.az;
    return `ok: the flank of ${rec.name} gives way (if the sea is within ${(EC.slide.seaReach * rec.coneR / 1000).toFixed(1)} km of the crater)`;
  }

  tsunami(ax: number, az: number, A0: number): string {
    const off = this.ctx.origin.offset;
    const I = this.ctx.terrain?.waterInfo?.(ax - off.x, az - off.z);
    if (!I || I.kind === 'none' || I.depth < 3) return 'error: that point is not on open water';
    const level = I.level;
    return this.launchWave(ax, az, Math.max(3, Math.min(120, A0)), level);
  }

  /** The slide's (or a command's) tsunami: E04's when it exists, else the local ring. ABSOLUTE source. */
  private launchWave(ax: number, az: number, A0: number, level: number): string {
    const T = (this.ctx.features as unknown as { tsunami?: { spawn?(o: { x: number; z: number; A0: number }): unknown } }).tsunami;
    if (typeof T?.spawn === 'function') {
      try {
        // E04's spawn takes LOCAL x / z (ABSOLUTE with abs: true)
        const off = this.ctx.origin.offset;
        const r = T.spawn({ x: ax - off.x, z: az - off.z, A0 });
        if (!(typeof r === 'string' && r.startsWith('error'))) return `ok: E04 tsunami, A0 ${Math.round(A0)} m`;
      } catch (err) {
        reportError('[eruption] tsunami.spawn failed', err);
      }
    }
    this.wave.launch(ax, az, A0, level);
    return `ok: tsunami ring, A0 ${Math.round(A0)} m, from ${Math.round(ax)} ${Math.round(az)}`;
  }

  // ─────────────────────────────── API ───────────────────────────────

  erupt(id: string, scale: EruptionScale = 'eruption', delayS = 0, opts?: { unrestS?: number }): string {
    let rec = this.find(id);
    if (!rec && (!id || id === 'nearest' || id === 'near')) {
      const spot = this.raiseSpot('big');
      rec = spot ? this.raise(spot.ax, spot.az, 'big') : null;
      if (!rec) return 'error: no volcano near and no room to raise one ahead (city / airport in the way?)';
    }
    if (!rec) return `error: no volcano "${id}" (try: eruption volcanoes)`;
    if (rec.local) this.local.heal(rec.id);
    const running = this.runs.find((r) => !r.ended && r.rec.id === rec!.id);
    if (running) {
      if (scale === 'paroxysm' && !running.parox && !running.detonated) {
        running.parox = true;
        running.scale = 'paroxysm';
        if (running.stage !== 'unrest') this.enter(running, 'silence');
        return `ok: ${rec.name} escalates to a PAROXYSM`;
      }
      return `ok: ${rec.name} is already erupting (${running.stage})`;
    }
    if (delayS > 0) {
      this.pending.push({ at: this.time + delayS, id: rec.id, scale, unrestS: opts?.unrestS });
      return `ok: ${rec.name} (${rec.id}) erupts in ${delayS.toFixed(1)} s (${scale})`;
    }
    const r = this.start(rec, scale, opts?.unrestS);
    return r ? `ok: ${rec.name} (${rec.id}) ${scale}: unrest ${r.unrestS.toFixed(0)} s, column to ${(r.hc / 1000).toFixed(1)} km, ${r.bombsTotal} bombs` : 'error: could not start';
  }

  private start(rec: VolcanoRec, scale: EruptionScale, unrestS?: number): Run | null {
    if (rec.state === 'blown' && scale === 'paroxysm') scale = 'eruption';
    // one paroxysm at a time
    if (scale === 'paroxysm' && this.runs.some((r) => !r.ended && r.parox)) scale = 'eruption';
    // limits: one eruption ≥ 'eruption' within `exclusive` m; ≤ maxConcurrent overall (the oldest wanes at once)
    if (scale !== 'puff') {
      for (const r of this.runs) {
        if (r.ended || r.scale === 'puff') continue;
        const d = Math.sqrt((r.rec.ax - rec.ax) ** 2 + (r.rec.az - rec.az) ** 2);
        if (d < EC.exclusive) this.endRun(r, true);
      }
    }
    const max = this.ctx.quality.isMobile ? 1 : EC.maxConcurrent;
    const live = this.runs.filter((r) => !r.ended);
    while (live.length >= max) this.endRun(live.shift()!, true);
    const plume = this.puffs.allocPlume(); // lit at the blast
    if (plume < 0) return null;
    const cfg = EC.scales[scale];
    const H = Math.max(200, rec.peakY - rec.baseY);
    const phone = this.ctx.quality.isMobile;
    const bombs = Math.round(cfg.bombs * (phone ? EC.phoneBombs : 1) * (this.ctx.quality.level === 'low' ? 0.5 : 1));
    const run: Run = {
      key: ++this.seq,
      rec,
      src: this.srcOf(rec),
      scale,
      cfg,
      stage: 'unrest',
      t: 0,
      st: 0,
      // E02: a dive's answer comes 3–6 s after the splash (a short unrest)
      unrestS: unrestS !== undefined && unrestS > 0 ? unrestS : rr(cfg.unrest[0], cfg.unrest[1]),
      blastT: -1,
      flowsT: rr(cfg.flowsAt[0], cfg.flowsAt[1]),
      plume,
      H,
      hc: Math.min(cfg.colMax, Math.max(cfg.colMin, cfg.colK * H)),
      top: 0,
      bombsLeft: bombs,
      bombsTotal: bombs,
      bombAcc: 0,
      fountAcc: 0,
      colAcc: 0,
      steamAcc: 0,
      dustAcc: 0,
      rockLeft: scale === 'puff' ? 3 : EC.rockfall,
      rockAcc: 0,
      boltT: 2,
      groanT: 1,
      shakeT: 0,
      parox: scale === 'paroxysm',
      detonated: false,
      flowsStarted: false,
      k: 1,
      vents: [],
      baseY: rec.rimY,
      refreshT: 1,
      directed: false,
      ended: false,
    };
    this.runs.push(run);
    run.vents = run.src.ventPoints(rec.id).slice();
    run.src.setState(rec.id, 'rumbling');
    run.src.fallLines(rec.id); // start the sliced fall-line job now
    const off = this.ctx.origin.offset;
    _ev.set(rec.ax - off.x, rec.rimY, rec.az - off.z);
    this.ctx.events.emit('eruptionStage', { id: rec.id, stage: 'unrest', position: _ev, scale });
    this.ctx.events.emit('toast', { text: `⚠ ${rec.name} is waking up`, ms: 2600 });
    const d = this.camDist(_ev.x, _ev.z);
    if (d < 25000) this.ctx.events.emit('meteors.sfx', { kind: 'roar', position: _ev, seconds: run.unrestS, gain: Math.max(0.25, 1 - d / 25000), big: 1, radius: 400 });
    return run;
  }

  stop(id?: string): number {
    let n = 0;
    for (const r of this.runs) {
      if (r.ended || (id && id !== 'all' && r.rec.id !== id)) continue;
      this.endRun(r, true);
      n++;
    }
    this.pending.length = 0;
    return n;
  }

  /** T4-N09 Deep Freeze: eruptions within r m of ABSOLUTE (ax, az) crust over (stop + a cooling steam burst). Count. */
  crust(ax: number, az: number, r: number): number {
    let n = 0;
    const off = this.ctx.origin.offset;
    for (const run of this.runs) {
      if (run.ended || (run.rec.ax - ax) ** 2 + (run.rec.az - az) ** 2 > r * r) continue;
      this.endRun(run, true);
      _ev.set(run.rec.ax - off.x, run.rec.rimY, run.rec.az - off.z);
      this.ctx.fx.steam?.(_ev, Math.max(20, run.rec.craterR));
      n++;
    }
    return n;
  }

  restore(id?: string): number {
    const all = !id || id === 'all';
    let n = 0;
    for (const r of this.runs) {
      if (!all && r.rec.id !== id) continue;
      this.puffs.clearPlume(r.plume);
      r.ended = true;
      r.src.setState(r.rec.id, 'dormant');
      n++;
    }
    this.runs = this.runs.filter((r) => !r.ended);
    this.pending.length = 0;
    if (all) {
      this.puffs.clear();
      this.bombs.clear();
      this.flows.clear();
      this.local.clear();
      this.o02.clear();
      this.slide.clear();
      this.wave.clear();
      this.pumice.clear();
      this.dive.clear();
      this.rest.clear();
      this.releaseSky();
    }
    return n;
  }

  bomb(p: THREE.Vector3, v: THREE.Vector3, size: number): boolean {
    return this.bombs.launch(p.x, p.y, p.z, v.x, v.y, v.z, size, BombKind.Bomb);
  }

  status(): EruptionStatus[] {
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    return this.runs
      .filter((r) => !r.ended)
      .map((r) => ({
        id: r.rec.id,
        volcano: r.rec.name,
        stage: r.stage,
        scale: r.scale,
        t: Math.round(r.t * 10) / 10,
        columnTop: Math.round(r.top),
        flows: this.flows.count(r.key),
        flowRun: this.flows.runs(r.key),
        bombs: this.bombs.count,
        bombsLanded: this.bombs.stats.landed,
        physical: this.bombs.physical,
        blastTrees: this.flows.stats.blastTrees,
        km: Math.round(Math.sqrt((r.rec.ax - off.x - cam.x) ** 2 + (r.rec.az - off.z - cam.z) ** 2) / 100) / 10,
      }));
  }

  /** Is any eruption running (chaos / state)? */
  get active(): number {
    let n = 0;
    for (const r of this.runs) if (!r.ended) n++;
    return n;
  }

  /** Random / chaos trigger: may this volcano wake by itself now? */
  rested(id: string): boolean {
    return (this.rest.get(id) ?? -Infinity) <= this.time && !this.runs.some((r) => !r.ended && r.rec.id === id);
  }

  // ─────────────────────────────── triggers ───────────────────────────────

  private onHit(p: THREE.Vector3, radius: number, kind: string, source: string): void {
    if (radius < EC.hitEruption || source.startsWith('eruption')) return;
    if (kind !== 'explosion' && kind !== 'impact' && kind !== 'crush') return;
    const off = this.ctx.origin.offset;
    const ax = p.x + off.x, az = p.z + off.z;
    for (const rec of this.volcanoes(ax, az, 2500)) {
      const d = Math.sqrt((rec.ax - ax) ** 2 + (rec.az - az) ** 2);
      if (d > rec.craterR * 1.35 || p.y > rec.rimY + 250) continue;
      // E02: a crater dive answers on its own schedule (the wreck's fuel blast must not start a second one)
      if (this.dive.answering(rec.id)) return;
      const big = radius >= EC.hitParoxysm;
      const r = this.erupt(rec.id, big ? 'paroxysm' : 'eruption', 0.6);
      if (!r.startsWith('error')) this.ctx.events.emit('toast', { text: big ? `💥 You woke ${rec.name}: PAROXYSM` : `🌋 You woke ${rec.name}`, ms: 2600 });
      return;
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────

  private qShare(): number {
    const q = this.ctx.quality;
    const ps = q.current?.particleScale ?? 1;
    return Math.max(0.25, Math.min(1, ps)) * (q.isMobile ? 0.6 : 1);
  }

  private camDist(lx: number, lz: number): number {
    const c = this.ctx.engine.camera.position;
    return Math.sqrt((c.x - lx) ** 2 + (c.z - lz) ** 2);
  }

  /** ?eruptiontest: a fast paroxysm right after autostart (the one smoke run draws every eruption shader). */
  private testRun = typeof location !== 'undefined' && new URLSearchParams(location.search).has('eruptiontest');

  private runTest(): void {
    this.testRun = false;
    const S = EC.scales;
    S.paroxysm.unrest = [2, 2.5];
    S.paroxysm.flowsAt = [5, 6];
    const spot = this.raiseSpot('big', 7000);
    const rec = spot ? this.raise(spot.ax, spot.az, 'big') : null;
    if (rec) this.erupt(rec.id, 'paroxysm', 1);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const perf = ctx.perf;
    if (this.perfId >= 0) perf?.begin?.(this.perfId);
    try {
      if (dt > 0) this.time += dt;
      if (this.testRun && this.time > 1.5 && ctx.game.state === 'driving') this.runTest();
      // delayed starts
      for (let i = this.pending.length - 1; i >= 0; i--) {
        const p = this.pending[i];
        if (p.at > this.time) continue;
        this.pending.splice(i, 1);
        const rec = this.find(p.id);
        if (rec) this.start(rec, p.scale, p.unrestS);
      }
      // wind (fx kit's, LOCAL m/s) with a floor so the umbrella always leans somewhere
      const kit = fxKit(ctx);
      if (kit) this.wind.copy(kit.wind);
      this.wind.y = 0;
      const ws = this.wind.length();
      if (ws < EC.minWind) {
        if (ws < 0.1) this.wind.set(0.94, 0, 0.34);
        this.wind.normalize().multiplyScalar(EC.minWind);
      }
      this.puffs.wind.copy(this.wind).multiplyScalar(0.6);
      let ended = 0;
      for (const r of this.runs) {
        if (!r.ended) this.step(r, dt);
        if (r.ended) ended++;
      }
      if (this.runs.length) this.ashIngestion(dt);
      this.slide.update(dt);
      this.wave.update(dt);
      this.pumice.update(dt);
      if (ended) {
        let j = 0;
        for (const r of this.runs) if (!r.ended) this.runs[j++] = r;
        this.runs.length = j;
      }
      this.updateSky();
    } catch (err) {
      reportError('[eruption] update failed', err);
    }
    this.dive.update(dt);
    this.puffs.update(dt);
    this.bombs.update(dt);
    this.flows.update(dt);
    if (this.perfId >= 0) perf?.end?.(this.perfId);
  }

  /** E02: the updraft, the dive autopilot's last metres, lava contact + lava drag (before the physics step). */
  fixedUpdate(dt: number): void {
    this.dive.fixedUpdate(dt);
  }

  uiUpdate(realDt: number): void {
    const el = this.white;
    if (!el || this.whiteT < 0) return;
    this.whiteT += realDt;
    const t = this.whiteT;
    const o = t < 0.08 ? t / 0.08 : t < 0.55 ? 1 : Math.max(0, 1 - (t - 0.55) / 1.8);
    el.style.display = o > 0.002 ? 'block' : 'none';
    el.style.opacity = o.toFixed(3);
    if (o <= 0.002 && t > 0.6) this.whiteT = -1;
  }

  private enter(r: Run, s: EruptionStage): void {
    r.stage = s;
    r.st = 0;
    const off = this.ctx.origin.offset;
    _ev.set(r.rec.ax - off.x, r.rec.rimY, r.rec.az - off.z);
    this.ctx.events.emit('eruptionStage', { id: r.rec.id, stage: s, position: _ev, scale: r.scale });
  }

  private step(r: Run, dt: number): void {
    const ctx = this.ctx;
    r.t += dt;
    r.st += dt;
    // B09 records may change (blowApart, state): refresh now and then
    if ((r.refreshT -= dt) <= 0 && !r.rec.local) {
      r.refreshT = 1;
      const fresh = r.src.get(r.rec.id);
      if (fresh) r.rec = fresh;
    }
    const rec = r.rec;
    const off = ctx.origin.offset;
    const vx = rec.ax - off.x, vz = rec.az - off.z;
    const ventY = rec.craterFloorY + 0.35 * Math.max(0, rec.rimY - rec.craterFloorY);
    const d = this.camDist(vx, vz);
    const q = this.qShare();
    switch (r.stage) {
      case 'unrest': {
        const k = Math.min(1, r.st / r.unrestS);
        this.unrest(r, dt, k, vx, ventY, vz, d, q);
        if (!r.directed && r.unrestS - r.st < 3.2) {
          r.directed = true;
          _ev.set(vx, rec.rimY, vz);
          try {
            ctx.director?.request({ position: _ev.clone(), kind: 'eruption', prefer: 'wide', duration: 6, predictedAt: Math.max(0, r.unrestS - r.st), radius: r.H });
          } catch (err) {
            reportError('[eruption] director.request failed', err);
          }
        }
        if (r.st >= r.unrestS) {
          if (r.parox) this.enter(r, 'silence');
          else this.blast(r, vx, vz, d);
        }
        break;
      }
      case 'silence': {
        // 3 s of nothing: the glow swells white, the summit bulges (puffs creep out of the rim), then the white-out
        const k = Math.min(1, r.st / EC.silence);
        this.puffs.glow(vx, rec.rimY + 30, vz, rec.craterR * (1.6 + 1.4 * k), 1.5 + 3 * k, 1);
        if (Math.random() < dt * 6 * q) {
          const a = Math.random() * Math.PI * 2;
          const x = vx + Math.cos(a) * rec.craterR * 1.3, z = vz + Math.sin(a) * rec.craterR * 1.3;
          this.puffs.puff(x, rec.rimY + 20, z, Math.cos(a) * 6, 2, Math.sin(a) * 6, rr(80, 160), 4, rr(10, 16), 0.55, 0.15, 0.5, 0.3, 0.6);
        }
        if (r.st >= EC.silence) this.detonate(r, vx, vz, d);
        break;
      }
      case 'blast':
      case 'plinian':
      case 'collapse':
      case 'waning': {
        const tb = r.t - r.blastT;
        if (r.stage === 'blast' && r.st > 1.5) this.enter(r, 'plinian');
        if (r.stage !== 'waning' && tb >= r.cfg.plinian) this.enter(r, 'waning');
        if (r.stage === 'waning') {
          r.k = Math.max(0, 1 - r.st / r.cfg.waning);
          if (r.st >= r.cfg.waning) {
            this.endRun(r, false);
            return;
          }
        }
        this.column(r, dt, tb, vx, ventY, vz, q);
        this.fountain(r, dt, vx, ventY, vz, q);
        this.throwBombs(r, dt, tb, vx, vz);
        if (r.cfg.lightning && r.top > 2500 && r.stage !== 'waning') this.lightning(r, dt, vx, vz, d);
        if (!r.flowsStarted && r.cfg.lobes[1] > 0 && tb >= r.flowsT && r.stage !== 'waning') this.startFlows(r);
        break;
      }
      default:
        break;
    }
  }

  // ── unrest ──
  private unrest(r: Run, dt: number, k: number, vx: number, ventY: number, vz: number, d: number, q: number): void {
    const ctx = this.ctx;
    const rec = r.rec;
    const off = ctx.origin.offset;
    // camera tremor, ramping (0.6·(1 − d / 8 km) at the end)
    if ((r.shakeT -= dt) <= 0) {
      r.shakeT = 0.25;
      if (d < EC.shakeReach) ctx.cameraRig.shake(EC.shake * (1 - d / EC.shakeReach) * (0.15 + 0.85 * k * k), 0.45);
    }
    // the crater glow swells to ×3
    const glow = 0.5 + 1.6 * k;
    this.puffs.glow(vx, ventY + 20, vz, rec.craterR * (1.1 + 0.6 * k), glow, 0.9);
    // steam from the flank vents
    const vents = r.vents;
    const nv = (vents.length / 3) | 0;
    r.steamAcc += dt * EC.steamRate * nv * (0.4 + k) * q;
    while (r.steamAcc >= 1 && nv > 0) {
      r.steamAcc -= 1;
      const j = (Math.random() * nv) | 0;
      const x = vents[j * 3] - off.x, y = vents[j * 3 + 1], z = vents[j * 3 + 2] - off.z;
      this.puffs.puff(x, y + 20, z, rr(-2, 2), rr(6, 12), rr(-2, 2), rr(40, 110), rr(4, 8), rr(12, 20), 0.55, 0.04, 0, 0.3, 1.2, 0.8);
    }
    // tremor dust off the slopes
    r.dustAcc += dt * EC.dustRate * (0.3 + k) * q;
    while (r.dustAcc >= 1) {
      r.dustAcc -= 1;
      const a = Math.random() * Math.PI * 2;
      const u = rr(0.2, 0.85) * rec.coneR;
      const x = vx + Math.cos(a) * u, z = vz + Math.sin(a) * u;
      const y = groundAbs(ctx, x + off.x, z + off.z);
      this.puffs.puff(x, y + 30, z, rr(-3, 3), rr(1, 4), rr(-3, 3), rr(60, 170), rr(3, 6), rr(9, 15), 0.5, 0.42, 0, 0.35, 0.4);
    }
    // rockfall: boulders break off the upper flanks and bounce down
    if (r.rockLeft > 0) {
      r.rockAcc += dt * (r.rockLeft / Math.max(1, r.unrestS - r.st + 1)) * 1.2;
      while (r.rockAcc >= 1 && r.rockLeft > 0) {
        r.rockAcc -= 1;
        r.rockLeft--;
        const a = Math.random() * Math.PI * 2;
        const u = rec.craterR * rr(1.2, 1.8);
        const x = vx + Math.cos(a) * u, z = vz + Math.sin(a) * u;
        const y = groundAbs(ctx, x + off.x, z + off.z) + 8;
        const sp = rr(8, 16);
        this.bombs.launch(x, y, z, Math.cos(a) * sp, rr(2, 6), Math.sin(a) * sp, rr(4, 12), BombKind.Roller, 0.25);
      }
    }
    // deep groans from the mountain (distance-delayed)
    if ((r.groanT -= dt) <= 0) {
      r.groanT = rr(2.8, 5) * (1.2 - 0.5 * k);
      if (d < 30000) {
        _ev.set(vx, rec.rimY, vz);
        ctx.events.emit('wonders.sfx', { kind: 'groan', position: _ev.clone(), size: 900 + 1900 * k });
      }
    }
  }

  // ── the blast ──
  private blast(r: Run, vx: number, vz: number, d: number): void {
    const ctx = this.ctx;
    const rec = r.rec;
    r.blastT = r.t;
    this.enter(r, 'blast');
    r.src.setState(rec.id, 'erupting');
    const H = r.H;
    _v.set(vx, rec.rimY + 25, vz);
    const fb = Math.max(r.cfg.blastMin, r.cfg.blastK * H);
    const tier = r.scale === 'puff' ? 'medium' : 'huge';
    if (ctx.fx.blast) {
      try {
        ctx.fx.blast({ position: _v, tier, radius: Math.max(fb * 1.2, 0.08 * H), fireball: fb, style: 'ash', shock: false, source: 'eruption.blast' });
      } catch (err) {
        reportError('[eruption] fx.blast failed', err);
      }
    } else {
      ctx.fx.explosionEx?.({ position: _v, radius: fb, kind: 'impact', nearSurface: 'ground', light: true });
      ctx.damage?.apply({ position: _v, radius: 0.08 * H, impulse: 30, kind: 'explosion', source: 'eruption.blast', legacyEvent: true });
    }
    try {
      ctx.features.shockwave?.spawn({ position: _v, tier: r.scale === 'puff' ? 'medium' : 'huge', reach: r.cfg.shock, source: 'eruption' });
    } catch (err) {
      reportError('[eruption] shockwave.spawn failed', err);
    }
    if (d < 10000 && r.scale !== 'puff') ctx.game.slowMo(0.4, 1.2);
    if (d < 14000) ctx.cameraRig.shake(Math.max(0.2, 0.9 * (1 - d / 14000)), 1.6);
    this.lightPlume(r, vx, vz);
    ctx.events.emit('toast', { text: r.scale === 'puff' ? `🌋 ${rec.name} coughs up lava` : `🌋 ${rec.name} ERUPTS`, ms: 2600 });
    // E01-b: an island's column rains pumice: a few grey rafts gather round its shores
    if (rec.island && r.scale !== 'puff') this.pumice.around(rec.ax, rec.az, rec.coneR, 3, 25);
    // a third of the bombs go in the first seconds
    r.bombAcc += r.bombsTotal * 0.3;
  }

  private lightPlume(r: Run, vx: number, vz: number): void {
    const P = this.puffs.plumes[r.plume];
    if (!P) return;
    P.on = true;
    P.used = true;
    P.x = vx;
    P.y = r.baseY;
    P.z = vz;
    P.top = 0;
    P.hc = r.hc;
    P.jet = r.scale === 'puff' ? EC.jet * 0.45 : EC.jet;
    P.r0 = r.scale === 'puff' ? EC.colR0 * 0.6 : EC.colR0 * (r.scale === 'paroxysm' ? 1.5 : 1);
    P.widen = EC.colWiden;
    P.umbR = r.cfg.umbrella;
    P.spread = EC.spread;
    P.heat = 1;
    P.rise = EC.rise;
    // the initial burst: the lower column fills at once
    const n = Math.round(10 * this.qShare());
    for (let k = 0; k < n; k++) this.puffs.columnPuff(r.plume, Math.sqrt(Math.random()), rr(140, 220), 0.92, rr(0.55, 0.8), rr(0, 300));
  }

  // ── paroxysm: the summit detonates ──
  private detonate(r: Run, vx: number, vz: number, d: number): void {
    const ctx = this.ctx;
    const rec = r.rec;
    r.detonated = true;
    if (r.blastT < 0) r.blastT = r.t;
    this.enter(r, 'blast');
    const H = r.H;
    _v.set(vx, rec.rimY + 40, vz);
    if (d < 30000) this.whiteT = 0;
    if (ctx.fx.blast) {
      try {
        ctx.fx.blast({ position: _v, tier: 'nuke', radius: Math.max(260, 0.12 * H), fireball: Math.max(160, 0.08 * H), style: 'ash', shock: false, source: 'eruption.paroxysm' });
      } catch (err) {
        reportError('[eruption] fx.blast failed', err);
      }
    } else ctx.damage?.apply({ position: _v, radius: 0.12 * H, impulse: 60, kind: 'explosion', source: 'eruption.paroxysm', legacyEvent: true });
    try {
      ctx.features.shockwave?.spawn({ position: _v, tier: 'nuke', reach: EC.scales.paroxysm.shock, source: 'eruption' });
    } catch (err) {
      reportError('[eruption] shockwave.spawn failed', err);
    }
    // the summit goes (B09 sectors slide / a caldera on raised cones)
    const f = this.focusAbs(_a);
    let dx = f.x - rec.ax, dz = f.z - rec.az;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= l;
    dz /= l;
    const summitY = rec.rimY;
    let blown = false;
    try {
      blown = r.src.blowApart(rec.id, dx, dz);
    } catch (err) {
      reportError('[eruption] blowApart failed', err);
    }
    if (!blown && rec.island && ctx.terrain?.addModifier) {
      ctx.terrain.addModifier({ kind: 'crater', ax: rec.ax, az: rec.az, r: 0.4 * rec.coneR, depth: 0.5 * H, rim: 0.05 * H, source: `eruption:${rec.id}:caldera` });
    }
    if (rec.local) {
      const fresh = this.local.get(rec.id);
      if (fresh) r.rec = fresh;
    }
    r.src.setState(rec.id, 'blown');
    // E01-b · the surprise: an island (or a cone by the sea) drops its sea-facing flank: slab, tsunami, pumice
    if ((rec.island || EC.slide.coastal) && this.slide.start(r.rec, 0, 0, false)) {
      this.slideFromX = rec.ax;
      this.slideFromZ = rec.az;
    }
    if (rec.island) this.pumice.around(rec.ax, rec.az, rec.coneR, ctx.quality.isMobile ? 5 : 9, 6);
    // 40 huge ejecta chunks + a collapse-dust ring rolling down the flanks
    this.bombs.ejectaPhysLeft = EC.ejectaPhys;
    const ne = Math.round(EC.ejecta * (ctx.quality.isMobile ? 0.5 : 1) * (ctx.quality.level === 'low' ? 0.6 : 1));
    for (let k = 0; k < ne; k++) {
      const a = Math.random() * Math.PI * 2;
      const el = (rr(32, 72) * Math.PI) / 180;
      const sp = rr(70, 175);
      const c = Math.cos(el);
      const x = vx + Math.cos(a) * rec.craterR * 0.8, z = vz + Math.sin(a) * rec.craterR * 0.8;
      this.bombs.launch(x, summitY + rr(-60, 80), z, Math.cos(a) * c * sp, Math.sin(el) * sp, Math.sin(a) * c * sp, rr(EC.ejectaSize[0], EC.ejectaSize[1]), BombKind.Ejecta, 0.9);
    }
    const nd = Math.round(26 * this.qShare());
    for (let k = 0; k < nd; k++) {
      const a = (k / nd) * Math.PI * 2 + Math.random() * 0.2;
      const r0 = rec.craterR * rr(1, 1.8);
      const sp = rr(38, 62);
      this.puffs.puff(vx + Math.cos(a) * r0, summitY - rr(0, 200), vz + Math.sin(a) * r0, Math.cos(a) * sp, rr(-14, -4), Math.sin(a) * sp, rr(380, 700), 9, EC.collapseDust + rr(14, 26), 0.85, 0.62, 0.45, 0.07, 0.25, 0.4);
    }
    r.bombAcc += r.bombsTotal * 0.3;
    if (!this.puffs.plumes[r.plume]?.on) this.lightPlume(r, vx, vz);
    const P = this.puffs.plumes[r.plume];
    if (P) {
      P.r0 = EC.colR0 * 1.8;
      P.hc = r.hc = Math.min(EC.scales.paroxysm.colMax, Math.max(r.hc, EC.scales.paroxysm.colK * H));
      P.jet = EC.jet * 1.3;
      P.umbR = EC.scales.paroxysm.umbrella;
    }
    r.cfg = EC.scales.paroxysm;
    r.flowsT = Math.min(r.flowsT, r.t - r.blastT + rr(EC.scales.paroxysm.flowsAt[0], EC.scales.paroxysm.flowsAt[1]));
    if (d < 15000) ctx.game.slowMo(0.3, 2);
    if (d < 25000) ctx.cameraRig.shake(Math.max(0.35, 1.2 * (1 - d / 25000)), 2.4);
    try {
      ctx.director?.request({ position: _v.clone(), kind: 'eruption', prefer: 'wide', duration: 6, radius: H * 1.5, score: 10 });
    } catch {
      /* director */
    }
    ctx.events.emit('toast', { text: `💥 ${rec.name} BLOWS APART`, ms: 3000 });
  }

  // ── the ash column ──
  private column(r: Run, dt: number, tb: number, vx: number, ventY: number, vz: number, q: number): void {
    const P = this.puffs.plumes[r.plume];
    if (!P?.on) return;
    // the front rises fast at first (the gas-thrust jet), slower as it nears its buoyancy height
    const jet = P.jet;
    r.top = Math.min(r.hc, r.top + (jet * Math.pow(Math.max(0, 1 - r.top / r.hc), 0.55) + 6) * dt);
    // the base eases toward the rim (a paroxysm's caldera drops it by hundreds of metres: no jump of the column)
    r.baseY += (r.rec.rimY - r.baseY) * Math.min(1, dt / 8);
    P.x = vx;
    P.y = r.baseY;
    P.z = vz;
    P.top = r.top;
    P.hc = r.hc;
    P.wx = this.wind.x * EC.shear;
    P.wz = this.wind.z * EC.shear;
    P.heat = 0.6 + 0.4 * r.k;
    // emission: dense at first, tapering while waning
    const rate = EC.colRate * q * (r.scale === 'puff' ? 0.6 : r.scale === 'paroxysm' ? 1.4 : 1) * r.k * (tb < 8 ? 1.8 : 1);
    r.colAcc += rate * dt;
    while (r.colAcc >= 1) {
      r.colAcc -= 1;
      const life = r.scale === 'puff' ? rr(35, 55) : rr(120, 180);
      this.puffs.columnPuff(r.plume, Math.sqrt(Math.random()), life, 0.9, rr(0.55, 0.82));
    }
    // vent glow (the column's hot base) + the fountain's halo
    const fh = (r.cfg.fountain[0] + r.cfg.fountain[1]) * 0.5 * r.k;
    this.puffs.glow(vx, ventY + fh * 0.35, vz, Math.max(r.rec.craterR * 1.4, fh * 0.9), 1.3 + 0.9 * r.k, 0.85);
    this.puffs.glow(vx, ventY + 15, vz, r.rec.craterR * 1.5, 2.4 * Math.max(0.3, r.k), 1);
  }

  // ── lava fountain (fx glow pool: 0 draw calls) ──
  private fountain(r: Run, dt: number, vx: number, ventY: number, vz: number, q: number): void {
    const kit = fxKit(this.ctx);
    if (!kit || dt <= 0) return;
    const phone = this.ctx.quality.isMobile ? EC.phoneFountain : 1;
    const rate = EC.fountainRate * r.cfg.fountainK * kit.q * phone * r.k * Math.max(0.35, q);
    r.fountAcc += rate * dt;
    let n = 0;
    const cr = r.rec.craterR * 0.3;
    const h0 = r.cfg.fountain[0], h1 = r.cfg.fountain[1];
    const w = this.wind;
    while (r.fountAcc >= 1 && n++ < 48) {
      r.fountAcc -= 1;
      const s = kit.s.reset();
      const a = Math.random() * Math.PI * 2;
      const rad = cr * Math.sqrt(Math.random());
      s.x = vx + Math.cos(a) * rad;
      s.y = ventY + 4;
      s.z = vz + Math.sin(a) * rad;
      const v = Math.sqrt(2 * 9.81 * rr(h0, h1) * (0.4 + 0.6 * r.k));
      const sp = v * rr(0.03, 0.16);
      const b = Math.random() * Math.PI * 2;
      s.vx = Math.cos(b) * sp + w.x * 0.15;
      s.vy = v * rr(0.86, 1);
      s.vz = Math.sin(b) * sp + w.z * 0.15;
      s.ay = kit.gravity;
      s.drag = 0.015;
      s.life = rr(4, 8.5);
      s.size0 = rr(9, 24);
      s.size1 = s.size0 * 0.45;
      s.cell = CELL.SPARK;
      s.ramp = RAMP.EMBER;
      s.heat = 2.6;
      s.stretch = 0.35;
      s.tint(1, rr(0.42, 0.62), 0.16, 1);
      kit.glow.emit(s, kit.time);
    }
  }

  // ── lava bombs ──
  private throwBombs(r: Run, dt: number, tb: number, vx: number, vz: number): void {
    if (r.bombsLeft <= 0 || r.stage === 'waning') return;
    const cfg = r.cfg;
    r.bombAcc += (r.bombsTotal * 0.7 / Math.max(1, cfg.bombSpread)) * dt;
    const rec = r.rec;
    const wl = Math.sqrt(this.wind.x ** 2 + this.wind.z ** 2) || 1;
    const wa = Math.atan2(this.wind.z / wl, this.wind.x / wl);
    let n = 0;
    while (r.bombAcc >= 1 && r.bombsLeft > 0 && n++ < 12) {
      r.bombAcc -= 1;
      r.bombsLeft--;
      // azimuth with a downwind bias, elevation 50–85°, 80–220 m/s
      const a = Math.random() < EC.downwind ? wa + rr(-1.05, 1.05) : Math.random() * Math.PI * 2;
      const el = (rr(cfg.bombElev[0], cfg.bombElev[1]) * Math.PI) / 180;
      const sp = rr(cfg.bombSpeed[0], cfg.bombSpeed[1]) * (tb < 4 ? 1.1 : 1);
      const c = Math.cos(el);
      const x = vx + Math.cos(a) * rec.craterR * 0.3, z = vz + Math.sin(a) * rec.craterR * 0.3;
      const size = rr(cfg.bombSize[0], cfg.bombSize[1]) * (Math.random() < 0.15 ? 1 : 0.7);
      this.bombs.launch(x, rec.rimY + rr(10, 60), z, Math.cos(a) * c * sp, Math.sin(el) * sp, Math.sin(a) * c * sp, size, BombKind.Bomb);
    }
  }

  // ── volcanic lightning (E03 BoltPool) ──
  private lightning(r: Run, dt: number, vx: number, vz: number, d: number): void {
    if ((r.boltT -= dt) > 0) return;
    r.boltT = rr(EC.boltEvery[0], EC.boltEvery[1]);
    const S = this.ctx.features.stormstrike;
    const P = this.puffs.plumes[r.plume];
    if (!S?.ashBolt || !P) return;
    // a plane flying inside the column draws the bolts (E03: St. Elmo's warning, then the strike on a part)
    if (this.planeIn(r, vx, vz) > 0 && Math.random() < EC.planeBolt && S.strikePlayer()) {
      P.flash = 1;
      P.fx = this.planePos.x;
      P.fy = this.planePos.y;
      P.fz = this.planePos.z;
      return;
    }
    const top = r.top;
    const h = rr(0.3, 0.92) * top;
    const hf = Math.min(1.1, h / Math.max(500, r.hc));
    const sh = hf * (h / EC.rise) * 0.5;
    const rad = (P.r0 + P.widen * h) * 0.7;
    const a0 = Math.random() * Math.PI * 2;
    _a.set(vx + P.wx * sh + Math.cos(a0) * rad * Math.random(), P.y + h, vz + P.wz * sh + Math.sin(a0) * rad * Math.random());
    const ground = Math.random() < EC.boltGround;
    if (ground) {
      const off = this.ctx.origin.offset;
      const a = Math.random() * Math.PI * 2;
      const u = r.rec.coneR * rr(0.1, 0.45);
      const x = vx + Math.cos(a) * u, z = vz + Math.sin(a) * u;
      _b.set(x, groundAbs(this.ctx, x + off.x, z + off.z), z);
    } else {
      const len = rr(EC.boltLen[0], EC.boltLen[1]);
      const a = Math.random() * Math.PI * 2;
      const e = rr(-0.5, 0.5);
      _b.set(_a.x + Math.cos(a) * len * Math.cos(e), _a.y + Math.sin(e) * len, _a.z + Math.sin(a) * len * Math.cos(e));
    }
    if (!S.ashBolt(_a, _b, ground)) return;
    P.flash = 1;
    P.fx = (_a.x + _b.x) * 0.5;
    P.fy = (_a.y + _b.y) * 0.5;
    P.fz = (_a.z + _b.z) * 0.5;
    // thunder for the cloud-to-cloud ones (ground bolts get theirs from E03)
    if (!ground && d < 30000) this.ctx.events.emit('lightning', { position: _ev.set(P.fx, P.fy, P.fz), intensity: Math.max(0.15, Math.min(1, 1 - d / 26000)) });
  }

  private readonly planePos = new THREE.Vector3();

  /**
   * Is the player's plane inside this eruption's cloud? 2 = in the column, 1 = under / in the umbrella layer, 0 = no.
   * (planePos = its LOCAL position.)
   */
  private planeIn(r: Run, vx: number, vz: number): number {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'plane' || !ctx.planes || ctx.planes.crashed) return 0;
    const s = ctx.planes.state;
    if (!s) return 0;
    const P = this.puffs.plumes[r.plume];
    if (!P?.on) return 0;
    const p = this.planePos.copy(s.position);
    const h = p.y - P.y;
    if (h < -300 || h > r.top + 400) return 0;
    const hc = Math.max(500, r.hc);
    const hh = Math.max(0, Math.min(h, r.top));
    const sh = Math.min(1.1, hh / hc) * (hh / EC.rise) * 0.5;
    const ax = vx + P.wx * sh, az = vz + P.wz * sh;
    const d = Math.sqrt((p.x - ax) ** 2 + (p.z - az) ** 2);
    if (d < (P.r0 + P.widen * hh) * 1.15) return 2;
    if (r.top > hc * 0.75 && h > hc * 0.7) {
      const tb = r.t - Math.max(0, r.blastT);
      const R = Math.min(r.cfg.umbrella, 600 + EC.spread * tb);
      if (d < R) return 1;
    }
    return 0;
  }

  private ashT = 0;
  private ashOut = 0;
  private ashEngines = 0;

  /** Flying through the ash: the engines choke one after another (BA 9 style), the windscreen goes dark. */
  private ashIngestion(dt: number): void {
    let inside = 0;
    const off = this.ctx.origin.offset;
    for (const r of this.runs) {
      if (r.ended || r.blastT < 0) continue;
      inside = Math.max(inside, this.planeIn(r, r.rec.ax - off.x, r.rec.az - off.z));
    }
    if (!inside) {
      this.ashOut += dt;
      if (this.ashOut > 5) this.ashT = this.ashEngines = 0;
      return;
    }
    this.ashOut = 0;
    this.ashT += dt * (inside === 2 ? 1.6 : 1);
    const need = EC.ashEngine * (1 + this.ashEngines);
    if (this.ashT < need || this.ashEngines >= 2) return;
    try {
      this.ctx.planes.explodeEngine(this.ashEngines);
    } catch {
      /* a plane without that engine */
    }
    this.ashEngines++;
    this.ctx.events.emit('toast', { text: this.ashEngines === 1 ? '🌋 Ash in the engines: one just flamed out!' : '🌋 Another engine chokes on the ash: get out of the cloud!', ms: 2600 });
  }

  private startFlows(r: Run): void {
    const lines = r.src.fallLines(r.rec.id);
    if (!lines) return; // still computing: try again next frame
    r.flowsStarted = true;
    const lob = r.cfg.lobes;
    let n = Math.round(rr(lob[0], lob[1] + 0.99));
    if (this.ctx.quality.isMobile) n = Math.min(n, EC.phoneLobes);
    if (this.ctx.quality.level === 'low') n = Math.min(n, 2);
    this.flows.start(r.key, lines, n, r.scale === 'paroxysm' ? 1.3 : 1, r.rec);
    this.enter(r, 'collapse');
    this.ctx.events.emit('toast', { text: `☁ Pyroclastic flows pour down ${r.rec.name}`, ms: 2600 });
  }

  private endRun(r: Run, fast: boolean): void {
    if (r.ended) return;
    r.ended = true;
    this.puffs.release(r.plume);
    this.flows.stop(r.key, fast);
    r.src.setState(r.rec.id, r.detonated ? 'blown' : 'dormant');
    this.rest.set(r.rec.id, this.time + rr(EC.cooldown[0], EC.cooldown[1]));
    const off = this.ctx.origin.offset;
    _ev.set(r.rec.ax - off.x, r.rec.rimY, r.rec.az - off.z);
    r.stage = 'cooldown';
    this.ctx.events.emit('eruptionStage', { id: r.rec.id, stage: 'cooldown', position: _ev, scale: r.scale });
  }

  // ── W07 'volcanic' sky under the umbrella ──
  private updateSky(): void {
    if (!EC.sky) {
      this.releaseSky();
      return;
    }
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    let w = 0;
    for (const r of this.runs) {
      if (r.ended || r.blastT < 0 || r.scale === 'puff') continue;
      const tb = r.t - r.blastT;
      const P = this.puffs.plumes[r.plume];
      const R = Math.min(r.cfg.umbrella, 600 + EC.spread * tb * 1.2);
      const cx = r.rec.ax - off.x + (P ? P.wx : 0) * Math.min(tb, 120) * 0.5;
      const cz = r.rec.az - off.z + (P ? P.wz : 0) * Math.min(tb, 120) * 0.5;
      const d = Math.sqrt((cam.x - cx) ** 2 + (cam.z - cz) ** 2);
      const cover = Math.min(1, r.top / Math.max(1, r.hc * 0.7));
      const wr = Math.max(0, Math.min(1, 1 - d / (R * 1.25))) * cover * (r.stage === 'waning' ? r.k : 1);
      w = Math.max(w, wr);
    }
    if (w < 0.02) {
      if (this.sky) this.releaseSky();
      return;
    }
    const env = this.ctx.env;
    if (!this.sky) {
      this.sky = env.pushSkyOverride?.('volcanic', w, 4) ?? null;
      this.skyW = w;
      return;
    }
    if (Math.abs(w - this.skyW) > 0.02) {
      this.skyW = w;
      const rt = (env as unknown as { skyOverride?: { setHandleWeight?(h: SkyOverrideHandle, w: number): void } }).skyOverride;
      rt?.setHandleWeight?.(this.sky, w);
    }
  }

  private releaseSky(): void {
    if (!this.sky) return;
    this.ctx.env.releaseSkyOverride?.(this.sky, 6);
    this.sky = null;
    this.skyW = 0;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.ctx.tasks.cancel('eruption');
    this.releaseSky();
    this.puffs.dispose();
    this.bombs.dispose();
    this.flows.dispose();
    this.slide.dispose();
    this.wave.dispose();
    this.pumice.dispose();
    this.dive.dispose();
    this.white?.remove();
    this.white = null;
  }
}
