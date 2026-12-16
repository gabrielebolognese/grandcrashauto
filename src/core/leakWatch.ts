/**
 * Z08 · leakWatch: names the object that survived its own despawn.
 *
 *   leakWatch.track(obj, 'ships.freighter')   once, when a big object is made (wreck piece, ship, building…)
 *   leakWatch.released(obj)                    when it is despawned / removed for good
 *   leakWatch.alive()                          after a forced gc(): the labels of released objects still reachable
 *
 * Built on WeakRef + FinalizationRegistry: tracking never keeps anything alive and costs nothing per frame. On only with
 * `?debug` or `?leak` (else every call is a no-op). Automatic plumbing (T1): every registered spawnable's handle is
 * tracked as `spawn:<id>` (dead = `handle.alive === false` or `despawn()` called), every Playable instance replaced by
 * a new one for the same id (`playable:<id>`), and a tracked THREE.Object3D counts as released while it is detached
 * from its parent (pooled objects re-added become "in use" again). Survivors are grouped by label with counts: a pool
 * plateaus, a leak grows with every cycle (scripts/perf/leak.mjs compares mid-loop and end).
 * Owner: T1.
 */

/** Called with the object itself (never close over the object: that would keep it alive). */
export type DeadTest<T> = (obj: T) => boolean;

interface Rec {
  id: number;
  label: string;
  ref: WeakRef<object>;
  /** performance.now() when released, -1 = in use. */
  releasedAt: number;
  dead: DeadTest<never> | null;
  /** First sweep that saw `dead(obj)` true (-1 = not yet / alive). */
  deadSince: number;
}

export interface LeakSurvivor {
  label: string;
  /** How many objects with this label are released but still reachable. */
  n: number;
  /** Seconds since the oldest of them was released. */
  oldestS: number;
}

export interface LeakStats {
  enabled: boolean;
  /** Tracked objects not collected yet (in use + released). */
  tracked: number;
  /** Released (or dead) and still reachable right now (no grace period, no gc: an upper bound). */
  released: number;
  /** Collected since load (FinalizationRegistry callbacks). */
  collected: number;
  /** Ever tracked. */
  total: number;
}

function wantOn(): boolean {
  try {
    if (typeof WeakRef === 'undefined' || typeof FinalizationRegistry === 'undefined' || typeof location === 'undefined') return false;
    const p = new URLSearchParams(location.search);
    return p.has('debug') || p.has('leak');
  } catch {
    return false;
  }
}

type Listened = { addEventListener(type: string, fn: (e: { target?: unknown }) => void): void; isObject3D?: boolean };

class LeakWatch {
  readonly enabled = wantOn();
  private recs = new Map<number, Rec>();
  private byObj = new WeakMap<object, Rec>();
  private nextId = 1;
  private collectedN = 0;
  private totalN = 0;
  private readonly reg: FinalizationRegistry<number> | null = this.enabled
    ? new FinalizationRegistry<number>((id) => {
        if (this.recs.delete(id)) this.collectedN++;
      })
    : null;
  // THREE.Object3D: detached = released, attached again = in use (pools). Module-level functions: no capture.
  private readonly onRemoved = (e: { target?: unknown }): void => {
    if (e.target && typeof e.target === 'object') this.released(e.target);
  };
  private readonly onAdded = (e: { target?: unknown }): void => {
    if (e.target && typeof e.target === 'object') this.retained(e.target);
  };

  /** Watch `obj` under `label` (`<feature>.<kind>`). `dead(obj)` (optional) = it is despawned even without released(). */
  track<T extends object>(obj: T, label: string, dead?: DeadTest<T>): T {
    if (!this.reg || !obj || (typeof obj !== 'object' && typeof obj !== 'function')) return obj;
    const old = this.byObj.get(obj);
    if (old) {
      old.label = label;
      old.releasedAt = -1;
      old.deadSince = -1;
      if (dead) old.dead = dead as DeadTest<never>;
      return obj;
    }
    const r: Rec = { id: this.nextId++, label, ref: new WeakRef(obj), releasedAt: -1, dead: (dead as DeadTest<never>) ?? null, deadSince: -1 };
    this.recs.set(r.id, r);
    this.byObj.set(obj, r);
    this.reg.register(obj, r.id);
    this.totalN++;
    const o = obj as unknown as Listened;
    if (o.isObject3D === true && typeof o.addEventListener === 'function') {
      o.addEventListener('removed', this.onRemoved);
      o.addEventListener('added', this.onAdded);
    }
    return obj;
  }

