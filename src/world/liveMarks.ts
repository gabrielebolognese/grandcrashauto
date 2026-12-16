import type { GameContext } from '../game/contracts';
import type { MapEventInput, MapEventKind } from '../ui/map/live';

/**
 * T5 · Live marks on U02's map chaos layer (`ctx.features.map.mark`): one keyed glow + label per burning airport,
 * leaking tanker, growing pileup (and S07 chain sites / S12 launch countdowns when they land). `set()` is cheap: call
 * it whenever you like; the map hears about a mark when it changes, at most `hz` times a second, and again before its
 * short life (`keep` real seconds) runs out, so a mark whose owner stopped updating (feature killed, site unloaded)
 * fades by itself. `clear(key)` when the moment is over. Positions ABSOLUTE (origin shifts never touch them).
 * No per-frame allocations (one reused input object, a small array scan). Tapping a mark on the map cuts the
 * director camera there (U02).
 */
interface Mark {
  key: string;
  kind: MapEventKind;
  ax: number;
  az: number;
  r: number;
  label: string;
  dirty: boolean;
  /** Real seconds (performance.now / 1000): earliest next push, last push. */
  next: number;
  sent: number;
}

export class LiveMarks {
  private list: Mark[] = [];
  private readonly input: MapEventInput = { kind: 'fire', ax: 0, az: 0, radius: 10, label: '', key: '', seconds: 4 };

  constructor(
    private ctx: GameContext,
    private hz = 2,
    private keep = 4,
  ) {}

  get size(): number {
    return this.list.length;
  }

  has(key: string): boolean {
    return this.find(key) >= 0;
  }

  /** Create / update a live mark (ABSOLUTE position, radius in metres). Pushed to the map by `update()`. */
  set(key: string, kind: MapEventKind, ax: number, az: number, radius: number, label: string): void {
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return;
    const i = this.find(key);
    if (i < 0) {
      this.list.push({ key, kind, ax, az, r: radius, label, dirty: true, next: 0, sent: -1e9 });
      return;
    }
    const m = this.list[i];
    if (m.kind === kind && m.label === label && Math.abs(m.ax - ax) < 4 && Math.abs(m.az - az) < 4 && Math.abs(m.r - radius) < 2) return;
    m.kind = kind;
    m.ax = ax;
    m.az = az;
    m.r = radius;
    m.label = label;
    m.dirty = true;
  }

  /** A one-off expanding ring (no key): a milestone, a spill. */
  ring(kind: MapEventKind, ax: number, az: number, radius: number, label?: string): void {
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return;
    this.ctx.features.map?.mark({ kind, ax, az, radius, label });
  }

  clear(key: string): void {
    const i = this.find(key);
    if (i < 0) return;
    this.list[i] = this.list[this.list.length - 1];
    this.list.pop();
    this.ctx.features.map?.unmark(key);
  }

  clearAll(): void {
    const map = this.ctx.features.map;
    if (map) for (const m of this.list) map.unmark(m.key);
    this.list.length = 0;
  }

  /** Every frame: push changed marks (≤ hz) and refresh the others before they expire on the map. */
  update(): void {
    const n = this.list.length;
    if (!n) return;
    const map = this.ctx.features.map;
    if (!map) return;
    const t = performance.now() / 1000;
    const refresh = this.keep * 0.5;
    const e = this.input;
    for (let i = 0; i < n; i++) {
      const m = this.list[i];
      if (t < m.next || (!m.dirty && t - m.sent < refresh)) continue;
      e.kind = m.kind;
      e.ax = m.ax;
      e.az = m.az;
      e.radius = m.r;
      e.label = m.label;
      e.key = m.key;
      e.seconds = this.keep;
      map.mark(e);
      m.dirty = false;
      m.sent = t;
      m.next = t + 1 / this.hz;
    }
  }

  private find(key: string): number {
    const l = this.list;
    for (let i = 0; i < l.length; i++) if (l[i].key === key) return i;
    return -1;
  }
}
