/**
 * B04 · Alpine peaks (ring 1): the live module of the alpine biome (src/terrain/biomes/defs/b04-alpine.ts).
 *  - Ski resorts (gen/alpineSites.ts, 1 per 12 km cell on a flat valley floor): a street of chalets with two hotels
 *    (D03: walls / floors and roofs collapse), the CAR SKI JUMP on the valley wall (gate on a steel tower, 35° in-run,
 *    a 22° lip; the in-run pushes you toward 210 km/h; take-off slow-mo; the landing is judged, the hill record kept)
 *    and a CABLE CAR to a peak 1.5–2.5 km away (two cabins shuttling on sagging ropes over 3 pylons; shoot the rope,
 *    clip it with a plane or drop a pylon: the ropes whip down and the cabins fall hundreds of metres).
 *  - Avalanche zones (snow slopes 28–45° with a long fall line): a hard crash inside one lets it go (E05).
 *  - The dams on the glacial lakes are S08's (`dam go` / `dam break`), the slides E05's (`avalanche`).
 * Commands: alpine, resort, skijump, cable, avalanches · places: Ski resort, Ski jump, Cable car, Summit · Codex B04.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { blankHandoff } from '../../game/control/carPlayable';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { leaveFlatWorld } from '../../world/flat';
import type { FeatureSave } from '../../core/Save';
import '../../terrain/api';
import { ALPINE_SITES, peekResort, resortSite, resortSteps, type ResortSite } from '../../terrain/gen/alpineSites';
import { installAlpineSites } from '../../terrain/gen/alpineSitesSampler';
import { warmVioletMaterials } from '../biome-violet/structures/kit';
import { Avalanches } from './avalanche';
import { CFG } from './config';
import { ResortRt } from './resort';
import { gatePose, JumpJudge } from './skijump';

const NAME = 'alpine';
const CELL = ALPINE_SITES.resort.cell;

const _f = new THREE.Vector3();
const NEAR: number[] = [];
const JOBS = ['scan', 'zoneScan', 'showJob'] as const;

class Alpine implements FeatureSystem {
  readonly name = NAME;
  readonly resorts = new Map<string, ResortRt>();
  readonly avalanches: Avalanches;
  readonly judge: JumpJudge;
  private offs: (() => void)[] = [];
  private nearT = 0;
  near = false;
  private scanT = 0;
  private scan: Generator<void, void, void> | null = null;
  private zoneScan: Generator<void, void, void> | null = null;
  private zoneT = 0;
  private task: { done: boolean; cancelled: boolean } | null = null;
  private hidden = false;
  private slowT = 0;
  private smokeT = 0;
  /** The nearest resort found by the background showcase search (places / commands far from the alps). */
  show: ResortSite | null = null;
  private showJob: Generator<void, void, void> | null = null;
  private showAt = { x: NaN, z: NaN };
  /** A command waiting for a resort to stream in. */
  pending: { key: string; t: number; run: (r: ResortRt) => void } | null = null;
  save: FeatureSave<{ record: number; jumps: number }> | null = null;

  constructor(private ctx: GameContext) {
    this.avalanches = new Avalanches(ctx);
    this.judge = new JumpJudge(ctx, (d) => {
      const S = this.save;
      if (!S) return false;
      const rec = d > S.data.record;
      S.update((q) => {
        q.jumps++;
        if (rec) q.record = Math.round(d);
      });
      return rec;
    });
  }

  init(): void {
    installAlpineSites();
    try {
      this.save = this.ctx.save.feature(NAME, { record: 0, jumps: 0 });
    } catch {
      this.save = null;
    }
    this.avalanches.init();
    this.judge.init();
    this.offs.push(
      this.ctx.events.on('damage.restored', (e) => {
        if (e.near) return; // a partial restore (one chain site) is not ours
        // rebuild every damaged resort (fallen chalets, the jump, a snapped cable)
        for (const [k, r] of this.resorts) {
          if (!r.damaged) continue;
          r.dispose();
          this.resorts.delete(k);
        }
        this.scanT = 0;
      }),
    );
  }

  warmup(): void {
    warmVioletMaterials(this.ctx);
  }

  private readonly hereOut = { x: 0, z: 0 };
  /** Focus (ABSOLUTE x/z): the controllable, else the camera. REUSED object: read it at once. */
  here(): { x: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    this.hereOut.x = f.x + this.ctx.origin.offset.x;
    this.hereOut.z = f.z + this.ctx.origin.offset.z;
    return this.hereOut;
  }

  fixedUpdate(dt: number): void {
    let J = null;
    let bd = 1e9;
    const p = this.here();
    for (const r of this.resorts.values()) {
      if (r.built) r.fixedUpdate(dt);
      const j = r.site.jump;
      if (r.built && j) {
        const d = len2(j.gx - p.x, j.gz - p.z);
        if (d < bd && d < 1200) {
          bd = d;
          J = j;
        }
      }
    }
    this.judge.fixed(dt, J);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const susp = !!(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (susp !== this.hidden) {
      this.hidden = susp;
      for (const r of this.resorts.values()) r.setHidden(susp);
    }
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 1;
      this.near = CFG.on && !susp && (ctx.terrain?.biomeWeightNear?.('alpine', CFG.reach) ?? 0) > 0;
    }
    const f = this.here();
    this.scanT -= dt;
    if (this.scanT <= 0 && !this.scan) {
      this.scanT = 1;
      this.dropFar(f.x, f.z);
      if (this.near) this.scan = this.scanJob(f.x, f.z);
    }
    this.zoneT -= dt;
    if (this.zoneT <= 0 && !this.zoneScan && this.near) {
      this.zoneT = 4;
      this.zoneScan = this.avalanches.scan(f.x, f.z);
    }
    for (const r of this.resorts.values()) if (r.built) r.update(dt);
    this.avalanches.update(dt);
    if (this.pending) {
      const P = this.pending;
      P.t -= dt;
      const r = this.resorts.get(P.key);
      if (r?.built) {
        this.pending = null;
        try {
          P.run(r);
        } catch (err) {
          reportError('[alpine] pending command', err);
        }
      } else if (P.t <= 0) this.pending = null;
    }
    if (this.near) this.chimneys(dt);
    if (this.scan || this.zoneScan || this.showJob || this.building()) this.ensureTask();
  }

  uiUpdate(realDt: number): void {
    this.judge.update(realDt);
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('alpine', null);
    }
  }

  private building(): boolean {
    for (const r of this.resorts.values()) if (!r.built && !r.failed) return true;
    return false;
  }

  private ensureTask(): void {
    if (this.task && !this.task.done && !this.task.cancelled) return;
    this.task = this.ctx.tasks.enqueue(NAME, this.step);
  }

  private readonly step = (): boolean => {
    const covered = this.ctx.tasks.covered();
    const end = performance.now() + Math.max(0.5, covered ? CONFIG.perf.taskBudgetFadeMs : CONFIG.perf.taskBudgetMs);
    try {
      // the nearest unbuilt resort first
      let best: ResortRt | null = null;
      for (const r of this.resorts.values()) if (!r.built && !r.failed && (!best || r.dist < best.dist)) best = r;
      while (best && performance.now() < end) if (best.step()) break;
      for (const g of JOBS) {
        const job = this[g];
        if (!job) continue;
        while (performance.now() < end) {
          if (job.next().done) {
            this[g] = null;
            break;
          }
        }
      }
    } catch (err) {
      reportError('[alpine] job', err);
      this.scan = this.zoneScan = this.showJob = null;
    }
    return !(this.scan || this.zoneScan || this.showJob || this.building());
  };

  /** Resorts within view (cells around the focus, nearest first; site search sliced). */
  private *scanJob(fx: number, fz: number): Generator<void, void, void> {
    const R = CFG.view + CELL * 0.5;
    const cells: { i: number; j: number; d: number }[] = [];
    for (let j = Math.floor((fz - R) / CELL); j <= Math.floor((fz + R) / CELL); j++) {
      for (let i = Math.floor((fx - R) / CELL); i <= Math.floor((fx + R) / CELL); i++) {
        cells.push({ i, j, d: len2((i + 0.5) * CELL - fx, (j + 0.5) * CELL - fz) });
      }
    }
    cells.sort((a, b) => a.d - b.d);
    for (const c of cells) {
      const s = yield* resortSteps(c.i, c.j, CONFIG.game.seed);
      if (s) this.consider(s, fx, fz);
    }
  }

  private consider(s: ResortSite, fx: number, fz: number): void {
    const d = len2(s.x - fx, s.z - fz);
    const have = this.resorts.get(s.key);
    if (have) {
      have.dist = d;
      return;
    }
    if (d > CFG.view) return;
    const r = new ResortRt(this.ctx, s, this.ctx.quality.level === 'low', { onMoment: (k, abs, sc) => this.moment(k, abs, sc) });
    r.dist = d;
    this.resorts.set(s.key, r);
  }

  /** Build a resort NOW (teleports / commands, behind the fade). */
  buildNow(s: ResortSite): ResortRt {
    let r = this.resorts.get(s.key);
    if (!r) {
      r = new ResortRt(this.ctx, s, this.ctx.quality.level === 'low', { onMoment: (k, abs, sc) => this.moment(k, abs, sc) });
      this.resorts.set(s.key, r);
    }
    r.flush();
    return r;
  }

  private dropFar(fx: number, fz: number): void {
    for (const [k, r] of this.resorts) {
      r.dist = len2(r.site.x - fx, r.site.z - fz);
      if (r.dist > CFG.view * CFG.dropMul || (!this.near && r.dist > CFG.view)) {
        if (this.pending?.key === k) continue;
        r.dispose();
        this.resorts.delete(k);
      }
    }
  }

  /** Slow-mo + a toast for the big moments within 2 km of the camera. */
  private moment(kind: string, abs: { x: number; z: number }, scale: number): void {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    if (len2(cam.x + o.x - abs.x, cam.z + o.z - abs.z) > 2000) return;
    this.ctx.game.holdTimeScale('alpine', scale);
    this.slowT = kind === 'cable' ? CFG.cable.slowMoS : 1.4;
    if (kind === 'jump') this.ctx.events.emit('toast', { text: '⛷️ The ski jump is coming down!', ms: 2400 });
    if (kind === 'hotel') this.ctx.events.emit('toast', { text: '🏨 The hotel folds floor by floor…', ms: 2400 });
  }

  /** Smoke from the nearest mountain huts' chimneys. */
  private chimneys(dt: number): void {
    this.smokeT -= dt;
    if (this.smokeT > 0) return;
    const C = CFG.chimneys;
    this.smokeT = C.every;
    const T = this.ctx.terrain;
    if (!T?.scatterNear) return;
    const n = T.scatterNear('alpine.hut', this.ctx.engine.camera.position, C.radius, NEAR, Math.max(1, C.max | 0));
    for (let i = 0; i < n; i++) {
      const yaw = NEAR[i * 5 + 3];
      const s = NEAR[i * 5 + 4] || 1;
      _f.set(NEAR[i * 5] + (Math.cos(yaw) * -2 + Math.sin(yaw) * -2.2) * s, NEAR[i * 5 + 1] + 8.2 * s, NEAR[i * 5 + 2] + (-Math.sin(yaw) * -2 + Math.cos(yaw) * -2.2) * s);
      this.ctx.fx.smoke(_f, 0.3);
    }
  }

  // ─────────────────────────────── finding a resort ───────────────────────────────

  /** The nearest resort known (built, cached or the showcase) to ABSOLUTE (x, z); `need` filters. */
  nearestKnown(x: number, z: number, need?: (s: ResortSite) => boolean): ResortSite | null {
    let best: ResortSite | null = null;
    let bd = 1e18;
    const test = (s: ResortSite | null | undefined) => {
      if (!s || (need && !need(s))) return;
      const d = (s.x - x) ** 2 + (s.z - z) ** 2;
      if (d < bd) {
        bd = d;
        best = s;
      }
    };
    for (const r of this.resorts.values()) test(r.site);
    const ci = Math.floor(x / CELL), cj = Math.floor(z / CELL);
    for (let j = cj - 2; j <= cj + 2; j++) for (let i = ci - 2; i <= ci + 2; i++) test(peekResort(i, j));
    test(this.show);
    return best;
  }

  /**
   * A resort for a command: the nearest known one (≤ 40 km), else search around the alps' nearest site NOW (≤ 16
   * cells: a one-off ~0.1–0.3 s on a command far from the alps).
   */
  pick(x: number, z: number, need?: (s: ResortSite) => boolean): ResortSite | null {
    const k = this.nearestKnown(x, z, need);
    if (k && len2(k.x - x, k.z - z) < 40000) return k;
    const s = this.searchFrom(x, z, need);
    return s ?? k;
  }

  private searchFrom(x: number, z: number, need?: (s: ResortSite) => boolean): ResortSite | null {
    const near = (this.ctx.terrain?.biomeWeightNear?.('alpine', 3000) ?? 0) > 0.5;
    let ax = x, az = z;
    if (!near) {
      const b = this.ctx.terrain?.findBiome?.('alpine', x, z);
      if (!b) return null;
      ax = b.ax;
      az = b.az;
    }
    const ci = Math.floor(ax / CELL), cj = Math.floor(az / CELL);
    const cells: [number, number, number][] = [];
    for (let j = cj - 2; j <= cj + 2; j++) for (let i = ci - 2; i <= ci + 2; i++) cells.push([i, j, len2((i + 0.5) * CELL - ax, (j + 0.5) * CELL - az)]);
    cells.sort((a, b) => a[2] - b[2]);
    for (let n = 0; n < Math.min(16, cells.length); n++) {
      const s = resortSite(cells[n][0], cells[n][1], CONFIG.game.seed);
      if (s && (!need || need(s))) {
        this.show = s;
        return s;
      }
    }
    return null;
  }

  /** Background showcase search (places menu far from the alps): sliced, once per 20 km moved. */
  wantShowcase(x: number, z: number): void {
    if (this.showJob || (Number.isFinite(this.showAt.x) && len2(this.showAt.x - x, this.showAt.z - z) < 20000)) return;
    this.showAt.x = x;
    this.showAt.z = z;
    const self = this;
    this.showJob = (function* (): Generator<void, void, void> {
      const near = (self.ctx.terrain?.biomeWeightNear?.('alpine', 3000) ?? 0) > 0.5;
      let ax = x, az = z;
      if (!near) {
        const b = self.ctx.terrain?.findBiome?.('alpine', x, z);
        if (!b) return;
        ax = b.ax;
        az = b.az;
      }
      yield;
      const ci = Math.floor(ax / CELL), cj = Math.floor(az / CELL);
      const cells: [number, number, number][] = [];
      for (let j = cj - 2; j <= cj + 2; j++) for (let i = ci - 2; i <= ci + 2; i++) cells.push([i, j, len2((i + 0.5) * CELL - ax, (j + 0.5) * CELL - az)]);
      cells.sort((a, b) => a[2] - b[2]);
      for (const c of cells) {
        const s = yield* resortSteps(c[0], c[1], CONFIG.game.seed);
        if (s && s.jump && s.cable) {
          self.show = s;
          return;
        }
        if (s && !self.show) self.show = s;
      }
    })();
    this.ensureTask();
  }

  /** Run `fn` once the resort is built (now if it is): teleports first when it is far. */
  whenBuilt(s: ResortSite, fn: (r: ResortRt) => void): void {
    const r = this.resorts.get(s.key);
    if (r?.built) {
      fn(r);
      return;
    }
    this.pending = { key: s.key, t: 30, run: fn };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.ctx.tasks.cancel(NAME);
    for (const r of this.resorts.values()) r.dispose();
    this.resorts.clear();
    this.avalanches.dispose();
    this.judge.dispose();
    if (this.slowT > 0) this.ctx.game.holdTimeScale('alpine', null);
  }
}

