import * as THREE from 'three';
import { reportError } from '../core/debugOverlay';
import type { GameContext } from './contracts';
import { compareFeatures, type FeatureDef, type FeatureSystem } from './features';
import { registerAgentState, registry, type PlayableDef, type SpawnAt, type SpawnHandle } from './registry';

/**
 * Z12 · systems whose code loads on demand: `load: 'firstUse'` features (one, or a `group` that loads together) and
 * core screens (garage, map: `addChunk`). Everything registered in their small index.ts (Become, Spawn, Codex, god
 * items, commands) is there from the first second; whoever needs the code first starts the download and waits for it:
 *   - commands: Agent.exec holds the command, and everything queued behind it, until the chunk runs (`busy`)
 *   - Become: ControlManager / Swapper start again when it is there · Spawn + god items: `gateRegistry` wraps them
 *   - 3 s after the title the chunks arrive by themselves in idle time (`prefetch`), so most players never wait
 * ?agent (recordings), ?rec, ?debug and ?only load everything during boot, exactly as before (`?lazy` keeps it lazy).
 * Owner: T1.
 */
export interface LazyHost {
  /** Run the module's factory as its feature; null = it failed (reported). */
  create(def: FeatureDef, make: (ctx: GameContext) => FeatureSystem): FeatureSystem | null;
  init(sys: FeatureSystem): Promise<void>;
  /** Join the feature list and the update order at its sorted place. */
  insert(def: FeatureDef, sys: FeatureSystem): void;
}

type Maker = (ctx: GameContext) => FeatureSystem;

interface Unit {
  key: string;
  label: string;
  /** Members in creation order (empty for a core chunk). */
  defs: FeatureDef[];
  mods: (Maker | null)[];
  /** Core chunks: their own loader. */
  run: (() => Promise<unknown>) | null;
  state: 'idle' | 'loading' | 'ready' | 'failed';
  retryAt: number;
  promise: Promise<boolean> | null;
  /** Somebody waits for it (a prefetch that is under way stops being polite). */
  urgent: boolean;
  kick: (() => void) | null;
}

const RETRY_MS = 8000;
const _at = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
/** Prefetch order (then the rest by name). */
const FIRST = ['hero', 'map', 'garage', 'editor', 'flatworld', 'customizer'];

export class LazyFeatures {
  private readonly units = new Map<string, Unit>();
  /** Feature name → its unit. */
  private readonly byName = new Map<string, Unit>();
  private demand = 0;
  private waiters: (() => void)[] = [];
  private prefetching = false;
  /** Everything loads during boot (recordings, debugging). */
  readonly eager: boolean;
  private readonly params: URLSearchParams;

  constructor(
    private readonly ctx: GameContext,
    private readonly host: LazyHost,
  ) {
    const p = (this.params = new URLSearchParams(location.search));
    registerAgentState('lazy', () => this.json()); // gca.json().features.lazy, `fstate lazy`
    this.eager = !p.has('lazy') && (p.has('agent') || p.has('rec') || p.has('debug') || p.has('only'));
  }

  /** A `firstUse` feature (Game.createFeatures). */
  add(def: FeatureDef): void {
    const key = def.group ?? def.name;
    let u = this.units.get(key);
    if (!u) this.units.set(key, (u = blankUnit(key, key)));
    u.defs.push(def);
    u.defs.sort((a, b) => Number(b.name === key) - Number(a.name === key) || compareFeatures(a, b));
    u.mods = u.defs.map(() => null);
    this.byName.set(def.name, u);
  }

  /** A core system that loads itself (garage, map). `run` must reject on failure. */
  addChunk(key: string, label: string, run: () => Promise<unknown>): void {
    const u = blankUnit(key, label);
    u.run = run;
    this.units.set(key, u);
    this.byName.set(key, u);
  }

  /** Is this feature's code still missing? (false = ready, not lazy, switched off, or it just failed to load) */
  pending(name: string | undefined): boolean {
    const u = name === undefined ? undefined : this.byName.get(name);
    return !!u && u.state !== 'ready' && !(u.state === 'failed' && performance.now() < u.retryAt);
  }

  /** The feature a playable still waits for (its own, or one it hands over to), null = none. */
  playableNeeds(def: PlayableDef): string | null {
    if (this.pending(def.feature)) return def.feature;
    for (const n of def.needs ?? []) if (this.pending(n)) return n;
    return null;
  }

