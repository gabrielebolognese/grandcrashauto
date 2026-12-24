/**
 * FR-0031 · the replay file ("tape"): a stream of records, each
 *
 *   u32 MAGIC · u32 kind · u32 jsonBytes · u32 binBytes · JSON (utf-8, padded to 8) · binary (padded to 8)
 *
 * (little-endian). The JSON names what the record defines / changes; bulk numbers (vertex buffers, matrices, pixels)
 * sit in the binary part, at offsets the JSON gives (all multiples of 8, so typed-array views are aligned).
 * Record kinds: HEAD (once: what was recorded and how) · TICK (one or more per simulation tick; the last one of a tick
 * has `e: 1`) · END (totals). The recorder gzips the stream on disk; the page never sees the compression.
 * Sections of a TICK are applied in this order: str · tex · buf · geo · cell · mat · obj · ou · mx · show · hide · rest.
 */
export const TAPE_MAGIC = 0x31505447; // "GTP1"
export const TAPE_VERSION = 1;
export const KIND_HEAD = 1;
export const KIND_TICK = 2;
export const KIND_END = 3;

/** A typed-array constructor name ("Float32Array"). */
export type ArrName = string;

export interface TexDef {
  id: number;
  /** data = a typed array (DataTexture, a render target read back) · canvas = RGBA8 pixels of an image / canvas · cube = 6 faces. */
  k: 'data' | 'canvas' | 'cube';
  /** Cube: per face its pixels (c = 1: RGBA8 read from an image, else the face's own typed array). */
  faces?: { off: number; n: number; a: ArrName; c: 0 | 1 }[];
  /**
   * Cube read back from the GPU (three's prefiltered environment map is a cube render target with one mip level per
   * roughness step): mip levels; `faces` then holds level 0's six faces, level 1's six, … as RGBA Float32.
   */
  lv?: number;
  w: number;
  h: number;
  a: ArrName;
  off: number;
  /** Elements. */
  n: number;
  /** Texture parameters (format, type, filters, wrap, colorSpace, flipY, …); absent = pixels only (an update). */
  p?: Record<string, unknown>;
}

export interface BufDef {
  id: number;
  /** New buffer: its array type, total elements and what it is. Absent = an update of [s, s + c). */
  a?: ArrName;
  n?: number;
  /** itemSize · normalized · instanced (meshPerAttribute, 0 = not) · interleaved stride (0 = a plain attribute) · raw array. */
  sz?: number;
  nm?: boolean;
  ins?: number;
  il?: number;
  raw?: boolean;
  gt?: number;
  off: number;
  /** First element and element count of the data in the binary part. */
  s: number;
  c: number;
}

export interface AttrRef {
  b: number;
  /** Interleaved: [itemSize, offset, normalized ? 1 : 0]. */
  il?: [number, number, number];
}

export interface GeoDef {
  id: number;
  /** New geometry: attributes and index. Absent = an update of the fields below. */
  at?: Record<string, AttrRef>;
  ix?: number | null;
  /** Flat groups: start, count, materialIndex … */
  gr?: number[];
  dr?: [number, number];
  /** InstancedBufferGeometry.instanceCount (-1 = unlimited). */
  ic?: number;
  /** Bounding sphere x, y, z, r (null = three computes it). */
  bs?: number[] | null;
}

/** An encoded uniform / material value (see codec in Recorder.ts / Player.ts). */
export type Enc = number | boolean | string | null | { [k: string]: unknown };

export interface CellDef {
  id: number;
  v: Enc;
}

export interface MatDef {
  id: number;
  /** New material: its three type. Absent = changed parameters only. */
  type?: string;
  p?: Record<string, Enc>;
  /** ShaderMaterial uniforms: name → cell id. */
  u?: Record<string, number>;
  /** A built-in material patched by onBeforeCompile: string ids of the patched sources, the uniforms it added, its cache key. */
  sh?: { vs: number; fs: number; x: Record<string, number>; ck: number };
}

export interface ObjDef {
  id: number;
  /** New object: mesh | inst | skin | points | line | lseg | lloop | sprite. Absent = an update. */
  k?: string;
  g?: number;
  m?: number | number[];
  /** 1 castShadow · 2 receiveShadow · 4 frustumCulled. */
  f?: number;
  ro?: number;
  ly?: number;
  /** InstancedMesh: count, instanceMatrix / instanceColor buffers (-1 = none). */
  n?: number;
  im?: number;
  ic?: number;
  /** SkinnedMesh: bone-matrix buffer, bind matrix, its inverse, bind mode. */
  sk?: { b: number; bm: number[]; bi: number[]; mode: string };
  /** customDepthMaterial (-1 = none). */
  cd?: number;
  /** Sprite centre. */
  sc?: [number, number];
  /** Who made it (perf owner), for the report. */
  ow?: string;
}

export interface LightDef {
  id: number;
  k?: string;
  /** See LIGHT_FIELDS in Recorder.ts. */
  s: number[];
}

