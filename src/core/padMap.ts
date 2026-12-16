import type { PadButton } from './Input';

/**
 * Z00/U01 · Logical gamepad buttons → physical indices of the W3C "standard" mapping
 * (0 A/Cross, 1 B/Circle, 2 X/Square, 3 Y/Triangle, 4 LB, 5 RB, 6 LT, 7 RT, 8 View/Select, 9 Menu/Start, 10 L3, 11 R3,
 * 12 D-pad up, 13 down, 14 left, 15 right). Values >= 100 are chords: View (8) held + button (value - 100).
 * Owner: T1. U01 finalises the table (see docs/part4/U01.md); features only ever name the logical button.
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
  EXPLODE: 3, // Y (tap; hold 0.6 s = reset, U01)
  RESET: 3, // Y held (U01 splits tap / hold)
  GOD: 8, // View (tap)
  MAP: 112, // View held + D-pad up
  CAM: 11, // R3
  SLOWMO: 114, // View held + D-pad left
  DIRECTOR: 115, // View held + D-pad right
  CODEX: 113, // View held + D-pad down
  PAUSE: 9, // Menu
};

/** Human label of a logical button for the keys list / Codex ("RB", "View+↑"). */
export function padLabel(b: PadButton): string {
  const NAMES = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'View', 'Menu', 'L3', 'R3', 'D↑', 'D↓', 'D←', 'D→'];
  const i = PAD[b];
  return i >= 100 ? `View+${NAMES[i - 100] ?? i - 100}` : NAMES[i] ?? String(i);
}
