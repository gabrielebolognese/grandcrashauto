import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { CC } from './config';
import { fallingPlanes } from './fallingPlane';
import { arrowTo, newWhere, Placer } from './place';
import { chaosRegistry, setChaosTriggerHook } from './registry';
import { ApocalypseMood } from './mood';
import { ApocalypseSky } from './sky';
import { Ticker } from './Ticker';
import {
  LEVEL_IDS, LEVEL_LABELS, type ChaosApi, type ChaosEventDef, type ChaosLevel, type ChaosRun, type ChaosRunOpts, type ChaosRunning,
  type PlaceRequest,
} from './types';
import { len2 } from '../../core/math';

interface Running extends ChaosRunning {
  position: THREE.Vector3;
}

interface Job {
  due: number;
  ax: number;
  y: number;
  az: number;
  fn: (p: THREE.Vector3) => void;
  owner: number;
}

interface Pending {
  due: number;
  id: string;
  near: boolean;
  variant: string;
}

interface StartOpts {
  manual: boolean;
  favour?: boolean;
  at?: THREE.Vector3 | null;
  variant?: string;
}

/** Strike rate F05 adds around you per level (strikes / min): the sky crackles more as chaos rises. */
const LIGHTNING_PER_LEVEL = [0, 1, 3, 6, 12];
/** Event power per level (manual triggers at Calm use 1). */
const POWER = [1, 0.75, 1, 1.25, 1.6];
const LEVEL_PITCH = [
  'the world is quiet',
  'now and then something goes wrong nearby',
  'tornadoes, tanker fires, meteors',
  'everything, everywhere, all the time',
  'the sky burns red: the end of the world',
];

const _p = new THREE.Vector3();

/**
 * F06 · Chaos director (T4): a slider from Calm to Apocalypse that makes the world attack itself around you. Poisson
 * scheduling per level (exponential gaps clamped by the min gap, rate × G09's chaos slider), weighted picks from the
 * chaos catalogue (registry.ts: built-ins in catalog.ts, other features add theirs), placement near the player and in
 * view (place.ts), a news ticker (Ticker.ts), combos when two events overlap, "chaos favours you" (1 in 8 events aim
 * at your surroundings) and the Apocalypse red sky (sky.ts). The clock pauses in the god menu / editor / replays.
 * R cancels pending events (never the level, never running ones). 0 draw calls; ~0.01 ms per frame.
 */
export class ChaosDirector implements FeatureSystem, ChaosApi {
  readonly name = 'chaos';
  readonly placer: Placer;
  readonly tickerUi: Ticker;
  readonly sky: ApocalypseSky;
  readonly mood: ApocalypseMood;
  private save: FeatureSave<{ level: number; ticker: boolean }> | null = null;
  private lvl: ChaosLevel = 0;
  /** Chaos clock: game seconds while the world runs and no menu is open. */
  private time = 0;
  private nextAt = Infinity;
  private list: Running[] = [];
  private jobs: Job[] = [];
  private pending: Pending[] = [];
  private lastRun = new Map<string, number>();
  private comboDone = new Set<string>();
  private comboT = 0;
  private key = 1;
  private offs: (() => void)[] = [];
  private paused = true;
  /** Stats for gca state / the health panel. */
  readonly stats = { started: 0, failed: 0, combos: 0 };

