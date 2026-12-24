/**
 * FR-0029 · faster takes. The recorder's frame loop, moved into the page (`gca.film.run`):
 *
 *  - one call plays many film steps (no DevTools round trip per frame), returns after ~budgetMs for progress / --strict;
 *  - ASYNC READBACK: a drawn frame is read into a pixel-pack buffer in the task that drew it (the picture is exact) and
 *    fetched one or two steps later, when the GPU is done: the next step simulates while the GPU still draws this one;
 *  - RAW FRAMES straight to the recorder (`sink` = its local HTTP port, which pipes them into ffmpeg while the shot
 *    still runs): no JPEG in the page, no base64, no image files, no encode after the shot. A WORKER turns each frame
 *    into I420 (i420.ts: 12 bits a pixel, upright, a JPEG's colours) and POSTs it: the main thread only hands it over;
 *  - the SOUND of a step starts rendering the moment the step is simulated (`engine.onFilmSim`), so it overlaps the
 *    drawing and the readback of the same step (it is still awaited before the next step: sample-exact);
 *  - a rehearsal draws only the pictures of its contact sheet (and one frame per game second, like the fast preroll);
 *  - real time is given to loading only while something loads (`Skipper.waiting`).
 *
 * Every step is the step the classic loop plays (`gca.film.frame` / `advance`): same dt, same sub-ticks, same sound
 * step, same event-log frame. `timing` splits the real time of both loops by cause (the recorder's `time` lines).
 */
import type { GameContext } from '../../game/contracts';
import { toI420 } from './i420';
import type { Skipper } from './Skip';
import type { FilmCommandRecord, FilmDrainResult, FilmRunOptions, FilmRunResult, FilmTiming } from './types';

/** Real ms per 1/30 s of game time on top of a preroll step: while the scene waits for loading · while the world catches up. */
const LOAD_MS = 100;
const CATCHUP_MS = 30;
/** How long the frame worker may take to answer its first message before the main thread sends the frames itself. */
const WORKER_PROBE_MS = 4000;

/**
 * The frame worker: RGBA from the GPU in, I420 to the recorder out, one POST after the other (frame order). The RGBA
 * buffer goes straight back to the page for the next frame.
 */
const workerSource = (): string => `
const conv = (${toI420.toString()});
let chain = Promise.resolve();
const pool = [];
onmessage = (e) => {
  const m = e.data;
  if (m.probe) {
    let ok = false;
    try {
      const o = new Uint8Array(6);
      conv(new Uint8Array([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]), 2, 2, o);
      ok = o[0] === 77 && o[5] === 255;
    } catch (err) { ok = false; }
    fetch(m.probe, { method: 'POST', body: new Uint8Array(64), cache: 'no-store' }).then((r) => postMessage({ probe: ok && r.ok }), () => postMessage({ probe: false }));
    return;
  }
  let out = null;
  let error = '';
  try {
    const n = (m.w * m.h * 3) / 2;
    out = pool.pop();
    if (!out || out.length !== n) out = new Uint8Array(n);
    conv(new Uint8Array(m.buf), m.w, m.h, out);
  } catch (err) { error = String((err && err.message) || err); }
  postMessage({ back: m.buf }, [m.buf]);
  chain = chain.then(() => {
    if (error) throw new Error(error);
    return fetch(m.url, { method: 'POST', body: out, cache: 'no-store' });
  }).then((r) => {
    if (!r.ok) throw new Error('the recorder answered ' + r.status);
    if (pool.length < 4) pool.push(out);
    postMessage({ sent: m.id });
  }).catch((err) => postMessage({ sent: m.id, error: String((err && err.message) || err) }));
};`;
/** An undrawn stretch gets one drawn frame per this many game seconds (uploads and pools stay bounded). */
const DRAW_EVERY_S = 1;
/** Frames the recorder may be behind before the loop waits for it. */
const MAX_UNSENT = 3;
/** Give up on a frame the GPU does not hand over within this long. */
const READ_TIMEOUT_MS = 20000;

const sleep = (ms: number): Promise<void> => new Promise((r) => window.setTimeout(r, ms));

