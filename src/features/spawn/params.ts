import type { SpawnableDef } from '../../game/registry';

/**
 * G08 · Spawnable parameters (additive to Z00's SpawnableDef, T2-owned): a prefab declares `params` and the G06 editor
 * inspector (sliders / chips), the `put` / `kit` commands and the Spawn menu fill `SpawnAt.params` with them.
 * Numbers: `{ key, label, min, max, step, default }`; choices: `{ key, label, options, default }`. Keys are lowercase
 * words (the command language lowercases everything): `count`, `height`, `path`, `explosive`…
 */
export interface NumberParam {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  default: number;
  /** Unit shown after the value ('m', '%', '/min', 'm/s'…). */
  unit?: string;
}

export interface ChoiceParam {
  key: string;
  label: string;
  options: readonly string[];
  default: string;
}

export type ParamDef = NumberParam | ChoiceParam;
export type ParamValues = Record<string, number | string>;

declare module '../../game/registry' {
  interface SpawnableDef {
    /** G08: parameters (editor inspector sliders, `put … key value`, `kit <id> key=value`). Values arrive in SpawnAt.params. */
    params?: readonly ParamDef[];
  }
}

export const isChoice = (p: ParamDef): p is ChoiceParam => Array.isArray((p as ChoiceParam).options);

/** One value made valid for its def (numbers clamped + stepped, unknown choices → the default). */
export function cleanParam(p: ParamDef, v: unknown): number | string {
  if (isChoice(p)) {
    const s = String(v ?? '').toLowerCase().trim();
    if (p.options.includes(s)) return s;
    const hit = p.options.find((o) => o.startsWith(s) && s.length > 0);
    return hit ?? p.default;
  }
  let n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  if (!Number.isFinite(n)) return p.default;
  n = Math.max(p.min, Math.min(p.max, n));
  if (p.step > 0) n = Math.round((n - p.min) / p.step) * p.step + p.min;
  return Math.round(n * 1000) / 1000;
}

/** Every param of a def: given values (cleaned) over `base` over the defaults. */
export function resolveParams(def: SpawnableDef | null | undefined, given?: Record<string, unknown> | null, base?: Record<string, unknown> | null): ParamValues {
  const out: ParamValues = {};
  for (const p of def?.params ?? []) {
    const raw = given && given[p.key] !== undefined ? given[p.key] : base && base[p.key] !== undefined ? base[p.key] : p.default;
    out[p.key] = cleanParam(p, raw);
  }
  return out;
}

/**
 * Pull `key value` / `key=value` pairs for a def's params out of command words. Returns the words left over and the
 * values found (raw, cleaned by resolveParams later). A param key must be followed by a value it accepts.
 */
export function takeParamWords(def: SpawnableDef | null | undefined, words: readonly string[]): { rest: string[]; values: Record<string, string> } {
  const rest: string[] = [];
  const values: Record<string, string> = {};
  const defs = def?.params ?? [];
  if (!defs.length) return { rest: words.slice(), values };
  const find = (k: string) => defs.find((p) => p.key === k) ?? defs.find((p) => p.label.toLowerCase() === k);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const eq = w.indexOf('=');
    if (eq > 0) {
      const p = find(w.slice(0, eq));
      if (p) {
        values[p.key] = w.slice(eq + 1);
        continue;
      }
    }
    const p = find(w);
    const nx = words[i + 1];
    if (p && nx !== undefined && (isChoice(p) ? p.options.some((o) => o === nx || o.startsWith(nx)) : Number.isFinite(parseFloat(nx)))) {
      values[p.key] = nx;
      i++;
      continue;
    }
    rest.push(w);
  }
  return { rest, values };
}

/** "count 120 · height 6 m · path spiral" (the non-default ones first when `onlyChanged`). */
export function describeParams(def: SpawnableDef | null | undefined, v: ParamValues, onlyChanged = false): string {
  const parts: string[] = [];
  for (const p of def?.params ?? []) {
    const x = v[p.key];
    if (x === undefined) continue;
    if (onlyChanged && x === p.default) continue;
    parts.push(isChoice(p) ? `${p.key} ${x}` : `${p.key} ${x}${p.unit ? ` ${p.unit}` : ''}`);
  }
  return parts.join(' · ');
}

/** `key=value` words for a command line (every param, compact). */
export function paramWords(def: SpawnableDef | null | undefined, v: ParamValues): string {
  const parts: string[] = [];
  for (const p of def?.params ?? []) {
    const x = v[p.key];
    if (x === undefined || x === p.default) continue;
    parts.push(`${p.key}=${x}`);
  }
  return parts.join(' ');
}
