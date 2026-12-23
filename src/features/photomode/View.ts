import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { h, isTouchPrimary } from '../../ui/dom';
import { PHOTO } from './config';
import { FILTERS } from './Grade';
import type { Photo } from './Photo';
import { APERTURES, fmtDist, MASKS, type MaskId, type PhotoMode, type TrackAngle } from './types';
import './photo.css';

const MASK_LABEL: Record<MaskId, string> = { off: 'Full', '2.39': '2.39', '1.85': '1.85', '4:3': '4:3', '9:16': '9:16' };
const timeLabel = (t: number) => (t === 0 ? '⏸ 0 %' : `${Math.round(t * 100)} %`);

/**
 * G15 photo mode DOM (outside #ui-root, which folds away in free cam): aspect masks (bars; screenshots are CROPPED to
 * the mask instead), crosshair + status line + key hints (desktop), captions, the shutter flash, the panel (H / ⚙:
 * filters, lens, roll, depth of field, exposure, vignette, grain, masks, time, options), the phone controls (left
 * stick, right-half look with pinch = FOV and two-finger vertical drag = rise / fall, right column 📸 ⏯ ⚙ 🛸 ✕, long-press
 * ⏯ = speed sheet with the sweep) and the drone pill. DOM writes only on change; nothing over the canvas uses
 * backdrop-filter.
 */
export class PhotoView {
  private root: HTMLElement | null = null;
  private bars: HTMLElement[] = [];
  private status!: HTMLElement;
  private hint!: HTMLElement;
  private cap!: HTMLElement;
  private flashEl!: HTMLElement;
  private panelEl!: HTMLElement;
  private touch!: HTMLElement;
  private sheet!: HTMLElement;
  private pill!: HTMLElement;
  private capT = 0;
  panelOpen = false;
  private mode: PhotoMode = 'off';
  private statusText = '';
  private barKey: MaskId | '' = '';
  private barW = 0;
  private barH = 0;
  private dirty = true;
  private readonly chips = new Map<string, HTMLElement[]>();
  private readonly sliders = new Map<string, { el: HTMLInputElement; out: HTMLElement; get: () => number; fmt: (v: number) => string }>();
  private blurLbl!: HTMLElement;
  private optEls = new Map<string, HTMLInputElement>();
  // touch
  private stickId = -1;
  private stickX = 0;
  private stickY = 0;
  private knob!: HTMLElement;
  private stickBase!: HTMLElement;
  private readonly looks = new Map<number, { x: number; y: number }>();
  private pinchD = 0;
  private riseY0 = 0;
  private timeHold = 0;
  private timeLong = false;

  constructor(
    private readonly ctx: GameContext,
    private readonly p: Photo,
  ) {}

  init(): void {
    if (this.root) return;
    const touch = isTouchPrimary();
    const root = h('div', { class: `feat-photo${touch ? ' ph-touchdev' : ''}`, 'data-feature': 'photomode' });
    this.bars = ['t', 'b', 'l', 'r'].map((k) => h('div', { class: `ph-bar ${k}` }));
    root.append(...this.bars);
    root.append(h('div', { class: 'ph-cross' }));
    this.status = h('div', { class: 'ph-status' });
    this.hint = h('div', {
      class: 'ph-hint',
      text: 'WASD fly · Q/E down/up · wheel speed · Shift ×5 · Ctrl ×0.2 · Z/V lens · Alt+mouse roll · F focus · right-drag+wheel focus · Space ⏸ · −/= time · H panel · Enter 📸 · B sweep · T drone · L track you · click: lock mouse, then place your last spawn · F2 exit',
    });
    this.cap = h('div', { class: 'ph-cap' });
    this.flashEl = h('div', { class: 'ph-flash' });
    root.append(this.status, this.hint, this.cap, this.flashEl);
    root.append((this.panelEl = this.buildPanel()));
    root.append((this.touch = this.buildTouch()));
    root.append((this.sheet = this.buildSheet()));
    root.append((this.pill = this.buildPill()));
    document.body.appendChild(root);
    this.root = root;
    this.setMode('off');
  }