let sys: Alpine | null = null;
registerFeature({
  name: NAME,
  ids: ['B04'],
  slot: 'postVehicle',
  create: (ctx) => {
    ctxRef = ctx;
    return (sys = new Alpine(ctx));
  },
});

// ─────────────────────────────── helpers ───────────────────────────────

const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
/** Heading (deg, 0 = north = −Z) of the direction (dx, dz). */
const headingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);

/** In a car, driving (from a plane / on foot / a menu). */
function enterCar(ctx: GameContext): void {
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.mode === 'plane') ctx.planes.backToCar();
  else if (ctx.game.mode !== 'car') void ctx.control.become('car');
}

/** The car on the ski jump's start gate, facing down the in-run (resort built). */
function placeOnGate(ctx: GameContext, r: ResortRt): boolean {
  const J = r.site.jump;
  if (!J) return false;
  leaveFlatWorld(ctx);
  enterCar(ctx);
  const hd = blankHandoff();
  const yaw = gatePose(J, ctx.origin.offset, hd.position);
  hd.yaw = yaw;
  hd.grounded = true;
  hd.agl = 0;
  hd.velocity.set(0, 0, 0);
  ctx.control.place(hd);
  ctx.fx.clearAll();
  return true;
}

/** Teleport (car, on the ground) to an ABSOLUTE point facing a heading; `then` runs behind the cover once built. */
function goTo(ctx: GameContext, s: ResortSite, id: string, name: string, icon: string, ax: number, az: number, heading: number, then?: (r: ResortRt) => void, y?: number, as?: string): string {
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off';
  const S = sys!;
  return tp.go(
    { id, name, icon, ax, az, heading },
    {
      alt: 'ground',
      heading,
      exact: true,
      ...(y !== undefined ? { y } : {}),
      ...(as ? { as } : {}),
      beforeReveal: () => {
        try {
          const r = S.buildNow(s);
          then?.(r);
        } catch (err) {
          reportError('[alpine] arrival', err);
        }
      },
    },
  );
}