interface Pending {
  cam: string;
  i: number;
  pbo: WebGLBuffer;
  sync: WebGLSync;
  w: number;
  h: number;
  at: number;
}

const zero = (): FilmTiming => ({
  steps: 0, drawn: 0, grabbed: 0, simMs: 0, renderMs: 0, camsMs: 0, readMs: 0, encodeMs: 0, sendMs: 0, gpuWaitMs: 0, sinkWaitMs: 0,
  soundMs: 0, stateMs: 0, paceMs: 0, gpuLagMs: 0, bytes: 0,
});

export class TakeRunner {
  /** Real time by cause since the last `read(true)` (both loops add to it). */
  readonly timing: FilmTiming = zero();
  private pending: Pending[] = [];
  private freePbo: { pbo: WebGLBuffer; size: number }[] = [];
  private freeBuf: Uint8Array<ArrayBuffer>[] = [];
  private chain: Promise<void> = Promise.resolve();
  private unsent = 0;
  private sent = 0;
  private failed: string | null = null;
  private sink = '';
  private sinceDraw = 0;
  private depth = 2;
  /** Scene commands already checked by --strict. */
  private checked = 0;
  private port: MessagePort | null = null;
  private waiters: (() => void)[] = [];
  /** The frame worker (null = the main thread converts and sends). undefined = not tried yet. */
  private worker: Worker | null | undefined = undefined;
  private i420: Uint8Array<ArrayBuffer>[] = [];
  /** The sound of the step being played, started by engine.onFilmSim. */
  private stepSound: Promise<void> | null = null;
  private simDone = false;
  /** A sound step was rendered since the last world reset (its loops need game time to close). */
  heard = false;

  constructor(private ctx: GameContext, private skipper: Skipper, private commands: () => readonly FilmCommandRecord[]) {}

  /** What this build's fast loop can do (the recorder asks before it uses it). */
  caps(): { run: number; raw: boolean } {
    const gl = this.ctx.engine.renderer.getContext();
    return { run: 2, raw: typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext && typeof fetch === 'function' };
  }

  read(reset = false): FilmTiming {
    const t = { ...this.timing };
    if (reset) Object.assign(this.timing, zero());
    return t;
  }

  /** A take starts: nothing left over from the last one. */
  begin(): void {
    this.dropPending();
    this.failed = null;
    this.sent = 0;
    this.unsent = 0;
    this.checked = 0;
    this.sinceDraw = 0;
    this.chain = Promise.resolve();
    Object.assign(this.timing, zero());
  }

  /** One classic film step (gca.film.frame / advance), timed. */
  step(dt: number, draw = true): void {
    const e = this.ctx.engine;
    const t = this.timing;
    const r0 = e.renderMs;
    const t0 = performance.now();
    e.filmStep(dt, draw);
    const rend = e.renderMs - r0;
    t.renderMs += rend;
    t.simMs += performance.now() - t0 - rend;
    t.steps++;
    if (draw) t.drawn++;
  }

  /** The sound of the step just played, timed (null = no sound is recorded). */
  sound(): Promise<void> | null {
    const p = this.ctx.audio.filmAudioStep?.() ?? null;
    if (!p) return null;
    this.heard = true;
    const t0 = performance.now();
    return p.then(() => {
      this.timing.soundMs += performance.now() - t0;
    });
  }

