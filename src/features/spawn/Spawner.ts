import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import type { FeatureSave } from '../../core/Save';
import { withCompileBeforeShow } from '../../core/warm';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type SpawnableDef, type SpawnAt, type SpawnHandle } from '../../game/registry';
import { activeBodies, maxActiveBodies, spawnedCap } from './budget';
import { Crates } from './builtins/Crates';
import { DumbCars, type SizedSpawn } from './builtins/DumbCars';
import { Ramps } from './builtins/Ramps';
import { SPAWN } from './config';
import { layout } from './layout';
import { Markers } from './Markers';
import { isAirSpawnable, isEffectSpawnable, parseSpawnArgs, resolveSpawnable, type Formation, type SpawnArgs } from './resolve';
import { SpawnSound } from './sound';
import { len2 } from '../../core/math';
import { takeSeeded } from '../../core/take';

export const AGAIN_ACTION = 'god.spawnLast';
const OWNER = 'spawn';
const DEG = Math.PI / 180;

/** One spawned thing in the log (the cap, `spawned`, `despawn`, bookmarks, U). */
export interface SpawnLogEntry {
  readonly seq: number;
  readonly id: string;
  readonly name: string;
  readonly icon: string;
  readonly handle: SpawnHandle;
  /** Real time (s) it appeared. */
  readonly t: number;
  /** The yaw it was spawned with (rad). */
  readonly yaw: number;
  readonly batch: number;
}

/** ctx.features.spawn */
export interface SpawnApi {
  /** Spawn by id / name with the spawn command's options (ABSOLUTE `at`). Returns the report line. */
  spawnItem(id: string, o?: Omit<SpawnArgs, 'query'>): string;
  /** Run a `spawn …` argument list (the command's words). */
  command(args: string[]): string;
  /** U / pad View+X / the ↻ AGAIN chip: the last spawn again at the crosshair (or at a LOCAL point: G15 free cam).
   *  silent = no toast of its own (the god menu toasts the report). */
  again(at?: THREE.Vector3, silent?: boolean): string;
  /** Despawn: 'all', the n most recent, or every item of an id. Returns how many went. */
  despawn(which: 'all' | number | string): number;
  /** Spawned things alive now / the cap. */
  readonly alive: number;
  readonly cap: number;
  /** The last request (U repeats it), null before the first spawn. */
  readonly last: SpawnArgs | null;
  /** Bumps when something is spawned / despawned (the god menu rebuilds its Again / Clear cards). */
  readonly version: number;
  log(): readonly SpawnLogEntry[];
  /** T2-N10: the spawned crate / dumb car behind a collider handle (the size ray re-sizes it live), else null. */
  sizeHandle?(collider: number): SizedSpawn | null;
  /** Built-in crates / cars / ramps (stats). */
  stats(): Record<string, number>;
  /** Log something another feature created for the player (G03's leave-behind car twin): it counts toward the cap
   *  (the oldest spawned thing makes room), `spawned` lists it and `despawn all` clears it. */
  adopt(id: string, handle: SpawnHandle, o?: { name?: string; icon?: string; yaw?: number }): void;
}

interface PlanItem {
  ax: number;
  y: number;
  az: number;
  yaw: number;
  vx: number;
  vy: number;
  vz: number;
  how: SpawnAt['how'];
  startH: number;
}

interface Job {
  def: SpawnableDef;
  items: PlanItem[];
  i: number;
  made: number;
  failed: number;
  batch: number;
  sky: boolean;
  air: boolean;
  effect: boolean;
  moving: boolean;
  speed: number;
  foot: number;
  quiet: boolean;
  puffs: number;
  report: string;
  firstPos: THREE.Vector3 | null;
}

interface SpawnSaveData {
  last: SpawnArgs | null;
}

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _down = new THREE.Vector3(0, -1, 0);

const DEFAULT_LAST: SpawnArgs = { query: 'god.crate-stack', count: 1 };

/**
 * G04 · Spawn anything (feature 'spawn', slot postCamera): the `spawn` command (override of core's), placement
 * (front · crosshair · map pick · `at X Z` · sky), formations (line · grid · ring · scatter), ONCOMING ("moving
 * toward me": 150 m out, driving at you at 100 km/h; rings close in from all sides), the cap (spawnedCap, oldest
 * evicted) and the body budget (trimmed with a toast), batches sliced over frames through ctx.tasks when items are
 * heavy, the log (`spawned`, `despawn`, G14 bookmark lines), U / pad View+X / the phone ↻ AGAIN chip, sky-drop
 * target rings and sounds. Built-ins: crates (+ TNT, stacks), dumb cars, ramps, crowds (index.ts registers them).
 */
