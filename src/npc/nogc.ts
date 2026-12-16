import type * as THREE from 'three';

/**
 * Allocation-free helpers for per-frame / per-step code (Z02: the city drive must stay under 50 kB/s of garbage).
 *
 * - `Math.hypot` ALLOCATES in V8 on every call (a FixedDoubleArray for its arguments + a boxed HeapNumber result,
 *   ~36–44 bytes) and is ~19× slower than `Math.sqrt(x*x + y*y)`: TurboFan never inlines it. `len2` / `len3` are
 *   small enough to be inlined by Maglev / TurboFan, so they allocate nothing in optimized code.
 * - three's `BufferAttribute.addUpdateRange` pushes a NEW `{ start, count }` object per call (and the renderer drops
 *   the ranges after every upload), so per-frame partial uploads allocate one object per attribute per frame.
 *   `setUpdateRange` reuses one cached range object per attribute.
 */

/** sqrt(a² + b²) without Math.hypot's allocation (no overflow guard: fine for world-scale values). */
export function len2(a: number, b: number): number {
  return Math.sqrt(a * a + b * b);
}

/** sqrt(a² + b² + c²) without Math.hypot's allocation. */
export function len3(a: number, b: number, c: number): number {
  return Math.sqrt(a * a + b * b + c * c);
}

const P10 = [1, 10, 100, 1000, 10000];

/** `v` rounded to `digits` decimals, as a number: `+v.toFixed(d)` allocates a string every call (debug readouts). */
export function fix(v: number, digits: number): number {
  const k = P10[digits] ?? 10 ** digits;
  return Math.round(v * k) / k;
}

type Range = { start: number; count: number };
const RANGES = new WeakMap<object, Range>();

/**
 * Upload `[start, start + count)` of `a` this frame (marks it dirty), reusing one range object per attribute instead
 * of `clearUpdateRanges()` + `addUpdateRange()` (which allocates every call). Replaces any ranges added this frame.
 */
export function setUpdateRange(a: THREE.BufferAttribute, count: number, start = 0): void {
  let r = RANGES.get(a);
  if (!r) {
    r = { start: 0, count: 0 };
    RANGES.set(a, r);
  }
  r.start = start;
  r.count = count;
  const list = a.updateRanges;
  list.length = 0;
  list.push(r);
  a.needsUpdate = true;
}
