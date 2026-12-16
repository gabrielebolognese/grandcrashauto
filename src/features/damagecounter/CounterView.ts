import { DC } from './config';
import { shortMoney, TICKERS, type Tally, type TickerKey } from './Tally';
import './damagecounter.css';

const ICONS: Record<TickerKey, string> = { cars: '🚗', buildings: '🏢', planes: '✈️', people: '🧍', cows: '🐄' };
const TITLES: Record<TickerKey, string> = { cars: 'cars wrecked / flipped', buildings: 'buildings dropped', planes: 'planes downed', people: 'people launched', cows: 'animals airborne' };
const MAX_CH = 24;
const CONFETTI = 36;
const COLORS = ['#ff7a6b', '#ffb38a', '#ffe39a', '#9ee0c8', '#5cc8d6', '#b8a6e8', '#fff4e0'];

/**
 * Y13 DOM: ONE root under the top bar (slot-machine digits as spans, CHAIN pill, tickers), the receipt card and a
 * pooled confetti burst. Writes at most DC.roll.hz times a second, only what changed. 0 draw calls.
 */
export class CounterView {
  readonly root: HTMLDivElement;
  private digits: HTMLSpanElement;
  private chars: HTMLSpanElement[] = [];
  private charText: string[] = [];
  private chainEl: HTMLDivElement;
  private tickEls: Record<TickerKey, HTMLElement> = {} as Record<TickerKey, HTMLElement>;
  private tickVals: Record<TickerKey, number> = { cars: -1, buildings: -1, planes: -1, people: -1, cows: -1 };
  private receipt: HTMLDivElement;
  private confetti: HTMLDivElement;
  private shown = false;
  private lastText = '';
  private lastV = -1;
  private lastChain = -1;
  private tier = '';
  private jumpFlip = false;
  private writeT = 0;
  private receiptT = 0;
  private confettiT = 0;
  private expandT = 0;
  private compactNow = false;
  private serial = 0;
  /** Displayed value (rolls toward tally.total). */
  shownValue = 0;
  private rollFrom = 0;
  private rollTo = 0;
  private rollT = 1;
  private rollDur = 0.3;

  constructor(host: HTMLElement) {
    const root = document.createElement('div');
    root.className = 'y13 fade-ext';
    root.dataset.feature = 'damagecounter';
    root.innerHTML =
      '<div class="y13-main"><span class="y13-dollar">$</span><span class="y13-digits"></span></div>' +
      '<div class="y13-chain"></div><div class="y13-ticks"></div>';
    this.digits = root.querySelector('.y13-digits') as HTMLSpanElement;
    for (let i = 0; i < MAX_CH; i++) {
      const s = document.createElement('span');
      s.className = 'y13-d';
      this.digits.appendChild(s);
      this.chars.push(s);
      this.charText.push('');
    }
    this.chainEl = root.querySelector('.y13-chain') as HTMLDivElement;
    const ticks = root.querySelector('.y13-ticks') as HTMLDivElement;
    for (const k of TICKERS) {
      const s = document.createElement('span');
      s.title = TITLES[k];
      s.innerHTML = `<i>${ICONS[k]}</i><b>0</b>`;
      ticks.appendChild(s);
      this.tickEls[k] = s.querySelector('b') as HTMLElement;
    }
    // phones: the pill expands its tickers for a few seconds on tap
    root.addEventListener('pointerdown', (e) => {
      if (!this.compactNow) return;
      e.stopPropagation();
      this.expandT = DC.tapExpandS;
      root.classList.add('open');
    });
    host.appendChild(root);
    this.root = root;

    const rc = document.createElement('div');
    rc.className = 'y13-receipt';
    rc.dataset.feature = 'damagecounter';
    host.appendChild(rc);
    this.receipt = rc;

    const cf = document.createElement('div');
    cf.className = 'y13-confetti';
    for (let i = 0; i < CONFETTI; i++) {
      const p = document.createElement('i');
      const a = (i / CONFETTI) * Math.PI * 2 + Math.random() * 0.3;
      const r = 90 + Math.random() * 160;
      p.style.setProperty('--x', `${Math.cos(a) * r}px`);
      p.style.setProperty('--y', `${Math.sin(a) * r * 0.6 - 40}px`);
      p.style.setProperty('--r', `${Math.round(Math.random() * 720 - 360)}deg`);
      p.style.setProperty('--d', `${(Math.random() * 0.15).toFixed(2)}s`);
      p.style.background = COLORS[i % COLORS.length];
      cf.appendChild(p);
    }
    host.appendChild(cf);
    this.confetti = cf;
  }

  /** Jump straight to a value (boot restore, reset). */
  snap(v: number): void {
    this.shownValue = this.rollFrom = this.rollTo = v;
    this.rollT = 1;
    this.lastText = '';
  }

