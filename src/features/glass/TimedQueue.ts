/**
 * D06 · a min-heap of fixed-stride records keyed by field 0 (a time), no allocation after construction.
 * `alloc()` a slot, fill `data[slot * stride + k]`, `push(slot)`; `pop()` returns the earliest slot, `release()` it.
 */
export class TimedQueue {
  readonly data: Float64Array;
  private readonly heap: Int32Array;
  private readonly free: Int32Array;
  private nFree: number;
  n = 0;

  constructor(readonly capacity: number, readonly stride: number) {
    this.data = new Float64Array(capacity * stride);
    this.heap = new Int32Array(capacity);
    this.free = new Int32Array(capacity);
    for (let i = 0; i < capacity; i++) this.free[i] = capacity - 1 - i;
    this.nFree = capacity;
  }

  get full(): boolean {
    return this.nFree === 0;
  }

  alloc(): number {
    return this.nFree > 0 ? this.free[--this.nFree] : -1;
  }

  release(slot: number): void {
    this.free[this.nFree++] = slot;
  }

  private key(slot: number): number {
    return this.data[slot * this.stride];
  }

  push(slot: number): void {
    const h = this.heap;
    let i = this.n++;
    const k = this.key(slot);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.key(h[p]) <= k) break;
      h[i] = h[p];
      i = p;
    }
    h[i] = slot;
  }

  peekT(): number {
    return this.n > 0 ? this.key(this.heap[0]) : Infinity;
  }

  pop(): number {
    if (this.n === 0) return -1;
    const h = this.heap;
    const top = h[0];
    const last = h[--this.n];
    if (this.n > 0) {
      const k = this.key(last);
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= this.n) break;
        const r = l + 1;
        const c = r < this.n && this.key(h[r]) < this.key(h[l]) ? r : l;
        if (this.key(h[c]) >= k) break;
        h[i] = h[c];
        i = c;
      }
      h[i] = last;
    }
    return top;
  }

  clear(): void {
    this.n = 0;
    for (let i = 0; i < this.capacity; i++) this.free[i] = this.capacity - 1 - i;
    this.nFree = this.capacity;
  }
}
