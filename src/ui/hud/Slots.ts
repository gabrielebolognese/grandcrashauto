import './slots.css';
import { reportError } from '../../core/debugOverlay';
import type { GameContext, HudButtonHandle, HudButtonSpec, HudSlot, PlayerMode } from '../../game/contracts';
import { h } from '../dom';

/**
 * Z00 · HUD slots: fixed places for feature buttons, so phone buttons never overlap whatever lane registered them.
 *  - Exclusive slots (r1..r6, fire, alt, weapon, god, map): one button per mode; a second one in an intersecting
 *    mode set is a boot error (debug overlay, both owners) and is not shown.
 *  - chip (max 4 shown, top centre) and context (1 shown, bottom centre): priority queues, any number of posters.
 * visible / active / progress are polled at 5 Hz; DOM writes only on change. U01 owns the final geometry
 * (src/ui/hud/slots.css). Owner: T1.
 */

const EXCLUSIVE: ReadonlySet<HudSlot> = new Set(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'fire', 'alt', 'weapon', 'god', 'map']);
const SLOTS: readonly HudSlot[] = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'fire', 'alt', 'weapon', 'context', 'chip', 'god', 'map'];
const MAX_SHOWN: Partial<Record<HudSlot, number>> = { chip: 4, context: 1 };

interface Btn {
  spec: HudButtonSpec;
  el: HTMLButtonElement;
  icon: HTMLSpanElement;
  label: HTMLSpanElement;
  kbd: HTMLElement;
  shown: boolean;
  want: boolean;
  active: boolean;
  prog: number;
  removed: boolean;
  lpTimer: number;
  lpFired: boolean;
  ptr: number | null;
}

const KEY_NAMES: Record<string, string> = {
  Mouse0: 'LMB', Mouse1: 'MMB', Mouse2: 'RMB', WheelUp: 'Wheel↑', WheelDown: 'Wheel↓', Space: 'Space', Escape: 'Esc',
  Slash: '/', BracketLeft: '[', BracketRight: ']', Backquote: '`', Minus: '-', Equal: '=', Tab: 'Tab', Enter: 'Enter',
  ShiftLeft: 'Shift', ShiftRight: 'Shift', ControlLeft: 'Ctrl', ControlRight: 'Ctrl', AltLeft: 'Alt', Comma: ',', Period: '.',
};

