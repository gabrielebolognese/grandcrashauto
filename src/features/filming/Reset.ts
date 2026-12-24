/**
 * FR-0009 · the world reset between two takes of one page load (`film.mjs --batch`). `baseline()` remembers the freshly
 * loaded game (every CONFIG number, settings, saves, each god-menu switch, clock, weather, where you stand);
 * `run()` puts it back: the last scene's commands are stopped, spawned things and wrecks go, everything broken is
 * rebuilt, and you stand at the start again. It then CHECKS the result: whatever is not as it was is listed in `dirty`,
 * and the recorder loads a fresh page for the next take instead. A feature with state of its own listens to 'filming.reset'.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import type { GameContext, WeatherKind } from '../../game/contracts';
import { registry, type GodItem, type Handoff } from '../../game/registry';
import type { Settings } from '../../core/Settings';
import type { Skipper } from './Skip';
import type { FilmResetResult } from './types';

declare module '../../core/events' {
  interface GameEvents {
    /** FR-0009: the filming kit gives the world back between two takes: drop everything a scene started. */
    'filming.reset': { reason: 'batch' };
  }
}

type Bag = Record<string, unknown>;
interface Leaf {
  o: Bag;
  k: string;
  v: unknown;
}

interface Baseline {
  leaves: Leaf[];
  lists: { a: unknown[]; v: unknown[] }[];
  settings: Settings;
  save: string;
  build: string;
  items: { it: GodItem; v: number | boolean | string }[];
  director: string;
  hours: number | null;
  weather: WeatherKind | null;
  at: Handoff; // position ABSOLUTE
  playable: string;
}

/** Commands whose "stop" word means something else, or that the reset puts back itself. */
const LEAVE = new Set(['time', 'weather', 'timespeed', 'teleport', 'become', 'spawn', 'despawn', 'cam', 'camera', 'director', 'hud', 'god', 'map', 'codex', 'bookmark', 'quality', 'gpu', 'perf', 'mem', 'draws', 'battery', 'haptics', 'filmlog', 'bombs', 'editor', 'build', 'loop']);
/** The clock item reads the running clock (set below), these have no state worth keeping. */
const SKIP_ITEMS = new Set(['timeweather.clock']);

