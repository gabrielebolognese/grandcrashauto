import { sanitizeLayout, type Layout, type LayoutObject, type Vec3 } from './Layout';

/**
 * G06 · Share codes. The layout is quantised (positions 5 cm, rotations 1°, scale 1 %), packed as varints with a
 * type-name table and positions delta-coded object to object (a wall of 40 barrels costs ~4 bytes each), then
 * `GL1-` + base64url(deflate-raw(bytes) + 1 checksum byte). `GL0-` = the same bytes without deflate (synchronous,
 * when a code is needed right now or the browser cannot compress). Version byte first: older codes keep loading.
 */

const VERSION = 1;
const P = 0.05; // m per position unit

class Writer {
  private buf = new Uint8Array(256);
  private n = 0;

  private room(k: number): void {
    if (this.n + k <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.n + k + 64));
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }

  byte(v: number): void {
    this.room(1);
    this.buf[this.n++] = v & 255;
  }

  /** Unsigned varint (< 2^53). */
  uv(v: number): void {
    v = Math.max(0, Math.floor(v));
    while (v >= 128) {
      this.byte((v % 128) | 128);
      v = Math.floor(v / 128);
    }
    this.byte(v);
  }

  /** Signed (zigzag) varint. */
  sv(v: number): void {
    v = Math.round(v);
    this.uv(v >= 0 ? v * 2 : -v * 2 - 1);
  }

  str(s: string): void {
    const b = new TextEncoder().encode(s);
    this.uv(b.length);
    this.room(b.length);
    this.buf.set(b, this.n);
    this.n += b.length;
  }

  bytes(): Uint8Array {
    return this.buf.slice(0, this.n);
  }
}

class Reader {
  private i = 0;
  constructor(private readonly b: Uint8Array) {}

  get done(): boolean {
    return this.i >= this.b.length;
  }

  byte(): number {
    if (this.i >= this.b.length) throw new Error('layout code ends too early');
    return this.b[this.i++];
  }

  uv(): number {
    let v = 0;
    let m = 1;
    for (let k = 0; k < 9; k++) {
      const c = this.byte();
      v += (c & 127) * m;
      if (!(c & 128)) return v;
      m *= 128;
    }
    throw new Error('bad varint');
  }

  sv(): number {
    const u = this.uv();
    return u % 2 ? -(u + 1) / 2 : u / 2;
  }

  str(): string {
    const n = this.uv();
    if (this.i + n > this.b.length) throw new Error('layout code ends too early');
    const s = new TextDecoder().decode(this.b.subarray(this.i, this.i + n));
    this.i += n;
    return s;
  }
}

const FLAG_ENV = 1;
const FLAG_START = 2;
const FLAG_EXTRAS = 4;
const O_ROT = 1;
const O_SCALE = 2;
const O_SCALE3 = 4;
const O_PARAMS = 8;
const O_GROUP = 16;