export interface TickJson {
  i: number;
  /** Last record of this tick. */
  e?: 1;
  str?: [number, string][];
  tex?: TexDef[];
  buf?: BufDef[];
  geo?: GeoDef[];
  cell?: CellDef[];
  mat?: MatDef[];
  obj?: ObjDef[];
  ou?: ObjDef[];
  /** World matrices: n ids (Uint32) at off, then n × 16 floats at off2. */
  mx?: { n: number; off: number; off2: number };
  show?: number[];
  hide?: number[];
  /** Geometries / buffers nothing uses any more. */
  free?: number[];
  li?: LightDef[];
  /** Objects that ride on the camera: [id, 1 = at the camera · 2 = follows its X/Z]. */
  ride?: [number, number][];
  /** Uniform cells that carry the camera: [cell id, kind] (CAM_* in Recorder.ts). */
  cb?: [number, number][];
  /** Scene state (fog, background, environment, exposure, bloom) when it changed. */
  sc?: Record<string, Enc>;
  /** Main camera: px py pz qx qy qz qw fov near far. */
  cam?: number[];
  /** The extra film cameras of the take, same layout. */
  cams?: Record<string, number[]>;
  /** What the player controlled: x y z vx vy vz yaw (local), and the floating origin's offset x, z. */
  sub?: number[];
  org?: [number, number];
  /** FR-0031-b · the frame of what the player controlled (its body, not its heading): px py pz qx qy qz qw (local). */
  sf?: number[];
  /**
   * FR-0031-b · camera mounts in that frame, written when they change: cockpit eye x y z · wing camera x y z · the point
   * the wing camera looks at x y z · cockpit lens · wing lens (degrees, designed for 16:9).
   */
  mt?: number[];
  /**
   * FR-0031-b · hot air over blasts, before any camera: chroma (the lens split of a blast wave), the fx clock, then per
   * source x y z (local) · radius (m) · weight (< 0 = a shock ring of that strength). [0, t] = it ended.
   */
  heat?: number[];
  /** FR-0031-b · the picture-in-picture views the take's frame showed ([] = they ended). */
  pip?: PipDef[];
}

/** One picture-in-picture view of a tick (the live feeds' inset, the multicam wall's quadrants). */
export interface PipDef {
  /** Render slot 0..3, -1 = a copy of the main frame. */
  s: number;
  /** Its camera: px py pz qx qy qz qw fov (local). */
  c: number[];
  /** Rectangle as fractions of the take's frame: x y w h (origin top-left). */
  r: number[];
  /** weak · alpha · look · radius · border (fractions of the frame height) · flash · far (m) · render scale. */
  v: number[];
  /** Border colour (linear). */
  k: number[];
  /** The take refreshed this view's picture on this tick (0 = it held the last one). */
  f: 0 | 1;
}

export interface TapeHead {
  version: number;
  /** Seconds per tick, ticks expected (0 = open end). */
  tickS: number;
  ticks: number;
  game: number | string;
  build: string;
  quality: string;
  /** Free-form: the take's name, scene, seed, fps, size. */
  take: Record<string, unknown>;
  /** Ground heights around the action: n × n samples, `step` m apart, first sample at ABSOLUTE x0, z0 (binary part, Float32). */
  ground: { n: number; step: number; x0: number; z0: number; off: number } | null;
}

export interface TapeRecord {
  kind: number;
  json: unknown;
  bin: Uint8Array<ArrayBuffer>;
}

const pad8 = (n: number): number => (n + 7) & ~7;
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Builds one record: put() copies bulk data NOW (the game changes its arrays next tick), finish() wraps it. */
export class TapeWriter {
  private bin = new Uint8Array(1 << 22);
  private n = 0;

  /** Bytes of bulk data in the open record. */
  get size(): number {
    return this.n;
  }

  /** Copy `byteLen` bytes of a typed array (from `byteStart`) → its offset in the record's binary part. */
  put(src: ArrayBufferView, byteStart = 0, byteLen = src.byteLength - byteStart): number {
    const off = pad8(this.n);
    const end = off + byteLen;
    if (end > this.bin.length) {
      let cap = this.bin.length * 2;
      while (cap < end) cap *= 2;
      const grown = new Uint8Array(cap);
      grown.set(this.bin.subarray(0, this.n));
      this.bin = grown;
    }
    if (off > this.n) this.bin.fill(0, this.n, off);
    this.bin.set(new Uint8Array(src.buffer as ArrayBuffer, src.byteOffset + byteStart, byteLen), off);
    this.n = end;
    return off;
  }

  finish(kind: number, json: unknown): Uint8Array<ArrayBuffer> {
    const j = enc.encode(JSON.stringify(json));
    const jl = pad8(j.length);
    const bl = pad8(this.n);
    const out = new Uint8Array(16 + jl + bl);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, TAPE_MAGIC, true);
    dv.setUint32(4, kind, true);
    dv.setUint32(8, j.length, true);
    dv.setUint32(12, this.n, true);
    out.set(j, 16);
    out.set(this.bin.subarray(0, this.n), 16 + jl);
    this.n = 0;
    // a huge snapshot must not keep its scratch space for the whole take
    if (this.bin.length > 1 << 26) this.bin = new Uint8Array(1 << 22);
    return out;
  }
}

