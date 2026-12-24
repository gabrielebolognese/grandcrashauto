import type * as THREE from 'three';

/**
 * Allocation-free partial GPU uploads (ASK-T8-mxpxvlfy, Z02 rule "no per-frame allocations").
 *
 * three's `attr.addUpdateRange(start, count)` pushes a NEW `{ start, count }` per call, and after every upload the
 * renderer calls `attr.clearUpdateRanges()` = `updateRanges.length = 0`, which in V8 drops the array's backing store:
 * the next push allocates it again (~80–150 B). So a per-frame partial upload costs an object + a backing store per
 * attribute per frame (T5's traffic found the same, TrafficRender `uploadFirst`).
 *
 * Here every attribute that goes through these helpers keeps two arrays for good: `on` (its pooled range objects)
 * and `off` (always empty). Its `clearUpdateRanges` becomes "switch to `off`" (an own property, installed once), so
 * nothing is freed and nothing is allocated in steady state. three's semantics are kept: after an upload the
 * attribute has no ranges, so a plain `needsUpdate = true` later still uploads the whole array, and three's own
 * `addUpdateRange` / `clearUpdateRanges` calls on the same attribute keep working (they just allocate as before).
 *
 * `scripts/perf/nogc.mjs --fix` rewrites `x.clearUpdateRanges(); x.addUpdateRange(s, c)` → `setUpdateRange(x, c, s)`
 * and a lone `x.addUpdateRange(s, c)` → `addUpdateRange(x, s, c)` (land.mjs runs it on the landing lane's files).
 */

type Range = { start: number; count: number };
/** BufferAttribute / InstancedBufferAttribute / InterleavedBuffer (all have updateRanges + clearUpdateRanges). */
export type RangedBuffer = THREE.BufferAttribute | THREE.InterleavedBuffer;
interface RangeState {
  on: Range[];
  off: Range[];
  pool: Range[];
  /** Ranges written into `on` since it became current. */
  n: number;
}
const STATE = new WeakMap<object, RangeState>();

function stateOf(a: RangedBuffer): RangeState {
  let s = STATE.get(a);
  if (!s) {
    const off: Range[] = [];
    s = { on: [], off, pool: [], n: 0 };
    STATE.set(a, s);
    // three calls this after each upload with ranges (and user code may call it): switch to the empty array instead
    // of `length = 0` on the current one. Ranges pushed onto `off` by three's own addUpdateRange are dropped here.
    a.clearUpdateRanges = () => {
      if (off.length !== 0) off.length = 0;
      a.updateRanges = off;
    };
  }
  return s;
}

/** Make `on` the attribute's current range list, emptied (keeps its backing store: never `length = 0` on it). */
function begin(a: RangedBuffer, s: RangeState): void {
  const cur = a.updateRanges;
  if (cur !== s.on) {
    // `off` holding ranges = three's own addUpdateRange pushed some; any other array = the attribute's original one
    // (first use). Either way they are replaced, as `clearUpdateRanges(); addUpdateRange()` would.
    if (cur.length !== 0) cur.length = 0;
    a.updateRanges = s.on;
  }
  s.n = 0;
}

function put(s: RangeState, start: number, count: number): void {
  let r = s.pool[s.n];
  if (!r) s.pool.push((r = { start: 0, count: 0 }));
  r.start = start;
  r.count = count;
  const on = s.on;
  if (s.n < on.length) on[s.n] = r;
  else on.push(r);
  s.n++;
  if (on.length > s.n) on.length = s.n; // ≥ 1: shrinks without freeing (V8 frees only at length 0)
}

let keep = false;
/**
 * FR-0008: on = `setUpdateRange` adds to the ranges that wait for their upload instead of replacing them. The engine
 * turns it on for the later sub-ticks of a film frame (several updates, one draw), never in live play.
 */
export function keepUpdateRanges(on: boolean): void {
  keep = on;
}

/**
 * Upload `[start, start + count)` of `a` this frame (array elements, like three's ranges) and flag it. REPLACES any
 * range added to `a` since its last upload (= `clearUpdateRanges(); addUpdateRange(start, count)` without garbage).
 */
export function setUpdateRange(a: RangedBuffer, count: number, start = 0): void {
  if (keep && a.updateRanges.length !== 0) {
    addUpdateRange(a, start, count);
    return;
  }
  const s = stateOf(a);
  begin(a, s);
  put(s, start, count);
  a.needsUpdate = true;
}

/**
 * Add `[start, start + count)` to what `a` uploads next (= three's `addUpdateRange`, plus the flag, without garbage):
 * several calls before the upload add several ranges (three merges overlapping / adjacent ones).
 */
export function addUpdateRange(a: RangedBuffer, start: number, count: number): void {
  const s = stateOf(a);
  const cur = a.updateRanges;
  if (cur !== s.on) {
    // ranges three's own addUpdateRange put on `off` (or the original array) since the last upload are kept
    s.n = 0;
    for (let i = 0; i < cur.length; i++) put(s, cur[i].start, cur[i].count);
    if (cur.length !== 0) cur.length = 0;
    a.updateRanges = s.on;
  } else s.n = cur.length; // after three's own addUpdateRange on `on`: append behind its ranges
  put(s, start, count);
  a.needsUpdate = true;
}
