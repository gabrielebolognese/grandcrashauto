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
// T1 hook (ASK-T8-mxpxvlfy): T8 asked to move these into core. Same names and signatures, now from core:
// len2 / len3 / fix = src/core/math.ts; setUpdateRange = src/core/nogc.ts, which also keeps the updateRanges array's
// backing store alive (three's clearUpdateRanges sets length = 0, so the next push used to allocate it again).
export { len2, len3, fix } from '../core/math';
export { setUpdateRange, addUpdateRange } from '../core/nogc';