// ─────────────────────────────── commands ───────────────────────────────

function describe(s: ResortSite, p: { x: number; z: number }): string {
  const d = len2(s.x - p.x, s.z - p.z);
  const J = s.jump, K = s.cable;
  return `${s.name} · ${km(d)} ${compass(s.x - p.x, s.z - p.z)} · ${Math.round(s.y)} m · ${s.chalets.length - 2} chalets + 2 hotels` + (J ? ` · ski jump (${Math.round(J.tower)} m tower, lip ${Math.round(J.lipH)} m up, landing hill falls ${Math.round(J.fall)} m)` : '') + (K ? ` · cable car to ${s.peakName} (${km(K.span)}, +${Math.round(K.py - K.vy)} m, cabins up to ${Math.round(K.drop)} m over the ground)` : '');
}

registerAgentCommand(
  'alpine',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the alpine module is not running';
    const sub = (args[0] ?? '').toLowerCase();
    if (sub === 'dam') return ctx.commands.run(`dam ${args.slice(1).join(' ') || 'go'}`);
    if (sub === 'avalanche' || sub === 'avalanches') return ctx.commands.run(`avalanches ${args.slice(1).join(' ')}`);
    const p = S.here();
    const w = ctx.terrain?.biomeWeightNear?.('alpine', 3000) ?? 0;
    const s = S.nearestKnown(p.x, p.z);
    const r = s ? S.resorts.get(s.key) : null;
    const rec = S.save?.data;
    const last = S.judge.last;
    return [
      `🏔️ alpine weight around you ${w.toFixed(2)}${w > 0 ? '' : ' (biome go alpine)'} · resorts built ${[...S.resorts.values()].filter((x) => x.built).length}`,
      s ? `nearest resort: ${describe(s, p)}${r?.built ? ` · built (${r.stats.instances} parts, ${r.stats.tris} tris, ${r.stats.colliders} colliders, ${r.stats.structures} D03 structures)` : ''}` : 'no resort known near you (resort go takes you to one)',
      r?.cable ? `cable car: ${r.cable.cut >= 0 ? 'CUT' : 'running'} · cabins ${r.cable.cabinInfo().map((c) => `${c.state} ${c.agl} m up`).join(', ')}` : '',
      `ski jump: ${S.judge.jumps} jumps this session · hill record ${rec?.record ?? 0} m${last ? ` · last ${last.dist} m, ${last.maxAgl} m up, ${last.kmh} km/h at the lip, ${last.air} s` : ''}`,
      `avalanche zones near you: ${S.avalanches.zones.length} · released ${S.avalanches.stats.released} (crashes ${S.avalanches.stats.crashes})`,
      'commands: resort [go|list|summit] · skijump · cable [cut|go|info] · avalanches [list|go|now] · alpine dam (= dam go)',
    ]
      .filter(Boolean)
      .join('\n');
  },
  'alpine [dam|avalanches …] · the B04 status: alpine weight, the nearest ski resort (chalets, the car ski jump, the cable car and its peak), cabin states, the hill record and your last jump, avalanche zones near you · alpine dam = dam go (S08 builds the arch dams on the glacial lakes)',
  { feature: NAME },
);

