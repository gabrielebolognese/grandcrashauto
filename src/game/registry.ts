import type * as THREE from 'three';
import { reportError } from '../core/debugOverlay';
import { handleDead, leakWatch } from '../core/leakWatch';
import type { CommandTarget } from './commands';
import type { GameContext, PlayerMode } from './contracts';

/**
 * Z00 · God-menu registries (storage + duplicate checks; the menus are G01 Become/Spawn/Teleport, G11 Codex…).
 * Features call these at import time or in create(). Plain arrays: zero per-frame cost. Every entry carries its
 * owner `feature`; a duplicate id is a boot error on the debug overlay (both owners) and the second one is ignored.
 * Content ids are readable kinds `<kind>.<variant>` (car.coupe, plane.jumbo, jet.viper, barrel.explosive,
 * city.downtown); Codex ids are feature IDs (H01) or core.<x>. Owner: T1. Names below are FROZEN.
 */

// ─────────────────────────────── Become (playables) ───────────────────────────────
/** Position + motion handed from one controllable to the next (LOCAL coordinates). */
export interface Handoff {
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  yaw: number; // rad, 0 = +Z (CLAUDE.md conventions)
  pitch: number;
  agl: number; // m above the ground
  grounded: boolean;
}

export interface Playable {
  readonly id: string;
  readonly mode: PlayerMode;
  /** Take control here (spawn / show / wake up). */
  enter(h: Handoff): void;
  /** Give control away: hide / park / despawn, and return where it was. */
  exit(): Handoff;
  /** Move it (keeps control). */
  place(h: Handoff): void;
  /** Where it is now (fills `out`). */
  handoff(out: Handoff): Handoff;
  /** Streaming / shadow focus while active. */
  readonly focus: THREE.Vector3 | null;
  explode?(): void;
  reset?(): void;
  /** F / pad INTERACT: return true when handled. */
  interact?(): boolean;
  readonly crashed?: boolean;
}

export type PlayableGroup = 'Cars' | 'Trucks' | 'Machines' | 'Planes' | 'Jets' | 'Helicopters' | 'Ships' | 'Characters' | 'Other';

export interface PlayableDef {
  id: string;
  name: string;
  icon: string;
  group: PlayableGroup;
  mode: PlayerMode;
  feature: string;
  /** Becomes airborne (planes, jets, helis, the hero): Become keeps altitude and speed. */
  air?: boolean;
  /** Minimum height above ground when becoming it in the air. */
  minAgl?: number;
  /** Z12: other lazy features it hands over to ('hero' for "Hero: my character"); its own feature loads anyway. */
  needs?: readonly string[];
  /** Cruise speed m/s (Become from a standstill in the air). */
  cruise?: number;
  get(ctx: GameContext): Playable;
}

// ─────────────────────────────── Spawn ───────────────────────────────
export interface SpawnAt {
  position: THREE.Vector3; // LOCAL
  yaw: number;
  velocity?: THREE.Vector3;
  how: 'front' | 'crosshair' | 'map' | 'sky' | 'command';
}

export interface SpawnHandle {
  readonly alive: boolean;
  readonly position: THREE.Vector3 | null;
  despawn(): void;
}

export interface SpawnableDef {
  id: string;
  name: string;
  icon: string;
  group: string;
  feature: string;
  /** Rough cost per instance (perf budget hints in the Spawn menu). */
  cost?: { bodies?: number; draws?: number };
  /** Radius (m) it needs; multi-spawns spread by it. */
  footprint?: number;
  spawn(at: SpawnAt, ctx: GameContext): SpawnHandle | null;
}

// ─────────────────────────────── Teleport (places) ───────────────────────────────
export interface PlaceDef {
  id: string;
  name: string;
  icon: string;
  category: 'city' | 'airport' | 'biome' | 'wonder' | 'island' | 'tower' | 'site' | 'road' | 'custom'
    | 'egg'; // T4 hook (O03): Teleport → Easter eggs
  feature: string;
  /** ABSOLUTE coordinates (absolute = local + ctx.origin.offset). */
  ax: number;
  az: number;
  ay?: number;
  yaw?: number;
  /** Distance ring (W01), for the Teleport menu grouping. */
  ring?: number;
  blurb?: string;
  /** How you arrive: in the air (agl m), at a speed, facing a heading (deg, 0 = north). */
  arrive?: { agl?: number; speed?: number; heading?: number };
}

