/**
 * FR-0010 · `wait loaded` (owner T5): a scene waits until everything around the camera and its target is really there.
 * The agent queue (src/agent/Agent.ts) holds what follows; this feature looks at every streamer each frame, gives the build
 * jobs more time meanwhile, and answers with what it waited for. The recorder (film.mjs v6) does not count the held steps as
 * preroll, so frame 0 comes when the world is complete. `loaded` = the same check without waiting.
 *
 * Looks at: a teleport / code on its way · ground tiles, colliders, plants, rivers · the far horizon (rebuilt when a volcano
 * rises, src/terrain/HorizonRing.ts) · stone arches, caves, ledges · roads · structure sites (launch sites, wonders) · far
 * towns · city blocks · spawned things and shaders · every feature's ctx.tasks jobs. More: `registerLoadSource`.
 */
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { pendingWarms } from '../../core/warm';
import { len2, len3 } from '../../core/math';
import { LCFG } from './config';
import type { LoadedApi, LoadItem, LoadScope, LoadSource, LoadWait } from './types';

const NAME = 'loaded';
const sources: LoadSource[] = [];

/** A streamer of your own that ctx.tasks does not show: `registerLoadSource({ what: 'ships', left: (ctx, r) => n })`. */
export function registerLoadSource(s: LoadSource): void {
  sources.push(s);
}

/** ctx.tasks owners with their own, exact check below. */
const OWN_CHECK = new Set(['structures', 'highways', 'colliders', 'spawn']);

/** Always the first of the missing things. */
const TELEPORT = 'the teleport';

type TerrainLoad = { near: number; far: number; giants: number; arches: number };
interface Loaders {
  terrain: { suspended?: boolean; loading?(out: TerrainLoad, r: number): void; rushOverlays?(ms: number): void };
  highways: { loading?(r: number): number; isReady?(x: number, z: number, r: number): boolean };
  world: { chunksLeft?: number };
  lod: { towns?: { loading?: boolean } };
}

class Wait implements LoadWait {
  readonly t0 = performance.now();
  polled = performance.now();
  reply: string | null = null;
  /** Real time of the last look · s that count against the limits: slow frames count LCFG.frameCapS at most, a teleport not at all. */
  lastT = performance.now();
  spent = 0;
  /** Game s / frames everything has been there for. */
  calmS = 0;
  calmFrames = 0;
  /** Moving fast: the kinds that were complete once. */
  readonly seen = new Set<string>();
  readonly waitedFor = new Set<string>();
  // T2 hook (FR-0029-b): real s into the wait at which each kind was last missing (the reply says what took how long)
  readonly until = new Map<string, number>();
  frames = 0;

  constructor(readonly scope: LoadScope, readonly maxS: number, private adopt: (w: Wait) => void) {}

  get seconds(): number {
    return (performance.now() - this.t0) / 1000;
  }

  poll(): string | null {
    this.polled = performance.now();
    if (this.reply === null) this.adopt(this); // (dropped while a teleport or a pause kept the queue from asking)
    return this.reply;
  }
}

const fmtR = (r: number): string => (r === Infinity ? 'everything in range' : r >= 1000 ? `${Math.round(r / 100) / 10} km` : `${Math.round(r)} m`);
const list = (m: readonly LoadItem[]): string => m.map((i) => (i.n > 1 ? `${i.what} (${i.n})` : i.what)).join(', ');

class LoadedSystem implements FeatureSystem, LoadedApi {
  readonly name = NAME;
  private wait: Wait | null = null;
  private readonly tl: TerrainLoad = { near: 0, far: 0, giants: 0, arches: 0 };
  private readonly sl = { scan: 0, build: 0 };
  private readonly owners = new Map<string, number>();
  last = '';

  constructor(private ctx: GameContext) {}

  init(): void {
    /* nothing until a scene waits */
  }

  get holding(): boolean {
    return this.wait !== null && this.wait.reply === null;
  }