export class Spawner implements FeatureSystem, SpawnApi {
  readonly name = OWNER;
  readonly crates: Crates;
  readonly dumbCars: DumbCars;
  readonly ramps: Ramps;
  private markers: Markers;
  private sound: SpawnSound;
  private entries: SpawnLogEntry[] = [];
  private seq = 0;
  private batchSeq = 0;
  private jobs: Job[] = [];
  private lastReq: SpawnArgs | null = null;
  private againUntil = 0;
  private pruneT = 0;
  private offs = new Float32Array(3 * 256);
  private store: FeatureSave<SpawnSaveData>;
  private chip: HudButtonHandle | null = null;
  private trims = 0;
  private evictions = 0;
  private ver = 0;

  constructor(private readonly ctx: GameContext) {
    this.crates = new Crates(ctx);
    this.dumbCars = new DumbCars(ctx);
    this.ramps = new Ramps(ctx);
    this.markers = new Markers(ctx);
    this.sound = new SpawnSound(ctx);
    this.store = ctx.save.feature<SpawnSaveData>('spawn', { last: null });
    this.lastReq = this.store.data.last ?? null;
    ctx.input.registerAction(AGAIN_ACTION, { label: 'Spawn the last item again (at the crosshair)', keys: ['KeyU'], pad: ['AGAIN'], touch: 'chip', modes: 'all' });
    this.chip = ctx.ui.addButton({
      id: 'spawn.again', slot: 'chip', icon: '↻', label: 'AGAIN', modes: 'all', action: AGAIN_ACTION, touchOnly: true, priority: 6,
      visible: () => performance.now() < this.againUntil,
      progress: () => Math.max(0, (this.againUntil - performance.now()) / (Math.max(1, SPAWN.againChipS) * 1000)),
    });
  }

  init(): void {
    this.crates.init();
    this.ramps.init();
    this.markers.init();
    // G07: entering / leaving a flat world takes the ground away from everything spawned in the other world (it would
    // fall forever): the new world starts clean (switching floor kinds keeps the scene)
    this.ctx.events.on('worldProfile', (e) => {
      if (e.change !== 'enter' && e.change !== 'leave') return;
      const n = this.despawn('all');
      if (n > 0) this.toast(`🧹 ${n} spawned thing${n === 1 ? '' : 's'} stayed in the other world`, 2200);
    });
  }

  // ─────────────────────────────── API ───────────────────────────────
  get alive(): number {
    let n = 0;
    for (const e of this.entries) if (isAlive(e.handle)) n++;
    return n;
  }

  get cap(): number {
    return spawnedCap(this.ctx);
  }

  get last(): SpawnArgs | null {
    return this.lastReq;
  }

  get version(): number {
    return this.ver;
  }

  log(): readonly SpawnLogEntry[] {
    return this.entries;
  }

  sizeHandle(collider: number): SizedSpawn | null {
    return this.crates.byCollider(collider) ?? this.dumbCars.byCollider(collider);
  }

  spawnItem(id: string, o: Omit<SpawnArgs, 'query'> = {}): string {
    return this.run({ ...o, query: id });
  }

  command(args: string[]): string {
    if (!args.length) return this.listText();
    if (args[0] === 'again' || args[0] === 'last' || args[0] === 'repeat') return this.again();
    if (args[0] === 'list' || args[0] === 'help') return this.listText(args[1]);
    const a = parseSpawnArgs(args);
    if (typeof a === 'string') return a;
    return this.run(a);
  }

  again(at?: THREE.Vector3, silent = false): string {
    const last = this.lastReq ?? DEFAULT_LAST;
    const a: SpawnArgs = { ...last, how: 'crosshair', at: undefined, ahead: undefined, yaw: undefined, quiet: false };
    if (at) {
      const off = this.ctx.origin.offset;
      a.how = 'at';
      a.at = { ax: at.x + off.x, az: at.z + off.z };
    }
    const r = this.run(a);
    const first = r.split('\n')[0];
    if (!silent) this.toast(first.startsWith('error:') ? `⚠ ${first.slice(6).trim()}` : `↻ ${first.replace(/^spawn(ed|ing) /, '')}`, 1500);
    return r;
  }

