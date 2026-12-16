/**
 * G14 · Bookmark codes: `bm1.` + base64url(deflate-raw(JSON)) (CompressionStream), `bm0.` + base64url(JSON) where
 * compression is unavailable (or when a code is needed synchronously). The JSON is `{ v: 1, n: name, s: script,
 * t: unixSeconds }`: the script is plain gca commands, so a code is readable and editable once decoded.
 */

export interface BookmarkPayload {
  v: 1;
  /** Name shown on load ("Bookmark: <name>"). */
  n: string;
  /** The gca script that recreates the moment (lines separated by new lines or ";"). */
  s: string;
  /** When it was saved (unix seconds). */
  t: number;
}

/** Hard cap of a code (URLs stay shareable); the capture drops its least important lines first. */
export const MAX_CODE = 6000;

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

/** The synchronous, uncompressed form (bm0): always available, ~1.6× longer than bm1. */
export function encodeSync(p: BookmarkPayload): string {
  return `bm0.${b64url(new TextEncoder().encode(JSON.stringify(p)))}`;
}

/** The short form (bm1, deflate-raw) when the browser can compress, else bm0. */
export async function encode(p: BookmarkPayload): Promise<string> {
  if (canCompress()) {
    try {
      return `bm1.${b64url(await pipe(new TextEncoder().encode(JSON.stringify(p)), new CompressionStream('deflate-raw')))}`;
    } catch {
      /* fall back */
    }
  }
  return encodeSync(p);
}

/** The code inside a pasted link (`…#bm=<code>`, `…?bm=<code>`) or a bare code; null = no code in it. */
export function codeOf(text: string): string | null {
  const m = /\b(bm[01]\.[A-Za-z0-9_-]{4,})/.exec(String(text ?? ''));
  return m ? m[1] : null;
}

function payloadOf(raw: unknown): BookmarkPayload {
  const o = raw as Partial<BookmarkPayload> | null;
  if (!o || typeof o !== 'object' || typeof o.s !== 'string') throw new Error('not a bookmark');
  return { v: 1, n: String(o.n ?? 'Bookmark').slice(0, 80) || 'Bookmark', s: o.s, t: Number(o.t) || 0 };
}

/** bm0 decodes synchronously (null for bm1 or a broken code). */
export function decodeSync(code: string): BookmarkPayload | null {
  const c = codeOf(code);
  if (!c || !c.startsWith('bm0.')) return null;
  try {
    return payloadOf(JSON.parse(new TextDecoder().decode(unb64url(c.slice(4)))));
  } catch {
    return null;
  }
}

/** Any code (bm0 / bm1, or a link containing one) → its payload. Throws on a broken code. */
export async function decode(code: string): Promise<BookmarkPayload> {
  const c = codeOf(code);
  if (!c) throw new Error('not a bookmark code (bm0. / bm1.)');
  let bytes = unb64url(c.slice(4));
  if (c.startsWith('bm1.')) {
    if (!canCompress()) throw new Error('this browser cannot decompress bm1 codes');
    bytes = await pipe(bytes, new DecompressionStream('deflate-raw'));
  }
  return payloadOf(JSON.parse(new TextDecoder().decode(bytes)));
}