  /** Play up to o.n film steps; returns after about o.budgetMs (call again with `from` moved on). */
  async run(o: FilmRunOptions, state: () => string): Promise<FilmRunResult> {
    const { ctx } = this;
    const t = this.timing;
    const film = ctx.features.filming;
    if (!ctx.engine.filming) ctx.engine.setFilming(true);
    const start = performance.now();
    const dt = o.dt;
    const from = o.from ?? 0;
    const ticks = dt * 30;
    const budget = o.budgetMs ?? 1500;
    const all = o.grab === 'all';
    const list = Array.isArray(o.grab) ? new Set(o.grab) : null;
    this.sink = o.sink ?? '';
    // readbacks in flight before the loop waits for the GPU: the pictures of two ticks (the sim of tick n + 1 overlaps the GPU's tick n)
    this.depth = o.cams ? 8 : 2;
    const res: FilmRunResult = { done: 0, held: 0, states: [], bad: null, error: null, ms: 0, waitedMs: 0, sent: this.sent };
    const held0 = film?.heldSteps ?? 0;
    if (this.sink !== '' && this.worker === undefined) await this.startWorker();
    const e = ctx.engine;
    // FR-0031: a replay simulates nothing: each film frame is the tape at that moment, drawn once per replay camera
    const rp = o.replay ? ctx.features.scenetape ?? null : null;
    if (o.replay && !rp) throw new Error('this build has no replay tape');
    const tape = ctx.features.scenetape;
    // the step's sound starts the moment its simulation is done: it renders while the step is drawn and read back
    e.onFilmSim = this.onSim;
    try {
    while (res.done - res.held < o.n) {
      const i = from + res.done - res.held;
      if (this.failed) break;
      if (o.strict) {
        const cmds = this.commands();
        for (; this.checked < cmds.length; this.checked++) {
          if (!cmds[this.checked].ok) {
            res.bad = cmds[this.checked];
            break;
          }
        }
        if (res.bad) break;
      }
      if (o.stateEvery && res.held === 0 && i % o.stateEvery === 0 && (res.states.length === 0 || res.states[res.states.length - 1].i !== i)) {
        const s0 = performance.now();
        res.states.push({ i, text: state() });
        t.stateMs += performance.now() - s0;
      }
      const grab = this.sink !== '' && (all || (list !== null && list.has(i)));
      this.sinceDraw += dt;
      // a rehearsal also draws the step before each sheet picture: buffers that upload a tick late are in for the picture
      const draw = grab || o.drawAll === true || this.sinceDraw >= DRAW_EVERY_S - 1e-6 || (this.sink !== '' && list !== null && list.has(i + 1));
      if (draw) this.sinceDraw = 0;
      this.simDone = false;
      this.stepSound = null;
      if (rp) {
        const r0 = performance.now();
        const read0 = t.readMs;
        await rp.frame(i + (o.replayFrom ?? 0), 1 / dt, grab ? (name) => this.kick(name, i) : null, i);
        t.renderMs += performance.now() - r0 - (t.readMs - read0);
        t.steps++;
        if (grab) {
          t.drawn++;
          t.grabbed++;
        }
      } else {
      this.step(dt, draw);
      if (!this.simDone) this.onSim(); // (a build whose engine has no hook: after the picture, as before)
      if (grab) {
        // the pictures of this tick go to pixel-pack buffers now, in the task that drew them
        this.kick('main', i);
        if (o.cams) {
          // (the extra renders are counted as camsMs, not as the main picture's renderMs)
          const c0 = performance.now();
          ctx.features.multicam?.shotsTo((name) => this.kick(name, i));
          t.camsMs += performance.now() - c0;
        }
        t.grabbed++;
      }
      // FR-0031: the tape's records of this step go to the recorder before more pile up (after the readback above: the
      // picture must be read in the task that drew it)
      if (tape?.recording) await tape.settle();
      }
      // the sound of this step has been rendering on its own thread since its simulation ended
      const sound = this.stepSound;
      this.stepSound = null;
      this.collect(false);
      if (sound) {
        const a0 = performance.now(); // what the sound still takes after the drawing and the fetch above
        await sound;
        t.soundMs += performance.now() - a0;
      } else await this.breathe();
      res.done++;
      res.held = (film?.heldSteps ?? 0) - held0;
      // the GPU or the recorder is behind: wait here, not with frames piling up in memory
      if (this.pending.length >= this.depth || this.unsent > MAX_UNSENT) await this.settle(false);
      if (o.pace) {
        // (a scene held by `wait loaded` alone runs on at once: its game time is free, the world loads per tick)
        const w = this.skipper.holdOnly() ? 0 : this.skipper.waiting();
        const left = (w === 2 ? LOAD_MS : w === 1 ? CATCHUP_MS : 0) * ticks;
        if (left > 0) {
          await sleep(left);
          t.paceMs += left;
          res.waitedMs += left;
        }
      }
      if (performance.now() - start >= budget) break;
    }
    } finally {
      e.onFilmSim = null;
    }
    res.error = this.failed;
    res.sent = this.sent;
    res.ms = Math.round(performance.now() - start);
    return res;
  }

