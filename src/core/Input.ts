import { CONFIG } from '../config';
import type { HudSlot, PlayerMode } from '../game/contracts';
import { reportError } from './debugOverlay';
import { approach, clamp } from './math';
import { PAD } from './padMap';

/**
 * One input layer (spec §14): keyboard, gamepad and touch all map into the same actions. Owner: core.
 *  - Continuous actions are read from `input.state` (merged every frame).
 *  - One-shot actions are queued with press() and read with consume().
 *  - Touch UI writes its continuous values into `input.touch` and calls `input.press(...)` for buttons.
 *  - `mode` (a PlayerMode) decides how keys are interpreted (set by Game.setMode). In plane mode the car fields
 *    read as zero (+ handbrake on, so the parked car stays put) and the flight fields are filled; in car mode the
 *    flight fields read as zero. In every other mode (hero, foot, truck, heli, ship…, part 4) the car + flight fields
 *    read zero (+ handbrake on) and the GENERIC block is filled: moveX/moveY, lookX/lookY, up, down, boost.
 *  - Part 4 (Z00): features register named actions (`registerAction('hero.slam', { keys, pad, touch, modes })`) and
 *    read them with pressed() / released() / held() / heldFor(). A key, pad button or claimed mouse button bound twice
 *    in one mode is a boot error (debug overlay); the second registration is ignored.
 *
 * Keyboard — car: WASD/arrows drive, Space handbrake, H horn, C camera, X explode, R reset, Q/B look back,
 *   F interact (board plane / flip car), N map, Esc/P pause.
 * Keyboard — plane (SPEC-PART2 §6): W/S pitch (W = nose down), A/D bank, Q/E rudder, Shift/Ctrl (or =/-, PgUp/PgDn)
 *   throttle up/down, B or Space brakes, G gear, 1–4 engine explode, X explode, M explode middle, T explode tail,
 *   C camera, R reset, F board/exit, N map, Enter skip sequence.
 * Keyboard — any other mode: WASD/arrows move, Space up, Ctrl/Minus/PgDn down, Shift boost (+ the mode's actions).
 * Tab is reserved for the god menu (U01 decision; N opens the map).
 */

export type TriggerAction =
  | 'explode' | 'reset' | 'camera' | 'pause' | 'flip' | 'fullscreen'
  | 'interact' | 'map' | 'gear' | 'engine1' | 'engine2' | 'engine3' | 'engine4' | 'explodeMiddle' | 'explodeTail' | 'skip'
  | 'barrelLeft' | 'barrelRight' | 'lights' | 'switchTarget' | 'window';
export type InputDevice = 'keyboard' | 'touch' | 'gamepad';
/** Kept for older imports: the input mode is the player mode. */
export type InputMode = PlayerMode;

/** Logical gamepad buttons (physical indices in src/core/padMap.ts, finalised by U01). */
export type PadButton = 'FIRE' | 'ALT' | 'WHEEL' | 'BOOST' | 'UP' | 'DOWN' | 'BRAKE' | 'SPECIAL1' | 'SPECIAL2'
  | 'SPECIAL3' | 'INTERACT' | 'HORN' | 'EXPLODE' | 'RESET' | 'GOD' | 'MAP' | 'CAM' | 'SLOWMO' | 'DIRECTOR' | 'CODEX' | 'PAUSE';

export interface ActionSpec {
  label: string;
  /** KeyboardEvent.code ('KeyQ', 'Digit1', 'F1'); mouse 'Mouse0' | 'Mouse1' | 'Mouse2'; 'WheelUp' | 'WheelDown'. */
  keys?: string[];
  pad?: PadButton[];
  /** Documents the phone slot (the button itself is made with ui.addButton({ action: id, … })). */
  touch?: HudSlot;
  modes: readonly PlayerMode[] | 'all';
  /** 'press' (default) or 'hold' (charge / aim / auto-fire): documents it, HUD buttons with this action hold it. */
  kind?: 'press' | 'hold';
  /** Also fires while gameplay input is blocked (menus, god menu, Codex, pause): menu toggles. Default false. */
  ui?: boolean;
}

export interface ActionBinding {
  id: string;
  label: string;
  keys: string[];
  pad: PadButton[];
  touch?: HudSlot;
  modes: readonly string[] | 'all';
  kind?: 'press' | 'hold';
  /** Built into core (legacy triggers / driving & flight keys) rather than registered by a feature. */
  builtin?: boolean;
}