  /** Every frame (real time). visible = on + driving; compact = phone pill. */
  update(realDt: number, t: Tally, visible: boolean, compact: boolean, receiptOk: boolean): void {
    if (visible !== this.shown) {
      this.shown = visible;
      this.root.classList.toggle('on', visible);
      if (!visible) this.hideReceipt();
    }
    if (this.confettiT > 0 && (this.confettiT -= realDt) <= 0) this.confetti.classList.remove('go');
    if (this.receiptT > 0 && ((this.receiptT -= realDt) <= 0 || !receiptOk)) this.hideReceipt();
    if (!visible) return;
    if (compact !== this.compactNow) {
      this.compactNow = compact;
      this.root.classList.toggle('compact', compact);
      this.lastText = '';
    }
    if (this.expandT > 0 && (this.expandT -= realDt) <= 0) this.root.classList.remove('open');

    // roll toward the total: 0.3–2 s, log-scaled by the jump; big jumps spin in log space (slot machine)
    if (t.total !== this.rollTo) {
      const d = t.total - this.shownValue;
      this.rollFrom = this.shownValue;
      this.rollTo = t.total;
      this.rollT = 0;
      this.rollDur = Math.min(DC.roll.maxS, Math.max(DC.roll.minS, DC.roll.minS + 0.28 * Math.log10(Math.max(1, Math.abs(d) / 1000))));
      if (d > Math.max(1e6, this.shownValue * 0.25)) this.jump();
    }
    if (this.rollT < 1) {
      this.rollT = Math.min(1, this.rollT + realDt / this.rollDur);
      const k = 1 - (1 - this.rollT) * (1 - this.rollT) * (1 - this.rollT);
      const a = this.rollFrom;
      const b = this.rollTo;
      this.shownValue = a > 0 && b > a * 10 ? Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * k) : a + (b - a) * k;
      if (this.rollT >= 1) this.shownValue = b;
    }

    this.writeT -= realDt;
    if (this.writeT > 0) return;
    this.writeT = 1 / Math.max(1, DC.roll.hz);
    this.write(t);
  }

  private write(t: Tally): void {
    const v = Math.floor(this.shownValue);
    const text = v === this.lastV && this.lastText ? this.lastText : this.compactNow ? shortMoney(v).slice(1) : v.toLocaleString('en-US');
    this.lastV = v;
    if (text !== this.lastText) {
      this.lastText = text;
      const n = Math.min(MAX_CH, text.length);
      for (let i = 0; i < MAX_CH; i++) {
        const el = this.chars[i];
        const c = i < n ? text[i] : '';
        if (c === this.charText[i]) continue;
        this.charText[i] = c;
        el.textContent = c;
        el.style.display = c ? '' : 'none';
        // the digit flips: alternate two identical animations to restart it without a reflow
        el.className = c === ',' || c === '.' ? 'y13-d sep' : this.jumpFlip ? 'y13-d sp1' : 'y13-d sp0';
      }
      this.jumpFlip = !this.jumpFlip;
    }
    const tier = t.rate >= DC.rate.red ? 'red' : t.rate >= DC.rate.gold ? 'gold' : '';
    if (tier !== this.tier) {
      if (this.tier) this.root.classList.remove(this.tier);
      if (tier) this.root.classList.add(tier);
      this.tier = tier;
    }
    const chain = t.chain >= DC.combo.show ? t.chain : 0;
    if (chain !== this.lastChain) {
      this.lastChain = chain;
      this.chainEl.textContent = chain ? `CHAIN ×${chain}` : '';
      this.root.classList.toggle('chain', !!chain);
      this.root.style.setProperty('--glow', String(Math.min(1, chain / 12)));
    }
    for (const k of TICKERS) {
      const c = t.counts[k];
      if (c === this.tickVals[k]) continue;
      this.tickVals[k] = c;
      this.tickEls[k].textContent = c > 9999 ? `${Math.round(c / 1000)}k` : String(c);
    }
  }

  private jump(): void {
    this.root.classList.remove(this.jumpFlip ? 'jmp0' : 'jmp1');
    this.root.classList.add(this.jumpFlip ? 'jmp1' : 'jmp0');
  }

  confettiBurst(): void {
    if (!this.shown) return;
    this.confetti.classList.remove('go');
    void this.confetti.offsetWidth; // restart (milestones only: a handful per session)
    this.confetti.classList.add('go');
    this.confettiT = DC.confettiS + 0.3;
  }

  /** The itemized card; stamp = an insurance adjuster's rubber stamp across it. */
  showReceipt(items: { label: string; value: number; count: number }[], bonuses: string[], sum: number, stamp: string | null): void {
    if (!this.shown || (!items.length && !bonuses.length)) return;
    this.serial++;
    const rows = items
      .map((it) => `<li><span>${esc(it.label)}${it.count > 1 ? ` <em>×${it.count}</em>` : ''}</span><b>${shortMoney(it.value)}</b></li>`)
      .join('');
    const bonus = bonuses.length ? `<div class="y13-rc-bonus">${bonuses.map((b) => `<span>★ ${esc(b)}</span>`).join('')}</div>` : '';
    this.receipt.innerHTML =
      `<div class="y13-rc-h"><span>DAMAGE ESTIMATE</span><span>#${String(this.serial).padStart(4, '0')}</span></div>` +
      `<ul>${rows}</ul>${bonus}<div class="y13-rc-t"><span>SUBTOTAL</span><b>${shortMoney(sum)}</b></div>` +
      (stamp ? `<div class="y13-stamp">${esc(stamp)}</div>` : '');
    this.receipt.classList.remove('show');
    void this.receipt.offsetWidth;
    this.receipt.classList.add('show');
    this.receiptT = DC.receipt.showS;
  }

  /** Stamp the card that is up right now (a milestone crossed while it shows). */
  stamp(text: string): boolean {
    if (this.receiptT <= 0) return false;
    const old = this.receipt.querySelector('.y13-stamp');
    old?.remove();
    const s = document.createElement('div');
    s.className = 'y13-stamp';
    s.textContent = text;
    this.receipt.appendChild(s);
    this.receiptT = Math.max(this.receiptT, 2.5);
    return true;
  }

  get receiptUp(): boolean {
    return this.receiptT > 0;
  }

  hideReceipt(): void {
    this.receiptT = 0;
    this.receipt.classList.remove('show');
  }

  dispose(): void {
    this.root.remove();
    this.receipt.remove();
    this.confetti.remove();
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
}
