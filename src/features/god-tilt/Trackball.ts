/**
 * T2-N11 · the touch trackball: a translucent 120 px ball at the bottom centre (DOM, class fade-ext = melts away when
 * the HUD idles; fade-cine = hidden in cinematic moments). Drag = tilt (up = the world falls away from you),
 * double-tap = LEVEL, the small ✕ hides it. Shown when Tilt is armed from the god menu on a touch screen.
 * The rolling highlight follows the tilt (written only when it moves).
 */
export class Trackball {
  private el: HTMLDivElement | null = null;
  private dot: HTMLDivElement | null = null;
  private want = false;
  private pid = -1;
  private lx = 0;
  private ly = 0;
  private lastTap = -1;
  private dragged = 0;
  private shown = false;

  constructor(
    private readonly onDrag: (dx: number, dy: number) => void,
    private readonly onLevel: () => void,
  ) {}

  get on(): boolean {
    return this.want;
  }

  show(on: boolean): void {
    this.want = on;
    if (on && !this.el) this.build();
    this.apply();
  }

  private apply(): void {
    const el = this.el;
    if (!el) return;
    const vis = this.want;
    if (vis !== this.shown) {
      this.shown = vis;
      el.style.display = vis ? '' : 'none';
    }
  }

  private build(): void {
    const el = document.createElement('div');
    el.className = 'feat-tilt-ball fade-ext fade-cine';
    el.dataset.feature = 'tilt';
    el.style.cssText =
      'position:fixed;left:50%;bottom:calc(18px + env(safe-area-inset-bottom,0px));width:120px;height:120px;margin-left:-60px;' +
      'border-radius:50%;z-index:15;touch-action:none;user-select:none;-webkit-user-select:none;' +
      'background:radial-gradient(circle at 50% 50%,rgba(255,255,255,.22),rgba(140,170,220,.16) 60%,rgba(40,60,110,.30));' +
      'border:2px solid rgba(220,235,255,.55);box-shadow:0 4px 18px rgba(0,0,0,.28),inset 0 0 22px rgba(255,255,255,.18)';
    const ring = document.createElement('div');
    ring.style.cssText =
      'position:absolute;left:50%;top:50%;width:64px;height:64px;margin:-32px 0 0 -32px;border-radius:50%;' +
      'border:1px dashed rgba(255,255,255,.35);pointer-events:none';
    el.appendChild(ring);
    const dot = document.createElement('div');
    dot.style.cssText =
      'position:absolute;left:50%;top:50%;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;pointer-events:none;' +
      'background:radial-gradient(circle at 35% 35%,#fff,#9ee0ff 55%,#5c88d6);box-shadow:0 0 10px rgba(158,224,255,.8)';
    el.appendChild(dot);
    const label = document.createElement('div');
    label.textContent = '⊾ TILT · 2× tap = level';
    label.style.cssText =
      'position:absolute;left:50%;bottom:-2px;transform:translate(-50%,100%);white-space:nowrap;pointer-events:none;' +
      'font:600 11px/1.4 system-ui,sans-serif;color:#eaf6ff;text-shadow:0 1px 2px #000a';
    el.appendChild(label);
    const x = document.createElement('div');
    x.textContent = '✕';
    x.style.cssText =
      'position:absolute;right:-6px;top:-6px;width:26px;height:26px;border-radius:50%;text-align:center;' +
      'font:700 14px/26px system-ui,sans-serif;color:#fff;background:rgba(30,40,70,.85);border:1px solid rgba(255,255,255,.5)';
    x.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      this.show(false);
    });
    el.appendChild(x);
    el.addEventListener('pointerdown', (e) => {
      if (this.pid >= 0) return;
      this.pid = e.pointerId;
      this.lx = e.clientX;
      this.ly = e.clientY;
      this.dragged = 0;
      el.setPointerCapture?.(e.pointerId);
      e.preventDefault();
      e.stopPropagation();
    });
    el.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.pid) return;
      const dx = e.clientX - this.lx, dy = e.clientY - this.ly;
      this.lx = e.clientX;
      this.ly = e.clientY;
      this.dragged += Math.abs(dx) + Math.abs(dy);
      this.onDrag(dx, dy);
      e.preventDefault();
    });
    const up = (e: PointerEvent): void => {
      if (e.pointerId !== this.pid) return;
      this.pid = -1;
      if (this.dragged < 8) {
        const now = performance.now();
        if (now - this.lastTap < 350) {
          this.lastTap = -1;
          this.onLevel();
        } else this.lastTap = now;
      }
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    document.body.appendChild(el);
    this.el = el;
    this.dot = dot;
    this.shown = true;
  }

  /** Per frame: the highlight shows the tilt (x = right, y = away, −1..1). */
  update(_tilted: boolean, x = 0, y = 0): void {
    const d = this.dot;
    if (!d || !this.shown) return;
    const px = Math.round(x * 40), py = Math.round(-y * 40);
    const key = px * 1000 + py;
    if (key === this.dotKey) return;
    this.dotKey = key;
    d.style.transform = `translate(${px}px,${py}px)`;
  }

  private dotKey = 0;

  dispose(): void {
    this.el?.remove();
    this.el = null;
    this.dot = null;
  }
}