// ─────────────────────────────── Codex ───────────────────────────────
export interface CodexEntry {
  id: string;
  title: string;
  pitch: string;
  category: string;
  feature: string;
  controls: { pc: string; pad: string; phone: string };
  /** Registered input action ids it uses (the Codex shows their live bindings). */
  actions?: string[];
  /** A gca script that sets up a demo (TRY IT): "become hero; wait 1; spawn car.sedan x6 ahead 40". */
  tryIt?: string;
}

// ─────────────────────────────── commands + agent state ───────────────────────────────
/** args = the command's words after its name (lowercased), raw = the whole command as typed. Return a report;
 * start it with "error:" on failure. */
export type AgentHandler = (args: string[], raw: string, ctx: GameContext) => string;

export interface AgentCommandOpts {
  aliases?: string[];
  /** Owner feature (folder name); default 'core'. */
  feature?: string;
  /** Replace an Agent built-in or a core fallback of the same name (teleport, places, become, spawn, try): the old
   * syntax must keep working (endpoint contract). */
  override?: true;
}

export interface AgentCommand {
  name: string;
  handler: AgentHandler;
  doc: string;
  feature: string;
  aliases: string[];
  override: boolean;
}

// ─────────────────────────────── target + aim providers (ASK-T4-mxpvz9dg) ───────────────────────────────
/**
 * A target phrase resolver: `words` = the phrase after `target` (lowercased), e.g. ['arch']. Return ABSOLUTE x / z +
 * a display name, or null when the phrase is not yours. Asked FIRST by `ctx.commands.findTarget` (before the concert,
 * map places, registered places and towers), in registration order. Keep it cheap: no allocation when it is not yours.
 */
export type TargetProvider = (words: readonly string[], ctx: GameContext) => CommandTarget | null;
/**
 * An aim height: the Y (m, never shifts) a homing plane / the director should aim at near ABSOLUTE (ax, az), or null when
 * you have nothing there. Asked by `ctx.commands.aimAt` AFTER the towers, in registration order.
 */
export type AimProvider = (ax: number, az: number, ctx: GameContext) => number | null;

// ─────────────────────────────── god menu tabs other lanes fill ───────────────────────────────
export interface GodItem {
  id: string;
  tab: 'weapons' | 'world' | 'time' | 'chaos';
  section?: string;
  label: string;
  icon: string;
  feature: string;
  kind: 'button' | 'toggle' | 'slider' | 'choice';
  get?(): number | boolean | string;
  set?(v: number | boolean | string): void;
  onPress?(): void;
  /**
   * Buttons only: hold-to-confirm, in real seconds (G01). Mouse / touch / Enter / Space / pad A held that long on the
   * card (or its detail button) runs onPress while a ring fills; a short tap just says "hold". Commands bypass it.
   */
  hold?: number;
  min?: number;
  max?: number;
  step?: number;
  options?: { value: string; label: string }[];
  /** The gca equivalent, shown for filming. */
  command?: string;
}

// ─────────────────────────────── storage ───────────────────────────────
const playables: PlayableDef[] = [];
const spawnables: SpawnableDef[] = [];
const places: PlaceDef[] = [];
const placeProviders: PlaceProvider[] = [];

/**
 * Z09-e · place providers are the slowest thing an arrival meets: they cache per region, so right after a jump each one
 * redoes its search (sites, lattices, far `terrain.heightAt` = cold highway routes): 0.6–3.7 s single frames on the GPU
 * timing run (wondersUi's sweep, the Teleporter's seen sweep, every `registry.places` caller). The registry now times
 * every call (`placeStats`, a `place:<feature>` perf mark on slow ones, so `perf hitches` names the provider), and
 * while an arrival streams (`ctx.streaming.quiet`) a provider that answered before returns its last list (ABSOLUTE
 * places: still valid, just from the old neighbourhood) so the main thread uploads the new view instead.
 */