registerAgentCommand(
  'resort',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the alpine module is not running';
    const sub = (args[0] ?? 'go').toLowerCase();
    const p = S.here();
    if (sub === 'list') {
      const out: ResortSite[] = [];
      for (const r of S.resorts.values()) out.push(r.site);
      const ci = Math.floor(p.x / CELL), cj = Math.floor(p.z / CELL);
      for (let j = cj - 2; j <= cj + 2; j++) for (let i = ci - 2; i <= ci + 2; i++) {
        const s = peekResort(i, j);
        if (s && !out.includes(s)) out.push(s);
      }
      if (!out.length) return 'no resort known near you yet (resort go finds one)';
      out.sort((a, b) => len2(a.x - p.x, a.z - p.z) - len2(b.x - p.x, b.z - p.z));
      return out.slice(0, 8).map((s, i) => `${i + 1}. ${describe(s, p)}`).join('\n');
    }
    const s = S.pick(p.x, p.z, sub === 'summit' ? (q) => !!q.cable : undefined);
    if (!s) return 'error: no ski resort found (the alps are ring 1, north: biome go alpine first)';
    if (sub === 'summit' || sub === 'peak') {
      const K = s.cable!;
      const ax = K.px + K.dx * 26, az = K.pz + K.dz * 26;
      const r = goTo(ctx, s, 'alpine.summit', `${s.peakName}`, '🏔️', ax, az, headingOf(-K.dx, -K.dz));
      return r.startsWith('error') ? r : `🏔️ to the summit station of ${s.peakName} (${Math.round(K.py)} m), looking down the cable to ${s.name}`;
    }
    // the end of the village street, looking along it
    const t = s.half - 6;
    const ax = s.x + s.ux * t, az = s.z + s.uz * t;
    const r = goTo(ctx, s, 'alpine.resort', s.name, '🏔️', ax, az, headingOf(-s.ux, -s.uz));
    return r.startsWith('error') ? r : `🏔️ to ${s.name}: ${describe(s, p)}`;
  },
  'resort [go|list|summit] · go (default) = the nearest ski resort (found from the alps\' nearest site when you are far): the end of its village street, looking along the chalets · list = resorts known near you with their ski jump and cable car · summit = the cable car\'s peak station',
  { feature: NAME },
);

