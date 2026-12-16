import { DC } from './config';

/** The little tickers under the dollar figure. */
export type TickerKey = 'cars' | 'buildings' | 'planes' | 'people' | 'cows';
export const TICKERS: readonly TickerKey[] = ['cars', 'buildings', 'planes', 'people', 'cows'];

/** One itemized line of the ring buffer (REUSED slots: copy what you keep). Same label within the receipt window = merged. */
export interface TallyItem {
  label: string;
  value: number;
  count: number;
  /** First / last time (feature clock, real seconds). */
  t0: number;
  t: number;
  /** BULLSEYE / COLLATERAL: a pure label, no dollars. */
  bonus: boolean;
}

export interface AddOpts {
  ticker?: TickerKey;
  n?: number;
  /** Counts toward CHAIN ×n (discrete things breaking; steady damage ticks don't). Default true. */
  chain?: boolean;
  bonus?: boolean;
}

const RING = 64;

/**
 * Y13 accumulators: session total, tickers, combo window, crash subtotal, smoothed $/s, milestone detection and a
 * 64-slot ring of itemized entries. No allocation per add (labels are constants or cached strings).
 */
export class Tally {
  total = 0;
  counts: Record<TickerKey, number> = { cars: 0, buildings: 0, planes: 0, people: 0, cows: 0 };
  chain = 0;
  maxChain = 0;
  private chainT = -1e9;
  /** Current crash subtotal (a crash = a burst with < crashQuietS gaps). */
  crash = 0;
  crashStart = 0;
  private lastT = -1e9;
  /** $/s, leaky-integrated. */
  rate = 0;
  private rateAcc = 0;
  /** Milestones crossed since the feature last drained them (index into DC.milestones). */
  readonly crossed: number[] = [];
  fanfares = 0;
  /** This frame's sum + biggest item (damageTally is emitted once per frame). */
  frameDelta = 0;
  frameItem: TallyItem | null = null;
  readonly ring: TallyItem[] = [];
  private head = 0;
  /** Feature clock (real seconds). */
  clock = 0;

  constructor() {
    for (let i = 0; i < RING; i++) this.ring.push({ label: '', value: 0, count: 0, t0: -1e9, t: -1e9, bonus: false });
  }

  add(label: string, value: number, o?: AddOpts): void {
    if (!(value >= 0) || !Number.isFinite(value)) return;
    const now = this.clock;
    const n = o?.n ?? 1;
    if (o?.ticker) this.counts[o.ticker] += n;
    if (o?.chain !== false && (value > 0 || o?.ticker)) {
      this.chain = now - this.chainT <= DC.combo.window ? this.chain + 1 : 1;
      this.chainT = now;
      if (this.chain > this.maxChain) this.maxChain = this.chain;
    }
    const it = this.item(label, now, !!o?.bonus);
    it.value += value;
    it.count += n;
    it.t = now;
    if (value <= 0 && !o?.bonus) return;
    if (now - this.lastT > DC.crashQuietS) {
      this.crash = 0;
      this.crashStart = now;
    }
    this.lastT = now;
    this.crash += value;
    const before = this.total;
    this.total += value;
    this.rateAcc += value;
    this.frameDelta += value;
    if (!this.frameItem || it.value > this.frameItem.value) this.frameItem = it;
    const ms = DC.milestones;
    for (let i = 0; i < ms.length; i++) if (before < ms[i] && this.total >= ms[i]) this.crossed.push(i);
  }

  /** The ring slot for this label in the current window (merged), else the oldest slot recycled. */
  private item(label: string, now: number, bonus: boolean): TallyItem {
    const win = DC.receipt.windowS;
    for (let i = 0; i < RING; i++) {
      const it = this.ring[i];
      if (it.label === label && it.bonus === bonus && now - it.t0 <= win) return it;
    }
    const it = this.ring[this.head];
    this.head = (this.head + 1) % RING;
    it.label = label;
    it.value = 0;
    it.count = 0;
    it.t0 = now;
    it.bonus = bonus;
    return it;
  }

  /** Real-time tick: clock, chain expiry, smoothed rate. */
  tick(realDt: number): void {
    this.clock += realDt;
    if (this.chain && this.clock - this.chainT > DC.combo.window) this.chain = 0;
    const tau = Math.max(0.1, DC.rate.tau);
    this.rate = this.rate * Math.exp(-realDt / tau) + this.rateAcc / tau;
    this.rateAcc = 0;
  }

  /** Seconds since the last priced item. */
  get quiet(): number {
    return this.clock - this.lastT;
  }

  /** Top entries of the last `windowS` seconds (dollar items by value, then bonuses). Allocates: receipt time only. */
  recent(windowS: number, top: number): { items: TallyItem[]; bonuses: string[]; sum: number } {
    const now = this.clock;
    const items: TallyItem[] = [];
    const bonuses: string[] = [];
    let sum = 0;
    for (const it of this.ring) {
      if (!it.label || now - it.t > windowS || it.count <= 0) continue;
      if (it.bonus) bonuses.push(it.label);
      else if (it.value > 0) {
        items.push({ ...it });
        sum += it.value;
      }
    }
    items.sort((a, b) => b.value - a.value);
    items.length = Math.min(items.length, top);
    return { items, bonuses, sum };
  }

  reset(): void {
    this.total = 0;
    for (const k of TICKERS) this.counts[k] = 0;
    this.chain = this.maxChain = 0;
    this.crash = 0;
    this.rate = this.rateAcc = 0;
    this.crossed.length = 0;
    this.frameDelta = 0;
    this.frameItem = null;
    for (const it of this.ring) {
      it.label = '';
      it.value = it.count = 0;
      it.t0 = it.t = -1e9;
    }
  }
}

/** "$4.21M" / "$1.1B" / "$950K" / "$12,400". */
export function shortMoney(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e12) return `$${trim(v / 1e12)}T`;
  if (a >= 1e9) return `$${trim(v / 1e9)}B`;
  if (a >= 1e6) return `$${trim(v / 1e6)}M`;
  if (a >= 1e5) return `$${Math.round(v / 1e3)}K`;
  return `$${Math.round(v).toLocaleString('en-US')}`;
}

function trim(x: number): string {
  return x >= 100 ? String(Math.round(x)) : x >= 10 ? x.toFixed(1).replace(/\.0$/, '') : x.toFixed(2).replace(/\.?0+$/, '');
}

/** "$4.2 billion" for the news ticker. */
export function wordMoney(v: number): string {
  if (v >= 1e12) return `$${trim(v / 1e12)} trillion`;
  if (v >= 1e9) return `$${trim(v / 1e9)} billion`;
  if (v >= 1e6) return `$${trim(v / 1e6)} million`;
  return shortMoney(v);
}