interface PlaceProvider {
  fn: (ctx: GameContext) => PlaceDef[];
  feature: string;
  last: PlaceDef[] | null;
  n: number;
  held: number;
  lastMs: number;
  maxMs: number;
  totalMs: number;
}
/** A call slower than this leaves a perf mark (hitch records list it). */
const PLACE_SLOW_MS = 40;

function askProvider(pr: PlaceProvider, ctx: GameContext): PlaceDef[] {
  if (pr.last && ctx.streaming?.quiet) {
    pr.held++;
    return pr.last;
  }
  const t0 = performance.now();
  let list: PlaceDef[] = [];
  try {
    list = pr.fn(ctx) ?? [];
  } catch (err) {
    reportError(`[registry] place provider (${pr.feature}) threw`, err);
  }
  const ms = performance.now() - t0;
  if (pr.feature === 'provider' && list.length && list[0]?.feature) pr.feature = list[0].feature;
  pr.n++;
  pr.lastMs = ms;
  pr.totalMs += ms;
  if (ms > pr.maxMs) pr.maxMs = ms;
  pr.last = list;
  if (ms > PLACE_SLOW_MS) ctx.perf?.mark?.(`place:${pr.feature}`);
  return list;
}
const codex: CodexEntry[] = [];
const commands = new Map<string, AgentCommand>(); // name and aliases → command
const commandList: AgentCommand[] = [];
const agentState = new Map<string, { read: (ctx: GameContext) => unknown; feature: string }>();
const godItems: GodItem[] = [];
const bookmarkParts = new Map<string, (ctx: GameContext) => string>();
const targetProviders: { fn: TargetProvider; feature: string }[] = [];
const aimProviders: { fn: AimProvider; feature: string }[] = [];
/** Built-in agent words (Agent.ts reserveCommandNames): registered names that collide need override (reportShadowed). */
let reservedCommands: ReadonlySet<string> | null = null;
let version = 0;

const ownerOf = (key: string) => (key.includes('.') ? key.slice(0, key.indexOf('.')) : 'core');

function addUnique<T extends { id: string; feature: string }>(list: T[], item: T, what: string): boolean {
  if (!item || typeof item.id !== 'string' || !item.id) {
    reportError(`[registry] ${what} without an id`, item);
    return false;
  }
  const prev = list.find((x) => x.id === item.id);
  if (prev) {
    reportError(`[registry] duplicate ${what} "${item.id}" from "${prev.feature}" and "${item.feature}": the second one is ignored`);
    return false;
  }
  list.push(item);
  version++;
  return true;
}

export function registerPlayable(d: PlayableDef): void {
  addUnique(playables, d, 'playable');
}

export function registerSpawnable(d: SpawnableDef): void {
  if (addUnique(spawnables, d, 'spawnable') && leakWatch.enabled) watchSpawns(d);
}

/**
 * Z08 (?debug / ?leak only): every handle the spawnable returns, from any caller (G04, the editor, the bench…), is
 * watched as `spawn:<id>`; once `alive` reads false it must become unreachable (leakWatch survivors name it).
 */
function watchSpawns(d: SpawnableDef): void {
  const raw = d.spawn;
  const label = `spawn:${d.id}`;
  const watch = (h: unknown): void => {
    if (h && typeof h === 'object') leakWatch.track(h as SpawnHandle, label, handleDead);
  };
  try {
    d.spawn = function (this: SpawnableDef, at: SpawnAt, ctx: GameContext): SpawnHandle | null {
      // as its feature, whoever calls (G04, the editor, the bench): what it subscribes / adds is charged to it
      const r = (ctx?.perf ? ctx.perf.run(d.feature, () => raw.call(this, at, ctx)) : raw.call(this, at, ctx)) as unknown;
      if (r && typeof (r as { then?: unknown }).then === 'function') (r as Promise<unknown>).then(watch, () => {});
      else watch(r);
      return r as SpawnHandle | null;
    };
  } catch {
    /* a frozen def: not watched */
  }
}