  begin(args: string): Wait | string {
    const w = args.trim().toLowerCase().replace(/,/g, ' ').split(/\s+/).filter(Boolean);
    let maxS = LCFG.timeoutS;
    const mi = w.indexOf('max');
    if (mi >= 0) {
      const v = parseFloat(w[mi + 1]);
      if (!(v > 0)) return 'error: wait loaded … max <seconds>';
      maxS = Math.min(600, v);
      w.splice(mi, 2);
    }
    const scope: LoadScope = { radius: Infinity, targets: [] };
    if (w.length && /^\d+(\.\d+)?(m|km)?$/.test(w[0])) {
      const v = parseFloat(w[0]);
      scope.radius = Math.max(100, w[0].endsWith('km') ? v * 1000 : v);
      w.shift();
    }
    const { ctx } = this;
    if (w[0] === 'at' && w.length === 3 && Number.isFinite(Number(w[1])) && Number.isFinite(Number(w[2]))) {
      scope.targets.push({ x: Number(w[1]), z: Number(w[2]), name: `${w[1]} ${w[2]}` });
    } else if (w.length) {
      const words = w[0] === 'on' || w[0] === 'at' ? w.slice(1) : w;
      const t = words.length ? ctx.commands.findTarget(words) : null;
      if (!t) return `error: wait loaded [radius m] [at X Z | on <place>] [max S]: no place "${words.join(' ')}"`;
      scope.targets.push({ x: t.x, z: t.z, name: t.name });
    }
    this.wait = new Wait(scope, maxS, (x) => (this.wait = x));
    return this.wait;
  }

  missing(scope: Partial<LoadScope> = {}): LoadItem[] {
    const { ctx } = this;
    const L = ctx as unknown as Loaders & { features: Loaders };
    const R = scope.radius ?? Infinity;
    const out: LoadItem[] = [];
    const add = (what: string, n: number, must = true): void => {
      if (!(n > 0)) return;
      const same = out.find((i) => i.what === what);
      if (same) same.n += n;
      else out.push({ what, n, must });
    };
    const tp = ctx.features.teleport?.phase;
    add(TELEPORT, tp === 'cover' || tp === 'stream' || ctx.streaming?.busy ? 1 : 0);
    add('game code', ctx.lazy?.busy ? 1 : 0);
    const f = ctx.control.active.focus ?? ctx.engine.camera.position;
    const off = ctx.origin.offset;
    const T = ctx.terrain;
    // the ground: under you (and the targets in reach) solid, in view complete
    let solid = 0;
    const ground = (x: number, z: number, air: boolean): void => {
      // (flat worlds: the Earth is suspended, nothing streams)
      if (air || L.terrain.suspended) return;
      const r = Math.min(LCFG.groundR, R);
      // the road decks only exist within the road streaming radius of the player
      const deck = len2(x - f.x, z - f.z) + r < CONFIG.highway.nearRadius * 0.7;
      if (!T.isReady(x, z, r) || (deck && L.highways.isReady?.(x, z, r) === false)) solid++;
    };
    ground(f.x, f.z, f.y - ctx.world.groundHeightAt(f.x, f.z) > 150);
    for (const t of scope.targets ?? []) if (len2(t.x - off.x - f.x, t.z - off.z - f.z) < LCFG.targetReach) ground(t.x - off.x, t.z - off.z, false);
    add('solid ground', solid);
    const tl = this.tl;
    tl.near = tl.far = tl.giants = tl.arches = 0;
    L.terrain.loading?.(tl, R);
    add('land', tl.near);
    if (R > 3000) {
      add('the far horizon', tl.far);
      add('arches', tl.arches);
      add('giants', tl.giants, false);
      add('far towns', L.features.lod?.towns?.loading ? 1 : 0, false);
    }
    add('city blocks', L.world.chunksLeft ?? 0);
    add('roads', L.highways.loading?.(R) ?? 0);
    const S = ctx.features.structures;
    if (S) {
      S.loading(R, this.sl);
      add('sites', this.sl.build);
      add('site search', this.sl.scan);
    }
    add('spawned things', ctx.features.spawn?.stats().queued ?? 0);
    add('shaders', pendingWarms());
    for (const s of sources) add(s.what, s.left(ctx, R));
    // whatever the features still build (place lists run at a negative priority: nothing you see)
    this.owners.clear();
    ctx.tasks.pendingOwners(this.owners);
    for (const [o, n] of this.owners) if (!OWN_CHECK.has(o)) add(o, n, false);
    return out;
  }

