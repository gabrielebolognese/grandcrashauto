/**
 * T2-N06 · Storyboard model (pure, no ctx): Board / Beat types, validation, share codes (`board:` + z / j +
 * base64url of deflate-raw / plain JSON), the `storyboard add` word parser and the seeded per-take jitter.
 * Every stored point is ABSOLUTE (x / z); converted to LOCAL at use.
 */

export const CAMS = ['auto', 'chase', 'flyby', 'orbit', 'wide', 'top', 'worm', 'witness', 'track', 'anticipation', 'static', 'hold'] as const;
export type BeatCam = (typeof CAMS)[number];
export const CAM_LABEL: Record<BeatCam, string> = {
  auto: '🎬 Auto', chase: '🚗 Chase', flyby: '✈ Flyby', orbit: '🔄 Orbit', wide: '🏞 Wide', top: '⬇ Top', worm: '🐛 Worm',
  witness: '📱 Witness', track: '➡ Track', anticipation: '⏳ Waiting lens', static: '📍 Static here', hold: '⏸ Hold previous',
};
export const TITLE_STYLES = ['trailer', 'neon', 'newsreel'] as const;
export type TitleStyle = (typeof TITLE_STYLES)[number];

/** WHERE: none = the command's own placement · at = ABSOLUTE point · ahead = N m along the setup heading · place = a phrase. */
export type Where = { k: 'none' } | { k: 'at'; ax: number; az: number } | { k: 'ahead'; d: number } | { k: 'place'; q: string };

/** A fixed camera (ABSOLUTE x / z, y = height, yaw / pitch radians, fov deg). */
export interface StaticCam {
  ax: number;
  y: number;
  az: number;
  yaw: number;
  pitch: number;
  fov: number;
}

export interface Beat {
  /** Story time (s) from ACTION. */
  t: number;
  /** Length (story s). */
  dur: number;
  /** gca command(s) ('' = a pure title / camera beat). `{at}` → `at X Z`, `{x}` `{z}` → the WHERE point. */
  cmd: string;
  where: Where;
  cam: BeatCam;
  /** Framing radius (m) for the camera; 0 = guessed from the command. */
  r?: number;
  title?: string;
  style?: TitleStyle;
  /** Time scale held for the beat (0.05–1). */
  slow?: number;
  /** ± metres on WHERE (and ± 0.3 s) per take. */
  jitter?: number;
  /** The next beat waits for the first impact after this one (timeout dur + 5 s). */
  impact?: boolean;
  /** cam static: the pose you had when you added it. */
  pose?: StaticCam;
  /** Short label on the card (defaults to the command). */
  label?: string;
}

export interface BoardSetup {
  /** Place: ABSOLUTE point (resolved when set), its name for the card. */
  ax?: number;
  az?: number;
  name?: string;
  /** Arrival: 'ground' | metres | 'meteor'. */
  alt?: string;
  /** Become this playable (plane.jumbo, foot, car…). */
  as?: string;
  /** Compass heading (deg, 0 = north); 'ahead N' WHERE points run along it. */
  heading?: number;
  /** Hour 0–24. */
  time?: number;
  weather?: string;
}

export interface Board {
  v: 1;
  name: string;
  setup: BoardSetup;
  beats: Beat[];
}

export const MAX_BEATS = 24;
export const MAX_LEN = 60;
export const MAX_BOARDS = 20;
export const MAX_CODE = 2048;

const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v !== '' && Number.isFinite(+v) ? +v : d);
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');
const r1 = (v: number) => Math.round(v * 10) / 10;

export function emptyBoard(name = 'My trailer'): Board {
  return { v: 1, name, setup: {}, beats: [] };
}

export function isCam(s: string): s is BeatCam {
  return (CAMS as readonly string[]).includes(s);
}

/** Total story length (s): the end of the last beat. */
export function boardLength(b: Board): number {
  let e = 0;
  for (const x of b.beats) e = Math.max(e, x.t + x.dur);
  return e;
}

export function sortBeats(b: Board): void {
  b.beats.sort((a, c) => a.t - c.t);
}

function validWhere(w: unknown): Where {
  const o = w as Partial<{ k: string; ax: unknown; az: unknown; d: unknown; q: unknown }> | null;
  if (!o || typeof o !== 'object') return { k: 'none' };
  if (o.k === 'at') {
    const ax = num(o.ax, NaN);
    const az = num(o.az, NaN);
    return Number.isFinite(ax) && Number.isFinite(az) ? { k: 'at', ax: Math.round(ax), az: Math.round(az) } : { k: 'none' };
  }
  if (o.k === 'ahead') return { k: 'ahead', d: clamp(Math.round(num(o.d, 200)), -20000, 20000) };
  if (o.k === 'place' && typeof o.q === 'string' && o.q.trim()) return { k: 'place', q: o.q.trim().slice(0, 60) };
  return { k: 'none' };
}

