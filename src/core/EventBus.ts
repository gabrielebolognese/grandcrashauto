/**
 * Minimal typed event bus. Modules communicate through events instead of importing each other.
 *
 * Z02: emit() allocates nothing (each type keeps an immutable handler array, replaced on on/off, so a handler
 * that subscribes / unsubscribes during an emit doesn't disturb the running loop: same semantics as the old Set
 * copy). Every handler remembers the owner that subscribed it (`timer.current()`: the system / feature running its
 * constructor, init or update); while perf records, each handler call is timed under that owner (exclusive), so an
 * explosion's cost shows up as fx / audio / npcs instead of as whoever emitted it.
 */

/** Implemented by core Perf. */
export interface EventTimer {
  readonly enabled: boolean;
  /** Owner id of whoever runs now (-1 = unknown). */
  current(): number;
  /** Time goes to owner `id` until leave(); false = not timing (then don't call leave). */
  enter(id: number): boolean;
  leave(): void;
}

interface Entry {
  fn: (payload: never) => void;
  owner: number;
}

const NONE: readonly Entry[] = [];

export class EventBus<E extends Record<string, unknown>> {
  private lists = new Map<keyof E, readonly Entry[]>();
  /** Z02: core Perf (Game sets it). */
  timer: EventTimer | null = null;

  on<K extends keyof E>(type: K, fn: (payload: E[K]) => void): () => void {
    const list = this.lists.get(type) ?? NONE;
    const f = fn as (payload: never) => void;
    for (let i = 0; i < list.length; i++) if (list[i].fn === f) return () => this.off(type, fn); // a Set never held duplicates
    this.lists.set(type, [...list, { fn: f, owner: this.timer ? this.timer.current() : -1 }]);
    return () => this.off(type, fn);
  }

  once<K extends keyof E>(type: K, fn: (payload: E[K]) => void): () => void {
    const off = this.on(type, (p) => {
      off();
      fn(p);
    });
    return off;
  }

  off<K extends keyof E>(type: K, fn: (payload: E[K]) => void): void {
    const list = this.lists.get(type);
    if (!list) return;
    const f = fn as (payload: never) => void;
    let at = -1;
    for (let i = 0; i < list.length; i++) if (list[i].fn === f) at = i;
    if (at < 0) return;
    if (list.length === 1) this.lists.delete(type);
    else this.lists.set(type, list.filter((_, i) => i !== at));
  }

  emit<K extends keyof E>(type: K, payload: E[K]): void {
    const list = this.lists.get(type);
    if (!list) return;
    const t = this.timer;
    const timing = t !== null && t.enabled;
    for (let i = 0; i < list.length; i++) {
      const h = list[i];
      const timed = timing && h.owner >= 0 && t.enter(h.owner);
      try {
        (h.fn as (p: E[K]) => void)(payload);
      } catch (err) {
        console.error(`[events] handler for "${String(type)}" threw`, err);
      }
      if (timed) t.leave();
    }
  }

  /** Z08: every subscribed handler (sum over all event types). Computed on request (leak checks, debug panel). */
  count(): number {
    let n = 0;
    for (const list of this.lists.values()) n += list.length;
    return n;
  }

  /** Z08: handlers per event type (debug / leak reports; allocates). */
  countBy(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [type, list] of this.lists) out[String(type)] = list.length;
    return out;
  }

  /**
   * Z08: handlers per "type · owner" (the system / feature that subscribed them, `ownerName(id)`; '?' unknown). A
   * feature that subscribes per spawn without unsubscribing shows as one growing row (allocates; debug only).
   */
  countByOwner(ownerName: (id: number) => string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [type, list] of this.lists) {
      for (let i = 0; i < list.length; i++) {
        const o = list[i].owner;
        const k = `${String(type)} · ${o >= 0 ? ownerName(o) : '?'}`;
        out[k] = (out[k] ?? 0) + 1;
      }
    }
    return out;
  }

  /**
   * Z02: emit and time every handler (rare events only: the floating-origin shift). Returns the total ms and the
   * slowest handlers' owners, slowest first (allocates).
   */
  emitProfiled<K extends keyof E>(type: K, payload: E[K], ownerName: (id: number) => string): { ms: number; top: [string, number][] } {
    const list = this.lists.get(type) ?? NONE;
    const by = new Map<string, number>();
    const t0 = performance.now();
    const t = this.timer;
    const timing = t !== null && t.enabled;
    for (let i = 0; i < list.length; i++) {
      const h = list[i];
      const a = performance.now();
      const timed = timing && h.owner >= 0 && t.enter(h.owner);
      try {
        (h.fn as (p: E[K]) => void)(payload);
      } catch (err) {
        console.error(`[events] handler for "${String(type)}" threw`, err);
      }
      if (timed) t.leave();
      const name = h.owner >= 0 ? ownerName(h.owner) : '?';
      by.set(name, (by.get(name) ?? 0) + performance.now() - a);
    }
    const top = [...by.entries()].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([n, ms]) => [n, Math.round(ms * 100) / 100] as [string, number]);
    return { ms: performance.now() - t0, top };
  }
}