  constructor(readonly ctx: GameContext) {
    this.placer = new Placer(ctx);
    this.tickerUi = new Ticker(ctx);
    this.sky = new ApocalypseSky(ctx);
    this.mood = new ApocalypseMood(ctx);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const { ctx } = this;
    this.tickerUi.init();
    this.mood.init();
    this.save = ctx.save.feature('chaos', { level: 0, ticker: true });
    const d = this.save.data;
    CC.ticker = d.ticker !== false;
    this.setLevel(Math.max(0, Math.min(4, Math.round(Number(d.level) || 0))) as ChaosLevel, true);
    // ?chaos=wild (a level for this session) · ?chaos=all (Apocalypse + one of everything once the world runs)
    const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('chaos') : null;
    if (q) {
      const i = (LEVEL_IDS as readonly string[]).indexOf(q.toLowerCase());
      const n = i >= 0 ? i : q === 'all' ? 4 : Number(q);
      if (Number.isInteger(n) && n >= 0 && n <= 4) this.setLevel(n as ChaosLevel, true);
      if (q === 'all') this.fireAll();
    }
    setChaosTriggerHook((id) => {
      const r = this.trigger(id, {});
      if (r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 1800 });
    });
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        for (const r of this.list) r.position.sub(delta);
      }),
      ctx.events.on('carReset', (e) => void (e.keepScene || this.onReset())),
    );
  }

  get level(): ChaosLevel {
    return this.lvl;
  }

  get rateScale(): number {
    return CC.rateScale;
  }

  set rateScale(v: number) {
    CC.rateScale = Math.max(0, Math.min(3, Number(v) || 0));
    this.applyLightning();
    if (this.lvl > 0) this.nextAt = Math.min(this.nextAt, this.time + this.gap());
  }

  get ticker(): boolean {
    return CC.ticker;
  }

  set ticker(on: boolean) {
    CC.ticker = !!on;
    this.save?.update((d) => (d.ticker = !!on));
    if (!on) this.tickerUi.clear();
  }

  get running(): readonly ChaosRunning[] {
    return this.list;
  }

  get nextIn(): number | null {
    return this.lvl > 0 && Number.isFinite(this.nextAt) ? Math.max(0, this.nextAt - this.time) : null;
  }

  setLevel(level: ChaosLevel, quiet = false): void {
    const l = Math.max(0, Math.min(4, Math.round(Number(level) || 0))) as ChaosLevel;
    const changed = l !== this.lvl;
    this.lvl = l;
    this.save?.update((d) => (d.level = l));
    this.nextAt = l > 0 ? this.time + Math.min(this.gap(), CC.firstEventS[l] ?? 10) : Infinity;
    this.applyLightning();
    if (!changed && quiet) return;
    this.ctx.events.emit('chaos.level', { level: l, name: LEVEL_IDS[l] });
    if (!quiet && l === 4 && changed) this.mood.alert();
    if (!quiet) this.news(`Chaos level ${LEVEL_LABELS[l].toUpperCase()}: ${LEVEL_PITCH[l]}`, l === 0 ? 'ALL CLEAR' : 'CHAOS');
  }

  /** F05's around-me strikes rise with the level (the sky crackles). Re-applied each frame: F05 inits after us. */
  private applyLightning(): void {
    const L = this.ctx.features.lightning;
    if (!L) return;
    const want = this.paused ? 0 : (LIGHTNING_PER_LEVEL[this.lvl] ?? 0) * this.rateMul();
    if (L.chaosRate !== want) L.chaosRate = want;
  }

  private rateMul(): number {
    return Math.max(0, Math.min(3, Number(CC.rateScale) || 0));
  }

  private onReset(): void {
    // R: the level stays, running events run on, pending ones are dropped
    this.pending.length = 0;
    if (this.lvl > 0) this.nextAt = this.time + Math.max(CC.firstEventS[this.lvl] ?? 4, Math.min(this.gap(), 20));
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    // falling planes: story beats, crash detection, ground effects (runs whatever the chaos clock does)
    fallingPlanes(ctx).update(dt);
    // env wrote the sky earlier this frame: tint it (Apocalypse)
    this.sky.update(this.lvl === 4 && ctx.game.state === 'driving' ? 1 : 0, ctx.engine.realDt);
    this.mood.update(this.sky.k, dt, ctx.engine.realDt);
    this.paused = ctx.game.state !== 'driving' || !ctx.input.enabled || !!ctx.replay?.active;
    this.applyLightning();
    if (this.paused) return;
    this.time += dt;
    if (this.jobs.length) this.runJobs();
    if (this.pending.length) this.runPending();
    if (this.list.length) {
      this.prune();
      this.comboT += dt;
      if (this.comboT > 1 && this.list.length > 1) {
        this.comboT = 0;
        this.checkCombos(null);
      }
    }
    if (this.lvl > 0 && this.time >= this.nextAt) this.tick();
  }

  uiUpdate(realDt: number): void {
    this.tickerUi.update(realDt);
  }

  // ─────────────────────────────── scheduler ───────────────────────────────
  private maxConcurrent(): number {
    const L = CC.levels[this.lvl];
    const cap = L?.maxConcurrent ?? 0;
    return this.ctx.quality.isMobile ? Math.min(cap, CC.phoneMaxConcurrent[this.lvl] ?? cap) : cap;
  }

  /** Next exponential gap (s) at the current level, clamped by the min gap (phones: ×2 at Mayhem+). */
  private gap(): number {
    const L = CC.levels[this.lvl];
    const rate = (L?.rate ?? 0) * this.rateMul();
    if (!(rate > 0)) return Infinity;
    const g = -Math.log(1 - Math.random()) * (60 / rate);
    const minGap = (L?.minGap ?? 0) * (this.ctx.quality.isMobile && this.lvl >= 3 ? CC.phoneGapMul : 1);
    return Math.max(minGap, g);
  }

  private tick(): void {
    if (this.list.length >= this.maxConcurrent()) {
      this.nextAt = this.time + 1.5; // full: try again soon (the gap restarts after the next start)
      return;
    }
    const favour = Math.random() < CC.favourChance;
    const tried: string[] = [];
    for (let i = 0; i < 5; i++) {
      const def = this.pick(tried);
      if (!def) break;
      if (this.start(def, { manual: false, favour }) === '') break;
      tried.push(def.id);
    }
    this.nextAt = this.time + this.gap();
  }

  /** Weighted pick among the entries allowed now (level, cooldown, needs). */
  private pick(skip: readonly string[]): ChaosEventDef | null {
    const lvl = this.lvl;
    const cands: ChaosEventDef[] = [];
    const ws: number[] = [];
    let total = 0;
    for (const e of chaosRegistry.events()) {
      if (e.minLevel > lvl || skip.includes(e.id)) continue;
      const last = this.lastRun.get(e.id);
      if (last !== undefined && this.time - last < e.cooldown) continue;
      if (!this.ready(e)) continue;
      const w = Math.max(0, e.weight) * (e.minLevel === lvl && lvl > 1 ? CC.newEventBoost : 1);
      if (w <= 0) continue;
      cands.push(e);
      ws.push(w);
      total += w;
    }
    if (!cands.length) return null;
    let r = Math.random() * total;
    for (let i = 0; i < cands.length; i++) {
      r -= ws[i];
      if (r <= 0) return cands[i];
    }
    return cands[cands.length - 1];
  }

  private ready(e: ChaosEventDef): boolean {
    if (!e.needs) return true;
    try {
      return !!e.needs(this.ctx);
    } catch {
      return false;
    }
  }

  /** Place + run one event. '' = started, else 'error: …'. */
  private start(def: ChaosEventDef, o: StartOpts): string {
    const { ctx } = this;
    const where = newWhere();
    this.placer.sample();
    const flying = this.placer.flying;
    const req: PlaceRequest = {
      kind: typeof def.place === 'string' ? def.place : 'ground',
      range: flying ? def.rangeFlying ?? def.range : def.range,
      nearMiss: def.nearMiss,
      near: !!o.favour && def.favour !== false,
      at: o.at ?? null,
    };
    let ok = false;
    try {
      ok = typeof def.place === 'function' ? def.place(ctx, req, where) : this.placer.place(req, where);
      if (!ok && req.near) {
        req.near = false;
        ok = typeof def.place === 'function' ? def.place(ctx, req, where) : this.placer.place(req, where);
      }
    } catch (err) {
      reportError(`[chaos] placing "${def.id}" threw`, err);
      ok = false;
    }
    if (!ok) {
      this.stats.failed++;
      return `error: no place for "${def.title}" near you (${req.kind})`;
    }
    const key = this.key++;
    const level = this.lvl;
    const opts: ChaosRunOpts = {
      level,
      manual: o.manual,
      power: o.manual && level === 0 ? 1 : POWER[level],
      variant: o.variant ?? '',
      now: this.time,
      after: (s, at, fn) => this.after(s, at, fn, key),
    };
    let run: ChaosRun | null = null;
    try {
      run = def.run(ctx, where, opts);
    } catch (err) {
      reportError(`[chaos] event "${def.id}" threw`, err);
      run = null;
    }
    if (!run) {
      this.stats.failed++;
      this.dropJobs(key);
      return `error: "${def.title}" could not start here`;
    }
    const entry: Running = {
      key,
      id: def.id,
      def,
      position: where.position,
      live: run.position ?? null,
      where,
      startedAt: this.time,
      until: this.time + Math.max(0.5, Number.isFinite(run.duration) ? run.duration : CC.defaultRunS),
      run,
      combos: 0,
    };
    this.list.push(entry);
    this.lastRun.set(def.id, this.time);
    this.stats.started++;
    ctx.events.emit('chaosEvent', { id: def.id, position: where.position, level });
    const text = run.headline ?? (typeof def.headline === 'function' ? def.headline(where) : `${def.headline ?? def.title} ${where.label}`);
    this.news(text, where.near ? 'HEADS UP' : 'BREAKING', where.position);
    this.checkCombos(entry);
    return '';
  }

  // ─────────────────────────────── jobs (event timelines) ───────────────────────────────
  private after(seconds: number, at: THREE.Vector3, fn: (p: THREE.Vector3) => void, owner: number): void {
    const off = this.ctx.origin.offset;
    this.jobs.push({ due: this.time + Math.max(0, seconds), ax: at.x + off.x, y: at.y, az: at.z + off.z, fn, owner });
  }

  private runJobs(): void {
    const off = this.ctx.origin.offset;
    const J = this.jobs;
    for (let i = 0; i < J.length; ) {
      const j = J[i];
      if (j.due > this.time) {
        i++;
        continue;
      }
      J[i] = J[J.length - 1];
      J.pop();
      _p.set(j.ax - off.x, j.y, j.az - off.z);
      try {
        j.fn(_p);
      } catch (err) {
        reportError('[chaos] event step threw', err);
      }
    }
  }

  private dropJobs(owner: number): void {
    for (let i = this.jobs.length - 1; i >= 0; i--) if (this.jobs[i].owner === owner) this.jobs.splice(i, 1);
  }

  private runPending(): void {
    const P = this.pending;
    for (let i = 0; i < P.length; ) {
      const p = P[i];
      if (p.due > this.time) {
        i++;
        continue;
      }
      P.splice(i, 1);
      const def = chaosRegistry.event(p.id);
      if (def && this.ready(def)) this.start(def, { manual: true, favour: p.near, variant: p.variant });
    }
  }

  private prune(): void {
    const L = this.list;
    for (let i = L.length - 1; i >= 0; i--) {
      const r = L[i];
      let done = this.time >= r.until;
      if (!done && r.run?.alive) {
        try {
          done = !r.run.alive();
        } catch {
          done = true;
        }
      }
      if (done) L.splice(i, 1);
    }
  }

  // ─────────────────────────────── combos ───────────────────────────────
  /** A new event (or, every second, all running pairs) may combine with what runs nearby. */
  private checkCombos(fresh: Running | null): void {
    const combos = chaosRegistry.combos();
    if (!combos.length || this.list.length < 2) return;
    const L = this.list;
    for (let i = 0; i < L.length; i++) {
      const A = L[i];
      if (fresh && A !== fresh) continue;
      for (let j = 0; j < L.length; j++) {
        const B = L[j];
        if (A === B) continue;
        for (const c of combos) {
          if (!(c.a === '*' || c.a === A.id) || !(c.b === '*' || c.b === B.id)) continue;
          const pa = A.live ?? A.position, pb = B.live ?? B.position;
          const r = c.radius ?? CC.comboRadius;
          if ((pa.x - pb.x) ** 2 + (pa.z - pb.z) ** 2 > r * r) continue;
          const k = `${c.id}:${A.key}:${B.key}`;
          if (this.comboDone.has(k)) continue;
          this.comboDone.add(k);
          if (this.comboDone.size > 256) this.comboDone.clear();
          if (Math.random() > (c.chance ?? 1)) continue;
          const opts: ChaosRunOpts = {
            level: this.lvl,
            manual: false,
            power: POWER[this.lvl],
            variant: '',
            now: this.time,
            after: (s, at, fn) => this.after(s, at, fn, A.key),
          };
          let ok = false;
          try {
            ok = c.run(this.ctx, A, B, opts);
          } catch (err) {
            reportError(`[chaos] combo "${c.id}" threw`, err);
          }
          if (!ok) continue;
          A.combos++;
          B.combos++;
          this.stats.combos++;
          this.ctx.events.emit('chaos.combo', { id: c.id, position: pa });
          this.news(c.title, 'COMBO', pa);
        }
      }
    }
  }

  // ─────────────────────────────── public API ───────────────────────────────
  trigger(id: string, o: { at?: THREE.Vector3 | null; near?: boolean; variant?: string } = {}): string {
    const def = chaosRegistry.event(id);
    if (!def) return `error: no chaos event "${id}" (chaos list)`;
    if (!this.ready(def)) return `error: ${def.title} is not available right now (its feature is not loaded or has nothing to work with)`;
    return this.start(def, { manual: true, at: o.at ?? null, favour: !!o.near, variant: o.variant });
  }

  fireAll(): number {
    let n = 0;
    const seen = new Set<string>();
    const list = chaosRegistry.events().slice().sort((a, b) => a.minLevel - b.minLevel);
    for (const e of list) {
      if (seen.has(e.id) || !this.ready(e)) continue;
      seen.add(e.id);
      this.pending.push({ due: this.time + 0.2 + n * 0.75, id: e.id, near: false, variant: '' });
      n++;
    }
    if (n) this.news(`Everything at once: ${n} disasters incoming`, 'APOCALYPSE');
    return n;
  }

  stopAll(): void {
    for (const r of this.list) {
      try {
        r.run?.cancel?.();
      } catch {
        /* already over */
      }
    }
    this.list.length = 0;
    this.jobs.length = 0;
    this.pending.length = 0;
    this.tickerUi.clear();
    if (this.lvl > 0) this.nextAt = this.time + this.gap();
  }

  news(text: string, tag = 'BREAKING', at?: THREE.Vector3): void {
    let meta = '';
    if (at) {
      this.placer.sample();
      const d = len2(at.x - this.placer.me.x, at.z - this.placer.me.z);
      meta = `${arrowTo(this.ctx, at)} ${d >= 1000 ? `${(d / 1000).toFixed(1)} km` : `${Math.round(d / 10) * 10} m`}`;
    }
    if (this.lvl > 0) meta = meta ? `${meta} · ${LEVEL_IDS[this.lvl].toUpperCase()}` : LEVEL_IDS[this.lvl].toUpperCase();
    this.tickerUi.push(text, meta, tag);
  }

  /** gca.json().features.chaos */
  state(): Record<string, unknown> {
    const off = this.ctx.origin.offset;
    return {
      level: this.lvl,
      name: LEVEL_IDS[this.lvl],
      running: this.list.map((r) => {
        const p = r.live ?? r.position;
        return { id: r.id, x: Math.round(p.x + off.x), z: Math.round(p.z + off.z), t: +(this.time - r.startedAt).toFixed(1) };
      }),
      next: this.nextIn === null ? null : +this.nextIn.toFixed(1),
      paused: this.paused,
      rateScale: CC.rateScale,
      ticker: CC.ticker,
      started: this.stats.started,
      failed: this.stats.failed,
      combos: this.stats.combos,
      sky: +this.sky.k.toFixed(2),
      planes: fallingPlanes(this.ctx).status(),
    };
  }

  /** `chaos list`: every entry with its availability. */
  catalog(): { id: string; title: string; icon: string; minLevel: number; ready: boolean; cooldownLeft: number; feature: string }[] {
    return chaosRegistry.events().map((e) => {
      const last = this.lastRun.get(e.id);
      return {
        id: e.id,
        title: e.title,
        icon: e.icon,
        minLevel: e.minLevel,
        ready: this.ready(e),
        cooldownLeft: last === undefined ? 0 : Math.max(0, Math.round(e.cooldown - (this.time - last))),
        feature: e.feature,
      };
    });
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    setChaosTriggerHook(null);
    fallingPlanes(this.ctx).dispose();
    this.list.length = 0;
    this.jobs.length = 0;
    this.pending.length = 0;
    this.tickerUi.dispose();
    this.mood.dispose();
    this.sky.dispose();
  }
}