  /** Every frame in every state (undrawn film steps too). */
  uiUpdate(realDt: number): void {
    const w = this.wait;
    if (!w) return;
    const { ctx } = this;
    if (w.reply !== null || performance.now() - w.polled > 5000) {
      this.wait = null; // answered, or its scene was cancelled
      (ctx as unknown as Loaders).terrain.rushOverlays?.(0);
      return;
    }
    // the scene stands still for this: more time for the build jobs
    const now = performance.now();
    const frameMs = now - w.lastT;
    w.lastT = now;
    // (a machine that needs 1 s per frame gives them a share of it, or nothing would ever finish)
    const ms = Math.max(ctx.engine.filming ? LCFG.filmMs : LCFG.liveMs, Math.min(250, frameMs * 0.3));
    (ctx as unknown as Loaders).terrain.rushOverlays?.(ms * 0.3);
    const end = now + ms;
    while (ctx.tasks.pending() > 0 && performance.now() < end) ctx.tasks.run();
    w.frames++;
    let miss = this.missing(w.scope);
    for (const m of miss) {
      if (w.waitedFor.size < 12) w.waitedFor.add(m.what);
      if (w.waitedFor.has(m.what)) w.until.set(m.what, w.seconds); // T2 hook (FR-0029-b)
    }
    if (miss[0]?.what !== TELEPORT) w.spent += Math.min(LCFG.frameCapS, frameMs / 1000);
    const s = w.spent;
    const late = s >= Math.min(LCFG.patienceS, w.maxS) || w.seconds >= w.maxS * 4 ? miss.filter((m) => !m.must) : [];
    if (late.length) miss = miss.filter((m) => m.must);
    // a fast plane always has new land ahead of it: each kind must have been complete once
    const v = ctx.control.handoff().velocity;
    if (len3(v.x, v.y, v.z) > LCFG.movingSpeed && w.frames > LCFG.settleFrames) {
      for (const k of w.waitedFor) if (!miss.some((m) => m.what === k)) w.seen.add(k);
      miss = miss.filter((m) => !w.seen.has(m.what));
    }
    if (miss.length) {
      w.calmS = w.calmFrames = 0;
      // (hard stop: four times the limit in real time, however slow the frames are)
      if (s >= w.maxS || w.seconds >= w.maxS * 4) {
        w.reply = `error: still loading after ${Math.round(w.seconds)} s: ${list(miss)} (wait loaded … max S waits longer, a smaller radius asks for less)`;
        this.last = w.reply;
      }
      return;
    }
    w.calmS += realDt;
    w.calmFrames++;
    if (w.calmS < LCFG.settleS || w.calmFrames < LCFG.settleFrames) return;
    const on = w.scope.targets.map((t) => ` + ${t.name}`).join('');
    w.reply = `ready in ${w.seconds.toFixed(1)} s: ${fmtR(w.scope.radius)}${on} loaded${w.waitedFor.size ? ` (waited for ${[...w.waitedFor].map((k) => `${k} ${(w.until.get(k) ?? 0).toFixed(1)} s`).join(', ')})` : ' (it was all there)'}${late.length ? ` · still building, may appear later: ${list(late)}` : ''}`;
    this.last = w.reply;
  }

  dispose(): void {
    this.wait = null;
  }
}

let sys: LoadedSystem | null = null;
registerFeature({ name: NAME, ids: ['FR-0010'], slot: 'fx', create: (ctx) => (sys = new LoadedSystem(ctx)) });

registerAgentCommand(
  NAME,
  (args) => {
    if (!sys) return 'error: loaded is off';
    const r = parseFloat(args[0] ?? '');
    const m = sys.missing({ radius: r > 0 ? r * (/km$/i.test(args[0]) ? 1000 : 1) : Infinity });
    return m.length ? `loading: ${list(m)}` : 'ready: everything around you is loaded';
  },
  'loaded [radius m] — is everything around you there right now, and what is missing · to make a scene wait for it: wait loaded [radius m] [at X Z | on <place>] [max S]',
  { feature: NAME },
);
registerAgentState(NAME, () => (sys ? { holding: sys.holding, last: sys.last } : null));
registerCodex({
  id: 'FR-0010',
  title: 'Wait until the world is loaded',
  pitch: 'Nothing pops in: the scene holds until every road, site and mountain around you is there.',
  category: 'Debug',
  feature: NAME,
  controls: { pc: 'command: wait loaded', pad: '-', phone: '-' },
  tryIt: 'rocket go; wait loaded; rocket reset; loaded',
});