registerAgentCommand(
  'skijump',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the alpine module is not running';
    const p = S.here();
    const s = S.pick(p.x, p.z, (q) => !!q.jump);
    if (!s || !s.jump) return 'error: no ski jump found (the alps are ring 1, north: biome go alpine first)';
    const J = s.jump;
    const r = S.resorts.get(s.key);
    if ((args[0] ?? '') === 'view') {
      const ax = J.lx + J.dx * 140 - J.dz * 60, az = J.lz + J.dz * 140 + J.dx * 60;
      const res = goTo(ctx, s, 'alpine.jumpview', `${s.name} ski jump`, '⛷️', ax, az, headingOf(J.lx - ax, J.lz - az));
      return res.startsWith('error') ? res : `⛷️ beside the landing hill of the ${s.name} jump, looking up at the lip`;
    }
    const msg = `⛷️ on the start gate of the ${s.name} ski jump (${Math.round(J.tower)} m tower, 35° in-run, ${Math.round(J.lipH)} m lip): gas + turbo, the in-run pushes you to ~210 km/h · the landing hill falls ${Math.round(J.fall)} m · hill record ${S.save?.data.record ?? 0} m`;
    if (r?.built && len2(J.gx - p.x, J.gz - p.z) < 3000) {
      let done = false;
      const once = () => {
        if (done) return;
        done = true;
        placeOnGate(ctx, r);
      };
      ctx.ui.fade(once);
      window.setTimeout(once, 1500);
      return msg;
    }
    const res = goTo(ctx, s, 'alpine.skijump', `${s.name} ski jump`, '⛷️', J.gx + J.dx * 6, J.gz + J.dz * 6, headingOf(J.dx, J.dz), (rr) => placeOnGate(ctx, rr), J.gy + 1, 'car');
    return res.startsWith('error') ? res : msg;
  },
  'skijump [view] · the car on the start gate of the nearest ski jump, facing down the in-run (teleports there when it is far): gas (+ turbo) and the in-run pushes you toward 210 km/h, the 22° lip throws you 250–350 m over the valley (take-off slow-mo, the landing judged: distance, height, the hill record) · view = beside the landing hill looking up at the lip',
  { feature: NAME, aliases: ['ski'] },
);