  despawn(which: 'all' | number | string): number {
    this.prune();
    let list: SpawnLogEntry[];
    if (which === 'all') list = this.entries.slice();
    else if (typeof which === 'number') list = this.entries.filter((e) => isAlive(e.handle)).slice(-Math.max(0, Math.floor(which)));
    else {
      const def = resolveSpawnable(which);
      const id = def?.id ?? which;
      list = this.entries.filter((e) => e.id === id || e.id.startsWith(`${id}.`));
    }
    let n = 0;
    for (const e of list) {
      if (isAlive(e.handle)) n++;
      try {
        e.handle.despawn();
      } catch (err) {
        console.warn(`[spawn] despawn ${e.id} failed`, err);
      }
    }
    const gone = new Set(list);
    this.entries = this.entries.filter((e) => !gone.has(e));
    this.ver++;
    if (which === 'all') {
      // anything the built-ins still hold (spawned outside the log: older sessions, direct API calls)
      this.crates.clear();
      this.dumbCars.clear();
      this.ramps.clear();
      this.markers.clear();
      this.ctx.tasks.cancel(OWNER);
      this.jobs.length = 0;
      this.ctx.events.emit('spawn.cleared', { count: n });
    }
    return n;
  }

  stats(): Record<string, number> {
    const c = this.crates.stats();
    return { alive: this.alive, cap: this.cap, logged: this.entries.length, crates: c.crates, tnt: c.tnt, broken: c.broken, waiting: c.waiting, dumbCars: this.dumbCars.count, ramps: this.ramps.count, markers: this.markers.count, queued: this.jobs.length, trims: this.trims, evictions: this.evictions };
  }

  // ─────────────────────────────── the request ───────────────────────────────
  private run(a: SpawnArgs, mapPicked = false): string {
    const { ctx } = this;
    if (!a.query) return this.listText();
    const def = resolveSpawnable(a.query);
    if (!def) return `error: nothing spawnable called "${a.query}". ${suggest(a.query)}`;
    if (a.how === 'map') return this.pickOnMap(def, a);
    // count → cap (oldest evicted) → body budget (trimmed)
    let n = Math.max(1, Math.min(200, Math.round(a.count ?? 1)));
    const asked = n;
    const cap = this.cap;
    let trimmed = false;
    if (n > cap) {
      n = cap;
      trimmed = true;
    }
    const evicted = this.makeRoom(n, cap);
    const cost = def.cost ? def.cost.bodies ?? 0 : 1;
    if (cost > 0) {
      const free = maxActiveBodies(ctx) - SPAWN.bodyMargin - activeBodies(ctx);
      const allowed = Math.max(1, Math.floor(free / cost));
      if (allowed < n) {
        n = allowed;
        trimmed = true;
      }
    }
    if (trimmed) {
      this.trims++;
      if (!a.quiet) this.toast(`Trimmed to ${n} to stay smooth`, 1800);
    } else if (evicted && !a.quiet) this.toast(`Made room: the ${evicted === 1 ? 'oldest spawned thing' : `${evicted} oldest spawned things`} went (cap ${cap})`, 1600);
    const job = this.plan(def, a, n, mapPicked);
    this.remember(def, a, asked);
    // synchronously within the budget; the rest is sliced over the next frames (heavy models, Z02)
    const t0 = performance.now();
    while (job.i < job.items.length && (performance.now() - t0 < SPAWN.syncBudgetMs || takeSeeded())) this.spawnOne(job);
    if (job.i < job.items.length) {
      this.jobs.push(job);
      ctx.tasks.enqueue(OWNER, () => {
        const t1 = performance.now();
        while (job.i < job.items.length && performance.now() - t1 < 1.5) this.spawnOne(job);
        if (job.i < job.items.length) return false;
        this.finish(job);
        const k = this.jobs.indexOf(job);
        if (k >= 0) this.jobs.splice(k, 1);
        return true;
      });
      return `spawning ${n}× ${def.name} ${job.report} (${job.made} now, the rest over the next frames)${trimmed ? ` · trimmed from ${asked} to stay smooth` : ''}`;
    }
    this.finish(job);
    if (!job.made) return `error: ${def.name} could not spawn here${job.failed ? ` (${job.failed} refused)` : ''}`;
    return `spawned ${job.made}× ${def.name} ${job.report}${job.failed ? ` (${job.failed} refused: budget / room)` : ''}${trimmed ? ` · trimmed from ${asked} to stay smooth` : ''}${evicted ? ` · ${evicted} oldest removed (cap ${cap})` : ''}`;
  }

  /** Despawn the oldest alive entries until `n` more fit under the cap; returns how many went. */
  private makeRoom(n: number, cap: number): number {
    this.prune();
    let alive = this.alive;
    let evicted = 0;
    for (let i = 0; i < this.entries.length && alive + n > cap; i++) {
      const e = this.entries[i];
      if (!isAlive(e.handle)) continue;
      try {
        e.handle.despawn();
      } catch {
        /* owner gone */
      }
      alive--;
      evicted++;
    }
    if (evicted) {
      this.evictions += evicted;
      this.prune();
    }
    return evicted;
  }