  // ─────────────────────────────── panel ───────────────────────────────
  private chipRow(key: string, items: { v: string; label: string }[], pick: (v: string) => void): HTMLElement {
    const row = h('div', { class: 'ph-chips' });
    const els: HTMLElement[] = [];
    for (const it of items) {
      const b = h('button', { class: 'ph-chip', 'data-v': it.v, text: it.label, onClick: () => pick(it.v) });
      els.push(b);
      row.append(b);
    }
    this.chips.set(key, els);
    return row;
  }

  private slider(key: string, label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, fmt: (v: number) => string): HTMLElement {
    const el = h('input', { type: 'range', min, max, step, class: 'ph-range' }) as HTMLInputElement;
    const out = h('span', { class: 'ph-val' });
    el.addEventListener('input', () => {
      set(parseFloat(el.value));
      out.textContent = fmt(get());
    });
    el.addEventListener('change', () => el.blur());
    this.sliders.set(key, { el, out, get, fmt });
    return h('label', { class: 'ph-row' }, h('span', { class: 'ph-lbl', text: label }), el, out);
  }

  private toggle(key: string, label: string, get: () => boolean, set: (v: boolean) => void): HTMLElement {
    const el = h('input', { type: 'checkbox' }) as HTMLInputElement;
    el.addEventListener('change', () => {
      set(el.checked);
      el.blur();
      this.sync();
    });
    this.optEls.set(key, el);
    (el as unknown as { _get: () => boolean })._get = get;
    return h('label', { class: 'ph-opt' }, el, h('span', { text: label }));
  }