registerAgentCommand(
  'cable',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the alpine module is not running';
    const sub = (args[0] ?? 'info').toLowerCase();
    const p = S.here();
    const s = S.pick(p.x, p.z, (q) => !!q.cable);
    if (!s || !s.cable) return 'error: no cable car found (the alps are ring 1, north: biome go alpine first)';
    const K = s.cable;
    const r = S.resorts.get(s.key);
    // a viewpoint beside the line, under the middle span, looking across it
    const view = () => {
      const f = 0.5;
      const mx = K.vx + K.dx * K.span * f, mz = K.vz + K.dz * K.span * f;
      const ax = mx - K.dz * 420, az = mz + K.dx * 420;
      return { ax, az, heading: headingOf(mx - ax, mz - az) };
    };
    if (sub === 'cut' || sub === 'snap') {
      if (r?.built && r.cable && len2(s.x - p.x, s.z - p.z) < 6000) {
        if (r.cable.cut >= 0) return 'the cable is already cut (Tab → World → Restore destruction rebuilds it)';
        r.cable.cutNow();
        return `✂️ the ropes of the ${s.name} cable car snap over the highest span: both cabins fall ${Math.round(K.drop)} m-ish, swinging`;
      }
      const v = view();
      const res = goTo(ctx, s, 'alpine.cablecar', `${s.name} cable car`, '🚡', v.ax, v.az, v.heading, (rr) => {
        window.setTimeout(() => rr.cable?.cutNow(), 2500);
      });
      return res.startsWith('error') ? res : `🚡 to the ${s.name} cable car (beside the middle span): the ropes snap 2.5 s after you arrive`;
    }
    if (sub === 'go' || sub === 'view') {
      const v = view();
      const res = goTo(ctx, s, 'alpine.cablecar', `${s.name} cable car`, '🚡', v.ax, v.az, v.heading);
      return res.startsWith('error') ? res : `🚡 420 m beside the middle span of the ${s.name} cable car, looking across at the cabins`;
    }
    if (sub === 'station') {
      const ax = K.vx - K.dx * 70, az = K.vz - K.dz * 70;
      const res = goTo(ctx, s, 'alpine.station', `${s.name} valley station`, '🚡', ax, az, headingOf(K.dx, K.dz));
      return res.startsWith('error') ? res : `🚡 behind the valley station, looking up the cable to ${s.peakName}`;
    }
    const cab = r?.cable ? r.cable.cabinInfo().map((c, i) => `cabin ${i + 1} ${c.state} ${c.agl} m over the ground`).join(' · ') : 'not built (go there: cable go)';
    return `🚡 ${s.name} → ${s.peakName}: ${km(K.span)} long, +${Math.round(K.py - K.vy)} m, 3 pylons (${[1, 2, 3].map((q) => Math.round(K.sup[q * 4 + 3] - K.sup[q * 4 + 2])).join(' / ')} m), cabins up to ${Math.round(K.drop)} m over the ground · ${r?.cable?.cut !== undefined && r.cable.cut >= 0 ? 'CUT' : 'running'} · ${cab}\ncable go · cable station · cable cut`;
  },
  'cable [info|go|station|cut] · the nearest cable car (valley station by a ski resort → a peak 1.5–2.5 km away, 3 pylons, two cabins on sagging ropes) · go = 420 m beside the middle span looking across · station = behind the valley station looking up the line · cut = both ropes snap over the highest span (teleports there first when far): the ropes whip down, the cabins fall hundreds of metres swinging and smash into the slope. Shooting the rope (cannon, rockets), clipping it with a plane or dropping a pylon does the same',
  { feature: NAME, aliases: ['cablecar', 'gondola'] },
);

