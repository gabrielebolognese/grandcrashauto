import type { TaskHandle } from '../../core/Tasks';
import type { GameContext } from '../../game/contracts';

/**
 * B25 · ASK-T1-mxr54ybz (Z09-h: ONE 2 s biomeStorm frame on a ring-4 arrival): making a cold lattice cell costs W02
 * realm-weight samples + exact `groundHeightAt` (terrain + highway corridor carve, tens of ms far from the streamed
 * chunks) — 289 anvil cells + 49 tesla lines + the tree cells in one scan was the hitch. Scans now only READ cells
 * already made; a missing cell is queued here and made in `ctx.tasks` slices (≤ ~1.5 ms + one cell per turn), nearest
 * first. `made` turns true when new cells exist: the owner rescans (throttled) and they pop in.
 */
export class LazyCells<T> {
  private q: { key: string; i: number; j: number; d: number }[] = [];
  private queued = new Set<string>();
  private sorted = true;
  private job: TaskHandle | null = null;
  /** New cells were made since the owner last cleared it. */
  made = false;

  constructor(
    private ctx: GameContext,
    readonly cells: Map<string, T | null>,
    private make: (key: string, i: number, j: number) => T | null,
    private owner = 'biomeStorm',
  ) {}

  /** Start of a scan: forget the old queue (the scan re-queues what it still misses, with fresh distances). */
  begin(): void {
    this.q.length = 0;
    this.queued.clear();
  }

  /** The cell (record or null = empty), or undefined = not made yet (queued, `d` = distance for the order). */
  get(key: string, i: number, j: number, d: number): T | null | undefined {
    const v = this.cells.get(key);
    if (v !== undefined) return v;
    if (!this.queued.has(key)) {
      this.queued.add(key);
      this.q.push({ key, i, j, d });
      this.sorted = false;
      this.kick();
    }
    return undefined;
  }

  /** Cells still waiting. */
  get pending(): number {
    return this.q.length;
  }

  private kick(): void {
    if (this.job && !this.job.done && !this.job.cancelled) return;
    this.job = this.ctx.tasks.enqueue(this.owner, () => this.step(), -1);
  }

  private step(): boolean {
    const q = this.q;
    if (!this.sorted) {
      q.sort((a, b) => b.d - a.d); // nearest last (pop)
      this.sorted = true;
    }
    const t0 = performance.now();
    while (q.length) {
      const c = q.pop()!;
      this.queued.delete(c.key);
      if (this.cells.get(c.key) === undefined) {
        let v: T | null = null;
        try {
          v = this.make(c.key, c.i, c.j);
        } catch (e) {
          console.warn('[biomeStorm] cell', c.key, e);
        }
        this.cells.set(c.key, v);
        this.made = true;
      }
      if (performance.now() - t0 > 1.5) break;
    }
    if (q.length) return false;
    this.job = null;
    return true;
  }

  dispose(): void {
    this.job?.cancel();
    this.job = null;
    this.begin();
  }
}
