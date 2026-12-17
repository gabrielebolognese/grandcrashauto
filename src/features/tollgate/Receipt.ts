import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { TOLLCFG } from './config';

/**
 * T5-N08 · the receipt: what you destroyed at a toll gate, itemized and priced (TOLLCFG.price), printed as a paper slip
 * that slides down from the top of the screen with a dot-matrix printer sound (synth on the game AudioContext). Any
 * key / tap / pad button folds it into a chip ("🧾 33 M") for 20 s. Totals over 1 bn get the ministry stamp.
 */

export type ReceiptKind = 'arm' | 'booth' | 'tanker' | 'panel' | 'canopy' | 'column' | 'storey' | 'tower' | 'led' | 'car' | 'person';

export const LINES: { kind: ReceiptKind; label: string }[] = [
  { kind: 'arm', label: 'BARRIER ARMS' },
  { kind: 'booth', label: 'BOOTHS' },
  { kind: 'led', label: 'LANE SIGNALS (LED)' },
  { kind: 'column', label: 'CANOPY COLUMNS' },
  { kind: 'panel', label: 'ROOF PANELS' },
  { kind: 'canopy', label: 'CANOPY (STRUCTURAL)' },
  { kind: 'storey', label: 'TOLL TOWER STOREYS' },
  { kind: 'tower', label: 'TOLL TOWER (WHOLE)' },
  { kind: 'tanker', label: 'FUEL TANKERS' },
  { kind: 'car', label: 'HOLIDAY TRAFFIC' },
  { kind: 'person', label: 'PEDESTRIAN INCONVENIENCE' },
];

export function money(v: number): string {
  const neg = v < 0;
  const a = Math.abs(v);
  const whole = Math.floor(a + 1e-6);
  const cents = Math.round((a - whole) * 100);
  const s = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${s}.${cents.toString().padStart(2, '0')}`;
}

export function short(v: number): string {
  if (v >= 1e9) return `${(v / 1e9).toFixed(v >= 1e10 ? 0 : 1)} bn`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)} M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(0)} k`;
  return v.toFixed(2);
}

export interface ReceiptData {
  gate: string;
  counts: Partial<Record<ReceiptKind, number>>;
}

export function receiptTotal(c: Partial<Record<ReceiptKind, number>>): number {
  const P = TOLLCFG.price as Record<string, number>;
  let t = P.toll ?? 4.2;
  for (const l of LINES) t += (c[l.kind] ?? 0) * (P[l.kind] ?? 0);
  return t;
}

export function receiptText(d: ReceiptData): string {
  const P = TOLLCFG.price as Record<string, number>;
  const row = (a: string, b: string) => `${a} ${'.'.repeat(Math.max(3, 34 - a.length - b.length))} ${b}`;
  const out = [`GRIDLOCK GATE · ${d.gate.toUpperCase()}`, row('TOLL CAT 1', money(P.toll ?? 4.2))];
  for (const l of LINES) {
    const n = d.counts[l.kind] ?? 0;
    if (n > 0) out.push(row(`${l.label}${n > 1 || l.kind !== 'canopy' ? ` ×${n}` : ''}`, money(n * (P[l.kind] ?? 0))));
  }
  out.push(row('TOTAL DUE', money(receiptTotal(d.counts))));
  return out.join('\n');
}

const STYLE = `
.tg-receipt{position:fixed;left:50%;top:0;z-index:60;width:min(380px,92vw);transform:translate(-50%,-110%);transition:transform .9s cubic-bezier(.2,.9,.3,1);pointer-events:auto;
 font:600 12.5px/1.45 ui-monospace,Menlo,Consolas,monospace;color:#2b2b2b;filter:drop-shadow(0 8px 18px rgba(0,0,0,.35))}
.tg-receipt.on{transform:translate(-50%,0)}
.tg-paper{background:#fbf8ef;padding:16px 18px 20px;white-space:pre;overflow:hidden;
 -webkit-mask:radial-gradient(circle at 6px 100%,transparent 5px,#000 5.5px) 0 0/12px 100% repeat-x;mask:radial-gradient(circle at 6px 100%,transparent 5px,#000 5.5px) 0 0/12px 100% repeat-x}
.tg-head{text-align:center;font-weight:800;letter-spacing:1px;margin-bottom:6px}
.tg-total{font-weight:900;border-top:1px dashed #888;margin-top:6px;padding-top:6px}
.tg-foot{text-align:center;margin-top:10px;font-weight:700;letter-spacing:.5px}
.tg-stamp{position:absolute;right:14px;bottom:40px;transform:rotate(-14deg);border:3px solid #c62828;color:#c62828;padding:4px 8px;font-weight:900;font-size:13px;letter-spacing:1px;opacity:.85;text-align:center;line-height:1.15}
.tg-best{color:#7a6a3a;text-align:center;margin-top:4px;font-size:11px}
@media (max-width:640px){.tg-receipt{width:96vw;font-size:11.5px}}
`;

export class ReceiptCard {
  private el: HTMLDivElement | null = null;
  private paper: HTMLDivElement | null = null;
  private shownAt = -1;
  private chip: HudButtonHandle | null = null;
  private chipUntil = -1;
  private chipText = '';
  private padMask = 0;
  private clock = 0;
  private offs: (() => void)[] = [];
  /** current slip (null = none) */
  open = false;

  constructor(private ctx: GameContext) {
    this.chip = ctx.ui.addButton({
      id: 'tollgate.receipt', slot: 'chip', label: '', icon: '🧾', modes: 'all', priority: 3,
      visible: () => this.clock < this.chipUntil,
      onPress: () => this.reopen(),
    });
  }