/** Layout → bytes (quantised). */
export function packLayout(l: Layout): Uint8Array {
  const w = new Writer();
  w.uv(VERSION);
  w.str(l.name.slice(0, 40));
  const a = l.world.anchor;
  w.sv(a.ax);
  w.sv(a.az);
  w.sv(a.ay * 10);
  w.uv(l.world.kind === 'flat' ? 1 : 0);
  if (l.world.kind === 'flat') w.str(l.world.flat ?? 'studio');
  w.sv(l.world.seed);
  const extras = l.extras && Object.keys(l.extras).length ? l.extras : null;
  w.uv((l.env ? FLAG_ENV : 0) | (l.start ? FLAG_START : 0) | (extras ? FLAG_EXTRAS : 0));
  if (l.env) {
    w.uv(Math.round(((l.env.hours % 24) + 24) % 24 * 100));
    w.str(l.env.weather ?? 'clear');
    w.uv(l.env.locked ? 1 : 0);
  }
  if (l.start) {
    w.str(l.start.playable);
    w.sv(l.start.p[0] / P);
    w.sv(l.start.p[1] / P);
    w.sv(l.start.p[2] / P);
    w.sv(l.start.yaw);
    w.uv(Math.round((l.start.speed ?? 0) * 10));
  }
  // type table, most used first (small indices)
  const freq = new Map<string, number>();
  for (const o of l.objects) freq.set(o.t, (freq.get(o.t) ?? 0) + 1);
  const types = [...freq.keys()].sort((x, y) => freq.get(y)! - freq.get(x)!);
  const idx = new Map(types.map((t, i) => [t, i]));
  w.uv(types.length);
  for (const t of types) w.str(t);
  w.uv(l.objects.length);
  let px = 0;
  let py = 0;
  let pz = 0;
  let pyaw = 0;
  for (const o of l.objects) {
    w.uv(idx.get(o.t)!);
    const qx = Math.round(o.p[0] / P);
    const qy = Math.round(o.p[1] / P);
    const qz = Math.round(o.p[2] / P);
    w.sv(qx - px);
    w.sv(qy - py);
    w.sv(qz - pz);
    px = qx;
    py = qy;
    pz = qz;
    const yaw = wrap(Math.round(o.r[0]));
    w.sv(wrap(yaw - pyaw));
    pyaw = yaw;
    const pitch = Math.round(o.r[1]);
    const roll = Math.round(o.r[2]);
    const s3 = Array.isArray(o.s);
    const su = s3 ? 1 : Math.round((o.s as number) * 100);
    let f = 0;
    if (pitch || roll) f |= O_ROT;
    if (s3) f |= O_SCALE3;
    else if (su !== 100) f |= O_SCALE;
    if (o.o && Object.keys(o.o).length) f |= O_PARAMS;
    if (o.g !== undefined) f |= O_GROUP;
    w.uv(f);
    if (f & O_ROT) {
      w.sv(pitch);
      w.sv(roll);
    }
    if (f & O_SCALE) w.uv(su);
    if (f & O_SCALE3) for (const v of o.s as Vec3) w.uv(Math.round(v * 100));
    if (f & O_PARAMS) w.str(JSON.stringify(o.o));
    if (f & O_GROUP) w.uv(o.g!);
  }
  if (extras) {
    const keys = Object.keys(extras);
    w.uv(keys.length);
    for (const k of keys) {
      w.str(k);
      w.str(extras[k]);
    }
  }
  return w.bytes();
}

/** Bytes → layout (ids renumbered 1..n). Throws on a broken code. */
export function unpackLayout(b: Uint8Array): Layout {
  const r = new Reader(b);
  const v = r.uv();
  if (v < 1 || v > VERSION) throw new Error(`layout code version ${v} is newer than this game`);
  const name = r.str();
  const ax = r.sv();
  const az = r.sv();
  const ay = r.sv() / 10;
  const kind = r.uv() === 1 ? 'flat' : 'earth';
  const flat = kind === 'flat' ? r.str() : undefined;
  const seed = r.sv();
  const flags = r.uv();
  const l: Layout = { v: 1, name, world: { kind, ...(flat ? { flat } : {}), seed, anchor: { ax, ay, az } }, objects: [] };
  if (flags & FLAG_ENV) {
    const hours = r.uv() / 100;
    const weather = r.str();
    const locked = r.uv() === 1;
    l.env = { hours, weather, locked };
  }
  if (flags & FLAG_START) {
    const playable = r.str();
    const p: Vec3 = [r.sv() * P, r.sv() * P, r.sv() * P];
    const yaw = r.sv();
    const speed = r.uv() / 10;
    l.start = { playable, p: [q3(p[0]), q3(p[1]), q3(p[2])], yaw, ...(speed ? { speed } : {}) };
  }
  const nt = r.uv();
  if (nt > 4096) throw new Error('bad type table');
  const types: string[] = [];
  for (let i = 0; i < nt; i++) types.push(r.str());
  const n = r.uv();
  if (n > 100000) throw new Error('too many objects');
  let px = 0;
  let py = 0;
  let pz = 0;
  let pyaw = 0;
  for (let i = 0; i < n; i++) {
    const t = types[r.uv()];
    if (t === undefined) throw new Error('bad type index');
    px += r.sv();
    py += r.sv();
    pz += r.sv();
    pyaw = wrap(pyaw + r.sv());
    const f = r.uv();
    let pitch = 0;
    let roll = 0;
    if (f & O_ROT) {
      pitch = r.sv();
      roll = r.sv();
    }
    let s: number | Vec3 = 1;
    if (f & O_SCALE) s = r.uv() / 100;
    if (f & O_SCALE3) s = [r.uv() / 100, r.uv() / 100, r.uv() / 100];
    const o: LayoutObject = { id: i + 1, t, p: [q3(px * P), q3(py * P), q3(pz * P)], r: [pyaw, pitch, roll], s };
    if (f & O_PARAMS) {
      try {
        const v2 = JSON.parse(r.str());
        if (v2 && typeof v2 === 'object') o.o = v2 as Record<string, unknown>;
      } catch {
        /* drop broken params */
      }
    }
    if (f & O_GROUP) o.g = r.uv();
    l.objects.push(o);
  }
  if (flags & FLAG_EXTRAS) {
    const k = r.uv();
    const ex: Record<string, string> = {};
    for (let i = 0; i < k; i++) {
      const key = r.str();
      ex[key] = r.str();
    }
    l.extras = ex;
  }
  const out = sanitizeLayout(l);
  if (!out) throw new Error('not a layout');
  return out;
}