/** Reads records off a byte stream, one at a time (the stream is pulled only as far as the next record). */
export class TapeReader {
  private chunks: Uint8Array[] = [];
  private have = 0;
  private done = false;
  /** Bytes read so far. */
  bytes = 0;

  constructor(private readonly src: ReadableStreamDefaultReader<Uint8Array>) {}

  private async need(n: number): Promise<boolean> {
    while (this.have < n && !this.done) {
      const { value, done } = await this.src.read();
      if (done) this.done = true;
      else if (value && value.length) {
        this.chunks.push(value);
        this.have += value.length;
        this.bytes += value.length;
      }
    }
    return this.have >= n;
  }

  private take(n: number): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const c = this.chunks[0];
      const k = Math.min(c.length, n - o);
      out.set(k === c.length ? c : c.subarray(0, k), o);
      o += k;
      if (k === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    this.have -= n;
    return out;
  }

  /** The next record, or null at the end of the stream. */
  async next(): Promise<TapeRecord | null> {
    if (!(await this.need(16))) {
      if (this.have > 0) throw new Error('the replay file ends in the middle of a record');
      return null;
    }
    const h = new DataView(this.take(16).buffer);
    if (h.getUint32(0, true) !== TAPE_MAGIC) throw new Error('not a Grand Crash Auto replay file (or it is damaged)');
    const kind = h.getUint32(4, true);
    const jn = h.getUint32(8, true);
    const bn = h.getUint32(12, true);
    if (!(await this.need(pad8(jn) + pad8(bn)))) throw new Error('the replay file ends in the middle of a record');
    const jb = this.take(pad8(jn));
    const json: unknown = JSON.parse(dec.decode(jb.subarray(0, jn)));
    const bin = this.take(pad8(bn));
    return { kind, json, bin };
  }

  cancel(): void {
    this.done = true;
    this.chunks.length = 0;
    this.have = 0;
    void this.src.cancel().catch(() => {});
  }
}

/** A HEAD record with its JSON changed (a live tape learns its length only when it ends). Other records come back as they are. */
export function patchHead(rec: Uint8Array<ArrayBuffer>, change: (h: TapeHead) => void): Uint8Array<ArrayBuffer> {
  const dv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
  if (rec.length < 16 || dv.getUint32(0, true) !== TAPE_MAGIC || dv.getUint32(4, true) !== KIND_HEAD) return rec;
  const jn = dv.getUint32(8, true);
  const bn = dv.getUint32(12, true);
  const head = JSON.parse(dec.decode(rec.subarray(16, 16 + jn))) as TapeHead;
  change(head);
  const j = enc.encode(JSON.stringify(head));
  const out = new Uint8Array(16 + pad8(j.length) + pad8(bn));
  const o = new DataView(out.buffer);
  o.setUint32(0, TAPE_MAGIC, true);
  o.setUint32(4, KIND_HEAD, true);
  o.setUint32(8, j.length, true);
  o.setUint32(12, bn, true);
  out.set(j, 16);
  out.set(rec.subarray(16 + pad8(jn), 16 + pad8(jn) + pad8(bn)), 16 + pad8(j.length));
  return out;
}

/** A typed array of type `name` over the record's binary part (a copy when `copy`, else a view). */
export function arrOf(name: ArrName, bin: Uint8Array<ArrayBuffer>, off: number, n: number, copy: boolean): ArrayBufferView & ArrayLike<number> {
  const C = ARRS[name] ?? Float32Array;
  const view = new C(bin.buffer, bin.byteOffset + off, n);
  return copy ? new C(view) : view;
}

type ArrCtor = new (b: ArrayBuffer | ArrayLike<number>, o?: number, n?: number) => ArrayBufferView & ArrayLike<number>;
const ARRS: Record<string, ArrCtor> = {
  Float32Array: Float32Array as unknown as ArrCtor,
  Float64Array: Float64Array as unknown as ArrCtor,
  Uint8Array: Uint8Array as unknown as ArrCtor,
  Uint8ClampedArray: Uint8ClampedArray as unknown as ArrCtor,
  Int8Array: Int8Array as unknown as ArrCtor,
  Uint16Array: Uint16Array as unknown as ArrCtor,
  Int16Array: Int16Array as unknown as ArrCtor,
  Uint32Array: Uint32Array as unknown as ArrCtor,
  Int32Array: Int32Array as unknown as ArrCtor,
};

export function arrName(a: ArrayBufferView): ArrName {
  const n = (a as { constructor: { name: string } }).constructor.name;
  return ARRS[n] ? n : 'Float32Array';
}
