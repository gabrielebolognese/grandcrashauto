/**
 * FR-0009 · fast preroll: game time as fast as the machine allows, without drawing (`gca.film.skip`, the recorder's
 * `--fast-preroll`, and the world reset of `--batch`). Every step is the step of a drawn preroll (same dt, same physics,
 * same sub-ticks, same sound samples, same event-log frame count); only the picture is left out, but for one drawn
 * frame per game second (uploads, instanced pools and shader programs stay bounded and warm).
 * Real time is still given to the workers when the scene needs it: `waiting()` says how much.
 */
import type { GameContext } from '../../game/contracts';
import { pendingWarms } from '../../core/warm';
import type { FilmSkipResult } from './types';

/** Least real ms per 1/30 s of game time: a teleport / code on its way · terrain or shaders catching up. */
const LOAD_MS = 130;
const CATCHUP_MS = 60;
/** One drawn frame per this many game seconds. */
const DRAW_EVERY_S = 1;
/** The ground under the player that must be solid before time runs on at full speed (m). */
const READY_R = 160;
/** Higher than this above the ground (m) only the view must be complete, not the ground's colliders. */
const AIR_M = 150;

const sleep = (ms: number): Promise<void> => new Promise((r) => window.setTimeout(r, ms));

export class Skipper {
  private sinceDraw = 0;
  /** FR-0029: a sound step was rendered since the last world reset. */
  heard = false;
  private port: MessagePort | null = null;
  private waiters: (() => void)[] = [];

  constructor(private ctx: GameContext) {}

  /** 0 = nothing to wait for · 1 = terrain or shaders catch up · 2 = the scene waits for loading. */
  waiting(): number {
    const { ctx } = this;
    const p = ctx.features.teleport?.phase;
    if (p === 'cover' || p === 'stream' || ctx.lazy?.busy || ctx.streaming?.busy || ctx.features.loaded?.holding) return 2; // T5 hook (FR-0010): + wait loaded
    if (pendingWarms() > 0) return 1;
    const f = ctx.control.active.focus ?? ctx.engine.camera.position;
    const air = f.y - ctx.world.groundHeightAt(f.x, f.z) > AIR_M;
    const ready = ctx.terrain.arrivalReady ? ctx.terrain.arrivalReady(f.x, f.z, READY_R, air) : air || ctx.terrain.isReady(f.x, f.z, READY_R);
    return ready ? 0 : 1;
  }

  /**
   * FR-0029: the only thing waited for is the scene's own `wait loaded` (no teleport on its way, no code loading). Its
   * game time is free (the recorder does not count held steps) and the world streams in per tick, so the steps run on
   * without the real-time floor: measured, a hold took the same 5–12 game seconds at 130 ms and at 200 ms per tick.
   */
  holdOnly(): boolean {
    const { ctx } = this;
    if (!ctx.features.loaded?.holding) return false;
    const p = ctx.features.teleport?.phase;
    return !(p === 'cover' || p === 'stream' || ctx.lazy?.busy || ctx.streaming?.busy);
  }

  /** Play up to n film steps of dt s; returns after about budgetMs of real time (call again for the rest). */
  async run(n: number, dt: number, budgetMs = 2000): Promise<FilmSkipResult> {
    const { ctx } = this;
    const e = ctx.engine;
    if (!e.filming) e.setFilming(true);
    const start = performance.now();
    const ticks = dt * 30;
    let done = 0;
    const held0 = ctx.features.filming?.heldSteps ?? 0;
    let held = 0; // T5 hook (FR-0010): steps a `wait loaded` held: played on top of n
    let waitedMs = 0;
    let sound: Promise<void> | null = null;
    while (done - held < n) {
      const t0 = performance.now();
      this.sinceDraw += dt;
      const draw = this.sinceDraw >= DRAW_EVERY_S - 1e-6;
      if (draw) this.sinceDraw = 0;
      e.filmStep(dt, draw);
      ctx.features.filming?.stepped();
      held = (ctx.features.filming?.heldSteps ?? 0) - held0;
      // the sound of the previous step renders while this one plays (it was half of the time): sounds of the undrawn part may
      // start a step early or late, nobody hears them. The drawn end of the preroll is sample-exact again.
      if (sound) await sound;
      sound = ctx.audio.filmAudioStep?.() ?? null;
      if (sound) this.heard = true;
      done++;
      const w = this.holdOnly() ? 0 : this.waiting();
      const left = (w === 2 ? LOAD_MS : w === 1 ? CATCHUP_MS : 0) * ticks - (performance.now() - t0);
      if (left > 1) {
        await sleep(left);
        waitedMs += left;
      } else await this.breathe();
      if (performance.now() - start >= budgetMs) break;
    }
    if (sound) await sound;
    return { done, held, waitedMs: Math.round(waitedMs), ms: Math.round(performance.now() - start) };
  }

  /** Let worker results, promises and timers in without setTimeout's 4 ms clamp. */
  private breathe(): Promise<void> {
    if (!this.port) {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => this.waiters.shift()?.();
      this.port = ch.port2;
    }
    return new Promise((r) => {
      this.waiters.push(r);
      this.port!.postMessage(0);
    });
  }

  dispose(): void {
    this.port?.close();
    this.port = null;
    for (const w of this.waiters.splice(0)) w();
  }
}