function wrap(d: number): number {
  let v = ((d % 360) + 360) % 360;
  if (v > 180) v -= 360;
  return v;
}

function q3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function check(b: Uint8Array): number {
  let h = b.length & 255;
  for (let i = 0; i < b.length; i++) h = (h * 31 + b[i]) & 255;
  return h;
}

function withCheck(b: Uint8Array): Uint8Array {
  const o = new Uint8Array(b.length + 1);
  o.set(b);
  o[b.length] = check(b);
  return o;
}

function stripCheck(b: Uint8Array): Uint8Array {
  if (b.length < 2) throw new Error('layout code too short');
  const body = b.subarray(0, b.length - 1);
  if (check(body) !== b[b.length - 1]) throw new Error('layout code is damaged (checksum): copy it again');
  return body;
}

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

export const canCompress = (): boolean => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

/** GL0: synchronous, no deflate. */
export function encodeSync(l: Layout): string {
  return `GL0-${b64url(withCheck(packLayout(l)))}`;
}

/** GL1: deflated (falls back to GL0). */
export async function encode(l: Layout): Promise<string> {
  const bytes = packLayout(l);
  if (canCompress()) {
    try {
      return `GL1-${b64url(withCheck(await pipe(bytes, new CompressionStream('deflate-raw'))))}`;
    } catch {
      /* fall back */
    }
  }
  return `GL0-${b64url(withCheck(bytes))}`;
}

/** The code inside a pasted text / link (case kept), or null. */
export function codeOf(text: string): string | null {
  const m = /\b(GL[01]-[A-Za-z0-9_-]{4,})/.exec(String(text ?? ''));
  return m ? m[1] : null;
}

/** GL0 decodes synchronously (null for GL1 / broken). */
export function decodeSync(code: string): Layout | null {
  const c = codeOf(code);
  if (!c || !c.startsWith('GL0-')) return null;
  try {
    return unpackLayout(stripCheck(unb64url(c.slice(4))));
  } catch {
    return null;
  }
}

/** Any code (or a link with one) → layout. Throws with a readable reason. */
export async function decode(code: string): Promise<Layout> {
  const c = codeOf(code);
  if (!c) throw new Error('not a layout code (GL1-… / GL0-…)');
  let bytes = stripCheck(unb64url(c.slice(4)));
  if (c.startsWith('GL1-')) {
    if (!canCompress()) throw new Error('this browser cannot open GL1 codes');
    bytes = await pipe(bytes, new DecompressionStream('deflate-raw'));
  }
  return unpackLayout(bytes);
}