export interface ControlState {
  // car
  throttle: number; // 0..1
  brake: number; // 0..1 (brake, and reverse when stopped — vehicle decides)
  steer: number; // -1 (left) .. 1 (right)
  handbrake: boolean;
  horn: boolean;
  lookBack: boolean;
  turbo: boolean; // part 3: hold to boost (Shift; gamepad A/Cross; touch TURBO button)
  // plane
  pitch: number; // -1..1, +1 = pull (nose up)
  roll: number; // -1..1, +1 = bank right
  yaw: number; // -1..1 rudder, +1 = nose right
  throttleAxis: number; // -1..1 throttle change rate request (keys/gamepad triggers)
  throttleSet: number; // 0..1 absolute throttle from the touch slider, or -1 when not set
  planeBrake: boolean;
  // on foot (walking in a plane cabin / on the ground): Input.walking
  moveX: number; // -1..1 strafe right +
  moveY: number; // -1..1 forward +
  run: boolean;
  jump: boolean;
  grab: boolean; // hold: grab / sit in the nearest seat
  lookX: number; // look delta this frame (px-equivalent), + = turn right
  lookY: number; // + = look down
  // part 4 generic block (every mode except car / plane): fly / swim / climb up and down, boost / dash / sprint
  up: number; // 0..1 (Space, RT, touch UP)
  down: number; // 0..1 (Ctrl / Minus / PageDown, LT, touch DOWN)
  boost: boolean; // Shift, pad BOOST, touch BOOST
}

const zero = (): ControlState => ({
  throttle: 0, brake: 0, steer: 0, handbrake: false, horn: false, lookBack: false, turbo: false,
  pitch: 0, roll: 0, yaw: 0, throttleAxis: 0, throttleSet: -1, planeBrake: false,
  moveX: 0, moveY: 0, run: false, jump: false, grab: false, lookX: 0, lookY: 0,
  up: 0, down: 0, boost: false,
});

