import { CONFIG } from '../config';
import type { Perf } from './Perf';
import { takeSeeded } from './take';

/** FR-0027: real ms per tick of a seeded take (instead of the frame budget): nearly always the whole queue. */
const TAKE_MS = 40;

/**
 * Z02 · `ctx.tasks`: a frame-budgeted job queue (owner: T1, core). Heavy one-time work (geometry merges, collider
 * creation, building a plane's LODs, pool growth) goes through it instead of landing in one frame:
 *
 *   ctx.tasks.enqueue('planes', () => { buildOneLod(); return lodsLeft === 0; }, 1);
 *
 *  - Every frame Game calls run(): jobs run, highest priority first (FIFO within a priority), until
 *    CONFIG.perf.taskBudgetMs (2 ms) is spent — CONFIG.perf.taskBudgetFadeMs (6 ms) while the reset / teleport fade
 *    covers the screen. At least one job runs per frame, so a job longer than the budget still progresses.
 *  - A job returning `false` is a sliced loop: it goes back to the end of its priority class and runs again next turn.
 *    Anything else (true / undefined) = done. A job that throws is dropped (reported once on the console).
 *  - Each job is timed under its owner (perf: exclusive owner timing, so a hitch names the lane).
 *  - cancel(owner) drops an owner's pending jobs (dispose / reset); flush(owner?) runs them to completion now
 *    (unbudgeted: e.g. right before the result must exist).
 * No allocation per frame (the queue is an array of job records reused in place).
 */

export interface TaskHandle {
  /** True once the job returned true / undefined (or threw). */
  readonly done: boolean;
  /** True once cancelled (cancel() or tasks.cancel(owner)). */
  readonly cancelled: boolean;
  cancel(): void;
}

class Job implements TaskHandle {
  done = false;
  cancelled = false;
  ownerId = -1;
  constructor(
    readonly owner: string,
    readonly fn: () => boolean | void,
    readonly priority: number,
    readonly seq: number,
  ) {}
  cancel(): void {
    if (!this.done) this.cancelled = true;
  }
}

export class Tasks {
  private queue: Job[] = [];
  private seq = 0;
  /** ms spent on jobs in the last run() and jobs completed since boot (debug readers). */
  lastMs = 0;
  completed = 0;
  /** Is the screen covered right now (UI fade)? Game wires it. */
  covered: () => boolean = () => false;

  constructor(private perf: Perf) {}

  /** Queue `fn` for `owner`; return false from it to be called again next turn (sliced loops). */
  enqueue(owner: string, fn: () => boolean | void, priority = 0): TaskHandle {
    const job = new Job(owner, fn, priority, this.seq++);
    // insert after every job with priority >= this one (stable FIFO within a priority)
    let i = this.queue.length;
    while (i > 0 && this.queue[i - 1].priority < priority) i--;
    this.queue.splice(i, 0, job);
    return job;
  }

  /** Pending jobs (of one owner, or all). */
  pending(owner?: string): number {
    let n = 0;
    for (const j of this.queue) if (!j.cancelled && (owner === undefined || j.owner === owner)) n++;
    return n;
  }

  /** T5 hook (FR-0010): pending jobs per owner; negative priorities (place lists, surveys: nothing you see) left out. */
  pendingOwners(out: Map<string, number>): void {
    for (const j of this.queue) if (!j.cancelled && !j.done && j.priority >= 0) out.set(j.owner, (out.get(j.owner) ?? 0) + 1);
  }

  /** Drop an owner's pending jobs; returns how many. */
  cancel(owner: string): number {
    let n = 0;
    for (const j of this.queue)
      if (j.owner === owner && !j.cancelled) {
        j.cancelled = true;
        n++;
      }
    this.compact();
    return n;
  }

  /** Run pending jobs (of one owner, or all) to completion now, ignoring the budget. */
  flush(owner?: string): void {
    for (let guard = 0; guard < 100000; guard++) {
      const j = this.queue.find((x) => !x.cancelled && !x.done && (owner === undefined || x.owner === owner));
      if (!j) break;
      if (this.step(j)) this.remove(j);
    }
    this.compact();
  }

  /** Game, once per frame (every state). */
  run(): void {
    const q = this.queue;
    if (!q.length) {
      this.lastMs = 0;
      return;
    }
    if (takeSeeded()) {
      this.drain();
      return;
    }
    const budget = this.covered() ? CONFIG.perf.taskBudgetFadeMs : CONFIG.perf.taskBudgetMs;
    const t0 = performance.now();
    let ran = 0;
    // one pass over the jobs present at the start; re-queued slices move behind their priority class
    let n = q.length;
    let i = 0;
    while (i < n && i < q.length) {
      if (ran > 0 && performance.now() - t0 >= budget) break;
      const j = q[i];
      if (j.cancelled || j.done) {
        q.splice(i, 1);
        n--;
        continue;
      }
      ran++;
      if (this.step(j)) {
        q.splice(i, 1);
        n--;
        continue;
      }
      // sliced: behind the others of the same priority (they get their turn first)
      let k = i;
      while (k + 1 < q.length && q[k + 1].priority >= j.priority) {
        q[k] = q[k + 1];
        k++;
      }
      q[k] = j;
      if (k === i) i++; // alone in its class: next job
      else n--; // moved behind: it will not run again in this pass
    }
    this.lastMs = performance.now() - t0;
  }

  /** T6 hook (FR-0027): a seeded take: every job in passes until the queue is empty or only waits for something. */
  private drain(): void {
    const t0 = performance.now();
    let p0 = t0;
    for (;;) {
      for (const j of this.queue.slice()) if (!j.cancelled && !j.done) this.step(j);
      this.compact();
      const t = performance.now();
      if (!this.queue.length || t - p0 < 0.05 || t - t0 > TAKE_MS) break;
      p0 = t;
    }
    this.lastMs = performance.now() - t0;
  }

  /** Run one job once (timed under its owner); true = finished (or failed). */
  private step(j: Job): boolean {
    const perf = this.perf;
    if (j.ownerId < 0) j.ownerId = perf.id(j.owner);
    const timed = perf.enabled && perf.enter(j.ownerId);
    const prevOwner = perf.owner;
    if (!timed) perf.owner = j.owner; // draw-call owner of what the job adds
    let finished = true;
    try {
      finished = j.fn() !== false;
    } catch (err) {
      console.error(`[tasks] job of "${j.owner}" threw (dropped)`, err);
    } finally {
      if (timed) perf.leave();
      else perf.owner = prevOwner;
    }
    if (finished) {
      j.done = true;
      this.completed++;
    }
    return finished;
  }

  private remove(j: Job): void {
    const i = this.queue.indexOf(j);
    if (i >= 0) this.queue.splice(i, 1);
  }

  private compact(): void {
    if (this.queue.some((j) => j.cancelled || j.done)) this.queue = this.queue.filter((j) => !j.cancelled && !j.done);
  }
}