  /** Somebody waits for a chunk right now (the command queue holds). */
  get busy(): boolean {
    return this.demand > 0;
  }

  /** Resolves when nothing is being waited for. */
  whenIdle(): Promise<void> {
    return this.demand ? new Promise((r) => this.waiters.push(r)) : Promise.resolve();
  }

  /** Load it now; `then` (optional) runs before anything held behind the load goes on. Never rejects. */
  async load(name: string, then?: () => unknown): Promise<unknown> {
    const u = this.byName.get(name);
    if (u && u.state !== 'ready') {
      this.demand++;
      try {
        await this.start(u, true);
        await then?.();
      } catch (err) {
        reportError(`[lazy] after loading ${name}`, err);
      } finally {
        this.demand--;
        if (!this.demand) for (const w of this.waiters.splice(0)) w();
      }
    } else await then?.();
    return (this.ctx.features as Record<string, unknown>)[name] ?? null;
  }

  /** Become while the chunk is on its way: say so, with a small sparkle where you are. */
  announce(def: { icon: string; name: string }): void {
    const { ctx } = this;
    ctx.events.emit('toast', { text: `${def.icon} ${def.name}: on the way…`, ms: 900 });
    try {
      _at.copy(ctx.control.handoff().position);
      ctx.fx.sparks(_at, _up, 0.7);
      ctx.fx.flash?.(_at.x, _at.y + 1, _at.z, 1.6, 0.3, 14);
    } catch {
      /* no fx yet */
    }
  }

  /** Every playable / spawnable / god item of a feature that is not loaded yet fetches it first. */
  gateRegistry(): void {
    for (const d of registry.spawnables()) {
      if (!this.pending(d.feature)) continue;
      const raw = d.spawn.bind(d);
      const feature = d.feature;
      d.spawn = (at: SpawnAt, ctx: GameContext): SpawnHandle | null => {
        if (!this.pending(feature)) return raw(at, ctx);
        // `at` is LOCAL and may be reused by the caller: keep it absolute while the chunk loads
        const o = ctx.origin.offset;
        const ax = at.position.x + o.x;
        const az = at.position.z + o.z;
        const kept: SpawnAt = { ...at, position: at.position.clone(), velocity: at.velocity?.clone() };
        let h: SpawnHandle | null = null;
        return this.load(feature, () => {
          kept.position.x = ax - ctx.origin.offset.x;
          kept.position.z = az - ctx.origin.offset.z;
          h = raw(kept, ctx);
        }).then(() => h) as unknown as SpawnHandle; // the Spawner and the editor take a Promise (sparkle meanwhile)
      };
    }
    for (const g of registry.godItems()) {
      if (!this.pending(g.feature)) continue;
      const feature = g.feature;
      const press = g.onPress?.bind(g);
      const set = g.set?.bind(g);
      if (press) g.onPress = () => (this.pending(feature) ? void this.load(feature, press) : press());
      if (set) g.set = (v) => (this.pending(feature) ? void this.load(feature, () => set(v)) : set(v));
    }
  }

  // ─────────────────────────────── boot ───────────────────────────────
  private bootUnits: Unit[] = [];

  /** Constructor time: which features this visit needs from the start; their chunks download beside the physics. */
  beginBoot(): void {
    for (const u of this.units.values()) {
      if (u.run || !(this.eager || u.defs.some((d) => this.wantsBoot(d)))) continue;
      this.bootUnits.push(u);
      u.state = 'loading';
      u.promise = this.fetchAll(u);
    }
  }

  private wantsBoot(d: FeatureDef): boolean {
    try {
      return !!d.bootIf?.(this.params, this.ctx);
    } catch (err) {
      reportError(`[feature ${d.name}] bootIf threw`, err);
      return false;
    }
  }

  /** Before the init loop: create them; Game inits and warms them with every other feature. */
  async finishBoot(): Promise<void> {
    const list: { u: Unit; def: FeatureDef; make: Maker }[] = [];
    for (const u of this.bootUnits) {
      const ok = await u.promise;
      u.promise = null;
      if (!ok) {
        this.failed(u);
        continue;
      }
      u.defs.forEach((def, i) => list.push({ u, def, make: u.mods[i]! }));
      u.state = 'ready';
    }
    this.bootUnits = [];
    list.sort((a, b) => compareFeatures(a.def, b.def)); // the creation order of boot features
    for (const { def, make } of list) {
      const sys = this.host.create(def, make);
      if (sys) this.host.insert(def, sys);
    }
  }