registerAgentCommand(
  'avalanches',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the alpine module is not running';
    const A = S.avalanches;
    const sub = (args[0] ?? 'list').toLowerCase();
    const p = S.here();
    if (!A.zones.length && sub !== 'go' && sub !== 'show') {
      // compute the zones around you now (a few ms per 2 km cell)
      const g = A.scan(p.x, p.z);
      while (!g.next().done);
    }
    const n = Math.max(1, parseInt(args[1] ?? '1', 10) || 1);
    // the best zones: above a road first, then the nearest
    const ranked = A.zones.slice(0, 16).sort((a, b) => Number(A.overRoad(b)) - Number(A.overRoad(a)) || len2(a.x - p.x, a.z - p.z) - len2(b.x - p.x, b.z - p.z));
    if (sub === 'go' || sub === 'show') {
      let list = ranked;
      if (!list.length) {
        const s = S.pick(p.x, p.z);
        if (!s) return 'error: no snow slopes found (the alps are ring 1, north: biome go alpine first)';
        const g = A.scan(s.x, s.z);
        while (!g.next().done);
        list = A.zones.slice(0, 16).sort((a, b) => Number(A.overRoad(b)) - Number(A.overRoad(a)) || len2(a.x - s.x, a.z - s.z) - len2(b.x - s.x, b.z - s.z));
      }
      const q = list[Math.min(list.length - 1, n - 1)];
      if (!q) return 'error: no avalanche zone found near the alps\' resort';
      // stand below the toe, looking up the fall line
      const ax = q.x + q.dx * (q.len + 260), az = q.z + q.dz * (q.len + 260);
      const tp = ctx.features.teleport;
      if (!tp) return 'error: teleport is off';
      const res = tp.go({ id: 'alpine.avalanche', name: 'Avalanche slope', icon: '🏔️', ax, az, heading: headingOf(-q.dx, -q.dz) }, { alt: 'ground', heading: headingOf(-q.dx, -q.dz), exact: true });
      if (res.startsWith('error')) return res;
      if (sub === 'show') window.setTimeout(() => sys?.avalanches.release(q, 'command'), 5000);
      return `🏔️ below a ${Math.round(q.deg)}° snow slope (${Math.round(q.len)} m fall line, ${Math.round(q.drop)} m drop${A.overRoad(q) ? ', a road at its foot' : ''}), looking up${sub === 'show' ? ' · it lets go 5 s after you arrive' : ' · avalanches now = release it'}`;
    }
    if (sub === 'now' || sub === 'release' || sub === 'trigger') {
      const q = ranked[Math.min(ranked.length - 1, n - 1)];
      if (!q) return 'error: no avalanche zone within 3 km (avalanches go takes you to one)';
      return A.release(q, 'command');
    }
    if (!ranked.length) return 'no avalanche zone within 3 km (snow slopes 28–45° above ~2.2 km with a 300 m fall line): avalanches go takes you to one';
    return [
      `🏔️ ${ranked.length} avalanche zone${ranked.length > 1 ? 's' : ''} near you (roads first, then nearest):`,
      ...ranked.slice(0, 8).map((q, i) => `  ${i + 1}. ${km(len2(q.x - p.x, q.z - p.z))} ${compass(q.x - p.x, q.z - p.z)} · ${Math.round(q.y)} m · ${Math.round(q.deg)}° · fall line ${Math.round(q.len)} m, drop ${Math.round(q.drop)} m · slab ${Math.round(q.width)} m${A.overRoad(q) ? ' · ROAD BELOW' : ''}`),
      'avalanches go [n] · avalanches now [n] · avalanches show [n] (go + release) · avalanche = E05 at the crosshair',
    ].join('\n');
  },
  'avalanches [list|go [n]|now [n]|show [n]] · the B04 avalanche zones (snow slopes 28–45° above the snow line with a ≥ 300 m fall line), zones above a road first · go = stand on the ground below zone n looking up its fall line · now = release it (E05 snow slide: the crack, the slab, the powder cloud, buried roads) · show = go + it lets go 5 s after you arrive · a hard crash inside a zone also releases it (90 s cooldown per zone); explosions on snow slopes are E05\'s own trigger (avalanche = at the crosshair)',
  { feature: NAME },
);

registerAgentState(NAME, (ctx) => {
  const S = sys;
  if (!S) return { on: false };
  const p = S.here();
  const s = S.nearestKnown(p.x, p.z);
  const r = s ? S.resorts.get(s.key) : null;
  return {
    near: S.near,
    resorts: S.resorts.size,
    built: [...S.resorts.values()].filter((x) => x.built).length,
    resort: s ? s.name : null,
    resortKm: s ? Math.round(len2(s.x - p.x, s.z - p.z) / 100) / 10 : null,
    cableCut: !!(r?.cable && r.cable.cut >= 0),
    cabins: r?.cable ? r.cable.cabinInfo().map((c) => c.state) : [],
    jumps: S.judge.jumps,
    flying: S.judge.flying,
    lastJump: S.judge.last,
    record: S.save?.data.record ?? 0,
    zones: S.avalanches.zones.length,
    released: S.avalanches.stats.released,
    weight: Math.round((ctx.terrain?.biomeWeightNear?.('alpine', 3000) ?? 0) * 100) / 100,
  };
});

// ─────────────────────────────── Teleport → places ───────────────────────────────

let placeCache: { x: number; z: number; t: number; list: PlaceDef[] } | null = null;
registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      const S = sys;
      if (!S || !ctx.origin) return [];
      const p = S.here();
      const now = performance.now();
      if (placeCache && placeCache.list.length && len2(placeCache.x - p.x, placeCache.z - p.z) < 2000 && now - placeCache.t < 30000) return placeCache.list;
      const s = S.nearestKnown(p.x, p.z, (q) => !!q.jump || !!q.cable);
      if (!s) {
        S.wantShowcase(p.x, p.z);
        return [];
      }
      const out: PlaceDef[] = [];
      const t = s.half - 6;
      out.push({ id: 'alpine.resort', name: 'Ski resort', icon: '🏔️', category: 'biome', feature: NAME, ax: s.x + s.ux * t, az: s.z + s.uz * t, ring: 1, blurb: `${s.name}: ${s.chalets.length - 2} chalets, 2 hotels`, arrive: { agl: 2, heading: headingOf(-s.ux, -s.uz) } });
      if (s.jump) {
        const J = s.jump;
        const ax = J.lx + J.dx * 140 - J.dz * 60, az = J.lz + J.dz * 140 + J.dx * 60;
        out.push({ id: 'alpine.skijump', name: 'Ski jump', icon: '⛷️', category: 'biome', feature: NAME, ax, az, ring: 1, blurb: `${s.name}: beside the landing hill (skijump = on the gate)`, arrive: { agl: 2, heading: headingOf(J.lx - ax, J.lz - az) } });
      }
      if (s.cable) {
        const K = s.cable;
        out.push({ id: 'alpine.cablecar', name: 'Cable car', icon: '🚡', category: 'biome', feature: NAME, ax: K.vx - K.dx * 70, az: K.vz - K.dz * 70, ring: 1, blurb: `${s.name} → ${s.peakName}, ${km(K.span)}`, arrive: { agl: 2, heading: headingOf(K.dx, K.dz) } });
        out.push({ id: 'alpine.summit', name: 'Summit', icon: '🗻', category: 'biome', feature: NAME, ax: K.px + K.dx * 26, az: K.pz + K.dz * 26, ring: 1, blurb: `${s.peakName}, ${Math.round(K.py)} m`, arrive: { agl: 2, heading: headingOf(-K.dx, -K.dz) } });
      }
      placeCache = { x: p.x, z: p.z, t: now, list: out };
      return out;
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── targets (fly … target skijump) ───────────────────────────────