  adopt(id: string, handle: SpawnHandle, o: { name?: string; icon?: string; yaw?: number } = {}): void {
    this.makeRoom(1, this.cap);
    const def = registry.spawnable(id);
    this.ver++;
    this.entries.push({ seq: ++this.seq, id, name: o.name ?? def?.name ?? id, icon: o.icon ?? def?.icon ?? '📦', handle, t: performance.now() / 1000, yaw: o.yaw ?? 0, batch: 0 });
    if (this.entries.length > SPAWN.logMax) this.prune(true);
  }

  /** `map` placement: the map opens in pick mode; the spawn happens at the picked point. */
  private pickOnMap(def: SpawnableDef, a: SpawnArgs): string {
    const { ctx } = this;
    const map = ctx.features.map;
    if (!map) return 'error: the map is off (?no=map): use `at X Z` instead';
    if (ctx.features.god?.isOpen) ctx.features.god.close();
    const ok = map.pickPoint(
      (p) => {
        if (!p) {
          this.toast('Spawn cancelled', 900);
          return;
        }
        const r = this.run({ ...a, how: 'at', at: { ax: p.ax, az: p.az } }, true);
        const first = r.split('\n')[0];
        this.toast(first.startsWith('error:') ? `⚠ ${first.slice(6).trim()}` : `${def.icon} ${first}`, 2000);
      },
      { title: `Pick where ${def.name} ${a.sky ? 'falls' : 'appears'}`, icon: def.icon || '📦' },
    );
    return ok ? `pick a spot on the map for ${def.name} (Esc cancels)` : 'error: the map cannot open now';
  }

  private remember(def: SpawnableDef, a: SpawnArgs, count: number): void {
    const last: SpawnArgs = { query: def.id, count };
    if (a.formation) last.formation = a.formation;
    if (a.sky) last.sky = true;
    if (a.skyH !== undefined) last.skyH = a.skyH;
    if (a.moving) last.moving = true;
    if (a.toward) last.toward = true;
    if (a.speed !== undefined) last.speed = a.speed;
    this.lastReq = last;
    this.store.update((d) => (d.last = last));
  }