function validPose(p: unknown): StaticCam | undefined {
  const o = p as Partial<Record<keyof StaticCam, unknown>> | null;
  if (!o || typeof o !== 'object') return undefined;
  const v = { ax: num(o.ax, NaN), y: num(o.y, NaN), az: num(o.az, NaN), yaw: num(o.yaw, 0), pitch: num(o.pitch, 0), fov: clamp(num(o.fov, 55), 10, 120) };
  if (!Number.isFinite(v.ax + v.y + v.az)) return undefined;
  return { ax: r1(v.ax), y: r1(v.y), az: r1(v.az), yaw: Math.round(v.yaw * 1000) / 1000, pitch: Math.round(v.pitch * 1000) / 1000, fov: Math.round(v.fov) };
}

/** Anything (a decoded code, an old save) → a clean board (clamped, ≤ 24 beats, ≤ 60 s). */
export function validate(raw: unknown): Board {
  const o = (raw ?? {}) as Partial<Board> & { setup?: Partial<Record<keyof BoardSetup, unknown>> };
  const b = emptyBoard(str(o.name, 60) || 'Untitled');
  const s = o.setup ?? {};
  const ax = num(s.ax, NaN);
  const az = num(s.az, NaN);
  if (Number.isFinite(ax) && Number.isFinite(az)) {
    b.setup.ax = Math.round(ax);
    b.setup.az = Math.round(az);
  }
  if (str(s.name, 60)) b.setup.name = str(s.name, 60);
  if (str(s.alt, 12)) b.setup.alt = str(s.alt, 12);
  if (str(s.as, 40)) b.setup.as = str(s.as, 40);
  if (Number.isFinite(num(s.heading, NaN))) b.setup.heading = ((Math.round(num(s.heading, 0)) % 360) + 360) % 360;
  if (Number.isFinite(num(s.time, NaN))) b.setup.time = clamp(r1(num(s.time, 12)), 0, 24);
  if (str(s.weather, 16)) b.setup.weather = str(s.weather, 16);
  const beats = Array.isArray(o.beats) ? o.beats : [];
  for (const x of beats.slice(0, MAX_BEATS)) {
    const q = x as Partial<Record<keyof Beat, unknown>>;
    if (!q || typeof q !== 'object') continue;
    const cam = str(q.cam, 16);
    const beat: Beat = {
      t: clamp(r1(num(q.t, 0)), 0, MAX_LEN),
      dur: clamp(r1(num(q.dur, 3)), 0.3, 20),
      cmd: str(q.cmd, 300),
      where: validWhere(q.where),
      cam: isCam(cam) ? cam : 'auto',
    };
    if (num(q.r, 0) > 0) beat.r = clamp(Math.round(num(q.r, 0)), 3, 2000);
    if (str(q.title, 80)) beat.title = str(q.title, 80);
    const st = str(q.style, 12);
    if ((TITLE_STYLES as readonly string[]).includes(st)) beat.style = st as TitleStyle;
    if (num(q.slow, 0) > 0 && num(q.slow, 1) < 1) beat.slow = clamp(Math.round(num(q.slow, 1) * 100) / 100, 0.05, 1);
    if (num(q.jitter, 0) > 0) beat.jitter = clamp(Math.round(num(q.jitter, 0)), 0, 500);
    if (q.impact === true || q.impact === 1) beat.impact = true;
    const pose = validPose(q.pose);
    if (pose) beat.pose = pose;
    if (str(q.label, 40)) beat.label = str(q.label, 40);
    if (beat.t + beat.dur > MAX_LEN) beat.dur = Math.max(0.3, MAX_LEN - beat.t);
    b.beats.push(beat);
  }
  sortBeats(b);
  return b;
}

