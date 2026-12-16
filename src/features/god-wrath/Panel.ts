import { WRATH } from './config';
import { POWERS, powerDef, type PowerId } from './Stroke';
import type { Wrath } from './Wrath';
import './wrath.css';

export interface WrathPanelHandlers {
  power(p: PowerId): void;
  width(v: number): void;
  speed(v: number): void;
  word(text: string): void;
  undo(): void;
  clear(): void;
  unleash(): void;
  auto(): void;
  sync(): void;
  sign(): void;
  close(): void;
}

/**
 * T2-N01 · The brush's DOM (under #ui-root, `data-feature="wrath"`, CSS scoped to `.feat-wrath`). PC: a bottom bar
 * (8 power chips, width / speed sliders, the word field, buttons, the key line). Phone: a bottom sheet ≤ 42 % of the
 * height (the top bar and the map button stay clear): chips scroll sideways, ⌨ opens the word row, a big red UNLEASH.
 */
export class WrathPanel {
  readonly el: HTMLDivElement;
  readonly wordIn: HTMLInputElement;
  private readonly wSl: HTMLInputElement;
  private readonly sSl: HTMLInputElement;
  private readonly wOut: HTMLElement;
  private readonly sOut: HTMLElement;
  private readonly stat: HTMLElement;
  private readonly blurb: HTMLElement;
  private readonly hint: HTMLElement;
  private readonly go: HTMLButtonElement;
  private readonly tAuto: HTMLButtonElement;
  private readonly tSync: HTMLButtonElement;
  private readonly tSign: HTMLButtonElement;
  private readonly chips = new Map<PowerId, HTMLButtonElement>();
  private last = '';

