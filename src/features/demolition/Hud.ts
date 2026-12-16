import './demolition.css';

/**
 * D07 HUD (DOM, no backdrop-filter): the planning strip (target, charges, prediction, hint), the big countdown digit
 * and the outcome banner. Text is written only when it changes.
 */
export class DemoHud {
  private root: HTMLDivElement | null = null;
  private strip: HTMLDivElement | null = null;
  private line1: HTMLDivElement | null = null;
  private line2: HTMLDivElement | null = null;
  private hint: HTMLDivElement | null = null;
  private count: HTMLDivElement | null = null;
  private banner: HTMLDivElement | null = null;
  private sub: HTMLDivElement | null = null;
  private cache = { l1: '', l2: '', hint: '', count: '', banner: '', sub: '', strip: false, cls2: '', bannerOn: false };
  private bannerUntil = 0;

  private ensure(): void {
    if (this.root || typeof document === 'undefined') return;
    const r = document.createElement('div');
    r.className = 'dm-root';
    r.innerHTML = '<div class="dm-strip"><div class="dm-l1"></div><div class="dm-l2"></div><div class="dm-hint"></div></div>' +
      '<div class="dm-count"></div><div class="dm-banner"><b></b><span></span></div>';
    (document.getElementById('ui-root') ?? document.body).append(r);
    this.root = r;
    this.strip = r.querySelector('.dm-strip');
    this.line1 = r.querySelector('.dm-l1');
    this.line2 = r.querySelector('.dm-l2');
    this.hint = r.querySelector('.dm-hint');
    this.count = r.querySelector('.dm-count');
    this.banner = r.querySelector('.dm-banner b');
    this.sub = r.querySelector('.dm-banner span');
  }

  /** Planning strip: shown = visible; l2 class 'ok' | 'warn' | 'bad' | '' tints the prediction. */
  setStrip(shown: boolean, l1: string, l2: string, cls2: string, hint: string): void {
    if (!shown && !this.root) return;
    this.ensure();
    const c = this.cache;
    if (c.strip !== shown) {
      c.strip = shown;
      this.strip?.classList.toggle('on', shown);
    }
    if (!shown) return;
    if (c.l1 !== l1 && this.line1) this.line1.textContent = c.l1 = l1;
    if (c.l2 !== l2 && this.line2) this.line2.textContent = c.l2 = l2;
    if (c.cls2 !== cls2 && this.line2) {
      this.line2.className = 'dm-l2' + (cls2 ? ' ' + cls2 : '');
      c.cls2 = cls2;
    }
    if (c.hint !== hint && this.hint) this.hint.textContent = c.hint = hint;
  }

  setCount(text: string): void {
    if (!text && !this.root) return;
    this.ensure();
    if (this.cache.count === text || !this.count) return;
    this.cache.count = text;
    this.count.textContent = text;
    this.count.classList.toggle('on', !!text);
    // re-trigger the pop animation
    if (text) {
      this.count.classList.remove('pop');
      void this.count.offsetWidth;
      this.count.classList.add('pop');
    }
  }

  /** Outcome banner for `seconds` (real time, `now` = performance seconds). */
  showBanner(title: string, sub: string, now: number, seconds = 4): void {
    this.ensure();
    const c = this.cache;
    if (this.banner && c.banner !== title) this.banner.textContent = c.banner = title;
    if (this.sub && c.sub !== sub) this.sub.textContent = c.sub = sub;
    this.bannerUntil = now + seconds;
    if (!c.bannerOn) {
      c.bannerOn = true;
      this.banner?.parentElement?.classList.add('on');
    }
  }

  tick(now: number, rec: boolean): void {
    if (!this.root) return;
    this.root.classList.toggle('rec', rec);
    if (this.cache.bannerOn && now > this.bannerUntil) {
      this.cache.bannerOn = false;
      this.banner?.parentElement?.classList.remove('on');
    }
  }

  dispose(): void {
    this.root?.remove();
    this.root = null;
  }
}
