import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { BrushCam } from '../god-crowdbrush/BrushCam';
import { WRATH } from './config';
import { WrathPanel } from './Panel';
import { makeStroke, POWERS, powerDef, simplify, type PowerId } from './Stroke';
import type { Wrath } from './Wrath';

/**
 * T2-N01 · The Wrath brush (modal tool): `;` (ò), GOD → Chaos → Wrath brush, `wrath open`. While open: gameplay input
 * is blocked ('wrath'), the HUD steps aside (the top bar stays), the camera is G05's BrushCam (orbit over the focus)
 * and the ribbon shows the cursor ring + every stroke. Time keeps running unless you fly / speed (held at 5 %).
 *
 * PC: left drag draw · right drag orbit · middle / Shift+drag pan · wheel zoom · Ctrl+wheel width · 1–8 power ·
 *     [ ] width · - = speed · Enter / Space unleash · Backspace undo · T type a word · G auto · WASD pan · Q/E turn ·
 *     Esc close.
 * Pad: left stick cursor (the view follows) · right stick orbit / zoom · RT hold draw · LB / RB power · D-pad ↑/↓
 *     width · ←/→ speed · A unleash · B undo (close when empty) · Y stamp the word · View / Menu close.
 * Phone: one finger draws, two fingers pan / pinch / twist; the bottom sheet has the rest.
 */

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();

export class Brush {
  isOpen = false;
  private readonly cam: BrushCam;
  private panel: WrathPanel | null = null;
  private ray: RAPIER_T.Ray | null = null;
  private readonly cursor = new THREE.Vector3();
  private cursorOk = false;
  private mx = -1;
  private my = -1;
  private padMode = false;
  // stroke in progress (ABSOLUTE)
  private dragging = false;
  private dragPointer = -1;
  private path: number[] = [];
  private lastRebuild = 0;
  // camera gestures
  private orbiting = false;
  private panning = false;
  private lastX = 0;
  private lastY = 0;
  private readonly touches = new Map<number, { x: number; y: number }>();
  private touchWait = -1;
  private downX = 0;
  private downY = 0;
  private readonly pinch = { d: 0, a: 0, x: 0, y: 0 };
  private readonly keys = new Set<string>();
  private readonly padPrev: boolean[] = [];
  private holding = false;
  private rect = { left: 0, top: 0, width: 1, height: 1 };
  private offs: (() => void)[] = [];

  constructor(private readonly ctx: GameContext, private readonly w: Wrath) {
    this.cam = new BrushCam(ctx, 'wrath');
  }

  init(): void {
    this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  }

  get phone(): boolean {
    return this.ctx.quality.isMobile || matchMedia?.('(pointer: coarse)').matches === true;
  }

  // ───────────────────────────── open / close ─────────────────────────────
  open(o: { ax?: number; az?: number; dist?: number } = {}): string {
    const ctx = this.ctx;
    if (ctx.game.state !== 'driving') return `error: the wrath brush works in the game (state ${ctx.game.state})`;
    if ((ctx.features as { crowdbrush?: { brush?: { isOpen?: boolean; close?(): string } } }).crowdbrush?.brush?.isOpen) {
      (ctx.features as { crowdbrush?: { brush?: { close?(): string } } }).crowdbrush?.brush?.close?.();
    }
    const off = ctx.origin.offset;
    if (this.isOpen) {
      if (o.ax !== undefined && o.az !== undefined) {
        this.cam.focus.x = o.ax - off.x;
        this.cam.focus.z = o.az - off.z;
        if (o.dist) this.cam.dist = o.dist;
      }
      return 'wrath brush: already open';
    }
    this.isOpen = true;
    if (!this.panel) this.panel = new WrathPanel(this.handlers(), this.phone);
    this.panel.show(true);
    ctx.game.blockInput('wrath', true);
    document.getElementById('ui-root')?.classList.add('wrath-brush');
    let fx: number;
    let fz: number;
    if (o.ax !== undefined && o.az !== undefined) {
      fx = o.ax - off.x;
      fz = o.az - off.z;
    } else if (this.pick(0.5, 0.5, 900)) {
      fx = this.cursor.x;
      fz = this.cursor.z;
    } else {
      ctx.engine.camera.getWorldDirection(_d);
      const p = ctx.engine.camera.position;
      fx = p.x + _d.x * 120;
      fz = p.z + _d.z * 120;
    }
    // over-the-shoulder brush view: ~120 m up
    this.cam.start(fx, fz, o.dist ?? 170);
    this.cam.pitch = Math.max(this.cam.pitch, 0.85);
    this.listen(true);
    this.mx = this.my = -1;
    this.padMode = false;
    this.padPrev.length = 0;
    this.ctx.events.emit('perf.prewarm', { key: `wrath:${this.w.power}` });
    return `wrath brush open: ${powerDef(this.w.power).label}, width ${this.w.width} m, ${this.w.speed} m/s`;
  }