  private mount(): void {
    if (this.el || typeof document === 'undefined') return;
    const st = document.createElement('style');
    st.textContent = STYLE;
    document.head.appendChild(st);
    const el = document.createElement('div');
    el.className = 'tg-receipt keep';
    const paper = document.createElement('div');
    paper.className = 'tg-paper';
    el.appendChild(paper);
    document.body.appendChild(el);
    el.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.dismiss();
    });
    const key = (e: KeyboardEvent) => {
      // (held driving keys auto-repeat: only a fresh press folds it)
      if (!this.open || e.repeat || this.clock - this.shownAt < 0.7) return;
      if (e.code === 'KeyR') {
        this.dismiss();
        return; // R (reset) still works under it
      }
      this.dismiss();
    };
    const tap = () => {
      if (this.open && this.clock - this.shownAt > 0.7) this.dismiss();
    };
    window.addEventListener('keydown', key);
    window.addEventListener('pointerdown', tap);
    this.offs.push(() => window.removeEventListener('keydown', key), () => window.removeEventListener('pointerdown', tap));
    this.el = el;
    this.paper = paper;
  }

  private last: { d: ReceiptData; best: number } | null = null;

  show(d: ReceiptData, best: number): number {
    this.mount();
    const total = receiptTotal(d.counts);
    this.last = { d, best };
    if (!this.el || !this.paper) return total;
    const P = TOLLCFG.price as Record<string, number>;
    const esc = (s: string) => s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
    const row = (a: string, b: string, cls = '') => `<div class="${cls}">${esc(a)} ${'.'.repeat(Math.max(3, 34 - a.length - b.length))} ${esc(b)}</div>`;
    let h = `<div class="tg-head">GRIDLOCK GATE<br>${esc(d.gate.toUpperCase())}</div>`;
    const now = new Date();
    h += `<div style="text-align:center;font-size:11px;margin-bottom:6px">${now.toISOString().slice(0, 10)} ${now.toTimeString().slice(0, 5)} · LANE ${1 + Math.floor(Math.random() * 48)} · HOLIDAY TARIFF</div>`;
    h += row('TOLL CAT 1', money(P.toll ?? 4.2));
    for (const l of LINES) {
      const n = d.counts[l.kind] ?? 0;
      if (n > 0) h += row(`${l.label} ×${n}`, money(n * (P[l.kind] ?? 0)));
    }
    h += row('TOTAL DUE', money(total), 'tg-total');
    h += `<div class="tg-foot">THANK YOU, DRIVE SAFELY</div>`;
    if (best > 0) h += `<div class="tg-best">${total >= best ? '★ NEW RECORD AT THIS GATE ★' : `gate record: ${short(best)}`}</div>`;
    if (total > 1e9) h += `<div class="tg-stamp">REFERRED TO<br>THE MINISTRY</div>`;
    this.paper.innerHTML = h;
    this.el.classList.add('on');
    this.open = true;
    this.shownAt = this.clock;
    this.chipText = short(total);
    this.chip?.setLabel(this.chipText);
    this.chipUntil = -1;
    this.printSound(LINES.filter((l) => (d.counts[l.kind] ?? 0) > 0).length + 3);
    return total;
  }

  private reopen(): void {
    if (this.last) this.show(this.last.d, this.last.best);
  }

  dismiss(): void {
    if (!this.open) return;
    this.open = false;
    this.el?.classList.remove('on');
    this.chipUntil = this.clock + 20;
  }

  update(realDt: number): void {
    this.clock += realDt;
    if (this.open && this.clock - this.shownAt > 16) this.dismiss();
    // any pad button folds it too (a fresh press: the throttle is held while you drive out)
    if (this.open && typeof navigator !== 'undefined' && navigator.getGamepads) {
      const pads = navigator.getGamepads();
      let mask = 0;
      for (const p of pads) {
        if (!p) continue;
        for (let i = 0; i < p.buttons.length && i < 30; i++) if (p.buttons[i].pressed) mask |= 1 << i;
      }
      const fresh = mask & ~this.padMask;
      this.padMask = mask;
      if (fresh && this.clock - this.shownAt > 0.8) this.dismiss();
    }
  }

  /** Dot-matrix printer: a burst of clicks per line + the paper feed. */
  private printSound(lines: number): void {
    const ac = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!ac || ac.state !== 'running') return;
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.5;
    if (lvl < 0.01) return;
    const out = ac.createGain();
    out.gain.value = lvl;
    out.connect(ac.destination);
    const t0 = ac.currentTime + 0.05;
    const len = Math.floor(ac.sampleRate * 0.02);
    const buf = ac.createBuffer(1, len, ac.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.15));
    let t = t0;
    for (let l = 0; l < lines; l++) {
      for (let k = 0; k < 9; k++) {
        const src = ac.createBufferSource();
        src.buffer = buf;
        src.playbackRate.value = 0.8 + Math.random() * 0.5;
        const g = ac.createGain();
        g.gain.value = 0.5 + Math.random() * 0.3;
        src.connect(g).connect(out);
        src.start(t);
        t += 0.018 + Math.random() * 0.01;
      }
      // the line feed: a short motor whirr
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = 180;
      const g = ac.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.12, t + 0.02);
      g.gain.linearRampToValueAtTime(0, t + 0.09);
      o.connect(g).connect(out);
      o.start(t);
      o.stop(t + 0.1);
      t += 0.1;
    }
    setTimeout(() => out.disconnect(), (t - ac.currentTime + 0.5) * 1000);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.el?.remove();
    this.el = null;
    this.chip?.remove();
    this.chip = null;
  }
}