/** A fixed place, or a provider of dynamic places (POIs discovered at runtime): providers are asked on every query. */
export function registerPlace(d: PlaceDef | ((ctx: GameContext) => PlaceDef[])): void {
  if (typeof d === 'function') {
    placeProviders.push({ fn: d, feature: (d as { feature?: string }).feature ?? 'provider', last: null, n: 0, held: 0, lastMs: 0, maxMs: 0, totalMs: 0 });
    version++;
    return;
  }
  addUnique(places, d, 'place');
}

export function registerCodex(e: CodexEntry): void {
  addUnique(codex, e, 'codex entry');
}

export function registerAgentCommand(name: string, handler: AgentHandler, doc: string, opts?: AgentCommandOpts): void {
  const feature = opts?.feature ?? 'core';
  const key = String(name ?? '').toLowerCase().trim();
  if (!key || /\s/.test(key) || typeof handler !== 'function') {
    reportError(`[registry] agent command "${name}" (${feature}): needs a one-word name and a handler`);
    return;
  }
  const cmd: AgentCommand = { name: key, handler, doc: doc ?? '', feature, aliases: (opts?.aliases ?? []).map((a) => a.toLowerCase()), override: !!opts?.override };
  for (const n of [key, ...cmd.aliases]) {
    const prev = commands.get(n);
    if (!prev) continue;
    // a feature may replace core's minimal fallback (become / spawn / teleport / try) with override: true
    if (prev.feature === 'core' && feature !== 'core' && cmd.override) {
      removeCommand(prev);
      continue;
    }
    reportError(`[registry] duplicate agent command "${n}" from "${prev.feature}" and "${feature}": the second one is ignored`);
    return;
  }
  for (const n of [key, ...cmd.aliases]) commands.set(n, cmd);
  commandList.push(cmd);
  version++;
  reportShadowed(cmd);
}

/**
 * The words the Agent handles itself (src/agent/Agent.ts BUILTIN_COMMANDS, reserved once at import). A registered
 * command or alias with one of these names only runs with `override: true`; without it the built-in wins silently,
 * so that is a boot error naming the feature (Z11 health: lanes don't test, the video maker would get the old verb).
 */
function reportShadowed(cmd: AgentCommand): void {
  const res = reservedCommands;
  if (!res || cmd.override) return;
  const hit = [cmd.name, ...cmd.aliases].filter((n) => res.has(n));
  if (hit.length) {
    reportError(
      `[registry] agent command "${cmd.name}" (${cmd.feature}): ${hit.map((n) => `"${n}"`).join(', ')} ${hit.length > 1 ? 'are built-in agent words' : 'is a built-in agent word'}, so the built-in runs instead: rename it or pass { override: true }`,
    );
  }
}

/** Agent.ts reserves its built-in command words (checks what is already registered, then every new registration). */
export function reserveCommandNames(names: ReadonlySet<string>): void {
  reservedCommands = names;
  for (const c of commandList) reportShadowed(c);
}

function removeCommand(c: AgentCommand): void {
  for (const [n, v] of commands) if (v === c) commands.delete(n);
  const i = commandList.indexOf(c);
  if (i >= 0) commandList.splice(i, 1);
}

/** gca.json().features[key] = read(ctx) (namespaced: 'hero' or 'hero.form'). */
export function registerAgentState(key: string, read: (ctx: GameContext) => unknown): void {
  if (agentState.has(key)) {
    reportError(`[registry] duplicate agent state "${key}" (${agentState.get(key)!.feature} and ${ownerOf(key)}): the second one is ignored`);
    return;
  }
  agentState.set(key, { read, feature: ownerOf(key) });
  version++;
}

export function registerGodItem(i: GodItem): void {
  addUnique(godItems, i, 'god-menu item');
}

/** G14 bookmarks: each part returns gca command lines that recreate its state ('' = nothing to save). */
export function registerBookmarkPart(key: string, save: (ctx: GameContext) => string): void {
  if (bookmarkParts.has(key)) {
    reportError(`[registry] duplicate bookmark part "${key}": the second one is ignored`);
    return;
  }
  bookmarkParts.set(key, save);
  version++;
}