  close(): string {
    if (!this.isOpen) return 'wrath brush: already closed';
    this.cancelStroke();
    this.isOpen = false;
    this.panel?.show(false);
    this.ctx.game.blockInput('wrath', false);
    document.getElementById('ui-root')?.classList.remove('wrath-brush');
    this.cam.stop();
    this.listen(false);
    this.keys.clear();
    this.touches.clear();
    this.orbiting = this.panning = false;
    if (this.holding) {
      this.ctx.game.holdTimeScale('wrath.brush', null);
      this.holding = false;
    }
    this.w.preview.cursorR = 0;
    return `wrath brush closed (${this.w.queued} strokes queued)`;
  }

  private handlers() {
    return {
      power: (p: PowerId) => this.setPower(p),
      width: (v: number) => this.w.setWidth(v),
      speed: (v: number) => this.w.setSpeed(v),
      word: (text: string) => this.stampWord(text),
      undo: () => this.toast(this.w.undo()),
      clear: () => this.toast(this.w.clear()),
      unleash: () => this.toast(this.w.unleash()),
      auto: () => this.w.setting('auto', !this.w.settings.auto),
      sync: () => this.w.setting('sync', !this.w.settings.sync),
      sign: () => this.w.setting('sign', !this.w.settings.sign),
      close: () => this.close(),
    };
  }

  private toast(text: string): void {
    this.ctx.events.emit('toast', { text: text.replace(/^error: /, ''), ms: 1700 });
  }

  private setPower(p: PowerId): void {
    this.w.setPower(p);
    const d = powerDef(p);
    this.toast(`${d.icon} ${d.label}: ${d.blurb}`);
  }

  private cyclePower(dir: number): void {
    const k = POWERS.findIndex((p) => p.id === this.w.power);
    const n = POWERS.length;
    this.setPower(POWERS[(k + dir + n) % n].id);
  }

  private widthStep(dir: number): void {
    const d = powerDef(this.w.power);
    this.w.setWidth(this.w.width + dir * Math.max(1, Math.round((d.maxW - d.minW) / 14)));
  }

  private speedStep(dir: number): void {
    const v = this.w.speed;
    this.w.setSpeed(dir > 0 ? v * 1.25 + 1 : v / 1.25);
  }

  /** Stamp the word at the cursor (or the screen centre), read from where the camera looks. */
  stampWord(text?: string): void {
    const t = (text ?? this.w.settings.word).trim();
    if (!t) return;
    this.w.setting('word', t.slice(0, 14));
    const off = this.ctx.origin.offset;
    const c = this.cursorOk ? this.cursor : this.cam.focus;
    this.toast(this.w.word(t, c.x + off.x, c.z + off.z));
    if (this.w.settings.auto) this.toast(this.w.unleash());
  }