  private buildPanel(): HTMLElement {
    const p = this.p;
    const g = p.grade.params;
    const focusT = (m: number) => Math.log(Math.max(0.5, m) / 0.5) / Math.log(10000);
    const panel = h('div', { class: 'ph-panel' });
    const head = h('div', { class: 'ph-head' }, h('b', { text: '📷 Photo mode' }), h('button', { class: 'ph-x', text: '✕', onClick: () => this.panel(false) }));
    panel.append(head);
    panel.append(h('div', { class: 'ph-sec', text: 'Look' }));
    panel.append(this.chipRow('filter', FILTERS.map((f) => ({ v: f.id, label: `${f.icon} ${f.label}` })), (v) => p.setFilter(v)));
    // T8 hook (T8-N05-b): Technicolor's "Paint" print look (posterize + halftone + ink outlines) on top of any film look
    const tc = this.ctx.features.technicolor;
    if (tc) panel.append(this.chipRow('tcposter', [{ v: 'off', label: '○ No print' }, { v: 'photo', label: '🎨 Paint' }], (v) => (tc.setPoster(v === 'photo' ? 'photo' : 'off'), this.sync())));
    panel.append(this.slider('ev', 'Exposure', -2, 2, 0.1, () => g.ev, (v) => (g.ev = v), (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} EV`));
    panel.append(this.slider('vig', 'Vignette', 0, 1, 0.05, () => Math.max(0, g.vignette), (v) => (g.vignette = v), (v) => (g.vignette < 0 ? 'auto' : `${Math.round(v * 100)} %`)));
    panel.append(this.slider('grain', 'Grain', 0, 1, 0.05, () => Math.max(0, g.grain), (v) => (g.grain = v), (v) => (g.grain < 0 ? 'auto' : `${Math.round(v * 100)} %`)));
    panel.append(h('div', { class: 'ph-sec', text: 'Lens' }));
    panel.append(this.slider('fov', 'Field of view', PHOTO.fov[0], PHOTO.fov[1], 1, () => p.free.fov, (v) => p.setFov(v), (v) => `${Math.round(v)}° · ${Math.round(12 / Math.tan(THREE.MathUtils.degToRad(v) / 2))} mm`));
    panel.append(this.slider('roll', 'Dutch roll', -PHOTO.rollMax, PHOTO.rollMax, 1, () => THREE.MathUtils.radToDeg(p.free.roll), (v) => p.setRollDeg(v), (v) => `${Math.round(v)}°`));
    this.blurLbl = h('span', { class: 'ph-note' });
    panel.append(h('div', { class: 'ph-sec' }, 'Focus ', this.blurLbl));
    panel.append(this.toggle('dof', 'Depth of field / tilt-shift', () => g.dof, (v) => (g.dof = v)));
    panel.append(this.slider('focus', 'Focus', 0, 1, 0.001, () => focusT(g.focus), (v) => p.setFocus(0.5 * Math.pow(10000, v)), () => fmtDist(g.focus)));
    panel.append(this.chipRow('ap', APERTURES.map((a) => ({ v: String(a), label: `f/${a}` })), (v) => ((g.aperture = parseFloat(v)), (g.dof = true), this.sync())));
    panel.append(h('div', { class: 'ph-sec', text: 'Frame' }));
    panel.append(this.chipRow('mask', MASKS.map((m) => ({ v: m, label: MASK_LABEL[m] })), (v) => p.setMask(v as MaskId)));
    panel.append(h('div', { class: 'ph-sec', text: 'Time' }));
    panel.append(this.chipRow('time', PHOTO.times.map((t) => ({ v: String(t), label: timeLabel(t) })), (v) => p.setTime(parseFloat(v))));
    panel.append(h('div', { class: 'ph-sec', text: 'Tracking shot' }));
    panel.append(this.trackRow('track'));
    panel.append(h('div', { class: 'ph-sec', text: 'Options' }));
    panel.append(this.toggle('underground', 'Fly underground / underwater', () => p.opts.underground, (v) => (p.opts.underground = v)));
    panel.append(this.toggle('leash', 'No streaming leash (far flights)', () => p.opts.leashOff, (v) => (p.opts.leashOff = v)));
    if (!isTouchPrimary()) panel.append(this.toggle('ss', 'Supersampled 2× screenshots', () => p.opts.supersample, (v) => (p.opts.supersample = v)));
    panel.append(
      h(
        'div',
        { class: 'ph-actions' },
        h('button', { class: 'ph-btn', text: '📸 Shot', onClick: () => void p.shot() }),
        h('button', { class: 'ph-btn', text: '⏱ Sweep', onClick: () => (this.panel(false), p.sweep()) }),
        h('button', { class: 'ph-btn', text: '🛸 Drone', onClick: () => p.toggleDrone() }),
        h('button', { class: 'ph-btn', text: '↺ Reset look', onClick: () => this.resetLook() }),
        h('button', { class: 'ph-btn ph-exit', text: '✕ Exit', onClick: () => p.setMode('off') }),
      ),
    );
    // the panel eats its own pointer events (the free cam's click-to-lock is on the canvas only)
    panel.addEventListener('pointerdown', (e) => e.stopPropagation());
    return panel;
  }

  private resetLook(): void {
    const g = this.p.grade.params;
    if (this.ctx.features.technicolor?.posterMode === 'photo') this.ctx.features.technicolor.setPoster('off'); // T8 hook (T8-N05-b)
    g.filter = 'none';
    g.ev = 0;
    g.vignette = -1;
    g.grain = -1;
    g.dof = false;
    g.tilt = false;
    g.focus = PHOTO.focus;
    g.aperture = PHOTO.aperture;
    this.p.setRollDeg(0);
    this.p.setMask('off');
    this.sync();
  }

  inPanel(t: EventTarget | null): boolean {
    return !!t && t instanceof Node && (this.panelEl?.contains(t) || this.sheet?.contains(t) || false);
  }

  panel(on: boolean): void {
    if (!this.root) return;
    this.panelOpen = on && this.mode !== 'off';
    this.panelEl.classList.toggle('on', this.panelOpen);
    if (this.panelOpen) {
      if (document.pointerLockElement) document.exitPointerLock?.();
      this.sheet.classList.remove('on');
      this.sync();
    }
  }

  // ─────────────────────────────── phone controls ───────────────────────────────
  private buildTouch(): HTMLElement {
    const p = this.p;
    const layer = h('div', { class: 'ph-tl' });
    const stick = h('div', { class: 'ph-stickzone' });
    this.stickBase = h('div', { class: 'ph-stick' });
    this.knob = h('div', { class: 'ph-knob' });
    this.stickBase.append(this.knob);
    stick.append(this.stickBase);
    stick.addEventListener('pointerdown', (e) => {
      if (this.stickId >= 0) return;
      this.stickId = e.pointerId;
      this.stickX = e.clientX;
      this.stickY = e.clientY;
      this.stickBase.style.left = `${e.clientX}px`;
      this.stickBase.style.top = `${e.clientY}px`;
      this.stickBase.classList.add('on');
      stick.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });
    stick.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.stickId) return;
      const r = 56;
      let dx = e.clientX - this.stickX;
      let dy = e.clientY - this.stickY;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d > r) {
        dx *= r / d;
        dy *= r / d;
      }
      this.knob.style.transform = `translate(${dx}px, ${dy}px)`;
      p.touchX = dx / r;
      p.touchY = -dy / r;
    });
    const stickEnd = (e: PointerEvent) => {
      if (e.pointerId !== this.stickId) return;
      this.stickId = -1;
      p.touchX = p.touchY = 0;
      this.knob.style.transform = '';
      this.stickBase.classList.remove('on');
    };
    stick.addEventListener('pointerup', stickEnd);
    stick.addEventListener('pointercancel', stickEnd);
    const look = h('div', { class: 'ph-lookzone' });
    const avg = () => {
      let x = 0;
      let y = 0;
      for (const v of this.looks.values()) {
        x += v.x;
        y += v.y;
      }
      const n = Math.max(1, this.looks.size);
      return { x: x / n, y: y / n };
    };
    const spread = () => {
      const a = [...this.looks.values()];
      if (a.length < 2) return 0;
      return Math.sqrt((a[0].x - a[1].x) ** 2 + (a[0].y - a[1].y) ** 2);
    };
    look.addEventListener('pointerdown', (e) => {
      if (this.looks.size >= 2) return;
      this.looks.set(e.pointerId, { x: e.clientX, y: e.clientY });
      look.setPointerCapture?.(e.pointerId);
      if (this.looks.size === 2) {
        this.pinchD = spread();
        this.riseY0 = avg().y;
      }
      e.preventDefault();
    });
    look.addEventListener('pointermove', (e) => {
      const q = this.looks.get(e.pointerId);
      if (!q) return;
      const dx = e.clientX - q.x;
      const dy = e.clientY - q.y;
      q.x = e.clientX;
      q.y = e.clientY;
      if (this.looks.size === 1) {
        p.touchLookX += dx * 1.4;
        p.touchLookY += dy * 1.4;
        return;
      }
      const d = spread();
      if (this.pinchD > 10 && d > 10) p.setFov(p.free.fov * (this.pinchD / d));
      this.pinchD = d;
      p.touchRise = THREE.MathUtils.clamp(-(avg().y - this.riseY0) / 90, -1, 1);
    });
    const lookEnd = (e: PointerEvent) => {
      if (!this.looks.delete(e.pointerId)) return;
      if (this.looks.size < 2) p.touchRise = 0;
    };
    look.addEventListener('pointerup', lookEnd);
    look.addEventListener('pointercancel', lookEnd);
    const col = h('div', { class: 'ph-col' });
    const btn = (icon: string, label: string, cls: string) => h('button', { class: `ph-tb ${cls}`, 'aria-label': label }, h('span', { text: icon }), h('small', { text: label }));
    const shot = btn('📸', 'Shot', 'shot');
    const time = btn('⏯', 'Time', 'time');
    const gear = btn('⚙', 'Panel', 'gear');
    const drone = btn('🛸', 'Drone', 'drone');
    const exit = btn('✕', 'Exit', 'exit');
    shot.addEventListener('click', () => void p.shot());
    gear.addEventListener('click', () => this.panel(!this.panelOpen));
    drone.addEventListener('click', () => p.toggleDrone());
    exit.addEventListener('click', () => p.setMode('off'));
    // ⏯ tap = pause / play, long-press = the speed sheet
    time.addEventListener('pointerdown', () => {
      this.timeLong = false;
      this.timeHold = window.setTimeout(() => {
        this.timeLong = true;
        this.sheetOpen(true);
      }, 450);
    });
    time.addEventListener('pointerup', () => {
      clearTimeout(this.timeHold);
      if (!this.timeLong) p.toggleTime();
    });
    time.addEventListener('pointercancel', () => clearTimeout(this.timeHold));
    col.append(shot, time, gear, drone, exit);
    layer.append(stick, look, col);
    return layer;
  }

  /** FR-0001: off / side / behind / front / low. */
  private trackRow(key: string): HTMLElement {
    const items = [['off', 'Off'], ['side', 'Side'], ['behind', 'Behind'], ['front', 'Front'], ['low', 'Low']];
    return this.chipRow(key, items.map(([v, label]) => ({ v, label })), (v) => {
      this.p.trackUi(v as TrackAngle | 'off');
      this.sheetOpen(false);
    });
  }

  private buildSheet(): HTMLElement {
    const p = this.p;
    const s = h('div', { class: 'ph-sheet' });
    s.append(h('div', { class: 'ph-sec', text: 'Time' }));
    s.append(this.chipRow('time2', PHOTO.times.map((t) => ({ v: String(t), label: timeLabel(t) })), (v) => (p.setTime(parseFloat(v)), this.sheetOpen(false))));
    s.append(h('div', { class: 'ph-sec', text: '🎯 Tracking shot (follows you)' }));
    s.append(this.trackRow('track2'));
    s.append(
      h(
        'div',
        { class: 'ph-actions' },
        h('button', { class: 'ph-btn', text: '⏱ Bullet-time sweep', onClick: () => (this.sheetOpen(false), p.sweep()) }),
        h('button', { class: 'ph-btn', text: 'Close', onClick: () => this.sheetOpen(false) }),
      ),
    );
    s.addEventListener('pointerdown', (e) => e.stopPropagation());
    return s;
  }

  private sheetOpen(on: boolean): void {
    this.sheet.classList.toggle('on', on);
    if (on) {
      this.panel(false);
      this.sync();
    }
  }

  private buildPill(): HTMLElement {
    const p = this.p;
    return h(
      'div',
      { class: 'ph-pill' },
      h('span', { class: 'ph-pill-t', text: '🛸 DRONE' }),
      h('button', { text: '📸', 'aria-label': 'Screenshot', onClick: () => void p.shot() }),
      h('button', { text: '⚙', 'aria-label': 'Look', onClick: () => this.panel(!this.panelOpen) }),
      h('button', { text: '🎥', 'aria-label': 'Free cam', onClick: () => p.setMode('free') }),
      h('button', { text: '✕', 'aria-label': 'Exit', onClick: () => p.setMode('off') }),
    );
  }

  // ─────────────────────────────── state ───────────────────────────────
  setMode(m: PhotoMode): void {
    this.mode = m;
    const r = this.root;
    if (!r) return;
    r.classList.toggle('free', m === 'free');
    r.classList.toggle('drone', m === 'drone');
    if (m === 'off') {
      this.panel(false);
      this.sheet.classList.remove('on');
    }
    if (m !== 'free') {
      this.p.touchX = this.p.touchY = this.p.touchRise = 0;
      this.looks.clear();
      this.stickId = -1;
    }
    this.hint.classList.remove('gone');
    this.hintT = m === 'free' ? 7 : 0;
    this.dirty = true;
  }

  private hintT = 0;

  /** Refresh the panel's chips / sliders / toggles (on change; not per frame). */
  sync(): void {
    this.dirty = true;
  }

  private syncNow(): void {
    const p = this.p;
    const g = p.grade.params;
    const act = (key: string, v: string) => {
      for (const el of this.chips.get(key) ?? []) el.classList.toggle('on', el.dataset.v === v);
    };
    act('filter', g.filter);
    act('tcposter', this.ctx.features.technicolor?.posterMode === 'off' ? 'off' : 'photo'); // T8 hook (T8-N05-b)
    act('mask', p.mask);
    act('ap', String(g.aperture));
    const near = (key: string) => {
      let best = '';
      let bd = Infinity;
      for (const t of PHOTO.times) {
        const d = Math.abs(t - p.time);
        if (d < bd) {
          bd = d;
          best = String(t);
        }
      }
      act(key, best);
    };
    const tr = p.trackAngle === 'left' ? 'side' : (p.trackAngle ?? 'off');
    act('track', tr);
    act('track2', tr);
    near('time');
    near('time2');
    for (const s of this.sliders.values()) {
      const v = s.get();
      if (document.activeElement !== s.el) s.el.value = String(v);
      s.out.textContent = s.fmt(v);
    }
    for (const el of this.optEls.values()) {
      const get = (el as unknown as { _get?: () => boolean })._get;
      if (get) el.checked = get();
    }
    this.blurLbl.textContent = `· ${p.blurLabel()}`;
  }

  caption(t: string, s = 2.2): void {
    if (!this.root) return;
    this.cap.textContent = t;
    this.cap.classList.add('on');
    this.capT = s;
  }

  flash(): void {
    const f = this.flashEl;
    if (!f) return;
    f.classList.remove('go');
    void f.offsetWidth;
    f.classList.add('go');
  }

  update(realDt: number): void {
    const r = this.root;
    if (!r) return;
    const p = this.p;
    const ctx = this.ctx;
    const st = ctx.game.state;
    const visible = p.mode !== 'off' && (st === 'driving' || st === 'paused');
    r.classList.toggle('on', visible);
    // menus on top (god menu, map, pause): our controls step aside
    r.classList.toggle('blocked', !ctx.input.enabled || st !== 'driving');
    r.classList.toggle('rec', !!this.uiRoot()?.classList.contains('rec'));
    if (this.capT > 0) {
      this.capT -= realDt;
      if (this.capT <= 0) this.cap.classList.remove('on');
    }
    if (this.hintT > 0) {
      this.hintT -= realDt;
      if (this.hintT <= 0) this.hint.classList.add('gone');
    }
    if (this.dirty) {
      this.dirty = false;
      this.syncNow();
    }
    this.layoutBars();
    if (!visible) return;
    const free = p.mode === 'free';
    const fov = free ? p.free.fov : ctx.engine.camera.fov;
    const g = p.grade.params;
    const filt = FILTERS.find((f) => f.id === g.filter);
    const txt = `${free ? (p.trackAngle ? '🎯 TRACKING' : '🎥 FREE CAM') : '🛸 DRONE'} · ${timeLabel(p.time)}${free ? ` · ${Math.round(fov)}° · ${Math.round(p.free.speed)} m/s` : ''}${g.filter !== 'none' && filt ? ` · ${filt.label}` : ''}${g.dof ? ` · ◎ ${fmtDist(g.focus)} f/${g.aperture}` : ''}${p.mask !== 'off' ? ` · ▭ ${p.mask}` : ''}`;
    if (txt !== this.statusText) {
      this.statusText = txt;
      this.status.textContent = txt;
    }
  }

  /** Mask bars (letterbox / pillarbox) over the canvas. */
  private layoutBars(): void {
    const p = this.p;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const on = p.mode !== 'off' && p.mask !== 'off';
    const key: MaskId = on ? p.mask : 'off';
    if (key === this.barKey && W === this.barW && H === this.barH) return;
    this.barKey = key;
    this.barW = W;
    this.barH = H;
    const [t, b, l, rr] = this.bars;
    if (!on) {
      for (const e of this.bars) e.style.display = 'none';
      return;
    }
    const m = p.maskRect(W, H);
    const set = (e: HTMLElement, css: string) => {
      e.style.cssText = css;
    };
    set(t, `display:block;left:0;right:0;top:0;height:${m.y}px`);
    set(b, `display:block;left:0;right:0;bottom:0;height:${H - m.y - m.h}px`);
    set(l, `display:block;top:0;bottom:0;left:0;width:${m.x}px`);
    set(rr, `display:block;top:0;bottom:0;right:0;width:${W - m.x - m.w}px`);
  }

  private uiRootEl: HTMLElement | null = null;
  uiRoot(): HTMLElement | null {
    if (!this.uiRootEl || !this.uiRootEl.isConnected) this.uiRootEl = document.getElementById('ui-root');
    return this.uiRootEl;
  }

  dispose(): void {
    clearTimeout(this.timeHold);
    this.root?.remove();
    this.root = null;
  }
}