  // ─────────────────────────────── placement ───────────────────────────────
  private plan(def: SpawnableDef, a: SpawnArgs, n: number, mapPicked: boolean): Job {
    const { ctx } = this;
    const off = ctx.origin.offset;
    const me = this.pose();
    const foot = Math.max(0.5, def.footprint ?? 2);
    const air = isAirSpawnable(def);
    const effect = isEffectSpawnable(def);
    const toward = !!a.toward && !effect;
    const moving = (!!a.moving || toward) && !effect;
    const speed = a.speed ?? SPAWN.moveSpeed;
    const sky = !!a.sky || a.how === 'sky';
    const how = a.how === 'sky' || !a.how ? 'front' : a.how;
    const T = new THREE.Vector3();
    let frameYaw = me.yaw;
    let refY = me.pos.y;
    let centreOnMe = false;
    let dist = 0;
    let words = '';
    if (how === 'at' && a.at) {
      T.set(a.at.ax - off.x, 0, a.at.az - off.z);
      T.y = groundAt(ctx, T.x, T.z);
      refY = T.y;
      const dx = T.x - me.pos.x;
      const dz = T.z - me.pos.z;
      if (dx * dx + dz * dz > 25) frameYaw = Math.atan2(dx, dz);
      words = mapPicked ? `at the picked spot (${Math.round(a.at.ax)} ${Math.round(a.at.az)})` : `at ${Math.round(a.at.ax)} ${Math.round(a.at.az)}`;
    } else if (how === 'crosshair') {
      const hit = this.crosshair(T, foot);
      _d.set(T.x - me.pos.x, 0, T.z - me.pos.z);
      dist = _d.length();
      frameYaw = this.cameraYaw();
      refY = T.y;
      words = hit ? `at the crosshair, ${Math.round(dist)} m away` : `${Math.round(dist)} m ahead (nothing under the crosshair)`;
    } else {
      dist = a.ahead ?? (toward ? (air ? SPAWN.oncomingDistAir : SPAWN.oncomingDist) : clamp(SPAWN.frontMin + foot * 1.5, SPAWN.frontMin, SPAWN.frontMax));
      // flying: "in front" = in the air ahead of you at your height, far enough to see it coming (you fly into it)
      if (me.airborne && !air && a.ahead === undefined && !sky) dist = Math.max(dist, 120, me.speed * 2.4);
      T.copy(me.pos).addScaledVector(me.fwd, dist);
      T.y = groundAt(ctx, T.x, T.z);
    }
    const midAir = me.airborne && how === 'front' && !air && !sky;
    let form: Formation = a.formation ?? 'auto';
    if (n === 1 && form === 'auto') form = 'grid';
    // rings: around you (front, no explicit distance) and every ONCOMING ring closes in on you from all sides
    if (form === 'ring' && n > 1 && ((how === 'front' && a.ahead === undefined) || toward) && how !== 'at') {
      T.set(me.pos.x, groundAt(ctx, me.pos.x, me.pos.z), me.pos.z);
      centreOnMe = true;
    }
    if (toward && !centreOnMe) {
      const dx = T.x - me.pos.x;
      const dz = T.z - me.pos.z;
      if (dx * dx + dz * dz > 4) frameYaw = Math.atan2(dx, dz);
    }
    const seed = a.seed ?? (this.batchSeq * 7919 + 17) % 100003;
    const offs = this.offs.length >= n * 3 ? this.offs : (this.offs = new Float32Array(n * 3));
    const L = layout(
      {
        formation: form, n, foot, spacingK: SPAWN.spacing, ringMin: SPAWN.ringMin, ringK: SPAWN.ringK,
        ringAtLeast: centreOnMe ? (toward ? SPAWN.oncomingDist * 0.6 : foot * 2 + 10) : 0,
        scatterRadius: SPAWN.scatterRadius, wall: toward && form === 'line', seed, sky,
      },
      offs,
    );
    const fx = Math.sin(frameYaw);
    const fz = Math.cos(frameYaw);
    const rx = -Math.cos(frameYaw);
    const rz = Math.sin(frameYaw);
    // front: never on top of you (push the formation beyond its near edge)
    if (how === 'front' && !centreOnMe && a.ahead === undefined) {
      const need = -L.minAlong + foot + 8;
      if (dist < need) {
        dist = need;
        T.copy(me.pos).addScaledVector(me.fwd, dist);
        T.y = groundAt(ctx, T.x, T.z);
      }
    }
    if (!words) words = centreOnMe ? 'in a ring around you' : `${Math.round(dist)} m ahead`;
    const items: PlanItem[] = [];
    const rnd = mulberry(seed ^ 0x9e3779b9);
    const skyH = a.skyH ?? SPAWN.skyHeight;
    const stagger = n > 1 ? (a.skyH !== undefined ? a.skyH : SPAWN.skyStagger) : 0;
    for (let i = 0; i < n; i++) {
      const across = offs[i * 3];
      const along = offs[i * 3 + 1];
      const face = offs[i * 3 + 2];
      const x = T.x + rx * across + fx * along;
      const z = T.z + rz * across + fz * along;
      const g = this.surfaceAt(x, z, refY);
      // travel = where it faces and drives: ONCOMING faces you; rings face their centre (you)
      const travel = centreOnMe && L.formation === 'ring' ? frameYaw + face : (toward ? frameYaw + Math.PI : frameYaw) + face;
      let yaw = travel;
      if (sky && !air && !moving) yaw += (rnd() - 0.5) * Math.PI * 2; // a rain lands every which way
      if (a.yaw !== undefined) yaw = a.yaw * DEG;
      let y = g;
      let itemHow: SpawnAt['how'] = how === 'at' ? (mapPicked ? 'map' : 'command') : how === 'crosshair' ? 'crosshair' : 'front';
      let startH = 0;
      if (air) {
        if ((moving || sky) && me.airborne) {
          y = Math.max(me.pos.y, g + 60) + (i % 3) * 25;
          itemHow = 'sky';
        } else if (sky) {
          y = g + Math.max(150, skyH) + rnd() * stagger;
          itemHow = 'sky';
        }
      } else if (sky) {
        startH = skyH + rnd() * stagger;
        y = g + startH;
        itemHow = 'sky';
      } else if (midAir && me.pos.y - g > 25) {
        // at your altitude (a little spread in height for a grid / scatter), falling: crates, cars, flak blasts
        y = me.pos.y + (n > 1 ? (rnd() - 0.5) * Math.min(30, foot * 4) : 0);
        startH = y - g;
        itemHow = 'sky';
      }
      let vx = 0;
      let vy = sky && !air ? -SPAWN.skyDropSpeed : 0;
      let vz = 0;
      if (moving && !air) {
        const dir = a.yaw !== undefined ? yaw : travel; // ring + moving: everything converges on you
        vx = Math.sin(dir) * speed;
        vz = Math.cos(dir) * speed;
      }
      if (effect) {
        vx = vz = 0;
        vy = 0;
      }
      items.push({ ax: x + off.x, y, az: z + off.z, yaw, vx, vy, vz, how: itemHow, startH });
    }
    let report = n > 1 && !centreOnMe ? `in a ${L.formation === 'line' && toward ? 'wall' : L.formation} ${words}` : words;
    if (sky && !air) report += `, falling from ${Math.round(skyH)}${stagger ? `–${Math.round(skyH + stagger)}` : ''} m`;
    else if (midAir) report += ', in the air at your height';
    if (toward) report += `, coming at you at ${Math.round(speed * 3.6)} km/h`;
    else if (moving) report += `, moving at ${Math.round(speed * 3.6)} km/h`;
    return {
      def, items, i: 0, made: 0, failed: 0, batch: ++this.batchSeq, sky: sky && !air, air, effect, moving, speed, foot,
      quiet: !!a.quiet, puffs: 0, report, firstPos: null,
    };
  }