  /** engine.onFilmSim: the step's simulation is done (its picture comes next): count a held step, start its sound. */
  private readonly onSim = (): void => {
    this.simDone = true;
    this.ctx.features.filming?.stepped();
    this.stepSound = this.ctx.audio.filmAudioStep?.() ?? null;
    if (this.stepSound) this.heard = true;
  };

  /** The frame worker, once per page: it must answer and reach the recorder, else the main thread does its work. */
  private async startWorker(): Promise<void> {
    this.worker = null;
    let w: Worker | null = null;
    let url = '';
    try {
      url = URL.createObjectURL(new Blob([workerSource()], { type: 'text/javascript' }));
      w = new Worker(url);
      const made = w;
      const ok = await new Promise<boolean>((res) => {
        const timer = window.setTimeout(() => res(false), WORKER_PROBE_MS);
        made.onmessage = (ev: MessageEvent) => {
          window.clearTimeout(timer);
          res((ev.data as { probe?: boolean }).probe === true);
        };
        made.onerror = () => {
          window.clearTimeout(timer);
          res(false);
        };
        made.postMessage({ probe: `${this.sink}?cam=probe&i=0` });
      });
      if (!ok) throw new Error('no answer');
      w.onmessage = this.onWorker;
      w.onerror = (ev) => {
        this.failed ??= `the frame worker stopped: ${ev.message || 'error'}`;
      };
      this.worker = w;
    } catch {
      w?.terminate();
      this.worker = null;
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }

  private readonly onWorker = (ev: MessageEvent): void => {
    const m = ev.data as { back?: ArrayBuffer; sent?: number; error?: string };
    if (m.back) {
      if (this.freeBuf.length < 6) this.freeBuf.push(new Uint8Array(m.back));
      return;
    }
    if (m.sent === undefined) return;
    this.unsent--;
    if (m.error) this.failed ??= `frame ${m.sent} did not reach the recorder: ${m.error}`;
    else this.sent++;
  };

  /** End of the shot: every picture fetched and delivered. */
  async drain(): Promise<FilmDrainResult> {
    await this.settle(true);
    await this.chain;
    const r = { sent: this.sent, error: this.failed, timing: this.read() };
    this.release();
    return r;
  }

  /** The frame on the canvas → a pixel-pack buffer (no wait: the GPU fills it when the frame is done). */
  private kick(cam: string, i: number): void {
    const t0 = performance.now();
    const r = this.ctx.engine.renderer;
    r.setRenderTarget(null);
    const gl = r.getContext() as WebGL2RenderingContext;
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, size = w * h * 4;
    let slot = this.freePbo.pop();
    if (slot && slot.size !== size) {
      gl.deleteBuffer(slot.pbo);
      slot = undefined;
    }
    let pbo = slot?.pbo;
    try {
      if (!pbo) {
        const b = gl.createBuffer();
        if (!b) throw new Error('no pixel buffer');
        pbo = b;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
        gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
      } else gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      if (!sync) throw new Error('no GPU fence');
      this.pending.push({ cam, i, pbo, sync, w, h, at: t0 });
    } catch (err) {
      this.failed ??= `frame ${i} (${cam}) could not be read: ${(err as Error)?.message ?? err}`;
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    }
    this.timing.readMs += performance.now() - t0;
  }

  /** Fetch the pictures the GPU has finished, oldest first (the order the recorder needs). */
  private collect(wait: boolean): boolean {
    const gl = this.ctx.engine.renderer.getContext() as WebGL2RenderingContext;
    let any = false;
    while (this.pending.length) {
      const p = this.pending[0];
      const st = gl.clientWaitSync(p.sync, 0, 0);
      if (st === gl.WAIT_FAILED) this.failed ??= `frame ${p.i} (${p.cam}): the GPU lost its fence`;
      else if (st === gl.TIMEOUT_EXPIRED) {
        if (!wait || performance.now() - p.at < READ_TIMEOUT_MS) return any;
        this.failed ??= `frame ${p.i} (${p.cam}) was not handed over by the GPU within ${READ_TIMEOUT_MS / 1000} s`;
      }
      this.pending.shift();
      gl.deleteSync(p.sync);
      const t0 = performance.now();
      if (!this.failed) {
        const size = p.w * p.h * 4;
        let buf = this.freeBuf.pop();
        if (!buf || buf.length !== size) buf = new Uint8Array(size);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, p.pbo);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, buf);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        this.timing.gpuLagMs += t0 - p.at;
        this.timing.readMs += performance.now() - t0;
        this.post(p, buf);
      }
      this.freePbo.push({ pbo: p.pbo, size: p.w * p.h * 4 });
      any = true;
    }
    return any;
  }

  /** One frame to the recorder as I420, in frame order: through the frame worker, or converted and sent from here. */
  private post(p: Pending, buf: Uint8Array<ArrayBuffer>): void {
    const t0 = performance.now();
    const url = `${this.sink}?cam=${encodeURIComponent(p.cam)}&i=${p.i}&w=${p.w}&h=${p.h}&fmt=i420`;
    const n = (p.w * p.h * 3) / 2;
    this.unsent++;
    this.timing.bytes += n;
    if (this.worker) {
      this.worker.postMessage({ url, buf: buf.buffer, w: p.w, h: p.h, id: p.i }, [buf.buffer]);
      this.timing.sendMs += performance.now() - t0;
      return;
    }
    let out = this.i420.pop();
    if (!out || out.length !== n) out = new Uint8Array(n);
    const yuv = out;
    toI420(buf, p.w, p.h, yuv);
    if (this.freeBuf.length < 6) this.freeBuf.push(buf);
    this.chain = this.chain.then(async () => {
      try {
        if (!this.failed) {
          const r = await fetch(url, { method: 'POST', body: yuv, cache: 'no-store' });
          if (!r.ok) throw new Error(`the recorder answered ${r.status}`);
          this.sent++;
        }
      } catch (err) {
        this.failed ??= `frame ${p.i} (${p.cam}) did not reach the recorder: ${(err as Error)?.message ?? err}`;
      } finally {
        this.unsent--;
        if (this.i420.length < 4) this.i420.push(yuv);
      }
    });
    this.timing.sendMs += performance.now() - t0;
  }

  /** Wait until the GPU handed its frames over and the recorder took them (all = to the last one). */
  private async settle(all: boolean): Promise<void> {
    const t = this.timing;
    const limit = performance.now() + READ_TIMEOUT_MS + 5000;
    for (;;) {
      this.collect(true);
      if (this.failed) return;
      const gpu = all ? this.pending.length > 0 : this.pending.length >= this.depth;
      const net = all ? this.unsent > 0 : this.unsent > MAX_UNSENT;
      if (!gpu && !net) return;
      if (performance.now() > limit) {
        this.failed ??= 'frames were not delivered in time';
        return;
      }
      const t0 = performance.now();
      await sleep(1);
      if (gpu) t.gpuWaitMs += performance.now() - t0;
      else t.sinkWaitMs += performance.now() - t0;
    }
  }

  /** Let worker results, promises, timers and GPU fences in without setTimeout's 4 ms clamp. */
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

  private dropPending(): void {
    if (!this.pending.length) return;
    const gl = this.ctx.engine.renderer.getContext() as WebGL2RenderingContext;
    for (const p of this.pending) {
      gl.deleteSync(p.sync);
      this.freePbo.push({ pbo: p.pbo, size: p.w * p.h * 4 });
    }
    this.pending.length = 0;
  }

  /** Give the GPU buffers and the frame copies back (a take is over). */
  release(): void {
    this.dropPending();
    const gl = this.ctx.engine.renderer.getContext() as WebGL2RenderingContext;
    for (const s of this.freePbo) gl.deleteBuffer(s.pbo);
    this.freePbo.length = 0;
    this.freeBuf.length = 0;
    this.i420.length = 0;
  }

  dispose(): void {
    this.release();
    this.worker?.terminate();
    this.worker = undefined;
    this.port?.close();
    this.port = null;
    for (const w of this.waiters.splice(0)) w();
  }
}