/** 'KeyQ' → 'Q', 'Digit1' → '1', 'Mouse0' → 'LMB'. */
export function keyLabel(code: string): string {
  if (KEY_NAMES[code]) return KEY_NAMES[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return 'Num' + code.slice(6);
  if (code.startsWith('Arrow')) return { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' }[code] ?? code;
  return code;
}

const modesMeet = (a: readonly string[] | 'all', b: readonly string[] | 'all') => a === 'all' || b === 'all' || a.some((m) => b.includes(m));

export class HudSlots {
  readonly el: HTMLDivElement;
  private slotEls = new Map<HudSlot, HTMLDivElement>();
  private buttons: Btn[] = [];
  private pollT = 0;
  private dirty = true;
  private mode: PlayerMode = 'car';
  private touch = false;
  private on = false;

  constructor(private ctx: GameContext) {
    this.el = h('div', { class: 'hud-slots', 'aria-hidden': 'true' });
    for (const s of SLOTS) {
      const d = h('div', { class: `hs-slot hs-${s}`, 'data-slot': s });
      this.slotEls.set(s, d);
      this.el.append(d);
    }
  }

  add(spec: HudButtonSpec): HudButtonHandle {
    const ok = this.check(spec);
    const icon = h('span', { class: 'hs-icon', text: spec.icon ?? '' });
    const label = h('span', { class: 'hs-label', text: spec.label ?? '' });
    const kbd = h('kbd', { class: 'hs-kbd' });
    const el = h('button', { class: `hs-btn fade-ctl hs-in-${spec.slot}`, type: 'button', 'aria-label': spec.label, 'data-id': spec.id }, icon, label, kbd);
    const b: Btn = { spec, el, icon, label, kbd, shown: false, want: false, active: false, prog: -1, removed: !ok, lpTimer: 0, lpFired: false, ptr: null };
    if (ok) {
      this.bindPress(b);
      this.slotEls.get(spec.slot)?.append(el);
      el.hidden = true;
      this.buttons.push(b);
      this.dirty = true; // re-poll now
    }
    const self = this;
    return {
      el,
      setLabel(t: string) {
        if (label.textContent !== t) label.textContent = t;
        el.setAttribute('aria-label', t);
      },
      setIcon(i: string) {
        if (icon.textContent !== i) icon.textContent = i;
      },
      flash() {
        el.classList.remove('flash');
        void el.offsetWidth; // restart the animation
        el.classList.add('flash');
      },
      remove() {
        if (b.removed) return;
        b.removed = true;
        window.clearTimeout(b.lpTimer);
        el.remove();
        const i = self.buttons.indexOf(b);
        if (i >= 0) self.buttons.splice(i, 1);
        self.dirty = true;
      },
    };
  }

  /** Duplicate id / exclusive slot taken in an intersecting mode set → boot error, not shown. */
  private check(spec: HudButtonSpec): boolean {
    if (!spec || !spec.id || !SLOTS.includes(spec.slot)) {
      reportError(`[registry] HUD button "${spec?.id}": unknown slot "${spec?.slot}" (${SLOTS.join(' ')})`);
      return false;
    }
    const same = this.buttons.find((b) => b.spec.id === spec.id);
    if (same) {
      reportError(`[registry] duplicate HUD button id "${spec.id}": the second one is ignored`);
      return false;
    }
    if (EXCLUSIVE.has(spec.slot)) {
      const taken = this.buttons.find((b) => b.spec.slot === spec.slot && modesMeet(b.spec.modes, spec.modes));
      if (taken) {
        const m = spec.modes === 'all' ? taken.spec.modes : spec.modes;
        const where = m === 'all' ? 'every mode' : `mode ${(m as readonly string[]).filter((x) => taken.spec.modes === 'all' || taken.spec.modes.includes(x as PlayerMode)).join('/')}`;
        reportError(`[registry] HUD slot ${spec.slot} taken twice in ${where}: "${taken.spec.id}" and "${spec.id}": the second one is not shown`);
        return false;
      }
    }
    return true;
  }

  private bindPress(b: Btn): void {
    const { el, spec } = b;
    const input = this.ctx.input;
    const holdAction = () => {
      if (!spec.action) return false;
      return input.bindings().find((x) => x.id === spec.action)?.kind === 'hold';
    };
    const press = () => {
      try {
        if (spec.onPress) spec.onPress();
        else if (spec.action && !holdAction()) input.tap(spec.action);
      } catch (err) {
        reportError(`[hud] ${spec.id} onPress threw`, err);
      }
    };
    const hold = (down: boolean) => {
      try {
        spec.onHold?.(down);
        if (spec.action && holdAction()) input.setHeld(spec.action, down);
      } catch (err) {
        reportError(`[hud] ${spec.id} onHold threw`, err);
      }
    };
    el.addEventListener('pointerdown', (e) => {
      if (b.ptr !== null) return;
      e.preventDefault();
      e.stopPropagation();
      b.ptr = e.pointerId;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      el.classList.add('down');
      input.lastDevice = e.pointerType === 'touch' ? 'touch' : input.lastDevice;
      hold(true);
      b.lpFired = false;
      if (spec.onLongPress) {
        b.lpTimer = window.setTimeout(() => {
          b.lpFired = true;
          try {
            spec.onLongPress?.();
          } catch (err) {
            reportError(`[hud] ${spec.id} onLongPress threw`, err);
          }
          this.ctx.events.emit('vibrate', { pattern: 18 });
        }, spec.longPressMs ?? 450);
      } else press();
    });
    const end = (e: PointerEvent) => {
      if (e.pointerId !== b.ptr) return;
      b.ptr = null;
      el.classList.remove('down');
      window.clearTimeout(b.lpTimer);
      hold(false);
      if (spec.onLongPress && !b.lpFired && e.type === 'pointerup') press();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  /** Per frame (UI.update): context changes re-poll at once, otherwise 5 Hz. */
  update(dt: number, on: boolean, mode: PlayerMode, touch: boolean): void {
    const changed = this.dirty || on !== this.on || mode !== this.mode || touch !== this.touch;
    this.pollT -= dt;
    if (!changed && this.pollT > 0) return;
    this.pollT = 0.2;
    if (changed) {
      this.dirty = false;
      this.on = on;
      this.mode = mode;
      this.touch = touch;
      this.el.classList.toggle('visible', on);
      this.refreshKbd();
    }
    this.poll();
  }

  private poll(): void {
    const { mode, touch, on } = this;
    for (const b of this.buttons) {
      const s = b.spec;
      let want = on && (s.modes === 'all' || s.modes.includes(mode)) && (!s.touchOnly || touch);
      if (want && s.visible) want = this.safe(b, () => s.visible!(), false);
      b.want = want;
    }
    // queues: the highest priorities win the visible places
    for (const [slot, max] of Object.entries(MAX_SHOWN) as [HudSlot, number][]) {
      const q = this.buttons.filter((b) => b.want && b.spec.slot === slot).sort((a, c) => (c.spec.priority ?? 0) - (a.spec.priority ?? 0));
      for (let i = max; i < q.length; i++) q[i].want = false;
    }
    for (const b of this.buttons) {
      if (b.want !== b.shown) {
        b.shown = b.want;
        b.el.hidden = !b.want;
        if (!b.want && b.ptr !== null) b.el.dispatchEvent(new PointerEvent('pointercancel', { pointerId: b.ptr }));
      }
      if (!b.shown) continue;
      const s = b.spec;
      if (s.active) {
        const a = this.safe(b, () => !!s.active!(), false);
        if (a !== b.active) {
          b.active = a;
          b.el.classList.toggle('active', a);
        }
      }
      if (s.progress) {
        const p = this.safe(b, () => s.progress!(), -1);
        const q = p < 0 ? -1 : Math.round(Math.min(1, p) * 50) / 50;
        if (q !== b.prog) {
          b.prog = q;
          b.el.classList.toggle('has-prog', q >= 0);
          if (q >= 0) b.el.style.setProperty('--p', String(q));
        }
      }
    }
  }

  private safe<T>(b: Btn, fn: () => T, fallback: T): T {
    try {
      return fn();
    } catch (err) {
      reportError(`[hud] ${b.spec.id} poll threw`, err);
      return fallback;
    }
  }

  /** Keyboard badges from each button's action (first key of its binding). */
  private refreshKbd(): void {
    const binds = this.ctx.input.bindings();
    for (const b of this.buttons) {
      const a = b.spec.action;
      const k = a ? binds.find((x) => x.id === a)?.keys[0] : undefined;
      const t = k ? keyLabel(k) : '';
      if (b.kbd.textContent !== t) b.kbd.textContent = t;
      b.kbd.hidden = !t;
    }
  }

  /** Every live button (registry dump, debug panel). */
  list(): readonly { id: string; slot: HudSlot; modes: readonly string[] | 'all'; shown: boolean }[] {
    return this.buttons.map((b) => ({ id: b.spec.id, slot: b.spec.slot, modes: b.spec.modes, shown: b.shown }));
  }
}