const plain = (v: unknown): v is Bag => {
  if (!v || typeof v !== 'object') return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
const flat = (v: unknown): boolean => v === null || (typeof v !== 'object' && typeof v !== 'function');

/** Make `to` equal to the JSON value `from`, in place (features keep references to their save block). */
function putBack(to: Bag, from: Bag): void {
  for (const k of Object.keys(to)) if (!(k in from)) delete to[k];
  for (const k of Object.keys(from)) {
    const a = to[k];
    const b = from[k];
    if (plain(a) && plain(b)) putBack(a, b);
    else if (JSON.stringify(a) !== JSON.stringify(b)) to[k] = b;
  }
}

/**
 * Is `word` a documented option of the command ("stop | clear", "tornado stop")? Prose does not count ("wing off"): an
 * unknown word would make some commands fire.
 */
function documents(name: string, doc: string, word: string): boolean {
  return new RegExp(`\\|\\s*${word}(?![\\w-])|(^|[\\s([|])${word}\\s*\\||(^|[\\s([·|\`])${name} ${word}(?![\\w-])`).test(doc);
}

export class StageReset {
  private base: Baseline | null = null;
  /** FR-0029: game seconds the running reset played · real ms of them slept for loading. */
  private played = 0;
  private waited = 0;

  constructor(private ctx: GameContext, private skipper: Skipper) {}

  baseline(): string {
    if (this.base) return 'baseline: kept from before';
    const { ctx } = this;
    const leaves: Leaf[] = [];
    const lists: Baseline['lists'] = [];
    const seen = new Set<unknown>();
    const walk = (o: Bag, depth: number): void => {
      if (seen.has(o) || depth > 12) return;
      seen.add(o);
      for (const k of Object.keys(o)) {
        const d = Object.getOwnPropertyDescriptor(o, k);
        if (!d || !('value' in d) || !d.writable) continue;
        const v = d.value as unknown;
        if (flat(v)) leaves.push({ o, k, v });
        else if (Array.isArray(v)) walkList(v, depth + 1);
        else if (plain(v)) walk(v, depth + 1);
      }
    };
    const walkList = (a: unknown[], depth: number): void => {
      if (seen.has(a) || Object.isFrozen(a)) return;
      seen.add(a);
      lists.push({ a, v: a.slice() });
      for (const v of a) if (plain(v)) walk(v, depth + 1);
    };
    walk(CONFIG as unknown as Bag, 0);
    const items: Baseline['items'] = [];
    for (const it of registry.godItems()) {
      if (!it.get || !it.set || SKIP_ITEMS.has(it.id)) continue;
      try {
        const v = it.get();
        if (flat(v) && v !== undefined) items.push({ it, v });
      } catch {
        /* not running */
      }
    }
    const h = ctx.control.handoff();
    const off = ctx.origin.offset;
    const at: Handoff = { ...h, position: new THREE.Vector3(h.position.x + off.x, h.position.y, h.position.z + off.z), velocity: new THREE.Vector3(), grounded: true, agl: 0 };
    this.base = {
      leaves, lists, items, at,
      settings: { ...ctx.settings.values },
      save: JSON.stringify(ctx.save.data.features),
      build: JSON.stringify(ctx.save.data.garage.current),
      director: this.directorLine(),
      hours: ctx.env.clockHours ?? null,
      weather: ctx.env.weather?.kind ?? null,
      playable: ctx.control.active.id,
    };
    return `baseline: ${leaves.length} numbers, ${items.length} switches, at ${Math.round(at.position.x)} ${Math.round(at.position.z)}`;
  }

  private directorLine(): string {
    const line = registry.bookmarkParts().get('director')?.(this.ctx);
    return line || 'director on; director freq normal';
  }

  /** `used` = the commands of the take that just ended; `quiet` = it rendered no sound. */
  async run(used: readonly string[], quiet = false): Promise<FilmResetResult> {
    const t0 = performance.now();
    const base = this.base;
    if (!base) return { ok: false, ms: 0, dirty: ['no baseline: call gca.film.baseline() before the first scene'], restored: 0 };
    const { ctx } = this;
    this.played = this.waited = 0;
    const errors: string[] = [];
    const attempt = (what: string, fn: () => void): void => {
      try {
        fn();
      } catch (err) {
        errors.push(`${what}: ${(err as Error)?.message ?? err}`);
      }
    };
    const say = (line: string): void => attempt(line, () => void ctx.commands.exec(line));

    // 1 · the scene lets go: queue, held keys, autopilot, clock scale
    for (const c of ['cancel', 'release', 'go', 'ap off', 'timescale 1']) say(c);
    attempt('replay', () => ctx.replay.active && ctx.replay.stop());
    attempt('state', () => {
      if (ctx.game.state === 'paused') ctx.game.resume();
      else if (ctx.game.state !== 'driving') ctx.game.play();
    });
    // 2 · what its commands started stops
    const words = new Set<string>();
    for (const c of used) words.add((c.trim().split(/\s+/)[0] ?? '').toLowerCase());
    for (const w of [...words].reverse()) {
      const cmd = registry.command(w);
      if (!cmd || LEAVE.has(cmd.name)) continue;
      // "off" of an on|off switch is a setting, not a stop: step 3 puts those back
      const off = documents(cmd.name, cmd.doc, 'off') && !/\bon\s*\|\s*off\b/.test(cmd.doc);
      if (off) say(`${w} off`);
      else if (documents(cmd.name, cmd.doc, 'stop')) say(`${w} stop`);
      if (documents(cmd.name, cmd.doc, 'cancel')) say(`${w} cancel`);
      if (documents(cmd.name, cmd.doc, 'clear')) say(`${w} clear`);
      if (documents(cmd.name, cmd.doc, 'restore')) say(`${w} restore`);
    }
    if (words.has('freecam') || words.has('photo') || words.has('drone')) say('freecam off');
    attempt('event', () => ctx.events.emit('filming.reset', { reason: 'batch' }));
    // 3 · every god-menu switch as it was
    this.switches(base, attempt);
    // 4 · back to your car, the stage empty and whole again
    if (ctx.control.active.id !== base.playable) say(`become ${base.playable}`);
    await this.play(0.5);
    this.sweep(attempt, say);
    attempt('reset', () => ctx.game.requestReset());
    await this.play(1.2);
    // 5 · home
    const p = base.at.position;
    const off = ctx.origin.offset;
    const h = ctx.control.handoff();
    if (len2(h.position.x + off.x - p.x, h.position.z + off.z - p.z) > 150) {
      say(`teleport at ${Math.round(p.x)} ${Math.round(p.z)} speed 0`);
      const limit = performance.now() + 25000;
      do await this.play(0.5);
      while (ctx.features.teleport?.busy && performance.now() < limit);
    }
    // 6 · numbers, settings, saves, sky
    this.sweep(attempt, say);
    const restored = this.numbers(base);
    attempt('settings', () => ctx.settings.set({ ...base.settings }));
    attempt('saves', () => ctx.save.update((d) => putBack(d.features, JSON.parse(base.save) as Bag)));
    this.switches(base, attempt);
    for (const line of base.director.split(';')) say(line.trim());
    attempt('sky', () => {
      if (base.hours !== null) ctx.env.setTime?.(base.hours);
      // held for the next takes: 'auto' starts from the same sky each time (a scene's own `weather …` still wins)
      if (base.weather) ctx.env.settleWeather?.('filming', base.weather);
    });
    // the sound loops of the last take close after 4 s of quiet: they must not live on in the next take's mix
    // (FR-0029: a take without sound, a `--no-audio` rehearsal, started none)
    if (!quiet) await this.play(4.6);
    // a slow-motion dip that was still easing out
    for (let k = 0; k < 8 && Math.abs(ctx.engine.timeScale - 1) > 0.01; k++) await this.play(1);
    // last: a teleport's arrival keeps the car rolling for a second, so the exact start pose comes after it
    attempt('place', () => {
      const o = ctx.origin.offset;
      ctx.control.place({ ...base.at, position: new THREE.Vector3(p.x - o.x, p.y, p.z - o.z), velocity: new THREE.Vector3() });
      ctx.cameraRig.setMode('chase');
      ctx.cameraRig.snap();
    });
    await this.play(1);
    return { ok: errors.length === 0, ms: Math.round(performance.now() - t0), gameSeconds: Math.round(this.played * 10) / 10, waitedMs: Math.round(this.waited), dirty: [...errors, ...this.check(base)], restored };
  }

  private sweep(attempt: (what: string, fn: () => void) => void, say: (line: string) => void): void {
    const { ctx } = this;
    say('despawn all');
    attempt('damage', () => ctx.damage?.restoreAll());
    attempt('cleanup', () => void ctx.physicsBudget.cleanup(undefined, ctx.events));
    attempt('fx', () => ctx.fx.clearAll());
    // FR-0029: the far smoke columns of the last take's blasts (seen in frame 0 of the next shot of a batch)
    if (registry.command('plumes')) say('plumes clear');
  }

  private switches(base: Baseline, attempt: (what: string, fn: () => void) => void): void {
    for (const { it, v } of base.items) attempt(it.id, () => it.get!() !== v && it.set!(v));
  }

  private numbers(base: Baseline): number {
    let n = 0;
    for (const { a, v } of base.lists) {
      if (a.length === v.length && a.every((x, i) => x === v[i])) continue;
      a.splice(0, a.length, ...v);
      n++;
    }
    for (const { o, k, v } of base.leaves) {
      if (Object.is(o[k], v)) continue;
      try {
        o[k] = v;
        n++;
      } catch {
        /* read-only now */
      }
    }
    return n;
  }

  /** What is still not as it was (empty = the next take may film here). */
  private check(base: Baseline): string[] {
    const { ctx } = this;
    const bad: string[] = [];
    if (ctx.game.state !== 'driving') bad.push(`game state ${ctx.game.state}`);
    if (ctx.control.active.id !== base.playable) bad.push(`playing as ${ctx.control.active.id}`);
    if (ctx.vehicle.state.exploded) bad.push('your car is still a wreck');
    if (Math.abs(ctx.engine.timeScale - 1) > 0.01) bad.push(`time runs at ${ctx.engine.timeScale.toFixed(2)}×`);
    if (ctx.features.teleport?.busy) bad.push('still teleporting');
    const left = ctx.features.spawn?.alive ?? 0;
    if (left > 0) bad.push(`${left} spawned things left`);
    if (JSON.stringify(ctx.save.data.garage.current) !== base.build) bad.push('your car was changed');
    const h = ctx.control.handoff();
    const off = ctx.origin.offset;
    const d = len2(h.position.x + off.x - base.at.position.x, h.position.z + off.z - base.at.position.z);
    if (d > 40) bad.push(`${Math.round(d)} m from the start`);
    return bad;
  }

  private async play(gameSeconds: number): Promise<void> {
    const r = await this.skipper.run(Math.ceil(gameSeconds * 30), 1 / 30, Infinity);
    this.played += r.done / 30;
    this.waited += r.waitedMs;
  }
}