  // ───────────────────────────── listeners ─────────────────────────────
  private listen(on: boolean): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    if (!on) return;
    const el = this.ctx.engine.renderer.domElement;
    const add = <K extends keyof HTMLElementEventMap>(t: K, fn: (e: HTMLElementEventMap[K]) => void, opts: AddEventListenerOptions) => {
      el.addEventListener(t, fn as EventListener, opts);
      this.offs.push(() => el.removeEventListener(t, fn as EventListener, opts));
    };
    add('pointerdown', (e) => this.onDown(e), { capture: true });
    add('pointermove', (e) => this.onMove(e), { capture: true });
    add('pointerup', (e) => this.onUp(e), { capture: true });
    add('pointercancel', (e) => this.onUp(e, true), { capture: true });
    add('wheel', (e) => this.onWheel(e), { capture: true, passive: false });
    add('contextmenu', (e) => e.preventDefault(), { capture: true });
    const kd = (e: KeyboardEvent) => this.onKey(e, true);
    const ku = (e: KeyboardEvent) => this.onKey(e, false);
    window.addEventListener('keydown', kd, true);
    window.addEventListener('keyup', ku, true);
    this.offs.push(() => window.removeEventListener('keydown', kd, true), () => window.removeEventListener('keyup', ku, true));
    this.measure();
    const rs = () => this.measure();
    window.addEventListener('resize', rs);
    this.offs.push(() => window.removeEventListener('resize', rs));
  }

  private measure(): void {
    const r = this.ctx.engine.renderer.domElement.getBoundingClientRect();
    this.rect.left = r.left;
    this.rect.top = r.top;
    this.rect.width = Math.max(1, r.width);
    this.rect.height = Math.max(1, r.height);
  }

  /** Another overlay owns the keys / pointer (god menu, map, Codex, a text box). */
  private foreign(): boolean {
    const f = this.ctx.features as { god?: { isOpen?: boolean } };
    if (f.god?.isOpen) return true;
    const a = document.activeElement;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || (a as HTMLElement).isContentEditable)) return true;
    return false;
  }

  private onDown(e: PointerEvent): void {
    if (!this.isOpen || this.foreign()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const x = e.clientX - this.rect.left;
    const y = e.clientY - this.rect.top;
    this.padMode = false;
    try {
      this.ctx.engine.renderer.domElement.setPointerCapture(e.pointerId);
    } catch {
      /* fine */
    }
    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, { x, y });
      if (this.touches.size === 1) {
        this.mx = this.downX = x;
        this.my = this.downY = y;
        this.touchWait = performance.now();
        this.dragPointer = e.pointerId;
      } else {
        this.touchWait = -1;
        if (this.dragging) this.cancelStroke();
        this.startPinch();
      }
      return;
    }
    this.mx = this.lastX = x;
    this.my = this.lastY = y;
    if (e.button === 0 && !e.shiftKey) {
      this.dragPointer = e.pointerId;
      this.beginStroke();
    } else if (e.button === 2 && !e.shiftKey) this.orbiting = true;
    else this.panning = true;
  }

  private onMove(e: PointerEvent): void {
    if (!this.isOpen) return;
    const x = e.clientX - this.rect.left;
    const y = e.clientY - this.rect.top;
    if (e.pointerType === 'touch') {
      const t = this.touches.get(e.pointerId);
      if (!t) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      t.x = x;
      t.y = y;
      if (this.touches.size >= 2) this.stepPinch();
      else if (e.pointerId === this.dragPointer) {
        this.mx = x;
        this.my = y;
      }
      return;
    }
    if (this.foreign()) return;
    e.stopImmediatePropagation();
    const dx = x - this.lastX;
    const dy = y - this.lastY;
    this.lastX = this.mx = x;
    this.lastY = this.my = y;
    this.padMode = false;
    if (this.orbiting) this.cam.orbit(-dx * 0.006, dy * 0.005);
    else if (this.panning) {
      const k = this.cam.metersPerPixel();
      this.cam.pan(-dx * k, dy * k);
    }
  }

  private onUp(e: PointerEvent, cancel = false): void {
    if (!this.isOpen) return;
    if (e.pointerType === 'touch') {
      if (!this.touches.delete(e.pointerId)) return;
      e.stopImmediatePropagation();
      if (e.pointerId === this.dragPointer) {
        if (this.dragging) {
          if (cancel) this.cancelStroke();
          else this.commit();
        }
        this.touchWait = -1;
        this.dragPointer = -1;
      }
      if (this.touches.size < 2) this.pinch.d = 0;
      return;
    }
    e.stopImmediatePropagation();
    if (e.pointerId === this.dragPointer && this.dragging) {
      if (cancel) this.cancelStroke();
      else this.commit();
    }
    this.dragPointer = -1;
    this.orbiting = this.panning = false;
  }

  private twoTouches(): [number, number, number, number] {
    let ax = 0;
    let ay = 0;
    let bx = 0;
    let by = 0;
    let k = 0;
    for (const t of this.touches.values()) {
      if (k === 0) {
        ax = t.x;
        ay = t.y;
      } else if (k === 1) {
        bx = t.x;
        by = t.y;
      }
      k++;
    }
    return [ax, ay, bx, by];
  }

  private startPinch(): void {
    const [ax, ay, bx, by] = this.twoTouches();
    this.pinch.d = Math.max(10, Math.sqrt((bx - ax) ** 2 + (by - ay) ** 2));
    this.pinch.a = Math.atan2(by - ay, bx - ax);
    this.pinch.x = (ax + bx) / 2;
    this.pinch.y = (ay + by) / 2;
  }

  private stepPinch(): void {
    if (this.pinch.d <= 0) {
      this.startPinch();
      return;
    }
    const [ax, ay, bx, by] = this.twoTouches();
    const d = Math.max(10, Math.sqrt((bx - ax) ** 2 + (by - ay) ** 2));
    const a = Math.atan2(by - ay, bx - ax);
    const mx = (ax + bx) / 2;
    const my = (ay + by) / 2;
    const kk = this.cam.metersPerPixel();
    this.cam.pan(-(mx - this.pinch.x) * kk, (my - this.pinch.y) * kk);
    this.cam.zoom(this.pinch.d / d);
    let da = a - this.pinch.a;
    da = Math.atan2(Math.sin(da), Math.cos(da));
    this.cam.orbit(-da, 0);
    this.pinch.d = d;
    this.pinch.a = a;
    this.pinch.x = mx;
    this.pinch.y = my;
  }

  private onWheel(e: WheelEvent): void {
    if (!this.isOpen || this.foreign()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.altKey) return; // Alt+wheel = bullet-time speed (F08)
    const dir = e.deltaY < 0 ? 1 : -1;
    if (e.ctrlKey || e.metaKey) this.widthStep(dir);
    else this.cam.zoom(dir > 0 ? 0.85 : 1.18);
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    if (!this.isOpen || this.foreign()) return;
    const c = e.code;
    if (!down) {
      this.keys.delete(c);
      return;
    }
    let used = true;
    if (/^(Digit|Numpad)[1-8]$/.test(c) && !e.ctrlKey) {
      if (!e.repeat) this.setPower(POWERS[Number(c.slice(-1)) - 1].id);
    } else if (c === 'BracketLeft') this.widthStep(-1);
    else if (c === 'BracketRight') this.widthStep(1);
    else if (c === 'Minus' || c === 'NumpadSubtract') this.speedStep(-1);
    else if (c === 'Equal' || c === 'NumpadAdd') this.speedStep(1);
    else if (c === 'Enter' || c === 'NumpadEnter' || c === 'Space') {
      if (!e.repeat) this.toast(this.w.unleash());
    } else if (c === 'Backspace' || (c === 'KeyZ' && (e.ctrlKey || e.metaKey))) this.toast(this.w.undo());
    else if (c === 'KeyT') {
      if (!e.repeat) setTimeout(() => this.panel?.focusWord(), 0);
    } else if (c === 'KeyG') {
      if (!e.repeat) {
        this.w.setting('auto', !this.w.settings.auto);
        this.toast(`Auto unleash ${this.w.settings.auto ? 'on: release = go' : 'off: Enter = go'}`);
      }
    } else if (c === 'Escape') {
      if (this.dragging) this.cancelStroke();
      else this.close();
    } else if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'KeyR', 'KeyF', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].includes(c)) {
      this.keys.add(c);
    } else used = false;
    if (used) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  // ───────────────────────────── strokes ─────────────────────────────
  private beginStroke(): void {
    if (!this.cursorOk) this.pickNow();
    if (!this.cursorOk) return;
    const off = this.ctx.origin.offset;
    this.dragging = true;
    this.path.length = 0;
    this.path.push(this.cursor.x + off.x, this.cursor.z + off.z);
  }

  private cancelStroke(): void {
    this.dragging = false;
    this.path.length = 0;
    if (this.w.drawing) {
      this.w.drawing = null;
      this.w.markDirty();
    }
  }

  private commit(): void {
    if (!this.dragging) return;
    this.dragging = false;
    const pts = this.path.slice();
    this.path.length = 0;
    this.w.drawing = null;
    this.w.markDirty();
    if (pts.length < 2) return;
    const r = this.w.add(pts);
    if (r.startsWith('error')) this.toast(r);
    else if (this.w.settings.auto) this.toast(this.w.unleash());
  }

  // ───────────────────────────── per frame ─────────────────────────────
  uiUpdate(realDt: number): void {
    if (!this.isOpen) return;
    const ctx = this.ctx;
    if (ctx.game.state !== 'driving') {
      this.close();
      return;
    }
    if (!this.cam.live) this.cam.start(this.cam.focus.x, this.cam.focus.z, this.cam.dist);
    this.timeHold();
    this.stepKeys(realDt);
    this.pollPad(realDt);
    if (this.touchWait >= 0 && this.touches.size === 1 && !this.dragging) {
      const t = this.touches.get(this.dragPointer);
      const moved = t ? Math.abs(t.x - this.downX) + Math.abs(t.y - this.downY) > 10 : false;
      if (performance.now() - this.touchWait > 90 || moved) {
        this.touchWait = -1;
        this.beginStroke();
      }
    }
    this.pickNow();
    if (this.dragging && this.cursorOk) {
      const off = ctx.origin.offset;
      const ax = this.cursor.x + off.x;
      const az = this.cursor.z + off.z;
      const n = this.path.length;
      const step = Math.max(1, WRATH.sample);
      if ((ax - this.path[n - 2]) ** 2 + (az - this.path[n - 1]) ** 2 > step * step && n < 8000) {
        this.path.push(ax, az);
        const now = performance.now();
        if (now - this.lastRebuild > 66) {
          this.lastRebuild = now;
          this.w.drawing = makeStroke(simplify(this.path, WRATH.simplify), this.w.power, this.w.width, this.w.speed, 0);
          this.w.markDirty();
        }
      }
    }
    // cursor ring
    const pv = this.w.preview;
    pv.cursorPower = this.w.power;
    if (this.cursorOk) {
      pv.cursor.copy(this.cursor);
      pv.cursorR = Math.max(3, Math.min(60, this.w.width * 0.5));
    } else pv.cursorR = 0;
    this.panel?.sync(this.w, this.padMode);
  }

  private pickNow(): void {
    if (this.padMode) this.pick(0.5, 0.5, 3000);
    else if (this.mx >= 0) this.pick(this.mx / this.rect.width, this.my / this.rect.height, 3000);
    else this.pick(0.5, 0.5, 3000);
  }

  /** While open: hold time when you are flying or speeding (drawing must not crash you). */
  private timeHold(): void {
    const ctx = this.ctx;
    let need = false;
    const m = ctx.game.mode as string;
    if (m === 'plane') need = !!ctx.planes?.active && !ctx.planes.crashed;
    else if (m === 'car') need = ctx.vehicle.active && Math.abs(ctx.vehicle.state.speed) > 8;
    else if (m === 'hero' || m === 'heli') need = true;
    if (need !== this.holding) {
      ctx.game.holdTimeScale('wrath.brush', need ? 0.05 : null);
      this.holding = need;
    }
  }

  private stepKeys(dt: number): void {
    if (!this.keys.size) return;
    const k = this.keys;
    const sp = this.cam.dist * 0.9 * dt;
    let r = 0;
    let f = 0;
    if (k.has('KeyD') || k.has('ArrowRight')) r += sp;
    if (k.has('KeyA') || k.has('ArrowLeft')) r -= sp;
    if (k.has('KeyW') || k.has('ArrowUp')) f += sp;
    if (k.has('KeyS') || k.has('ArrowDown')) f -= sp;
    if (r || f) this.cam.pan(r, f);
    if (k.has('KeyQ')) this.cam.orbit(1.4 * dt, 0);
    if (k.has('KeyE')) this.cam.orbit(-1.4 * dt, 0);
    if (k.has('KeyR') || k.has('PageUp')) this.cam.zoom(Math.exp(-1.2 * dt));
    if (k.has('KeyF') || k.has('PageDown')) this.cam.zoom(Math.exp(1.2 * dt));
  }

  private pollPad(dt: number): void {
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const g of pads)
      if (g && g.connected) {
        gp = g;
        break;
      }
    if (!gp || this.foreign()) return;
    const btn = (i: number) => (gp!.buttons[i]?.value ?? 0) > 0.4;
    const edge = (i: number) => {
      const now = btn(i);
      const was = this.padPrev[i] ?? true; // held when the brush opened = not a press
      this.padPrev[i] = now;
      return now && !was;
    };
    const dz = (v: number) => (Math.abs(v) < 0.15 ? 0 : (v - Math.sign(v) * 0.15) / 0.85);
    const lx = dz(gp.axes[0] ?? 0);
    const ly = dz(gp.axes[1] ?? 0);
    const rx = dz(gp.axes[2] ?? 0);
    const ry = dz(gp.axes[3] ?? 0);
    if (lx || ly) {
      // the cursor is the screen centre: the view slides under it
      this.padMode = true;
      this.cam.pan(lx * this.cam.dist * 0.8 * dt, -ly * this.cam.dist * 0.8 * dt);
    }
    if (rx || ry) {
      this.cam.orbit(-rx * 1.8 * dt, 0);
      this.cam.zoom(Math.exp(ry * 1.4 * dt));
    }
    // RT held = draw
    const draw = btn(7);
    const was = this.padPrev[40] ?? true;
    this.padPrev[40] = draw;
    if (draw && !was) {
      this.padMode = true;
      this.beginStroke();
    } else if (!draw && was && this.dragging && this.padMode) this.commit();
    if (edge(4)) this.cyclePower(-1);
    if (edge(5)) this.cyclePower(1);
    if (edge(12)) this.widthStep(1);
    if (edge(13)) this.widthStep(-1);
    if (edge(14)) this.speedStep(-1);
    if (edge(15)) this.speedStep(1);
    if (edge(0)) this.toast(this.w.unleash());
    if (edge(3)) {
      this.padMode = true;
      this.stampWord();
    }
    if (edge(1)) {
      if (this.dragging) this.cancelStroke();
      else if (this.w.queued) this.toast(this.w.undo());
      else this.close();
    }
    if (edge(8) || edge(9)) this.close();
  }

  /** Cursor = where the screen point (u, v in 0..1) meets the world (LOCAL). */
  private pick(u: number, v: number, range: number): boolean {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    cam.updateMatrixWorld();
    _o.setFromMatrixPosition(cam.matrixWorld);
    _d.set(u * 2 - 1, -(v * 2 - 1), 0.5).unproject(cam).sub(_o).normalize();
    let t = -1;
    const ray = this.ray;
    if (ray) {
      ray.origin.x = _o.x;
      ray.origin.y = _o.y;
      ray.origin.z = _o.z;
      ray.dir.x = _d.x;
      ray.dir.y = _d.y;
      ray.dir.z = _d.z;
      try {
        const hit = ctx.physics.world.castRay(ray, Math.min(range, 1500), true, undefined, groups(G.ALL, G.WORLD));
        if (hit) t = hit.timeOfImpact;
      } catch {
        t = -1;
      }
    }
    const w = ctx.world;
    if (t < 0) {
      // far ground has no colliders: march the terrain height
      let a = 1;
      let s = 3;
      for (let dd = 3; dd <= range; dd += s) {
        _p.copy(_o).addScaledVector(_d, dd);
        if (_p.y <= w.groundHeightAt(_p.x, _p.z)) {
          let lo = a;
          let hi = dd;
          for (let k = 0; k < 7; k++) {
            const m = (lo + hi) / 2;
            _p.copy(_o).addScaledVector(_d, m);
            if (_p.y <= w.groundHeightAt(_p.x, _p.z)) hi = m;
            else lo = m;
          }
          t = hi;
          break;
        }
        a = dd;
        s = 3 + dd * 0.03;
      }
    }
    if (t < 0) {
      this.cursorOk = false;
      return false;
    }
    this.cursor.copy(_o).addScaledVector(_d, t);
    const g = w.groundHeightAt(this.cursor.x, this.cursor.z);
    if (Number.isFinite(g)) this.cursor.y = g;
    this.cursorOk = true;
    return true;
  }

  dispose(): void {
    if (this.isOpen) this.close();
    this.panel?.dispose();
    this.panel = null;
  }
}