  constructor(h: WrathPanelHandlers, private readonly phone: boolean) {
    const el = document.createElement('div');
    el.className = `feat-wrath${phone ? ' phone' : ''}`;
    el.dataset.feature = 'wrath';
    el.innerHTML = `
      <div class="wr-head"><b>⚡ Wrath brush</b><span class="wr-blurb"></span><span class="wr-stat"></span></div>
      <div class="wr-row wr-powers"></div>
      <div class="wr-row wr-sliders">
        <label><span>Width</span><input class="wr-w" type="range" step="1"><b class="wr-wv"></b></label>
        <label><span>Speed</span><input class="wr-s" type="range" step="1" min="${WRATH.speedMin}" max="${WRATH.speedMax}"><b class="wr-sv"></b></label>
      </div>
      <div class="wr-row wr-wordrow"><input class="wr-word" maxlength="14" spellcheck="false" autocomplete="off" placeholder="TYPE A WORD"><button class="wr-stamp" type="button">Stamp ⏎</button></div>
      <div class="wr-btns">
        <button class="wr-undo" type="button">↶ Undo</button>
        <button class="wr-kb" type="button">⌨ Word</button>
        <button class="wr-clear pc" type="button">🧹 Clear</button>
        <button class="wr-t wr-auto" type="button">Auto</button>
        <button class="wr-t wr-sync" type="button">Sync</button>
        <button class="wr-t wr-sign pc" type="button">Signature</button>
        <button class="wr-close" type="button">✕</button>
        <button class="wr-go" type="button">UNLEASH</button>
      </div>
      <div class="wr-hint pc"></div>`;
    this.el = el;
    const q = <T extends HTMLElement>(s: string) => el.querySelector(s) as T;
    this.wordIn = q<HTMLInputElement>('.wr-word');
    this.wSl = q<HTMLInputElement>('.wr-w');
    this.sSl = q<HTMLInputElement>('.wr-s');
    this.wOut = q('.wr-wv');
    this.sOut = q('.wr-sv');
    this.stat = q('.wr-stat');
    this.blurb = q('.wr-blurb');
    this.hint = q('.wr-hint');
    this.go = q<HTMLButtonElement>('.wr-go');
    this.tAuto = q<HTMLButtonElement>('.wr-auto');
    this.tSync = q<HTMLButtonElement>('.wr-sync');
    this.tSign = q<HTMLButtonElement>('.wr-sign');
    const row = q('.wr-powers');
    POWERS.forEach((p, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'wr-chip';
      b.style.setProperty('--pc', `#${p.color.toString(16).padStart(6, '0')}`);
      b.innerHTML = `<span class="wr-ic">${p.icon}</span>${p.label}${phone ? '' : `<kbd>${i + 1}</kbd>`}`;
      b.addEventListener('click', () => h.power(p.id));
      row.appendChild(b);
      this.chips.set(p.id, b);
    });
    this.wSl.addEventListener('input', () => h.width(Number(this.wSl.value)));
    this.sSl.addEventListener('input', () => h.speed(Number(this.sSl.value)));
    const stamp = () => {
      h.word(this.wordIn.value);
      this.wordIn.blur();
      el.classList.remove('wordon');
    };
    this.wordIn.addEventListener('keydown', (e) => {
      if (e.code === 'Enter' || e.code === 'NumpadEnter') {
        e.preventDefault();
        stamp();
      } else if (e.code === 'Escape') {
        e.preventDefault();
        this.wordIn.blur();
      }
      e.stopPropagation(); // typing never reaches the brush keys
    });
    q('.wr-stamp').addEventListener('click', stamp);
    q('.wr-undo').addEventListener('click', () => h.undo());
    q('.wr-clear').addEventListener('click', () => h.clear());
    q('.wr-kb').addEventListener('click', () => {
      el.classList.toggle('wordon');
      if (el.classList.contains('wordon')) this.focusWord();
    });
    this.tAuto.addEventListener('click', () => h.auto());
    this.tSync.addEventListener('click', () => h.sync());
    this.tSign.addEventListener('click', () => h.sign());
    q('.wr-close').addEventListener('click', () => h.close());
    this.go.addEventListener('click', () => h.unleash());
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) el.addEventListener(t, (e) => e.stopPropagation());
    (document.getElementById('ui-root') ?? document.body).appendChild(el);
  }

  show(on: boolean): void {
    this.el.classList.toggle('on', on);
    if (!on) {
      this.wordIn.blur();
      this.el.classList.remove('wordon');
    }
  }

  focusWord(): void {
    this.el.classList.add('wordon');
    this.wordIn.focus();
    this.wordIn.select();
  }

  sync(w: Wrath, pad: boolean): void {
    const s = w.settings;
    const d = powerDef(w.power);
    const key = `${w.power}|${w.width}|${w.speed}|${w.queued}|${Math.round(w.queuedLength())}|${w.running}|${s.auto}|${s.sync}|${s.sign}|${pad}`;
    if (key === this.last) return;
    this.last = key;
    for (const [id, b] of this.chips) b.classList.toggle('sel', id === w.power);
    this.el.style.setProperty('--pc', `#${d.color.toString(16).padStart(6, '0')}`);
    this.wSl.min = String(d.minW);
    this.wSl.max = String(d.maxW);
    this.wSl.disabled = d.minW === d.maxW;
    if (document.activeElement !== this.wSl) this.wSl.value = String(w.width);
    if (document.activeElement !== this.sSl) this.sSl.value = String(w.speed);
    this.wOut.textContent = `${w.width} m`;
    this.sOut.textContent = `${w.speed} m/s`;
    this.blurb.textContent = `${d.icon} ${d.blurb}`;
    const m = Math.round(w.queuedLength());
    this.stat.textContent = `${w.queued ? `${w.queued} stroke${w.queued > 1 ? 's' : ''} · ${m} / ${w.maxLen()} m` : 'draw on the ground'}${w.running ? ` · ${w.running} running` : ''}`;
    if (!this.wordIn.matches(':focus') && !this.wordIn.value) this.wordIn.value = s.word;
    this.tAuto.classList.toggle('sel', s.auto);
    this.tSync.classList.toggle('sel', s.sync);
    this.tSign.classList.toggle('sel', s.sign);
    this.go.disabled = !w.queued;
    this.hint.textContent = pad
      ? 'L-stick cursor · R-stick orbit/zoom · RT hold draw · LB/RB power · D-pad ↑↓ width ←→ speed · A unleash · B undo · Y stamp word · View close'
      : 'Left drag draw · 1–8 power · [ ] width · − = speed · Enter unleash · Backspace undo · T word · G auto · right drag orbit · wheel zoom · WASD pan · Esc close';
    void this.phone;
  }

  dispose(): void {
    this.el.remove();
  }
}