  private spawnOne(job: Job): void {
    const { ctx } = this;
    const it = job.items[job.i++];
    const off = ctx.origin.offset;
    const at: SpawnAt = {
      position: new THREE.Vector3(it.ax - off.x, it.y, it.az - off.z),
      yaw: it.yaw,
      velocity: new THREE.Vector3(it.vx, it.vy, it.vz),
      how: it.how,
    };
    const def = job.def;
    const prevOwner = ctx.perf.owner;
    ctx.perf.owner = def.feature; // Z01: draw-call owner of what it adds
    let h: SpawnHandle | null = null;
    try {
      const r = withCompileBeforeShow(ctx, () => def.spawn(at, ctx)) as unknown;
      if (r && typeof (r as { then?: unknown }).then === 'function') {
        // Z12 firstUse spawnables load first: a sparkle at the spot meanwhile
        this.sparkle(at.position);
        job.made++;
        (r as Promise<SpawnHandle | null>).then(
          (hh) => {
            if (hh) this.logIt(job, hh, it);
          },
          (err) => console.warn(`[spawn] ${def.id} failed to load`, err),
        );
        return;
      }
      h = r as SpawnHandle | null;
    } catch (err) {
      job.failed++;
      if (job.failed === 1) console.error(`[spawn] ${def.id} threw`, err);
      return;
    } finally {
      ctx.perf.owner = prevOwner;
    }
    if (!h) {
      job.failed++;
      return;
    }
    job.made++;
    this.logIt(job, h, it);
    if (!job.firstPos) job.firstPos = at.position.clone();
    // V01 fleet cars brake when parked: ONCOMING / moving ones keep driving (duck-typed handle)
    if (job.moving && !job.air) {
      const fleet = h as unknown as { setAi?: (ai: 'parked' | 'cruise' | 'none', speed?: number) => void };
      try {
        fleet.setAi?.('cruise', job.speed);
      } catch {
        /* not a fleet handle */
      }
    }
    if (job.sky && !job.effect) this.markers.add(h, job.foot, Math.max(10, it.startH));
    else if (!job.effect && !job.air && SPAWN.puffs && job.puffs < 10) {
      job.puffs++;
      ctx.fx.dust(at.position, Math.min(1.2, 0.3 + job.foot * 0.06), '#efe2c8');
    }
  }

  private finish(job: Job): void {
    const { ctx } = this;
    if (!job.made) return;
    ctx.events.emit('perf.prewarm', { key: `spawned:${job.def.id}` }); // Z02: its owner may prewarm what it will do next
    this.againUntil = performance.now() + Math.max(1, SPAWN.againChipS) * 1000;
    this.chip?.flash();
    if (!job.quiet) {
      if (job.sky) {
        let lo = Infinity;
        for (const it of job.items) if (it.startH < lo) lo = it.startH;
        // fall time from lo m with the initial drop speed
        const v0 = SPAWN.skyDropSpeed;
        const g = 9.81;
        this.sound.whistle(Number.isFinite(lo) ? (-v0 + Math.sqrt(v0 * v0 + 2 * g * lo)) / g : 3);
      } else if (!job.effect) this.sound.pop(job.made);
    }
    const p = job.firstPos ?? _p.set(job.items[0].ax - ctx.origin.offset.x, job.items[0].y, job.items[0].az - ctx.origin.offset.z);
    ctx.events.emit('spawn.spawned', { id: job.def.id, count: job.made, position: p, sky: job.sky, batch: job.batch });
  }