  /** `obj` was despawned: from now on it should become unreachable. Untracked objects are tracked first when a label is given. */
  released(obj: object | null | undefined, label?: string): void {
    if (!this.reg || !obj) return;
    let r = this.byObj.get(obj);
    if (!r) {
      if (!label) return;
      this.track(obj, label);
      r = this.byObj.get(obj);
      if (!r) return;
    }
    if (r.releasedAt < 0) r.releasedAt = performance.now();
  }

  /** `obj` is in use again (a pool handed it out). */
  retained(obj: object | null | undefined): void {
    if (!this.reg || !obj) return;
    const r = this.byObj.get(obj);
    if (!r) return;
    r.releasedAt = -1;
    r.deadSince = -1;
  }

  /** Is `obj` tracked right now. */
  has(obj: object): boolean {
    return !!this.reg && this.byObj.has(obj);
  }

  /** Stamps the dead-test objects (cheap: run it after each cleanup so alive()'s grace period starts there). */
  sweep(): void {
    if (!this.reg) return;
    const now = performance.now();
    for (const r of this.recs.values()) {
      if (!r.dead || r.releasedAt >= 0) continue;
      const o = r.ref.deref();
      if (!o) continue;
      let dead = false;
      try {
        dead = !!(r.dead as DeadTest<object>)(o);
      } catch {
        dead = true; // a handle whose owner is gone
      }
      if (dead) {
        if (r.deadSince < 0) r.deadSince = now;
      } else r.deadSince = -1;
    }
  }

  /**
   * Survivors: released (or dead for ≥ graceMs) and still reachable, grouped by label, biggest first. Call it in a
   * task AFTER a forced gc() (window.gc with --expose-gc), never in the same task: deref() keeps targets alive until
   * the end of the current job.
   */
  survivors(graceMs = 1500): LeakSurvivor[] {
    if (!this.reg) return [];
    this.sweep();
    const now = performance.now();
    const by = new Map<string, LeakSurvivor>();
    for (const r of this.recs.values()) {
      const since = r.releasedAt >= 0 ? r.releasedAt : r.deadSince;
      if (since < 0 || now - since < graceMs) continue;
      if (!r.ref.deref()) continue; // collected, finalizer pending
      const ageS = Math.round((now - since) / 100) / 10;
      const s = by.get(r.label);
      if (s) {
        s.n++;
        if (ageS > s.oldestS) s.oldestS = ageS;
      } else by.set(r.label, { label: r.label, n: 1, oldestS: ageS });
    }
    return [...by.values()].sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  }

  /** `label ×n` per survivor group (the spec's alive(): empty = no leak). */
  alive(graceMs = 1500): string[] {
    return this.survivors(graceMs).map((s) => (s.n > 1 ? `${s.label} ×${s.n}` : s.label));
  }

  get stats(): LeakStats {
    let released = 0;
    for (const r of this.recs.values()) if (r.releasedAt >= 0 || r.deadSince >= 0) released++;
    return { enabled: this.enabled, tracked: this.recs.size, released, collected: this.collectedN, total: this.totalN };
  }

  /** Tracked objects per label (in use + released; debug). */
  labels(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.recs.values()) out[r.label] = (out[r.label] ?? 0) + 1;
    return out;
  }
}

/** The one watcher (a no-op without ?debug / ?leak). */
export const leakWatch = new LeakWatch();

/** Dead test of spawn handles (registry plumbing): `alive === false`, or a throwing getter. */
export const handleDead: DeadTest<{ readonly alive?: boolean }> = (h) => h.alive === false;
