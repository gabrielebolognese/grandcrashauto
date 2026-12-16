import type { ActionBinding, Input, PadButton } from '../../core/Input';
import { padLabel } from '../../core/padMap';
import type { CodexEntry } from '../../game/registry';

/**
 * G11 · Human names for physical keys (`e.code`, layout independent like U01: the user's Italian keyboard sees the
 * same physical spot) and the live key rows of a Codex page: for every id in `entry.actions`, the binding as
 * `input.bindings()` has it right now (a rebinding changes the page the next time it renders).
 */

const NAMES: Record<string, string> = {
  Mouse0: 'Left click', Mouse1: 'Middle click', Mouse2: 'Right click', WheelUp: 'Wheel up', WheelDown: 'Wheel down',
  Space: 'Space', Escape: 'Esc', Enter: 'Enter', NumpadEnter: 'Enter', Tab: 'Tab', Backspace: 'Backspace',
  Slash: '/', Backslash: '\\', BracketLeft: '[', BracketRight: ']', Backquote: '`', Minus: '-', Equal: '=',
  Comma: ',', Period: '.', Semicolon: ';', Quote: "'", IntlBackslash: '<',
  ShiftLeft: 'Shift', ShiftRight: 'Shift', ControlLeft: 'Ctrl', ControlRight: 'Ctrl', AltLeft: 'Alt', AltRight: 'Alt Gr',
  MetaLeft: 'Win', MetaRight: 'Win', CapsLock: 'Caps Lock', PageUp: 'Page Up', PageDown: 'Page Down', Home: 'Home',
  End: 'End', Insert: 'Ins', Delete: 'Del', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  NumpadAdd: 'Num +', NumpadSubtract: 'Num −', NumpadMultiply: 'Num ×', NumpadDivide: 'Num ÷', NumpadDecimal: 'Num .',
};

/** 'KeyQ' → 'Q', 'Digit1' → '1', 'Mouse0' → 'Left click', 'F1' → 'F1', 'Numpad4' → 'Num 4'. */
export function keyName(code: string): string {
  const n = NAMES[code];
  if (n) return n;
  if (code.startsWith('Key') && code.length === 4) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return `Num ${code.slice(6)}`;
  return code;
}

/** Keys of one binding without duplicates (ShiftLeft + ShiftRight = one "Shift"). */
export function keyNames(codes: readonly string[]): string[] {
  const out: string[] = [];
  for (const c of codes) {
    const n = keyName(c);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

export function padNames(pad: readonly PadButton[]): string[] {
  const out: string[] = [];
  for (const p of pad) {
    const n = padLabel(p);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** Phone slot names (HudSlot ids) in words. */
const SLOT_WORDS: Record<string, string> = {
  fire: 'FIRE (bottom right)', alt: 'ALT (above FIRE)', weapon: 'WEAPON chip', god: '☰ (top left)', map: 'MAP (top right)',
  chip: 'top-bar chip', context: 'pop-up button', r1: 'right column 1', r2: 'right column 2', r3: 'right column 3',
  r4: 'right column 4', r5: 'right column 5', r6: 'right column 6',
};
export const slotName = (s: string | undefined): string => (s ? SLOT_WORDS[s] ?? s : '');

export interface LiveRow {
  id: string;
  label: string;
  pc: string[];
  pad: string[];
  phone: string;
  hold: boolean;
  /** The id is not registered (feature off with ?no=, or not landed yet). */
  missing: boolean;
}

/** One row per `entry.actions` id, read from the live binding table. */
export function liveRows(entry: CodexEntry, input: Input): LiveRow[] {
  const ids = entry.actions ?? [];
  if (!ids.length) return [];
  const all = input.bindings();
  const out: LiveRow[] = [];
  for (const id of ids) {
    const b: ActionBinding | undefined = all.find((x) => x.id === id);
    if (!b) {
      out.push({ id, label: id, pc: [], pad: [], phone: '', hold: false, missing: true });
      continue;
    }
    out.push({ id, label: b.label, pc: keyNames(b.keys), pad: padNames(b.pad), phone: slotName(b.touch), hold: b.kind === 'hold', missing: false });
  }
  return out;
}

/** The first segment of a controls text ("W/S pitch · A/D bank" → "W/S pitch"). */
export function firstControl(text: string | undefined): string {
  const t = String(text ?? '').trim();
  if (!t || t === '-' || t === '–') return '';
  const i = t.indexOf(' · ');
  return (i > 0 ? t.slice(0, i) : t).trim();
}
