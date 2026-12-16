import type { GameContext } from './contracts';
import { registry } from './registry';

/**
 * Pretty-printing of registerAgentState values (= gca.json().features): shared by the debug panel's
 * "Feature state" section and the `fstate` command. Nested objects become dotted paths (`pileup.size 0`),
 * {x,y,z} one token (`pos 12.5, 3, -40`), primitive arrays a short list, deeper levels clipped JSON. Owner: T1.
 */

export type StateTokClass = 'num' | 'str' | 'on' | 'off' | 'nil' | 'err' | 'list';

export interface StateTok {
  /** Dotted path inside the state ('' = the state itself is a primitive). */
  k: string;
  v: string;
  cls: StateTokClass;
}

const MAX_DEPTH = 3;
const MAX_STR = 40;
const MAX_TOKENS = 48;
const MAX_LIST = 8;

/** Flattens one value into tokens. Tokens are pooled per instance: read them before the next run(). */
export class StateFlattener {
  readonly toks: StateTok[] = [];
  /** Valid tokens in `toks` after run(). */
  n = 0;
  /** Tokens left out over the cap (a huge state shows "+N more"). */
  over = 0;

  run(v: unknown): this {
    this.n = 0;
    this.over = 0;
    if (v === null || v === undefined) this.push('', 'off · not ready', 'nil');
    else this.walk(v, '', 0);
    return this;
  }

  private push(k: string, v: string, cls: StateTokClass): void {
    if (this.n >= MAX_TOKENS) {
      this.over++;
      return;
    }
    const t = this.toks[this.n] ?? (this.toks[this.n] = { k: '', v: '', cls: 'num' });
    t.k = k;
    t.v = v;
    t.cls = cls;
    this.n++;
  }

  private walk(v: unknown, path: string, depth: number): void {
    if (v === null || v === undefined) return this.push(path, '—', 'nil');
    switch (typeof v) {
      case 'number':
        return this.push(path, fmtStateNum(v), 'num');
      case 'boolean':
        return this.push(path, v ? 'true' : 'false', v ? 'on' : 'off');
      case 'string':
        return this.push(path, clip(v), v.startsWith('error') ? 'err' : 'str');
      case 'bigint':
        return this.push(path, String(v), 'num');
      case 'function':
      case 'symbol':
        return;
      case 'object':
        break;
      default:
        return this.push(path, clip(String(v)), 'str');
    }
    if (v instanceof Set) return this.walk([...v], path, depth);
    if (v instanceof Map) return this.push(path, `Map(${v.size})`, 'list');
    if (Array.isArray(v)) {
      if (!v.length) return this.push(path, '[]', 'nil');
      if (v.every(isPrim)) {
        let s = '';
        const n = Math.min(v.length, MAX_LIST);
        for (let i = 0; i < n; i++) s += (i ? ', ' : '') + prim(v[i]);
        return this.push(path, clip(v.length > MAX_LIST ? `[${v.length}] ${s}, …` : `[${s}]`, MAX_STR + 12), 'list');
      }
      if (v.length > 3 || depth >= MAX_DEPTH) return this.push(path, `[${v.length} items]`, 'list');
      for (let i = 0; i < v.length; i++) this.walk(v[i], `${path}[${i}]`, depth + 1);
      return;
    }
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (!keys.length) return this.push(path, '{}', 'nil');
    if (isVec(o, keys)) {
      let s = '';
      for (let i = 0; i < keys.length; i++) s += (i ? ', ' : '') + fmtStateNum(o[keys[i]] as number);
      return this.push(path, s, 'num');
    }
    if (depth >= MAX_DEPTH) return this.push(path, clip(safeJson(o)), 'str');
    for (const k of keys) this.walk(o[k], path ? `${path}.${k}` : k, depth + 1);
  }
}

/** Integers as they are, others with 1–2 decimals (tiny ones in exponent form). */
export function fmtStateNum(n: number): string {
  if (Number.isInteger(n) || !Number.isFinite(n)) return String(n);
  const a = Math.abs(n);
  if (a >= 100) return n.toFixed(0);
  if (a >= 10) return String(+n.toFixed(1));
  if (a >= 0.01) return String(+n.toFixed(2));
  return n.toExponential(1);
}

/** JSON that never throws (cycles, BigInt, NaN): the Copy button and clipped deep levels. */
export function safeJson(v: unknown, indent?: number): string {
  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(
        v,
        (_k, x: unknown) => {
          if (typeof x === 'bigint') return String(x);
          if (typeof x === 'number' && !Number.isFinite(x)) return String(x);
          if (x && typeof x === 'object') {
            if (seen.has(x)) return '[ref]';
            seen.add(x);
          }
          return x;
        },
        indent,
      ) ?? String(v)
    );
  } catch (err) {
    return `error: ${(err as Error)?.message ?? err}`;
  }
}

/** Reads one agent state like registry.agentState() does (a throwing reader becomes "error: …"). */
export function readAgentState(read: (ctx: GameContext) => unknown, ctx: GameContext): unknown {
  try {
    return read(ctx);
  } catch (err) {
    return `error: ${(err as Error)?.message ?? err}`;
  }
}

/**
 * `fstate [filter]` · one line per feature state: "damage: hits 12 · reached 30 · …". The filter matches keys,
 * else paths inside the states (fstate pileup).
 */
export function featureStateText(args: string[], _raw: string, ctx: GameContext): string {
  const readers = registry.agentStateReaders();
  if (!readers.size) return 'no feature has registered an agent state yet (registerAgentState)';
  const f = args.join(' ').trim().toLowerCase();
  const fl = new StateFlattener();
  const L: string[] = [];
  for (const [key, r] of readers) {
    const keyHit = !f || key.toLowerCase().includes(f);
    fl.run(readAgentState(r.read, ctx));
    let s = '';
    for (let i = 0; i < fl.n; i++) {
      const t = fl.toks[i];
      if (!keyHit && !t.k.toLowerCase().includes(f)) continue;
      s += (s ? ' · ' : '') + (t.k ? `${t.k} ${t.v}` : t.v);
    }
    if (!s) continue;
    if (keyHit && fl.over) s += ` · +${fl.over} more`;
    L.push(`${key}: ${s}`);
  }
  return L.length ? L.join('\n') : `no feature state matches "${f}" (keys: ${[...readers.keys()].join(', ')})`;
}

const isPrim = (x: unknown) => x === null || x === undefined || (typeof x !== 'object' && typeof x !== 'function');
const prim = (x: unknown) => (typeof x === 'number' ? fmtStateNum(x) : x === null || x === undefined ? '—' : String(x));
const clip = (s: string, n = MAX_STR) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function isVec(o: Record<string, unknown>, keys: string[]): boolean {
  if (keys.length < 2 || keys.length > 3) return false;
  for (const k of keys) if ((k !== 'x' && k !== 'y' && k !== 'z') || typeof o[k] !== 'number') return false;
  return true;
}