registerTargetProvider((words, ctx) => {
  const S = sys;
  if (!S) return null;
  const w0 = words[0] ?? '';
  const w1 = words[1] ?? '';
  const isJump = w0 === 'skijump' || (w0 === 'ski' && (w1 === 'jump' || !w1));
  const isCable = w0 === 'cablecar' || w0 === 'gondola' || w0 === 'cable';
  const isResort = w0 === 'resort' || w0 === 'chalet' || w0 === 'chalets' || w0 === 'village';
  const isSummit = w0 === 'summit';
  if (!isJump && !isCable && !isResort && !isSummit) return null;
  const p = S.here();
  const s = S.nearestKnown(p.x, p.z, isJump ? (q) => !!q.jump : isCable || isSummit ? (q) => !!q.cable : undefined);
  if (!s) return null;
  void ctx;
  if (isJump && s.jump) return { x: (s.jump.gx + s.jump.lx) / 2, z: (s.jump.gz + s.jump.lz) / 2, name: `${s.name} ski jump` };
  if (isCable && s.cable) {
    const K = s.cable;
    return { x: K.vx + K.dx * K.span * 0.5, z: K.vz + K.dz * K.span * 0.5, name: `${s.name} cable car` };
  }
  if (isSummit && s.cable) return { x: s.cable.px, z: s.cable.pz, name: s.peakName };
  return { x: s.x, z: s.z, name: s.name };
}, NAME);

registerAimProvider((ax, az) => {
  const S = sys;
  if (!S) return null;
  for (const r of S.resorts.values()) {
    const s = r.site;
    const J = s.jump;
    if (J && Math.abs((J.gx + J.lx) / 2 - ax) < 30 && Math.abs((J.gz + J.lz) / 2 - az) < 30) return (J.gy + J.ly) / 2;
    const K = s.cable;
    if (K && Math.abs(K.vx + K.dx * K.span * 0.5 - ax) < 30 && Math.abs(K.vz + K.dz * K.span * 0.5 - az) < 30 && r.cable) return r.cable.pointAbs(0.5, _f).y - 2;
  }
  return null;
}, NAME);

// ─────────────────────────────── God → World → Alpine ───────────────────────────────

let ctxRef: GameContext | null = null;
for (const it of [
  { id: 'skijump', label: 'Car on the ski jump (gas + turbo!)', icon: '⛷️', cmd: 'skijump' },
  { id: 'cable', label: 'Cut the cable car', icon: '🚡', cmd: 'cable cut' },
  { id: 'avalanche', label: 'Avalanche on the pass', icon: '🏔️', cmd: 'avalanches show' },
  { id: 'resort', label: 'Go to the ski resort', icon: '🏘️', cmd: 'resort go' },
]) {
  registerGodItem({
    id: `alpine.${it.id}`,
    tab: 'world',
    section: 'Alpine',
    label: it.label,
    icon: it.icon,
    feature: NAME,
    kind: 'button',
    command: it.cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = ctx.commands.exec(it.cmd);
      ctx.events.emit('toast', { text: out.split('\n')[0].slice(0, 120), ms: 2600 });
    },
  });
}

registerCodex({
  id: 'B04',
  title: 'Alpine peaks',
  pitch: '5 km snow peaks, a cable car, a dam and a ski jump for cars.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Biomes → Alpine peaks, or Places → Ski resort / Ski jump / Cable car / Summit. Drive onto the ski jump\'s gate (or type skijump), hold W + Shift: the in-run pushes you to ~210 km/h and the lip throws you over the valley. Shoot the cable-car rope or clip it with a plane: the cabins fall. Bomb a snow slope above a road: avalanche.',
    pad: 'No new buttons: GOD → World → Alpine (car on the ski jump, cut the cable car, avalanche on the pass) or GOD → Teleport → Places → Ski resort / Ski jump. RT + A (turbo) down the in-run.',
    phone: 'No new buttons: ☰ GOD → World → Alpine (car on the ski jump, cut the cable car, avalanche on the pass) or ☰ GOD → Teleport → Places → Ski resort / Ski jump. GAS + TURBO down the in-run.',
  },
  tryIt: 'time 15:00; weather clear; skijump; turbo on; gas',
});
