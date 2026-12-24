import { CONFIG } from '../config';
import type { HudSlot, PlayerMode } from '../game/contracts';
import { reportError } from './debugOverlay';
import { approach, clamp } from './math';
import { PAD, PAD_BUTTONS, PAD_CHORD_HOLD, PAD_CHORD_PARTNERS, PAD_LOOK_BACK, PAD_TAP_MS, PAD_TRIGGER_ON } from './padMap';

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
 *    in one mode is a boot error (debug overlay); the second registration is ignored. Exception: a pad button shared
 *    by two actions that BOTH have a `when` gate (keep the gates exclusive).
 *  - U01 (one control scheme): the gamepad speaks LOGICAL buttons (src/core/padMap.ts: FIRE, ALT, BOOST, SPECIAL1–3,
 *    View chords, Y tap / hold…). A live registered action owns its logical buttons; the core meaning of a button
 *    (barrel roll, gear, next engine…) only fires when no live action claims it. `spec.when` gates an action (weapons:
 *    only while armed), so an unarmed plane's FIRE explodes the next engine and an unarmed left click orbits.
 *  - The plane's walker (cabin, skydive, standing beside it: mode stays 'plane', `walking` true) is ON FOOT for
 *    registered actions (`actionMode` = 'foot'): plane actions (jets' afterburner on A, speed brake on B, flight keys)
 *    let go of the walker's buttons (A sprint, B grab, RT jump, D-pad ← window) and 'foot' actions work in the cabin.
 *
 * Keyboard (physical keys, any layout) — global: Tab god menu · N map · F1 or / Codex · Esc/P pause · C camera ·
 *   X explode · R reset · F interact · Enter skip · F8 recording mode · ` debug (features add K slow-mo, O director,
 *   Y Become, U spawn last…). Tab / F1 / / fall back to a toast while no feature registers them.
 * Keyboard — car: WASD/arrows drive, Space handbrake, Shift turbo, Q/E barrel rolls, H horn, L lights, B look back.
 * Keyboard — plane (SPEC-PART2 §6): W/S pitch (W = nose down), A/D bank, Q/E rudder, Shift/Ctrl (or =/-, PgUp/PgDn)
 *   throttle up/down, B or Space brakes, G gear, 1–4 engine explode, M explode middle, T explode tail, V switch part.
 * Keyboard — any other mode: WASD/arrows move, Space up, Ctrl/Minus/PgDn down, Shift boost (+ the mode's actions).
 */

export type TriggerAction =
  | 'explode' | 'reset' | 'camera' | 'pause' | 'flip' | 'fullscreen'
  | 'interact' | 'map' | 'gear' | 'engine1' | 'engine2' | 'engine3' | 'engine4' | 'explodeMiddle' | 'explodeTail' | 'skip'
  | 'barrelLeft' | 'barrelRight' | 'lights' | 'switchTarget' | 'window'
  // U01: pad FIRE unarmed in a plane = the next intact engine; pad BOOST from standstill = AIRBORNE; menu keys nobody
  // registered yet (Tab / View tap → god menu, F1 / / / View+D↓ → Codex) so Game can say what is coming
  | 'engineNext' | 'airborne' | 'godMenu' | 'codex';
export type InputDevice = 'keyboard' | 'touch' | 'gamepad';
/** Kept for older imports: the input mode is the player mode. */
export type InputMode = PlayerMode;

/** Logical gamepad buttons (physical indices in src/core/padMap.ts, finalised by U01). */
export type PadButton = 'FIRE' | 'ALT' | 'WHEEL' | 'BOOST' | 'UP' | 'DOWN' | 'BRAKE' | 'SPECIAL1' | 'SPECIAL2'
  | 'SPECIAL3' | 'INTERACT' | 'HORN' | 'EXPLODE' | 'RESET' | 'GOD' | 'MAP' | 'CAM' | 'SLOWMO' | 'DIRECTOR' | 'CODEX'
  | 'BECOME' | 'AGAIN' | 'PAUSE' | 'REWIND' // T2 hook (T2-N05): REWIND
  | 'POWER' // T2 hook (T2-N09): View + RB = the last used god power
  | 'WARTABLE'; // T2 hook (T2-N18): View + B = the war table

export interface ActionSpec {
  label: string;
  /** KeyboardEvent.code ('KeyQ', 'Digit1', 'F1'); mouse 'Mouse0' | 'Mouse1' | 'Mouse2'; 'WheelUp' | 'WheelDown'. */
  keys?: string[];
  pad?: PadButton[];
  /** Documents the phone slot (the button itself is made with ui.addButton({ action: id, … })). */
  touch?: HudSlot;
  /** Matched against `input.actionMode`: walking a plane's cabin is 'foot' (a 'plane' action is off there). */
  modes: readonly PlayerMode[] | 'all';
  /** 'press' (default) or 'hold' (charge / aim / auto-fire): documents it, HUD buttons with this action hold it. */
  kind?: 'press' | 'hold';
  /** Also fires while gameplay input is blocked (menus, god menu, Codex, pause): menu toggles. Default false. */
  ui?: boolean;
  /**
   * U01: the action is live only while this returns true (weapons: only while armed). A closed action does not fire
   * and does not claim its pad buttons / mouse buttons, so their core meaning comes back (unarmed plane: FIRE = next
   * engine; unarmed left drag = orbit). Polled every frame: keep it a cheap field read.
   */
  when?: () => boolean;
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
  brakeHold: boolean; // T6 hook (FR-0022): the brake only brakes: at 0 km/h the car stays put instead of reversing (agent commands)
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
  throttle: 0, brake: 0, brakeHold: false, steer: 0, handbrake: false, horn: false, lookBack: false, turbo: false,
  pitch: 0, roll: 0, yaw: 0, throttleAxis: 0, throttleSet: -1, planeBrake: false,
  moveX: 0, moveY: 0, run: false, jump: false, grab: false, lookX: 0, lookY: 0,
  up: 0, down: 0, boost: false,
});
/** Z02: the all-zero state, made once (merge() copies it every frame while input is blocked). Never mutate it. */
const ZERO: Readonly<ControlState> = Object.freeze(zero());

/** Z02: the input with the largest magnitude of three (was a rest-args reduce: an array + closure every frame). */
function pick(a: number, b: number, c: number): number {
  let r = 0;
  if (Math.abs(a) > Math.abs(r)) r = a;
  if (Math.abs(b) > Math.abs(r)) r = b;
  if (Math.abs(c) > Math.abs(r)) r = c;
  return r;
}

/**
 * Core bindings per mode (the onKey switch, merge() and pollGamepad below): registered actions may not reuse the KEYS
 * (boot error). The pad column documents the U01 grammar; a registered action may take a core pad button in its modes
 * (it wins, the core meaning is off while it is live).
 */
const MOVE = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
/** 'generic' = every mode except car and plane (hero, foot, truck, heli, ship…). */
const GENERIC = 'generic' as unknown as readonly PlayerMode[];
const core = (id: string, label: string, keys: string[], modes: readonly string[] | 'all', pad: PadButton[] = []): ActionBinding => ({ id, label, keys, pad, modes, builtin: true });
const BUILTIN: ActionBinding[] = [
  core('explode', 'Explode (pad: Y tap)', ['KeyX'], 'all', ['EXPLODE']),
  core('reset', 'Reset (pad: hold Y 0.6 s)', ['KeyR'], 'all', ['RESET']),
  core('camera', 'Camera', ['KeyC'], 'all', ['CAM']),
  core('interact', 'Enter / exit / interact', ['KeyF'], 'all', ['INTERACT']),
  core('map', 'Map', ['KeyN'], 'all', ['MAP']),
  core('pause', 'Pause', ['Escape', 'KeyP'], 'all', ['PAUSE']),
  core('skip', 'Skip sequence', ['Enter'], 'all'),
  core('debug', 'Debug panel (?debug)', ['Backquote'], 'all'),
  core('rec', 'Recording mode', ['F8'], 'all'),
  core('agentFreeze', 'Agent freeze / go (?agent)', ['F4'], 'all'),
  core('drive', 'Drive (gas / brake / steer)', MOVE, ['car'], ['UP', 'DOWN']),
  core('handbrake', 'Handbrake', ['Space'], ['car'], ['BRAKE']),
  core('turbo', 'Turbo', ['ShiftLeft', 'ShiftRight'], ['car'], ['BOOST']),
  core('horn', 'Horn', ['KeyH'], ['car'], ['HORN']),
  core('lookBack', 'Look back (pad: right stick back)', ['KeyB'], ['car']),
  core('barrelLeft', 'Barrel roll left', ['KeyQ'], ['car'], ['SPECIAL1']),
  core('barrelRight', 'Barrel roll right', ['KeyE'], ['car'], ['SPECIAL2']),
  core('lights', 'Headlights', ['KeyL'], ['car'], ['SPECIAL3']),
  core('fly', 'Pitch / bank', MOVE, ['plane']),
  core('rudder', 'Rudder (pad: right stick X; on foot: window / grab)', ['KeyQ', 'KeyE'], ['plane']),
  core('throttle', 'Throttle + / − (pad A: full power, AIRBORNE when stopped)', ['ShiftLeft', 'ShiftRight', 'Equal', 'NumpadAdd', 'PageUp', 'ControlLeft', 'ControlRight', 'Minus', 'NumpadSubtract', 'PageDown'], ['plane'], ['UP', 'DOWN', 'BOOST']),
  core('planeBrake', 'Wheel brakes (on foot: jump)', ['KeyB', 'Space'], ['plane'], ['BRAKE']),
  core('gear', 'Gear', ['KeyG'], ['plane'], ['SPECIAL3']),
  core('explodeMiddle', 'Explode middle', ['KeyM'], ['plane'], ['SPECIAL1']),
  core('explodeTail', 'Explode tail', ['KeyT'], ['plane'], ['SPECIAL2']),
  core('engines', 'Explode engine 1–4 (pad: FIRE when unarmed = next engine)', ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4'], ['plane'], ['FIRE']),
  core('switchTarget', 'Switch wreck piece (pad: ALT when unarmed)', ['KeyV'], ['plane'], ['ALT']),
  core('move', 'Move', MOVE, GENERIC),
  core('up', 'Up / jump', ['Space'], GENERIC, ['UP']),
  core('down', 'Down (Ctrl, or - / PgDn: Ctrl+W closes the tab)', ['ControlLeft', 'ControlRight', 'Minus', 'PageDown'], GENERIC, ['DOWN']),
  core('boost', 'Boost / run', ['ShiftLeft', 'ShiftRight'], GENERIC, ['BOOST']),
  core('grab', 'Grab (pad B)', [], GENERIC, ['BRAKE']),
  // walking a plane's cabin, registered actions see mode 'foot' (Input.actionMode): its own keys stay the walker's
  core('cabin', 'In a plane cabin: E sit / grab, Q window (pad D-pad ←)', ['KeyE', 'KeyQ'], ['foot'], ['SPECIAL1']),
];

const isGeneric = (m: string) => m !== 'car' && m !== 'plane';
const NO_PAD: readonly PadButton[] = [];
const NPAD = 17; // standard mapping: 16 buttons + the home button
const blankPad = (): Record<PadButton, boolean> => {
  const r = {} as Record<PadButton, boolean>;
  for (const b of PAD_BUTTONS) r[b] = false;
  return r;
};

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
  /** U03: count of gamepad button presses (any button's down edge): the HUD reveals on a change. */
  padPresses = 0;
  /** U03: the pad's View button is held right now (the HUD shows in full while held). */
  get padViewHeld(): boolean {
    return this.padLive && this.padRaw[PAD_CHORD_HOLD];
  }

  private keys = new Set<string>();
  private triggers = new Set<TriggerAction>();
  private keySteer = 0;
  private keyRoll = 0;
  private keyPitch = 0;
  private pad: ControlState = zero();
  // part 4 actions
  private actions = new Map<string, ActionState>();
  private actionList: ActionState[] = [];
  private keyIndex = new Map<string, ActionState[]>();
  private whenErr = new Set<string>();
  // U01 pad machine: physical buttons → logical states (padMap.ts), all preallocated (no per-frame allocations)
  private padLive = false;
  /** Z02-b: a pad was seen (gamepadconnected / a probe): until then getGamepads() (a new array per call) runs 1×/s. */
  private padSeen = false;
  private padProbeT = 0;
  private padRaw: boolean[] = new Array<boolean>(NPAD).fill(false);
  private padPrev: boolean[] = new Array<boolean>(NPAD).fill(false);
  /** A chord partner pressed while View was held: its own meaning stays off until it is released. */
  private padSup: boolean[] = new Array<boolean>(NPAD).fill(false);
  /** Partner + View both held since the partner went down under View. */
  private chordOn: boolean[] = new Array<boolean>(NPAD).fill(false);
  private lg = blankPad();
  private lgPrev = blankPad();
  /** A live registered action binds this logical button in the current mode (refreshed every frame). */
  private padClaims = blankPad();
  private viewT = -1;
  private viewChord = false;
  private yT = -1;
  private yFired = false;
  private pulseGod = 0;
  private pulseExplode = 0;
  private pulseReset = 0;

  constructor() {
    window.addEventListener('gamepadconnected', () => {
      this.padSeen = true;
    });
    window.addEventListener('gamepaddisconnected', () => {
      this.padSeen = false;
    });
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

  // T8 hook (C08): hold INTERACT in a jet = eject (core triggers only give the press edge)
  /** A logical pad button is held right now (and not owned by a live registered action). */
  padDown(b: PadButton): boolean {
    return this.lgOn(b);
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
        // HEALTH-1025: two GATED actions may share a pad button (each owns it only while its when() is open; the
        // owners keep the gates exclusive: mayday radio while a mayday flies vs space-jump warp while a dive falls)
        if (o.spec.when && spec.when) continue;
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

  /** Some live action of the current mode binds this mouse button (the UI's orbit drag yields to it). Read on
   * pointerdown only. */
  mouseClaimed(button: number): boolean {
    const code = `Mouse${button}`;
    for (const a of this.keyIndex.get(code) ?? []) if (this.live(a)) return true;
    return false;
  }

  /** A live action documented on this phone slot is held right now (touch drive-by latch: FIRE / ALT down). */
  slotHeld(slot: HudSlot): boolean {
    for (const a of this.actionList) if (a.down && a.spec.touch === slot && this.inMode(a)) return true;
    return false;
  }

  /** The logical pad button is claimed by a live registered action (its core meaning is off). */
  padClaimed(b: PadButton): boolean {
    return this.padClaims[b];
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

  /**
   * The mode registered actions see (ASK-T7). The plane's walker (cabin, skydive, standing outside: mode still 'plane',
   * `walking` set by Game) is on foot, so actions registered for 'plane' (flight controls: jets' afterburner on pad A,
   * speed brake on B…) are off there and give the walker its buttons back (A sprint, B grab, RT jump, D-pad ←
   * window); actions registered for 'foot' work in the cabin as they do on the ground. 'all' actions are unaffected.
   */
  get actionMode(): PlayerMode {
    return this.walking && this.mode === 'plane' ? 'foot' : this.mode;
  }

  private inMode(a: ActionState): boolean {
    const m = a.spec.modes;
    return m === 'all' || m.includes(this.actionMode);
  }

  /** The action's own gate (spec.when) is open. A throwing gate counts as closed (reported once). */
  private gateOpen(a: ActionState): boolean {
    const w = a.spec.when;
    if (!w) return true;
    try {
      return !!w();
    } catch (err) {
      if (!this.whenErr.has(a.id)) {
        this.whenErr.add(a.id);
        reportError(`[input] action "${a.id}": when() threw`, err);
      }
      return false;
    }
  }

  /** The action can fire now: its mode is active, its gate is open and input is not blocked (or it is a menu action). */
  private live(a: ActionState): boolean {
    return this.inMode(a) && (this.enabled || !!a.spec.ui) && this.gateOpen(a);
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

  /** Every frame: which logical pad buttons live registered actions own (gates can open / close any time). */
  private refreshClaims(): void {
    const c = this.padClaims;
    for (let i = 0; i < PAD_BUTTONS.length; i++) c[PAD_BUTTONS[i]] = false;
    for (let i = 0; i < this.actionList.length; i++) {
      const a = this.actionList[i];
      const ps = a.spec.pad ?? NO_PAD;
      if (!ps.length || !this.live(a)) continue;
      for (let j = 0; j < ps.length; j++) c[ps[j]] = true;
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
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
      // T2 hook (G11): a release still counts when focus moved into a text box while the key was held (Tab / F1 open a
      // menu that focuses its search box: the key stayed "down" and the next press made no edge, so F1 failed once)
      if (!down && this.keys.delete(e.code)) for (const a of this.keyIndex.get(e.code) ?? []) this.sourceUp(a);
      return;
    }
    if (down) this.keys.add(e.code);
    else this.keys.delete(e.code);
    this.lastDevice = 'keyboard';
    // registered actions of the current mode first: a feature's key (Tab = god menu, F1 = Codex…) beats a core fallback
    const list = this.keyIndex.get(e.code);
    let claimed = false;
    if (list) {
      for (const a of list) {
        if (!this.inMode(a)) continue;
        if (!down) {
          this.sourceUp(a);
          continue;
        }
        if (!this.gateOpen(a)) continue;
        claimed = true;
        if (!e.repeat && !a.down) this.edgeDown(a, false);
      }
    }
    if (down && !e.repeat) {
      const plane = this.mode === 'plane';
      const car = this.mode === 'car';
      const bare = !e.ctrlKey && !e.metaKey && !e.altKey;
      switch (e.code) {
        case 'KeyX': this.press('explode'); break;
        case 'KeyR': this.press('reset'); break;
        case 'KeyC': this.press('camera'); break;
        case 'KeyF': this.press('interact'); break;
        case 'KeyN': this.press('map'); break;
        case 'Tab': if (!claimed && bare) this.press('godMenu'); break; // G01 registers Tab (god.menu)
        case 'F1': case 'Slash': if (!claimed && bare) this.press('codex'); break; // G11 registers them (god.codex)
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
    if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab', 'PageUp', 'PageDown', 'F1'].includes(e.code)) e.preventDefault(); // F1 = browser help
    else if ((claimed || e.code === 'Slash') && !e.ctrlKey && !e.metaKey && !e.altKey) e.preventDefault(); // '/' = Firefox quick find
    // Block browser shortcuts that fight flight controls (Ctrl+S/D/A…). Ctrl+W can't be blocked: =/- also work.
    if (this.mode === 'plane' && (e.ctrlKey || e.metaKey) && e.code !== 'KeyW') e.preventDefault();
  }

  /** Called once per rendered frame by the game. */
  update(dt: number): void {
    this.refreshClaims();
    this.merge(dt);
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

    this.pollGamepad(dt);

    const s = this.state;
    const t = this.touch;
    const p = this.pad;
    if (!this.enabled) {
      Object.assign(s, ZERO);
      return;
    }
    // look (consumed every frame, even when idle)
    s.brakeHold = false; // only the agent override sets it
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
      s.boost = p.boost; // U01: pad BOOST held = full power (jets read it as the afterburner)
    }
  }

  private pollGamepad(dt: number): void {
    if (!this.padSeen && !this.padLive) {
      this.padProbeT -= dt;
      if (this.padProbeT > 0) return;
      this.padProbeT = 1;
    }
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (let i = 0; i < pads.length; i++) {
      const g = pads[i];
      if (g && g.connected) {
        gp = g;
        break;
      }
    }
    if (gp) this.padSeen = true;
    const p = this.pad;
    if (!gp) {
      if (this.padLive) this.padGone();
      return;
    }
    this.padLive = true;
    const raw = this.padRaw;
    const prev = this.padPrev;
    let any = false;
    for (let i = 0; i < NPAD; i++) {
      prev[i] = raw[i];
      raw[i] = gp.buttons[i]?.pressed ?? false;
      if (raw[i] && !prev[i]) any = true;
    }
    if (any) this.padPresses++;

    // ── View = chord key: a D-pad / Y / X press while it is held is a chord (that button's own meaning stays off
    //    until it is released); View released with no chord within PAD_TAP_MS = GOD ──
    const V = PAD_CHORD_HOLD;
    if (raw[V] && !prev[V]) {
      this.viewT = 0;
      this.viewChord = false;
    }
    if (raw[V] && this.viewT >= 0) this.viewT += dt;
    for (let k = 0; k < PAD_CHORD_PARTNERS.length; k++) {
      const b = PAD_CHORD_PARTNERS[k];
      if (raw[b] && !prev[b] && raw[V]) {
        this.viewChord = true;
        this.chordOn[b] = true;
        this.padSup[b] = true;
      }
      if (!raw[b]) this.padSup[b] = this.chordOn[b] = false;
      else if (!raw[V]) this.chordOn[b] = false;
    }
    if (!raw[V] && prev[V]) {
      if (!this.viewChord && this.viewT >= 0 && this.viewT * 1000 < PAD_TAP_MS) this.pulseGod = 2;
      this.viewT = -1;
    }
    // ── Y: tap = EXPLODE (on release), held CONFIG.ui.longPressResetMs = RESET (fires while still held) ──
    const Y = 3;
    if (raw[Y] && !prev[Y] && !this.padSup[Y]) {
      this.yT = 0;
      this.yFired = false;
    }
    if (this.yT >= 0) {
      if (raw[Y] && !this.padSup[Y]) {
        this.yT += dt;
        if (!this.yFired && this.yT * 1000 >= CONFIG.ui.longPressResetMs) {
          this.yFired = true;
          this.pulseReset = 2;
        }
      } else {
        if (!this.yFired && !this.padSup[Y]) this.pulseExplode = 2;
        this.yT = -1;
      }
    }

    // ── logical states (pulses last 2 frames, so registered actions see a press AND a release) ──
    const L = this.lg;
    const LP = this.lgPrev;
    for (let i = 0; i < PAD_BUTTONS.length; i++) LP[PAD_BUTTONS[i]] = L[PAD_BUTTONS[i]];
    const rt = gp.buttons[PAD.UP]?.value ?? 0;
    const lt = gp.buttons[PAD.DOWN]?.value ?? 0;
    L.FIRE = raw[PAD.FIRE] && !this.padSup[PAD.FIRE]; // T2 hook (T2-N09): View + RB is the POWER chord
    L.ALT = raw[PAD.ALT] && !this.padSup[PAD.ALT]; // T2 hook (T2-N05): View + LB is the REWIND chord
    L.WHEEL = raw[PAD.WHEEL] && !this.padSup[PAD.WHEEL];
    L.BOOST = raw[PAD.BOOST];
    L.UP = rt > PAD_TRIGGER_ON;
    L.DOWN = lt > PAD_TRIGGER_ON;
    L.BRAKE = raw[PAD.BRAKE] && !this.padSup[PAD.BRAKE]; // T2 hook (T2-N18): View + B is the WARTABLE chord
    L.SPECIAL1 = raw[PAD.SPECIAL1] && !this.padSup[PAD.SPECIAL1];
    L.SPECIAL2 = raw[PAD.SPECIAL2] && !this.padSup[PAD.SPECIAL2];
    L.SPECIAL3 = raw[PAD.SPECIAL3] && !this.padSup[PAD.SPECIAL3];
    L.INTERACT = raw[PAD.INTERACT] && !this.padSup[PAD.INTERACT];
    L.HORN = raw[PAD.HORN];
    L.CAM = raw[PAD.CAM];
    L.PAUSE = raw[PAD.PAUSE];
    L.EXPLODE = this.pulseExplode > 0;
    L.RESET = this.pulseReset > 0;
    L.GOD = this.pulseGod > 0;
    L.MAP = this.chordOn[PAD.MAP - 100];
    L.CODEX = this.chordOn[PAD.CODEX - 100];
    L.SLOWMO = this.chordOn[PAD.SLOWMO - 100];
    L.DIRECTOR = this.chordOn[PAD.DIRECTOR - 100];
    L.BECOME = this.chordOn[PAD.BECOME - 100];
    L.AGAIN = this.chordOn[PAD.AGAIN - 100];
    L.REWIND = this.chordOn[PAD.REWIND - 100]; // T2 hook (T2-N05)
    L.POWER = this.chordOn[PAD.POWER - 100]; // T2 hook (T2-N09)
    L.WARTABLE = this.chordOn[PAD.WARTABLE - 100]; // T2 hook (T2-N18)
    if (this.pulseExplode > 0) this.pulseExplode--;
    if (this.pulseReset > 0) this.pulseReset--;
    if (this.pulseGod > 0) this.pulseGod--;

    // ── continuous fields per mode (a logical button a live registered action owns does not count here) ──
    const mode = this.mode;
    const plane = mode === 'plane';
    const walking = plane && this.walking;
    const generic = isGeneric(mode);
    const lx = this.padAxis(gp, 0);
    const ly = this.padAxis(gp, 1);
    const rx = this.padAxis(gp, 2);
    const ry = this.padAxis(gp, 3);
    // car: left stick steer, RT gas, LT brake, A turbo, B handbrake, L3 horn, right stick pushed back = look back
    p.steer = lx;
    p.throttle = rt;
    p.brake = lt;
    p.turbo = mode === 'car' && this.lgOn('BOOST');
    p.handbrake = mode === 'car' && this.lgOn('BRAKE');
    p.horn = mode === 'car' && this.lgOn('HORN');
    p.lookBack = mode === 'car' && ry > PAD_LOOK_BACK;
    // plane: left stick pitch / bank, right stick X rudder, RT / LT throttle (A = full power), B wheel brakes
    p.roll = lx;
    p.pitch = ly; // stick pulled back (+Y) = nose up
    p.yaw = plane && !walking ? rx : 0;
    p.throttleAxis = plane && !walking && this.lgOn('BOOST') ? 1 : rt - lt;
    p.planeBrake = plane && !walking && this.lgOn('BRAKE');
    // on foot (cabin / ground) and every part-4 mode: left stick move, right stick look, RT up / jump, LT down,
    // A boost / sprint, B grab
    p.moveX = lx;
    p.moveY = -ly;
    p.lookX = plane && !walking ? 0 : rx;
    p.lookY = ry;
    p.jump = walking && this.lgOn('UP');
    p.run = walking && this.lgOn('BOOST');
    p.grab = (walking || generic) && this.lgOn('BRAKE');
    p.up = this.padClaims.UP ? 0 : rt;
    p.down = this.padClaims.DOWN ? 0 : lt;
    p.boost = (generic || (plane && !walking)) && this.lgOn('BOOST');

    // ── core triggers (edges of unclaimed logical buttons) ──
    if (this.lgEdge('PAUSE')) this.press('pause');
    if (this.lgEdge('CAM')) this.press('camera');
    if (this.lgEdge('INTERACT')) this.press('interact');
    if (this.lgEdge('EXPLODE')) this.press('explode');
    if (this.lgEdge('RESET')) this.press('reset');
    if (this.lgEdge('MAP')) this.press('map');
    if (this.lgEdge('GOD')) this.press('godMenu');
    if (this.lgEdge('CODEX')) this.press('codex');
    if (mode === 'car') {
      if (this.lgEdge('SPECIAL1')) this.press('barrelLeft');
      if (this.lgEdge('SPECIAL2')) this.press('barrelRight');
      if (this.lgEdge('SPECIAL3')) this.press('lights');
    } else if (walking) {
      if (this.lgEdge('SPECIAL1')) this.press('window');
    } else if (plane) {
      if (this.lgEdge('SPECIAL1')) this.press('explodeMiddle');
      if (this.lgEdge('SPECIAL2')) this.press('explodeTail');
      if (this.lgEdge('SPECIAL3')) this.press('gear');
      if (this.lgEdge('FIRE')) this.press('engineNext'); // unarmed (an armed plane's FIRE belongs to the weapons)
      if (this.lgEdge('ALT')) this.press('switchTarget');
      if (this.lgEdge('BOOST')) this.press('airborne'); // Game: only from a standstill on the ground
    }

    // ── registered actions: their logical buttons ──
    for (let i = 0; i < this.actionList.length; i++) {
      const a = this.actionList[i];
      const ps = a.spec.pad;
      let on = false;
      if (ps) for (let j = 0; j < ps.length; j++) if (L[ps[j]]) on = true;
      if (on && !a.pad && this.live(a) && !a.down) this.edgeDown(a, false);
      a.pad = on;
      if (!on) this.sourceUp(a);
    }
    if (any || lx || ly || rx || ry || rt > 0.05 || lt > 0.05) this.lastDevice = 'gamepad';
  }

  /** The pad was unplugged: everything it held lets go. */
  private padGone(): void {
    this.padLive = false;
    Object.assign(this.pad, zero());
    this.padRaw.fill(false);
    this.padPrev.fill(false);
    this.padSup.fill(false);
    this.chordOn.fill(false);
    for (const b of PAD_BUTTONS) this.lg[b] = this.lgPrev[b] = false;
    this.viewT = this.yT = -1;
    this.pulseGod = this.pulseExplode = this.pulseReset = 0;
    for (const a of this.actionList) {
      a.pad = false;
      this.sourceUp(a);
    }
  }

  private padAxis(gp: Gamepad, i: number): number {
    const dz = CONFIG.input.gamepadDeadzone;
    const v = gp.axes[i] ?? 0;
    return Math.abs(v) < dz ? 0 : clamp((v - Math.sign(v) * dz) / (1 - dz), -1, 1);
  }

  /** Logical button held and not owned by a live registered action. */
  private lgOn(b: PadButton): boolean {
    return this.lg[b] && !this.padClaims[b];
  }

  /** Logical button went down this frame and no live registered action owns it. */
  private lgEdge(b: PadButton): boolean {
    return this.lg[b] && !this.lgPrev[b] && !this.padClaims[b];
  }
}