// ─────────────────────────────── share codes ───────────────────────────────
function b64url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(s: string): Uint8Array {
  let t = s.replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  const bin = atob(t);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const out = new Blob([copy.buffer]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

const canCompress = (): boolean => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

/** Compact JSON (defaults dropped). */
export function toJson(b: Board): string {
  return JSON.stringify(b, (k, v) => (k === 'where' && v?.k === 'none' ? undefined : v));
}

/** `board:j…` (plain JSON, synchronous, always works). */
export function encodeSync(b: Board): string {
  return `board:j${b64url(new TextEncoder().encode(toJson(b)))}`;
}

/** `board:z…` (deflate-raw) when the browser compresses, else `board:j…`. */
export async function encode(b: Board): Promise<string> {
  if (canCompress()) {
    try {
      return `board:z${b64url(await pipe(new TextEncoder().encode(toJson(b)), new CompressionStream('deflate-raw')))}`;
    } catch {
      /* fall back */
    }
  }
  return encodeSync(b);
}

/** The code inside a pasted link (`?board=…`, `#board=…`) or a bare code. */
export function codeOf(text: string): string | null {
  const m = /board[:=]([zj][A-Za-z0-9_-]{8,})/.exec(String(text ?? ''));
  return m ? `board:${m[1]}` : null;
}

/** `board:j…` decodes synchronously (null for a z code or a broken one). */
export function decodeSync(text: string): Board | null {
  const c = codeOf(text);
  if (!c || c[6] !== 'j') return null;
  try {
    return validate(JSON.parse(new TextDecoder().decode(unb64url(c.slice(7)))));
  } catch {
    return null;
  }
}

export async function decode(text: string): Promise<Board> {
  const c = codeOf(text);
  if (!c) throw new Error('not a board code (board:…)');
  let bytes = unb64url(c.slice(7));
  if (c[6] === 'z') {
    if (!canCompress()) throw new Error('this browser cannot decompress board:z codes');
    bytes = await pipe(bytes, new DecompressionStream('deflate-raw'));
  }
  return validate(JSON.parse(new TextDecoder().decode(bytes)));
}

// ─────────────────────────────── jitter (seeded per take) ───────────────────────────────
/** Deterministic 0..1 from (take, beat, salt). */
export function rnd(take: number, beat: number, salt: number): number {
  let h = (take * 374761393 + beat * 668265263 + salt * 2246822519) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// ─────────────────────────────── `storyboard add` words ───────────────────────────────
/** Words after the command string of `storyboard add <t> "<cmd>" [cam K] [dur S] [title "T"] [style S] [slow F] [where …] [impact] [jitter N] [r R]`. */
export function parseBeatOpts(words: string[], beat: Beat): string | null {
  for (let i = 0; i < words.length; i++) {
    const w = words[i].toLowerCase();
    const next = words[i + 1];
    const n = next !== undefined ? Number(next) : NaN;
    if (w === 'cam' || w === 'camera') {
      const k = (next ?? '').toLowerCase();
      if (!isCam(k)) return `error: cam ${CAMS.join('|')}`;
      beat.cam = k;
      i++;
    } else if (isCam(w)) beat.cam = w;
    else if (w === 'dur' || w === 'for') {
      if (!Number.isFinite(n)) return 'error: dur <seconds>';
      beat.dur = clamp(n, 0.3, 20);
      i++;
    } else if (w === 'title') {
      if (next === undefined) return 'error: title "TEXT"';
      beat.title = next.slice(0, 80);
      i++;
    } else if (w === 'style') {
      const s = (next ?? '').toLowerCase();
      if (!(TITLE_STYLES as readonly string[]).includes(s)) return `error: style ${TITLE_STYLES.join('|')}`;
      beat.style = s as TitleStyle;
      i++;
    } else if (w === 'slow') {
      if (!(n > 0 && n <= 1)) return 'error: slow 0.05–1';
      beat.slow = n < 1 ? Math.max(0.05, n) : undefined;
      i++;
    } else if (w === 'jitter') {
      if (!Number.isFinite(n)) return 'error: jitter <metres>';
      beat.jitter = clamp(Math.round(n), 0, 500);
      i++;
    } else if (w === 'r' || w === 'radius') {
      if (!(n > 0)) return 'error: r <metres>';
      beat.r = clamp(n, 3, 2000);
      i++;
    } else if (w === 'impact') beat.impact = true;
    else if (w === 'label') {
      if (next === undefined) return 'error: label "TEXT"';
      beat.label = next.slice(0, 40);
      i++;
    } else if (w === 'where' || w === 'at' || w === 'ahead' || w === 'here') {
      // where ahead 300 | where at X Z | where <place words…> | at X Z | ahead N | here (handled by the caller)
      let j = w === 'where' ? i + 1 : i;
      const k = (words[j] ?? '').toLowerCase();
      if (k === 'ahead') {
        const d = Number(words[j + 1]);
        if (!Number.isFinite(d)) return 'error: where ahead <metres>';
        beat.where = { k: 'ahead', d };
        j += 1;
      } else if (k === 'at' && Number.isFinite(Number(words[j + 1])) && Number.isFinite(Number(words[j + 2]))) {
        beat.where = { k: 'at', ax: Math.round(Number(words[j + 1])), az: Math.round(Number(words[j + 2])) };
        j += 2;
      } else if (k === 'here') {
        beat.where = { k: 'place', q: '@here' };
      } else if (k === 'none' || k === 'off') {
        beat.where = { k: 'none' };
      } else {
        // a place phrase: everything up to the next option word
        const start = k === 'at' ? j + 1 : j;
        let e = start;
        while (e < words.length && !OPT_WORDS.has(words[e].toLowerCase())) e++;
        const q = words.slice(start, e).join(' ').trim();
        if (!q) return 'error: where ahead N | at X Z | here | <place>';
        beat.where = { k: 'place', q };
        j = e - 1;
      }
      i = j;
    } else return `error: what is "${words[i]}"? (cam K · dur S · title "T" · style trailer|neon|newsreel · slow F · where ahead N|at X Z|<place> · impact · jitter N · r R)`;
  }
  return null;
}

const OPT_WORDS = new Set(['cam', 'camera', ...CAMS, 'dur', 'for', 'title', 'style', 'slow', 'jitter', 'r', 'radius', 'impact', 'label', 'where']);

/** Splits a raw command line into words, keeping "quoted strings" (and their case) as one word. */
export function splitQuoted(raw: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** A one-line description of a beat for lists / cards. */
export function beatText(b: Beat): string {
  const what = b.label || b.cmd || (b.title ? `“${b.title}”` : 'camera');
  return `${b.t.toFixed(1)} s · ${what} · ${b.cam}${b.slow ? ` · slow ${b.slow}` : ''}${b.impact ? ' · ⏳impact' : ''}`;
}
