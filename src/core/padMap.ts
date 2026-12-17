import type { PadButton } from './Input';

/**
 * Z00/U01 · Logical gamepad buttons → physical indices of the W3C "standard" mapping
 * (0 A/Cross, 1 B/Circle, 2 X/Square, 3 Y/Triangle, 4 LB, 5 RB, 6 LT, 7 RT, 8 View/Select, 9 Menu/Start, 10 L3, 11 R3,
 * 12 D-pad up, 13 down, 14 left, 15 right). Values >= 100 are chords: View (8) held + button (value - 100).
 * Owner: T1. Features only ever name the logical button; Input.pollGamepad turns the physical pad into logical states:
 *  - View is a chord key: View down opens a chord window; a D-pad / Y / X press while it is held is the chord (and that
 *    button's own meaning stays off until it is released); View released with no chord within PAD_TAP_MS = GOD.
 *  - Y: tap (released before CONFIG.ui.longPressResetMs) = EXPLODE, held that long = RESET (fires while still held).
 *
 * | Logical  | Pad          | Car / truck        | Plane / jet                              | Hero            | On foot      |
 * |----------|--------------|--------------------|------------------------------------------|-----------------|--------------|
 * | UP       | RT (analog)  | gas                | throttle +                               | fly up          | jump         |
 * | DOWN     | LT (analog)  | brake / reverse    | throttle −                               | fly down        | crouch       |
 * | FIRE     | RB           | fire               | fire; unarmed: explode next engine       | punch / ki      | fire         |
 * | ALT      | LB           | alt / aim          | lock; unarmed: switch part               | charge          | aim          |
 * | BOOST    | A            | turbo              | full power (jets: afterburner); stopped on the ground: AIRBORNE | boost | sprint |
 * | BRAKE    | B            | handbrake          | wheel brakes                             | grab / throw    | grab         |
 * | INTERACT | X            | enter / exit / flip| board / exit / walk                      | board / exit    | enter        |
 * | EXPLODE · RESET | Y tap · Y hold 0.6 s | explode · reset | explode · respawn                  | burst · reset   | self-destruct · reset |
 * | SPECIAL1/2/3 | D-pad ← → ↑ | barrel L / R / lights | middle / tail / gear                  | slam / blink / forms | –      |
 * | WHEEL    | D-pad ↓      | tap next weapon, hold wheel (every mode)                                                       |
 * | HORN     | L3           | horn               | –                                        | puppet          | –            |
 * | CAM      | R3           | camera             | camera                                   | camera          | 1st / 3rd    |
 * | GOD      | View tap     | god menu (every mode)                                                                          |
 * | MAP · SLOWMO · DIRECTOR · CODEX | View held + D-pad ↑ · ← · → · ↓                                         |
 * | BECOME · AGAIN | View held + Y · View held + X: Become quick list (G03) · spawn the last item again (G04) |
 * | REWIND   | View held + LB (held) | run the world backwards (T2-N05)                                                |
 * | POWER    | View held + RB | the last used god power: tap / hold (T2-N09 strings, T2-N07 portals…)                  |
 * | WARTABLE | View held + B  | enter / leave the war table (T2-N18)                                                  |
 * | PAUSE    | Menu         | pause                                                                                          |
 * Sticks: left = steer / pitch-roll / move; right = camera (car: pushed fully back = look back; planes: X = rudder).
 */
export const PAD: Record<PadButton, number> = {
  FIRE: 5, // RB
  ALT: 4, // LB
  WHEEL: 13, // D-pad down (tap = next weapon, hold = wheel)
  BOOST: 0, // A
  UP: 7, // RT (analog)
  DOWN: 6, // LT (analog)
  BRAKE: 1, // B
  SPECIAL1: 14, // D-pad left
  SPECIAL2: 15, // D-pad right
  SPECIAL3: 12, // D-pad up
  INTERACT: 2, // X
  HORN: 10, // L3
  EXPLODE: 3, // Y (tap)
  RESET: 3, // Y held 0.6 s
  GOD: 8, // View (tap, no chord)
  MAP: 112, // View held + D-pad up
  CAM: 11, // R3
  SLOWMO: 114, // View held + D-pad left
  DIRECTOR: 115, // View held + D-pad right
  CODEX: 113, // View held + D-pad down
  BECOME: 103, // View held + Y
  AGAIN: 102, // View held + X
  PAUSE: 9, // Menu
  REWIND: 104, // T2 hook (T2-N05): View held + LB = rewind (held)
  POWER: 105, // T2 hook (T2-N09): View held + RB = the last used god power (strings, portals, …)
  WARTABLE: 101, // T2 hook (T2-N18): View held + B = enter / leave the war table
};

/** Every logical button (fixed order: Input keeps per-button state in arrays indexed by it). */
export const PAD_BUTTONS = Object.keys(PAD) as PadButton[];

/** The chord key (View / Select). */
export const PAD_CHORD_HOLD = 8;
/** View released within this many ms with no chord = GOD (also the long-press of the WEAPON chip). */
export const PAD_TAP_MS = 450;
/** Buttons that form a chord with View held. */
export const PAD_CHORD_PARTNERS: readonly number[] = [12, 13, 14, 15, 3, 2, 4, 5, 1]; // T2 hook (T2-N05): + LB (REWIND); T2 hook (T2-N09): + RB (POWER); T2 hook (T2-N18): + B (WARTABLE)
/** Right stick pushed back this far (after the deadzone) = car look back. */
export const PAD_LOOK_BACK = 0.8;
/** Analog trigger value that counts as "pressed" for UP / DOWN bound to a press action. */
export const PAD_TRIGGER_ON = 0.5;

const NAMES = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'View', 'Menu', 'L3', 'R3', 'D↑', 'D↓', 'D←', 'D→'];

/** Human label of a logical button for the keys list / Codex ("RB", "View+D↑", "Y hold"). */
export function padLabel(b: PadButton): string {
  if (b === 'RESET') return 'Y hold';
  if (b === 'GOD') return 'View tap';
  const i = PAD[b];
  return i >= 100 ? `View+${NAMES[i - 100] ?? i - 100}` : NAMES[i] ?? String(i);
}