/** `target <phrase>` / `fly … target <phrase>` / the director's `at <phrase>`: yours answers first (see TargetProvider). */
export function registerTargetProvider(fn: TargetProvider, feature = 'provider'): void {
  if (typeof fn !== 'function') return reportError(`[registry] target provider (${feature}) is not a function`);
  if (targetProviders.some((p) => p.fn === fn)) return;
  targetProviders.push({ fn, feature });
  version++;
}

/** The aim height near a target (wonder keystone, titan head…): asked after the towers (see AimProvider). */
export function registerAimProvider(fn: AimProvider, feature = 'provider'): void {
  if (typeof fn !== 'function') return reportError(`[registry] aim provider (${feature}) is not a function`);
  if (aimProviders.some((p) => p.fn === fn)) return;
  aimProviders.push({ fn, feature });
  version++;
}

/** Read access for the menus, the command language and the health checks. */
export const registry = {
  /** Bumps on every registration (menus rebuild when it changes). */
  get version(): number {
    return version;
  },
  /** Z08: how many entries each registry holds (leak snapshots: registrations must not grow while playing). */
  sizes(): Record<string, number> {
    return {
      playables: playables.length, spawnables: spawnables.length, places: places.length, placeProviders: placeProviders.length,
      codex: codex.length, commands: commandList.length, agentState: agentState.size, godItems: godItems.length,
      bookmarkParts: bookmarkParts.size, targetProviders: targetProviders.length, aimProviders: aimProviders.length,
    };
  },
  playables(): readonly PlayableDef[] {
    return playables;
  },
  playable(id: string): PlayableDef | undefined {
    return playables.find((p) => p.id === id);
  },
  spawnables(): readonly SpawnableDef[] {
    return spawnables;
  },
  spawnable(id: string): SpawnableDef | undefined {
    return spawnables.find((p) => p.id === id);
  },
  /** Fixed places + every provider's current places (first id wins). */
  places(ctx: GameContext): readonly PlaceDef[] {
    if (!placeProviders.length) return places;
    const out = places.slice();
    const seen = new Set(out.map((p) => p.id));
    for (const pr of placeProviders) {
      const list = askProvider(pr, ctx);
      for (const p of list) {
        if (!p || seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(p);
      }
    }
    return out;
  },
  /**
   * Z09-g: the places of ONE feature (its fixed places + its providers only). Use this instead of `places()` when you
   * look for one kind of place (the nearest stadium, farm gate…): `places()` asks EVERY provider, and after a far jump
   * that is ~8 s of cold regional searches on the main thread. A provider registered without a `feature` tag is
   * asked once to learn its feature (from its first non-empty list); tag providers with Object.assign(fn, { feature }).
   */
  placesOf(ctx: GameContext, feature: string): readonly PlaceDef[] {
    const out: PlaceDef[] = [];
    for (const p of places) if (p.feature === feature) out.push(p);
    for (const pr of placeProviders) {
      if (pr.feature !== feature && !(pr.feature === 'provider' && pr.n === 0)) continue;
      const list = askProvider(pr, ctx);
      if (pr.feature !== feature) continue;
      for (const p of list) if (p) out.push(p);
    }
    return out;
  },
  /**
   * Z09-g: every place WITHOUT re-asking the providers that answered before (their last list: ABSOLUTE places, kept
   * fresh by wondersUi's one-provider-a-frame sweep); only never-asked providers are called. For "the nearest place's
   * name" / "nearest city" lookups (news ticker, live feeds, bookmarks, kaiju): `places()` after a far jump is ~8 s of
   * cold regional searches in one frame. Menus that must be exact (the Teleport list) keep `places()`.
   */
  placesCached(ctx: GameContext): readonly PlaceDef[] {
    if (!placeProviders.length) return places;
    const out = places.slice();
    const seen = new Set(out.map((p) => p.id));
    for (const pr of placeProviders) {
      const list = pr.last ?? askProvider(pr, ctx);
      for (const p of list) {
        if (!p || seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(p);
      }
    }
    return out;
  },
  // T2 hook (G12): one place source at a time, so wondersUi sweeps the providers across frames (all of them in one
  // frame was a ~0.9 s phone hitch). Source 0 = the fixed places, 1..n = the providers (unfiltered, first id NOT deduped).
  placeSourceCount(): number {
    return placeProviders.length + 1;
  },
  placeSourceName(i: number): string {
    return i === 0 ? 'fixed' : (placeProviders[i - 1]?.feature ?? '?');
  },
  placeSource(i: number, ctx: GameContext): readonly PlaceDef[] {
    if (i === 0) return places;
    const pr = placeProviders[i - 1];
    if (!pr) return [];
    return askProvider(pr, ctx);
  },
  // T2 hook (G02, ASK-T1-mxr31erj): a source's LAST list WITHOUT asking it (null = never asked) and its last call's
  // ms, so teleport lookups read the cached lists first and only re-ask a provider that answered cheaply.
  placeSourceLast(i: number): readonly PlaceDef[] | null {
    return i === 0 ? places : (placeProviders[i - 1]?.last ?? null);
  },
  placeSourceMs(i: number): number {
    return i === 0 ? 0 : (placeProviders[i - 1]?.lastMs ?? 0);
  },
  /** Z09-e: the place providers by cost (ms: slowest single call, last call, total; calls; answers held during arrivals). */
  placeStats(top = 8): { feature: string; maxMs: number; lastMs: number; totalMs: number; n: number; held: number }[] {
    const r1 = (v: number) => Math.round(v * 10) / 10;
    return placeProviders
      .slice()
      .sort((a, b) => b.maxMs - a.maxMs)
      .slice(0, top)
      .map((p) => ({ feature: p.feature, maxMs: r1(p.maxMs), lastMs: r1(p.lastMs), totalMs: Math.round(p.totalMs), n: p.n, held: p.held }));
  },
  codex(): readonly CodexEntry[] {
    return codex;
  },
  commands(): readonly AgentCommand[] {
    return commandList;
  },
  /** A command by name or alias. */
  command(name: string): AgentCommand | undefined {
    return commands.get(name.toLowerCase());
  },
  agentState(ctx: GameContext): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of agentState) {
      try {
        out[k] = v.read(ctx);
      } catch (err) {
        out[k] = `error: ${(err as Error)?.message ?? err}`;
      }
    }
    return out;
  },
  /** Every agent-state key with its reader (the debug panel's "Feature state" reads and times them one by one). */
  agentStateReaders(): ReadonlyMap<string, { readonly read: (ctx: GameContext) => unknown; readonly feature: string }> {
    return agentState;
  },
  godItems(): readonly GodItem[] {
    return godItems;
  },
  bookmarkParts(): ReadonlyMap<string, (ctx: GameContext) => string> {
    return bookmarkParts;
  },
  /** First target provider that resolves the phrase (a throwing provider is reported once and skipped). */
  target(words: readonly string[], ctx: GameContext): CommandTarget | null {
    for (const p of targetProviders) {
      try {
        const t = p.fn(words, ctx);
        if (t && Number.isFinite(t.x) && Number.isFinite(t.z)) return t;
      } catch (err) {
        reportOnce(p, `[registry] target provider (${p.feature}) threw`, err);
      }
    }
    return null;
  },
  /** First aim provider with a finite height at ABSOLUTE (ax, az), else null. */
  aim(ax: number, az: number, ctx: GameContext): number | null {
    for (const p of aimProviders) {
      try {
        const y = p.fn(ax, az, ctx);
        if (y !== null && y !== undefined && Number.isFinite(y)) return y;
      } catch (err) {
        reportOnce(p, `[registry] aim provider (${p.feature}) threw`, err);
      }
    }
    return null;
  },
};

const reported = new WeakSet<object>();
function reportOnce(key: object, msg: string, err: unknown): void {
  if (reported.has(key)) return;
  reported.add(key);
  reportError(msg, err);
}