/** Core key bindings per mode (the onKey switch + merge() below): registered actions may not reuse them. */
const MOVE = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
/** 'generic' = every mode except car and plane (hero, foot, truck, heli, ship…). */
const GENERIC = 'generic' as unknown as readonly PlayerMode[];
const core = (id: string, label: string, keys: string[], modes: readonly string[] | 'all'): ActionBinding => ({ id, label, keys, pad: [], modes, builtin: true });
const BUILTIN: ActionBinding[] = [
  core('explode', 'Explode / reset', ['KeyX'], 'all'),
  core('reset', 'Reset', ['KeyR'], 'all'),
  core('camera', 'Camera', ['KeyC'], 'all'),
  core('interact', 'Enter / exit / interact', ['KeyF'], 'all'),
  core('map', 'Map', ['KeyN'], 'all'),
  core('pause', 'Pause', ['Escape', 'KeyP'], 'all'),
  core('skip', 'Skip sequence', ['Enter'], 'all'),
  core('debug', 'Debug panel (?debug)', ['Backquote'], 'all'),
  core('drive', 'Drive (gas / brake / steer)', MOVE, ['car']),
  core('handbrake', 'Handbrake', ['Space'], ['car']),
  core('turbo', 'Turbo', ['ShiftLeft', 'ShiftRight'], ['car']),
  core('horn', 'Horn', ['KeyH'], ['car']),
  core('lookBack', 'Look back', ['KeyB'], ['car']),
  core('barrelLeft', 'Barrel roll left', ['KeyQ'], ['car']),
  core('barrelRight', 'Barrel roll right', ['KeyE'], ['car']),
  core('lights', 'Headlights', ['KeyL'], ['car']),
  core('fly', 'Pitch / bank', MOVE, ['plane']),
  core('rudder', 'Rudder (on foot: window / grab)', ['KeyQ', 'KeyE'], ['plane']),
  core('throttle', 'Throttle + / −', ['ShiftLeft', 'ShiftRight', 'Equal', 'NumpadAdd', 'PageUp', 'ControlLeft', 'ControlRight', 'Minus', 'NumpadSubtract', 'PageDown'], ['plane']),
  core('planeBrake', 'Wheel brakes (on foot: jump)', ['KeyB', 'Space'], ['plane']),
  core('gear', 'Gear', ['KeyG'], ['plane']),
  core('explodeMiddle', 'Explode middle', ['KeyM'], ['plane']),
  core('explodeTail', 'Explode tail', ['KeyT'], ['plane']),
  core('engines', 'Explode engine 1–4', ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4'], ['plane']),
  core('switchTarget', 'Switch wreck piece', ['KeyV'], ['plane']),
  core('move', 'Move', MOVE, GENERIC),
  core('up', 'Up / jump', ['Space'], GENERIC),
  core('down', 'Down', ['ControlLeft', 'ControlRight', 'Minus', 'PageDown'], GENERIC),
  core('boost', 'Boost / run', ['ShiftLeft', 'ShiftRight'], GENERIC),
];

const isGeneric = (m: string) => m !== 'car' && m !== 'plane';

/** Legacy pad edges per mode (U01 replaces them with logical buttons). */
const PAD_EDGES_WALK: readonly [number, TriggerAction][] = [[3, 'camera'], [9, 'pause'], [2, 'interact'], [4, 'window'], [8, 'reset']];
const PAD_EDGES_PLANE: readonly [number, TriggerAction][] = [[3, 'explode'], [1, 'reset'], [8, 'reset'], [11, 'camera'], [9, 'pause'], [2, 'gear'], [10, 'interact'],
  [14, 'engine1'], [12, 'engine2'], [13, 'engine3'], [15, 'engine4']];
const PAD_EDGES_CAR: readonly [number, TriggerAction][] = [[3, 'explode'], [1, 'reset'], [8, 'reset'], [11, 'camera'], [9, 'pause'], [12, 'interact'], [4, 'barrelLeft'], [5, 'barrelRight'], [14, 'lights']];

interface ActionState {
  id: string;
  spec: ActionSpec;
  down: boolean; // held right now (any source)
  t: number; // seconds held
  pressQ: boolean; // a press waiting to be consumed
  pressAge: number;
  releaseQ: boolean; // a release edge waiting to be consumed
  releaseAge: number;
  soft: boolean; // touch / agent hold (setHeld)
  pulse: number; // frames left of a tap()'s hold
  pad: boolean; // its pad button is down this frame
}

const ownerOf = (id: string) => (id.includes('.') ? id.slice(0, id.indexOf('.')) : 'core');
const modesText = (m: readonly string[] | 'all') => (m === 'all' ? 'all modes' : `mode ${m.join('/')}`);

export class Input {
  /** Merged result, read by the vehicle / plane / camera. */
  readonly state: ControlState = zero();
  /** Written by the touch controls UI. */
  readonly touch: ControlState = zero();
  /** Steering sensitivity multiplier (settings). */
  sensitivity = 1;
  /** Invert flight pitch (settings.invertPitch). */
  invertPitch = false;
  /** When false, state reads as zero (menus, garage). Triggers still queue. Registered actions only fire with `ui`. */
  enabled = true;
  mode: PlayerMode = 'car';
  /** Plane mode, on foot (set by Game while the walker is active): flight fields read zero, walk fields filled. */
  walking = false;
  /** Agent mode (?agent): latched holds / autopilot values that override the merged state (only the keys present). */
  agentOverride: Partial<ControlState> | null = null;
  private lookAccX = 0;
  private lookAccY = 0;
  lastDevice: InputDevice = 'keyboard';

  private keys = new Set<string>();
  private triggers = new Set<TriggerAction>();
  private keySteer = 0;
  private keyRoll = 0;
  private keyPitch = 0;
  private pad: ControlState = zero();
  private padPrev: boolean[] = [];
  // part 4 actions
  private actions = new Map<string, ActionState>();
  private actionList: ActionState[] = [];
  private keyIndex = new Map<string, ActionState[]>();
  private claimsMode = '';
  private claimsEnabled = false;
  private claimsCount = -1;
  private padClaims = new Set<number>();
  private mouseClaims = new Set<string>();

  constructor() {
    window.addEventListener('keydown', (e) => this.onKey(e, true));
    window.addEventListener('keyup', (e) => this.onKey(e, false));
    window.addEventListener('blur', () => {
      this.keys.clear();
      for (const a of this.actionList) this.sourceUp(a);
    });
    window.addEventListener('touchstart', () => (this.lastDevice = 'touch'), { passive: true, capture: true });
    // mouse look while walking (pointer locked by the walk controls) or in any part-4 mode (hero, on foot…)
    document.addEventListener('mousemove', (e) => {
      if ((this.walking || isGeneric(this.mode)) && document.pointerLockElement) this.addLook(e.movementX, e.movementY);
    });
  }

  /** Look deltas (pixels) from the mouse / touch look surface; consumed once per frame into state.lookX/Y. */
  addLook(dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    this.lookAccX += dx;
    this.lookAccY += dy;
  }

  press(a: TriggerAction): void {
    this.triggers.add(a);
  }

  consume(a: TriggerAction): boolean {
    return this.triggers.delete(a);
  }

  clearTriggers(): void {
    this.triggers.clear();
  }

  isKeyDown(code: string): boolean {
    return this.keys.has(code);
  }

  // ─────────────────────────────── part 4: registered actions ───────────────────────────────
  /**
   * Register a named action (`<feature>.<thing>`). Returns false (and reports both owners on the debug overlay) when
   * the id exists or one of its keys / pad buttons is already bound in an intersecting mode set.
   */
  registerAction(id: string, spec: ActionSpec): boolean {
    if (this.actions.has(id)) {
      reportError(`[registry] duplicate action "${id}" (${ownerOf(id)}): the second registration is ignored`);
      return false;
    }
    if (!spec || !spec.modes || (spec.modes !== 'all' && !Array.isArray(spec.modes))) {
      reportError(`[registry] action "${id}": spec.modes must be an array of modes or 'all'`);
      return false;
    }
    const clash = this.findClash(id, spec);
    if (clash) {
      reportError(`[registry] ${clash}: the second registration is ignored`);
      return false;
    }
    const st: ActionState = { id, spec, down: false, t: 0, pressQ: false, pressAge: 0, releaseQ: false, releaseAge: 0, soft: false, pulse: 0, pad: false };
    this.actions.set(id, st);
    this.actionList.push(st);
    for (const k of spec.keys ?? []) {
      const l = this.keyIndex.get(k);
      if (l) l.push(st);
      else this.keyIndex.set(k, [st]);
    }
    this.claimsCount = -1;
    return true;
  }

  private findClash(id: string, spec: ActionSpec): string | null {
    const meets = (a: readonly string[] | 'all', b: readonly string[] | 'all'): string | null => {
      if (a === GENERIC) return b === 'all' ? 'any part-4 mode' : b.find(isGeneric) ?? null;
      if (a === 'all') return b === 'all' ? 'all' : b[0] ?? null;
      if (b === 'all') return a[0] ?? null;
      return a.find((m) => b.includes(m)) ?? null;
    };
    for (const k of spec.keys ?? []) {
      for (const o of this.actionList) {
        if (!o.spec.keys?.includes(k)) continue;
        const m = meets(o.spec.modes, spec.modes);
        if (m) return `key ${k} bound twice in ${m === 'all' ? 'every mode' : `mode ${m}`}: "${o.id}" (${ownerOf(o.id)}) and "${id}" (${ownerOf(id)})`;
      }
      for (const b of BUILTIN) {
        if (!b.keys.includes(k)) continue;
        const m = meets(b.modes, spec.modes);
        if (m) return `key ${k} in ${m === 'all' ? 'every mode' : `mode ${m}`} is core's "${b.id}" (${b.label}); "${id}" (${ownerOf(id)}) cannot take it`;
      }
    }
    for (const p of spec.pad ?? []) {
      if (!(p in PAD)) return `action "${id}": unknown pad button ${p}`;
      for (const o of this.actionList) {
        if (!o.spec.pad?.includes(p)) continue;
        const m = meets(o.spec.modes, spec.modes);
        if (m) return `pad ${p} bound twice in ${m === 'all' ? 'every mode' : `mode ${m}`}: "${o.id}" (${ownerOf(o.id)}) and "${id}" (${ownerOf(id)})`;
      }
    }
    return null;
  }

  /** Consume a queued press of a registered action (like consume() for core triggers). */
  pressed(id: string): boolean {
    const a = this.actions.get(id);
    if (!a || !a.pressQ) return false;
    a.pressQ = false;
    return true;
  }

  /** Consume a release edge (charge-and-release moves). Read heldFor() BEFORE: until the edge is consumed it returns
   * the duration of the hold that just ended. */
  released(id: string): boolean {
    const a = this.actions.get(id);
    if (!a || !a.releaseQ) return false;
    a.releaseQ = false;
    return true;
  }

  held(id: string): boolean {
    return !!this.actions.get(id)?.down;
  }

  /** Seconds the action has been held (0 when up), for charge meters. */
  heldFor(id: string): number {
    const a = this.actions.get(id);
    return a && (a.down || a.releaseQ) ? a.t : 0;
  }

  /** Touch / agent: press now (a one-frame hold, so released() fires too). */
  tap(id: string): void {
    const a = this.actions.get(id);
    if (!a) return;
    a.pulse = 2;
    if (!a.down) this.edgeDown(a, true);
  }

  /** Touch / agent: hold or release (HUD buttons with a 'hold' action, agent latches). */
  setHeld(id: string, down: boolean): void {
    const a = this.actions.get(id);
    if (!a || a.soft === down) return;
    a.soft = down;
    if (down) {
      if (!a.down) this.edgeDown(a, true);
    } else this.sourceUp(a);
  }

  /** Registered actions + core bindings (keys command, Codex, debug panel). */
  bindings(): readonly ActionBinding[] {
    const out: ActionBinding[] = BUILTIN.map((b) => ({ ...b, modes: b.modes === GENERIC ? ['every mode but car / plane'] : b.modes }));
    for (const a of this.actionList) out.push({ id: a.id, label: a.spec.label, keys: a.spec.keys ?? [], pad: a.spec.pad ?? [], touch: a.spec.touch, modes: a.spec.modes, kind: a.spec.kind ?? 'press' });
    return out;
  }

  /** Some action of the current mode binds this mouse button (the UI's orbit drag yields to it). */
  mouseClaimed(button: number): boolean {
    this.refreshClaims();
    return this.mouseClaims.has(`Mouse${button}`);
  }

  /** Mouse buttons + wheel for registered actions (Game calls it with the canvas). */
  attachPointer(el: HTMLElement): void {
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse') return;
      const code = `Mouse${e.button}`;
      if (!this.mouseClaimed(e.button)) return;
      this.lastDevice = 'keyboard';
      this.keys.add(code);
      for (const a of this.keyIndex.get(code) ?? []) if (this.live(a)) this.edgeDown(a, false);
    });
    window.addEventListener('pointerup', (e) => {
      if (e.pointerType !== 'mouse') return;
      const code = `Mouse${e.button}`;
      if (!this.keys.delete(code)) return;
      for (const a of this.keyIndex.get(code) ?? []) this.sourceUp(a);
    });
    el.addEventListener('contextmenu', (e) => {
      if (this.mouseClaimed(2)) e.preventDefault();
    });
    el.addEventListener(
      'wheel',
      (e) => {
        const code = e.deltaY < 0 ? 'WheelUp' : e.deltaY > 0 ? 'WheelDown' : '';
        let used = false;
        for (const a of this.keyIndex.get(code) ?? []) {
          if (!this.live(a)) continue;
          used = true;
          this.tap(a.id);
        }
        if (used) e.preventDefault();
      },
      { passive: false },
    );
  }

  private inMode(a: ActionState): boolean {
    const m = a.spec.modes;
    return m === 'all' || m.includes(this.mode);
  }

  /** The action can fire now: its mode is active and input is not blocked (or it is a menu action). */
  private live(a: ActionState): boolean {
    return this.inMode(a) && (this.enabled || !!a.spec.ui);
  }

  private edgeDown(a: ActionState, force: boolean): void {
    if (!force && !this.live(a)) return;
    a.down = true;
    a.t = 0;
    a.pressQ = true;
    a.pressAge = 0;
    a.releaseQ = false;
  }

  private sourceUp(a: ActionState): void {
    if (!a.down || this.anySource(a)) return;
    this.edgeUp(a);
  }

  private edgeUp(a: ActionState): void {
    a.down = false;
    a.releaseQ = true;
    a.releaseAge = 0;
  }

  private anySource(a: ActionState): boolean {
    if (a.soft || a.pulse > 0 || a.pad) return true;
    const ks = a.spec.keys;
    if (ks) for (const k of ks) if (this.keys.has(k)) return true;
    return false;
  }

  private refreshClaims(): void {
    if (this.claimsMode === this.mode && this.claimsEnabled === this.enabled && this.claimsCount === this.actionList.length) return;
    this.claimsMode = this.mode;
    this.claimsEnabled = this.enabled;
    this.claimsCount = this.actionList.length;
    this.padClaims.clear();
    this.mouseClaims.clear();
    for (const a of this.actionList) {
      if (!this.live(a)) continue;
      for (const p of a.spec.pad ?? []) {
        const i = PAD[p];
        this.padClaims.add(i >= 100 ? i - 100 : i);
      }
      for (const k of a.spec.keys ?? []) if (k.startsWith('Mouse')) this.mouseClaims.add(k);
    }
  }

  private updateActions(dt: number): void {
    for (const a of this.actionList) {
      const now = this.live(a) && this.anySource(a);
      if (a.pulse > 0) a.pulse--;
      if (now) {
        if (!a.down) this.edgeDown(a, true);
        else a.t += dt;
      } else if (a.down) this.edgeUp(a);
      // edges nobody consumed (feature asleep, wrong state) expire instead of firing much later
      if (a.pressQ && (a.pressAge += dt) > 0.35) a.pressQ = false;
      if (a.releaseQ && (a.releaseAge += dt) > 0.35) a.releaseQ = false;
    }
  }

  /** Forget queued action presses / releases (mode and state changes). */
  clearActions(): void {
    for (const a of this.actionList) {
      a.pressQ = false;
      a.releaseQ = false;
    }
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (down) this.keys.add(e.code);
    else this.keys.delete(e.code);
    this.lastDevice = 'keyboard';
    if (down && !e.repeat) {
      const plane = this.mode === 'plane';
      const car = this.mode === 'car';
      switch (e.code) {
        case 'KeyX': this.press('explode'); break;
        case 'KeyR': this.press('reset'); break;
        case 'KeyC': this.press('camera'); break;
        case 'KeyF': this.press('interact'); break;
        case 'KeyN': this.press('map'); break; // Tab is the god menu's (U01)
        case 'Escape': case 'KeyP': this.press('pause'); break;
        case 'KeyG': if (plane) this.press('gear'); break;
        case 'KeyM': if (plane) this.press('explodeMiddle'); break;
        case 'KeyT': if (plane) this.press('explodeTail'); break;
        case 'Digit1': case 'Numpad1': if (plane) this.press('engine1'); break;
        case 'Digit2': case 'Numpad2': if (plane) this.press('engine2'); break;
        case 'Digit3': case 'Numpad3': if (plane) this.press('engine3'); break;
        case 'Digit4': case 'Numpad4': if (plane) this.press('engine4'); break;
        case 'Enter': this.press('skip'); break;
        case 'KeyQ': if (car) this.press('barrelLeft'); else if (plane && this.walking) this.press('window'); break;
        case 'KeyE': if (car) this.press('barrelRight'); break;
        case 'KeyL': if (car) this.press('lights'); break;
        case 'KeyV': if (plane) this.press('switchTarget'); break;
      }
    }
    // registered actions of the current mode
    const list = this.keyIndex.get(e.code);
    let claimed = false;
    if (list) {
      for (const a of list) {
        if (!this.inMode(a)) continue;
        claimed = true;
        if (down) {
          if (!e.repeat && !a.down) this.edgeDown(a, false);
        } else this.sourceUp(a);
      }
    }
    if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab', 'PageUp', 'PageDown'].includes(e.code)) e.preventDefault();
    else if (claimed && !e.ctrlKey && !e.metaKey && !e.altKey) e.preventDefault(); // F1, '/', … bound by a feature
    // Block browser shortcuts that fight flight controls (Ctrl+S/D/A…). Ctrl+W can't be blocked: =/- also work.
    if (this.mode === 'plane' && (e.ctrlKey || e.metaKey) && e.code !== 'KeyW') e.preventDefault();
  }

  /** Called once per rendered frame by the game. */
  update(dt: number): void {
    this.merge(dt);
    this.refreshClaims();
    this.updateActions(dt);
    if (this.enabled && this.agentOverride) Object.assign(this.state, this.agentOverride);
  }

  private merge(dt: number): void {
    const k = this.keys;
    const up = k.has('KeyW') || k.has('ArrowUp');
    const down = k.has('KeyS') || k.has('ArrowDown');
    const right = k.has('KeyD') || k.has('ArrowRight');
    const left = k.has('KeyA') || k.has('ArrowLeft');

    // Car: keyboard steering ramps toward full lock and returns to centre.
    const kSteerTarget = (right ? 1 : 0) - (left ? 1 : 0);
    const rate = kSteerTarget === 0 || Math.sign(kSteerTarget) !== Math.sign(this.keySteer) ? CONFIG.input.keySteerReturn : CONFIG.input.keySteerRate;
    this.keySteer = approach(this.keySteer, kSteerTarget, rate * dt);
    // Plane: smoothed digital stick.
    this.keyRoll = approach(this.keyRoll, kSteerTarget, (kSteerTarget === 0 ? 5 : 3) * dt);
    const kPitchTarget = (down ? 1 : 0) - (up ? 1 : 0); // S = pull (nose up), W = push
    this.keyPitch = approach(this.keyPitch, kPitchTarget, (kPitchTarget === 0 ? 5 : 3) * dt);

    this.pollGamepad();

    const s = this.state;
    const t = this.touch;
    const p = this.pad;
    if (!this.enabled) {
      Object.assign(s, zero());
      return;
    }
    const pick = (...v: number[]) => v.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
    // look (consumed every frame, even when idle)
    s.lookX = this.lookAccX + t.lookX + p.lookX * dt * 900;
    s.lookY = this.lookAccY + t.lookY + p.lookY * dt * 700;
    this.lookAccX = this.lookAccY = 0;
    t.lookX = t.lookY = 0;
    s.up = s.down = 0;
    s.boost = false;
    if (isGeneric(this.mode)) {
      // part 4 modes (hero, on foot, truck, heli, ship, editor…): the parked car holds still, the generic block is filled
      s.throttle = s.brake = s.steer = 0;
      s.handbrake = true;
      s.horn = s.lookBack = s.turbo = false;
      s.pitch = s.roll = s.yaw = s.throttleAxis = 0;
      s.throttleSet = -1;
      s.planeBrake = false;
      const kx = (right ? 1 : 0) - (left ? 1 : 0);
      const ky = (up ? 1 : 0) - (down ? 1 : 0);
      s.moveX = clamp(pick(kx, p.moveX, t.moveX), -1, 1);
      s.moveY = clamp(pick(ky, p.moveY, t.moveY), -1, 1);
      s.up = clamp(Math.max(k.has('Space') ? 1 : 0, p.up, t.up), 0, 1);
      s.down = clamp(Math.max(k.has('ControlLeft') || k.has('ControlRight') || k.has('Minus') || k.has('PageDown') ? 1 : 0, p.down, t.down), 0, 1);
      s.boost = k.has('ShiftLeft') || k.has('ShiftRight') || p.boost || t.boost;
      s.run = s.boost || t.run;
      s.jump = s.up > 0.5 || t.jump;
      s.grab = t.grab || p.grab;
      return;
    }
    if (this.mode === 'plane' && this.walking) {
      s.throttle = s.brake = s.steer = 0;
      s.handbrake = true;
      s.horn = s.lookBack = s.turbo = false;
      s.pitch = s.roll = s.yaw = s.throttleAxis = 0;
      s.throttleSet = -1;
      s.planeBrake = false;
      const kx = (right ? 1 : 0) - (left ? 1 : 0);
      const ky = (up ? 1 : 0) - (down ? 1 : 0);
      s.moveX = clamp(pick(kx, p.moveX, t.moveX), -1, 1);
      s.moveY = clamp(pick(ky, p.moveY, t.moveY), -1, 1);
      s.run = k.has('ShiftLeft') || k.has('ShiftRight') || t.run || p.run;
      s.jump = k.has('Space') || t.jump || p.jump;
      s.grab = k.has('KeyE') || t.grab || p.grab;
      return;
    }
    s.moveX = s.moveY = 0;
    s.run = s.jump = s.grab = false;

    if (this.mode === 'car') {
      s.throttle = Math.max(up ? 1 : 0, t.throttle, p.throttle);
      s.brake = Math.max(down ? 1 : 0, t.brake, p.brake);
      s.steer = clamp(pick(this.keySteer, p.steer, t.steer) * this.sensitivity, -1, 1);
      s.handbrake = k.has('Space') || t.handbrake || p.handbrake;
      s.horn = k.has('KeyH') || t.horn || p.horn;
      s.lookBack = k.has('KeyB') || t.lookBack || p.lookBack;
      s.turbo = k.has('ShiftLeft') || k.has('ShiftRight') || t.turbo || p.turbo;
      s.pitch = s.roll = s.yaw = s.throttleAxis = 0;
      s.throttleSet = -1;
      s.planeBrake = false;
    } else {
      s.throttle = 0;
      s.brake = 0;
      s.steer = 0;
      s.handbrake = true; // the parked car holds still while the player flies
      s.horn = false;
      s.lookBack = false;
      s.turbo = false;
      const inv = this.invertPitch ? -1 : 1;
      s.pitch = clamp(pick(this.keyPitch * inv, p.pitch * inv, t.pitch), -1, 1);
      s.roll = clamp(pick(this.keyRoll, p.roll, t.roll) * this.sensitivity, -1, 1);
      s.yaw = clamp(pick((k.has('KeyE') ? 1 : 0) - (k.has('KeyQ') ? 1 : 0), p.yaw, t.yaw), -1, 1);
      const kThr =
        (k.has('ShiftLeft') || k.has('ShiftRight') || k.has('Equal') || k.has('NumpadAdd') || k.has('PageUp') ? 1 : 0) -
        (k.has('ControlLeft') || k.has('ControlRight') || k.has('Minus') || k.has('NumpadSubtract') || k.has('PageDown') ? 1 : 0);
      s.throttleAxis = clamp(pick(kThr, p.throttleAxis, t.throttleAxis), -1, 1);
      s.throttleSet = t.throttleSet;
      s.planeBrake = k.has('KeyB') || k.has('Space') || t.planeBrake || p.planeBrake;
    }
  }

  private pollGamepad(): void {
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const g of pads) if (g && g.connected) { gp = g; break; }
    const p = this.pad;
    if (!gp) {
      Object.assign(p, zero());
      for (const a of this.actionList) a.pad = false;
      return;
    }
    const dz = CONFIG.input.gamepadDeadzone;
    // a registered action of this mode owns its pad buttons: the legacy meaning of that button is off (U01 table)
    this.refreshClaims();
    const claims = this.padClaims;
    const raw = (i: number) => gp!.buttons[i]?.pressed ?? false;
    const btn = (i: number) => !claims.has(i) && raw(i);
    const val = (i: number) => gp!.buttons[i]?.value ?? 0;
    const axis = (i: number) => {
      const v = gp!.axes[i] ?? 0;
      return Math.abs(v) < dz ? 0 : clamp((v - Math.sign(v) * dz) / (1 - dz), -1, 1);
    };
    const plane = this.mode === 'plane';
    // car
    p.steer = axis(0);
    p.throttle = val(7); // RT
    p.brake = val(6); // LT
    p.turbo = !plane && btn(0); // A / Cross (part 3)
    p.handbrake = !plane && btn(2); // X / Square
    p.horn = !plane && btn(10); // L3
    p.lookBack = !plane && btn(13); // D-pad down
    // plane: left stick = pitch/bank, triggers = throttle, bumpers = rudder, A = brakes
    p.roll = axis(0);
    p.pitch = axis(1); // stick pulled back (+Y) = nose up
    p.yaw = (btn(5) ? 1 : 0) - (btn(4) ? 1 : 0);
    p.throttleAxis = val(7) - val(6);
    p.planeBrake = plane && btn(0);
    // on foot: left stick walk, right stick look, A jump, RB grab, L3 run
    p.moveX = axis(0);
    p.moveY = -axis(1);
    p.lookX = axis(2);
    p.lookY = axis(3);
    p.jump = this.walking && btn(0);
    p.grab = this.walking && (btn(5) || btn(1));
    p.run = this.walking && btn(10);
    // part 4 generic block (hero, on foot…): RT up, LT down, A boost
    p.up = val(PAD.UP);
    p.down = val(PAD.DOWN);
    p.boost = raw(PAD.BOOST) && !this.claimedBoost();

    const edges = plane && this.walking ? PAD_EDGES_WALK : plane ? PAD_EDGES_PLANE : PAD_EDGES_CAR;
    for (const [i, a] of edges) {
      const now = btn(i);
      if (now && !this.padPrev[i]) this.press(a);
    }
    // registered actions: chords (>= 100) = View held + that button
    for (const a of this.actionList) {
      let on = false;
      const ps = a.spec.pad;
      if (ps) for (const b of ps) {
        const i = PAD[b];
        if (i >= 100 ? raw(8) && raw(i - 100) : raw(i)) on = true;
      }
      if (on && !a.pad && this.live(a) && !a.down) this.edgeDown(a, false);
      a.pad = on;
      if (!on) this.sourceUp(a);
    }
    for (let i = 0; i < gp.buttons.length; i++) this.padPrev[i] = raw(i);
    if (p.throttle || p.brake || p.steer || p.handbrake || p.pitch || p.throttleAxis) this.lastDevice = 'gamepad';
  }

  /** An action of the current mode uses pad BOOST itself (then the generic boost stays off). */
  private claimedBoost(): boolean {
    return this.padClaims.has(PAD.BOOST);
  }
}
