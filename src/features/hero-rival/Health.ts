import './rival.css';

function el(tag: string, cls: string, text = ''): HTMLElement {
  const e = document.createElement(tag);
  e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/**
 * H09 · the fight HUD: VANTOR's HP bar (crimson, a pale lag bar that catches up, form marks at 60 % / 25 %) and the
 * hero's STAGGER meter under it, top centre under the top bar (never over the phone's buttons). DOM, transform-only
 * writes, only when a value changed.
 */
export class RivalHealth {
  private root: HTMLElement | null = null;
  private hpFill: HTMLElement | null = null;
  private hpLag: HTMLElement | null = null;
  private stFill: HTMLElement | null = null;
  private hpTxt: HTMLElement | null = null;
  private stTxt: HTMLElement | null = null;
  private stateTxt: HTMLElement | null = null;
  private shown = false;
  private lag = 1;
  private lastHp = -1;
  private lastLag = -1;
  private lastSt = -1;
  private lastState = '';
  private lastForm = '';
  private hitT = 0;
  private stT = 0;

  init(): void {
    if (this.root) return;
    const root = el('div', 'rival-hud');
    const r1 = el('div', 'rv-row');
    r1.append(el('div', 'rv-name rv-foe', 'VANTOR'));
    const hp = el('div', 'rv-bar rv-hp');
    this.hpLag = el('div', 'rv-lag');
    this.hpFill = el('div', 'rv-fill');
    hp.append(this.hpLag, this.hpFill);
    for (const m of [0.6, 0.25]) {
      const mk = el('div', 'rv-mark');
      mk.style.left = `${m * 100}%`;
      hp.append(mk);
    }
    this.hpTxt = el('div', 'rv-tag', '1000');
    r1.append(hp, this.hpTxt);
    const r2 = el('div', 'rv-row');
    r2.append(el('div', 'rv-name', 'STAGGER'));
    const st = el('div', 'rv-bar rv-st');
    this.stFill = el('div', 'rv-fill');
    st.append(this.stFill);
    this.stTxt = el('div', 'rv-tag', '0');
    r2.append(st, this.stTxt);
    this.stateTxt = el('div', 'rv-state', '');
    root.append(r1, r2, this.stateTxt);
    (document.getElementById('ui-root') ?? document.body).append(root);
    this.root = root;
  }

  /** Per frame (real dt). hp / stagger 0..1; state shown small under the bars. */
  update(realDt: number, on: boolean, hp: number, stagger: number, state: string, form: string): void {
    const root = this.root;
    if (!root) return;
    if (on !== this.shown) {
      this.shown = on;
      root.classList.toggle('on', on);
      document.getElementById('ui-root')?.classList.toggle('rival-on', on);
      if (on) this.lag = hp;
    }
    if (!on) return;
    if (hp < this.lastHp - 1e-4) this.hitT = 0.18;
    if (stagger > this.lastSt + 1e-4 && this.lastSt >= 0) this.stT = 0.18;
    // the lag bar waits a beat, then drains to the real value
    if (this.lag > hp) this.lag = Math.max(hp, this.lag - realDt * (this.hitT > 0 ? 0 : 0.35));
    else this.lag = hp;
    if (Math.abs(hp - this.lastHp) > 1e-4 && this.hpFill && this.hpTxt) {
      this.hpFill.style.transform = `scaleX(${Math.max(0, hp).toFixed(4)})`;
      this.hpTxt.textContent = `${Math.round(hp * 100)}%`;
      this.lastHp = hp;
    }
    if (Math.abs(this.lag - this.lastLag) > 1e-3 && this.hpLag) {
      this.hpLag.style.transform = `scaleX(${Math.max(0, this.lag).toFixed(4)})`;
      this.lastLag = this.lag;
    }
    if (Math.abs(stagger - this.lastSt) > 1e-3 && this.stFill && this.stTxt) {
      this.stFill.style.transform = `scaleX(${Math.max(0, Math.min(1, stagger)).toFixed(4)})`;
      this.stTxt.textContent = `${Math.round(stagger * 100)}`;
      this.lastSt = stagger;
    }
    if (state !== this.lastState && this.stateTxt) {
      this.stateTxt.textContent = state;
      this.lastState = state;
    }
    if (form !== this.lastForm) {
      root.classList.toggle('eclipse', form === 'eclipse');
      this.lastForm = form;
    }
    this.hitT -= realDt;
    this.stT -= realDt;
    root.classList.toggle('hit', this.hitT > 0);
    root.classList.toggle('stagger', this.stT > 0);
  }

  dispose(): void {
    document.getElementById('ui-root')?.classList.remove('rival-on');
    this.root?.remove();
    this.root = null;
  }
}