  private logIt(job: Job, h: SpawnHandle, it: PlanItem): void {
    this.ver++;
    this.entries.push({ seq: ++this.seq, id: job.def.id, name: job.def.name, icon: job.def.icon, handle: h, t: performance.now() / 1000, yaw: it.yaw, batch: job.batch });
    if (this.entries.length > SPAWN.logMax) this.prune(true);
  }

  /** Drop dead entries (and the oldest beyond logMax). */
  private prune(hard = false): void {
    let w = 0;
    const list = this.entries;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (isAlive(e.handle)) list[w++] = e;
    }
    list.length = w;
    if (hard && list.length > SPAWN.logMax) list.splice(0, list.length - SPAWN.logMax);
  }

  // ─────────────────────────────── where ───────────────────────────────
  /** The controllable's pose (LOCAL): position, heading, forward, airborne (> 25 m above the ground). */
  private pose(): { pos: THREE.Vector3; yaw: number; fwd: THREE.Vector3; airborne: boolean; speed: number } {
    const { ctx } = this;
    const pos = new THREE.Vector3();
    const fwd = new THREE.Vector3();
    let yaw = 0;
    let airborne = false;
    let speed = 0;
    const st = ctx.game.state;
    if (st === 'driving' || st === 'paused') {
      const h = ctx.control.handoff();
      pos.copy(h.position);
      yaw = h.yaw;
      airborne = !h.grounded && h.agl > 25;
      speed = len2(h.velocity.x, h.velocity.z);
    } else {
      const cam = ctx.engine.camera;
      cam.getWorldPosition(pos);
      cam.getWorldDirection(fwd);
      yaw = Math.atan2(fwd.x, fwd.z);
      pos.y = groundAt(ctx, pos.x, pos.z);
    }
    fwd.set(Math.sin(yaw), 0, Math.cos(yaw));
    return { pos, yaw, fwd, airborne, speed };
  }

  private cameraYaw(): number {
    this.ctx.engine.camera.getWorldDirection(_d);
    return Math.atan2(_d.x, _d.z);
  }

  /**
   * The ray from the camera through the screen centre: physics (G.WORLD, 2 km), then a march over the terrain
   * height (far ground has no colliders); false = nothing hit (fallback: 40 m ahead of you). Pulled back toward
   * the camera by the footprint so things don't appear inside the wall you aimed at.
   */
  private crosshair(out: THREE.Vector3, foot: number): boolean {
    const { ctx } = this;
    const cam = ctx.engine.camera;
    cam.getWorldPosition(_o);
    cam.getWorldDirection(_d);
    const range = SPAWN.crosshairRange;
    let t = -1;
    try {
      const hit = ctx.physics.raycast(_o, _d, range, groups(G.ALL, G.WORLD));
      if (hit) t = hit.toi;
    } catch {
      t = -1;
    }
    if (t < 0) {
      // terrain march: growing steps, then 6 bisections
      let a = 1;
      let s = 3;
      for (let d = 3; d <= range; d += s) {
        _t.copy(_o).addScaledVector(_d, d);
        if (_t.y <= groundAt(ctx, _t.x, _t.z)) {
          let lo = a;
          let hi = d;
          for (let k = 0; k < 6; k++) {
            const m = (lo + hi) / 2;
            _t.copy(_o).addScaledVector(_d, m);
            if (_t.y <= groundAt(ctx, _t.x, _t.z)) hi = m;
            else lo = m;
          }
          t = hi;
          break;
        }
        a = d;
        s = 3 + d * 0.03;
      }
    }
    if (t < 0) {
      const me = this.pose();
      out.copy(me.pos).addScaledVector(me.fwd, SPAWN.crosshairFallback);
      out.y = groundAt(ctx, out.x, out.z);
      return false;
    }
    out.copy(_o).addScaledVector(_d, Math.max(0, t - foot * 0.6));
    out.y = this.surfaceAt(out.x, out.z, _o.y + _d.y * t);
    return true;
  }

  /** Ground under (x, z): the terrain / street, or a deck / roof just under the reference height (bridges, roofs). */
  private surfaceAt(x: number, z: number, refY: number): number {
    const { ctx } = this;
    const g = groundAt(ctx, x, z);
    if (refY - g > 3) {
      _t.set(x, refY + 4, z);
      try {
        const hit = ctx.physics.raycast(_t, _down, refY + 4 - g + 1, groups(G.ALL, G.WORLD));
        if (hit) {
          const y = refY + 4 - hit.toi;
          if (y > g + 1) return y;
        }
      } catch {
        /* no physics */
      }
    }
    return g;
  }

  private sparkle(p: THREE.Vector3): void {
    const { ctx } = this;
    ctx.fx.sparks(p, _up, 0.7);
    ctx.fx.flash?.(p.x, p.y + 1, p.z, 1.6, 0.3, 14);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  postStep(dt: number): void {
    this.crates.postStep(dt);
    this.dumbCars.postStep(dt);
  }

  update(dt: number, alpha: number): void {
    if (this.ctx.input.pressed(AGAIN_ACTION)) this.again();
    this.crates.update(dt, alpha);
    this.dumbCars.update(dt, alpha);
    this.markers.update(dt);
    this.pruneT -= dt;
    if (this.pruneT <= 0) {
      this.pruneT = 0.5;
      this.prune();
    }
  }

  // ─────────────────────────────── text ───────────────────────────────
  listText(group?: string): string {
    const g = new Map<string, string[]>();
    for (const s of registry.spawnables()) {
      if (group && !s.group.toLowerCase().includes(group.toLowerCase())) continue;
      g.set(s.group, [...(g.get(s.group) ?? []), s.id]);
    }
    if (!g.size) return group ? `error: no spawnable group like "${group}"` : 'nothing spawnable registered yet';
    return [
      'spawn <id|name> [xN] [line|grid|ring|scatter] [ahead M | crosshair | at X Z | map] [sky [H]] [moving [toward]] [speed V [kmh]] · spawn again · spawned · despawn all|N|<id>',
      ...[...g].map(([k, v]) => `  ${k}: ${v.join(' · ')}`),
    ].join('\n');
  }

  spawnedText(): string {
    this.prune();
    const list = this.entries;
    if (!list.length) return `nothing spawned is alive (cap ${this.cap})`;
    const { ctx } = this;
    const me = this.pose();
    const now = performance.now() / 1000;
    const rows = list.slice(-40).reverse().map((e) => {
      const p = e.handle.position;
      const where = p ? `${Math.round(p.distanceTo(me.pos))} m away, ${Math.round(p.x + ctx.origin.offset.x)} ${Math.round(p.z + ctx.origin.offset.z)}${p.y - groundAt(ctx, p.x, p.z) > 3 ? `, ${Math.round(p.y - groundAt(ctx, p.x, p.z))} m up` : ''}` : 'somewhere';
      return `  #${e.seq} ${e.icon} ${e.id} · ${where} · ${Math.round(now - e.t)} s ago`;
    });
    return [`${list.length} spawned alive (cap ${this.cap}, active bodies ${activeBodies(ctx)} / ${maxActiveBodies(ctx)})`, ...rows, list.length > 40 ? `  … ${list.length - 40} older` : ''].filter(Boolean).join('\n');
  }

  /** G14: lines that bring the spawned things back (ABSOLUTE, max 32, oldest first). */
  bookmarkLines(): string {
    this.prune();
    const off = this.ctx.origin.offset;
    const out: string[] = [];
    for (const e of this.entries.slice(-32)) {
      if (!/^[a-z0-9._-]+$/.test(e.id)) continue;
      if (e.id.startsWith('kit.')) continue; // G08 saves its contraptions itself, with their params (bookmark part 'kit')
      const p = e.handle.position;
      if (!p) continue;
      out.push(`spawn ${e.id} at ${Math.round((p.x + off.x) * 10) / 10} ${Math.round((p.z + off.z) * 10) / 10} yaw ${Math.round(e.yaw / DEG)} quiet`);
    }
    return out.join('\n');
  }

  json(): Record<string, unknown> {
    const s = this.stats();
    return { ...s, last: this.lastReq ? this.lastReq.query : null, againS: Math.max(0, Math.round((this.againUntil - performance.now()) / 100) / 10) };
  }

  private toast(text: string, ms: number): void {
    this.ctx.events.emit('toast', { text, ms });
  }

  dispose(): void {
    this.ctx.tasks.cancel(OWNER);
    this.jobs.length = 0;
    this.chip?.remove();
    this.chip = null;
    this.crates.dispose();
    this.dumbCars.dispose();
    this.ramps.dispose();
    this.markers.dispose();
    this.entries.length = 0;
  }
}

function isAlive(h: SpawnHandle): boolean {
  try {
    return !!h.alive;
  } catch {
    return false;
  }
}

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function suggest(q: string): string {
  const all = registry.spawnables();
  const w = q.split(/[.\s]+/)[0] ?? q;
  const near = all.filter((s) => s.id.includes(w) || s.name.toLowerCase().includes(w)).slice(0, 8).map((s) => s.id);
  return near.length ? `Close: ${near.join(', ')}` : `"spawnables" lists them (${all.length})`;
}