  // ─────────────────────────────── loading ───────────────────────────────
  private start(u: Unit, urgent: boolean): Promise<boolean> {
    if (urgent && !u.urgent) {
      u.urgent = true;
      u.kick?.();
    }
    if (u.promise) return u.promise;
    if (u.state === 'failed' && performance.now() < u.retryAt) return Promise.resolve(false);
    u.state = 'loading';
    const t0 = performance.now();
    u.promise = (async () => {
      let ok = false;
      try {
        if (u.run) {
          await u.run();
          ok = true;
        } else ok = await this.build(u);
      } catch (err) {
        reportError(`[lazy] ${u.key} failed to load`, err);
      }
      u.promise = null;
      if (ok) {
        u.state = 'ready';
        console.info(`[lazy] ${u.key} ready in ${Math.round(performance.now() - t0)} ms${u.urgent ? '' : ' (prefetch)'}`);
      } else this.failed(u);
      return ok;
    })();
    return u.promise;
  }

  private failed(u: Unit): void {
    u.state = 'failed';
    u.retryAt = performance.now() + RETRY_MS;
    // offline, or a new version was deployed and this page still asks for the old files
    if (u.urgent) this.ctx.events.emit('toast', { text: `Could not load the ${u.label}: check the connection or reload the page`, ms: 4000 });
    u.urgent = false;
  }

  private async fetchOne(u: Unit, i: number): Promise<boolean> {
    if (u.mods[i]) return true;
    try {
      u.mods[i] = (await u.defs[i].module!()).default;
      return true;
    } catch (err) {
      reportError(`[feature ${u.defs[i].name}] its code did not load`, err);
      return false;
    }
  }

  private async fetchAll(u: Unit): Promise<boolean> {
    return (await Promise.all(u.defs.map((_, i) => this.fetchOne(u, i)))).every(Boolean);
  }

  private async build(u: Unit): Promise<boolean> {
    for (let i = 0; i < u.defs.length && !u.urgent; i++) {
      await this.calm(u);
      if (!u.urgent && !(await this.fetchOne(u, i))) return false;
    }
    if (!(await this.fetchAll(u))) return false;
    for (let i = 0; i < u.defs.length; i++) {
      if (!u.urgent) await this.calm(u); // one feature per idle moment; in one go when somebody waits
      const def = u.defs[i];
      const sys = this.host.create(def, u.mods[i]!);
      if (!sys) continue;
      await this.host.init(sys);
      this.host.insert(def, sys);
    }
    return true;
  }

  // ─────────────────────────────── idle prefetch ───────────────────────────────
  /** Resolves in an idle moment with ~4 ms of frame headroom, or at once when somebody starts to wait for the unit. */
  private calm(u: Unit): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const go = () => {
        if (done) return;
        done = true;
        u.kick = null;
        resolve();
      };
      u.kick = go;
      const ric = (window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      const look = () => {
        if (done) return;
        const e = this.ctx.engine;
        const budget = 1000 / Math.max(20, this.ctx.quality.current.targetFps);
        if (e.filming || e.stats.jsMs > budget - 4) window.setTimeout(look, 1000);
        else if (ric) ric(go, { timeout: 4000 });
        else window.setTimeout(go, 200);
      };
      look();
    });
  }

  /** 3 s after the title: fetch everything that is still missing, one by one (not on save-data / 2g / 3g links). */
  prefetch(): void {
    if (this.prefetching) return;
    this.prefetching = true;
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (conn?.saveData || /(^|-)(2g|3g)$/.test(conn?.effectiveType ?? '')) return;
    const rank = (k: string) => (FIRST.includes(k) ? FIRST.indexOf(k) : FIRST.length);
    const list = [...this.units.values()].sort((a, b) => rank(a.key) - rank(b.key) || (a.key < b.key ? -1 : 1));
    window.setTimeout(async () => {
      for (const u of list) {
        if (u.state !== 'idle') continue;
        if (u.run) await this.calm(u);
        if (u.state === 'idle') await this.start(u, false);
      }
    }, 3000);
  }

  /** `registry` / ?debug: unit → state. */
  json(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const u of this.units.values()) out[u.key] = u.state;
    return out;
  }
}

function blankUnit(key: string, label: string): Unit {
  return { key, label, defs: [], mods: [], run: null, state: 'idle', retryAt: 0, promise: null, urgent: false, kick: null };
}
