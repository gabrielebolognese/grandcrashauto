/**
 * Z07 · GPU memory bookkeeping. three only counts textures / geometries (`renderer.info.memory`); phones die from
 * BYTES (atlases, shadow maps, render targets, vertex buffers). `installGpuMemory(gl)` wraps the few WebGL calls that
 * allocate or free GPU memory (texImage2D/3D, texStorage2D/3D, compressedTexImage2D, bufferData,
 * renderbufferStorage[Multisample], delete*) and keeps a byte estimate per object: uploads are rare (never per frame
 * in a healthy scene), so the wrappers cost nothing measurable. The bound object comes from `gl.getParameter(…BINDING)`
 * (client-side state in every browser: no GPU round trip). Estimates: unsized formats by type, compressed = data
 * length, MSAA renderbuffers × samples, the default framebuffer = colour + depth (× 4 samples when antialiased).
 * Owner: T1 (core). Read with `gpuMemory.totalMB()` / `gpuMemoryReport()`; Quality's phone guard reads it every 2 s.
 */

interface TexRec {
  /** level / face → bytes (texImage*), key -1 = immutable storage (texStorage*). */
  parts: Map<number, number>;
  bytes: number;
  w: number;
  h: number;
  d: number;
  fmt: number;
}

const texs = new Map<WebGLTexture, TexRec>();
const bufs = new Map<WebGLBuffer, number>();
const rbs = new Map<WebGLRenderbuffer, number>();

export const gpuMemory = {
  installed: false,
  textureBytes: 0,
  bufferBytes: 0,
  renderbufferBytes: 0,
  /** Uploads seen (texture + buffer allocations) since install. */
  uploads: 0,
  gl: null as WebGL2RenderingContext | null,
  msaa: false,
  /** Default framebuffer (canvas) bytes: colour + depth, × 4 + resolve when antialiased. */
  drawingBytes(): number {
    const gl = this.gl;
    if (!gl) return 0;
    const px = gl.drawingBufferWidth * gl.drawingBufferHeight;
    return px * 8 * (this.msaa ? 5 : 1);
  },
  totalBytes(): number {
    return this.textureBytes + this.bufferBytes + this.renderbufferBytes + this.drawingBytes();
  },
  totalMB(): number {
    return this.totalBytes() / 1048576;
  },
  /** Forget everything (context lost: the GPU objects are gone). */
  reset(): void {
    texs.clear();
    bufs.clear();
    rbs.clear();
    this.textureBytes = this.bufferBytes = this.renderbufferBytes = 0;
  },
};

// ── formats ──
function bppOf(internal: number, type: number): number {
  switch (internal) {
    case 0x8229: // R8
    case 0x1906: // ALPHA
    case 0x1909: // LUMINANCE
    case 0x8231: // R8I
    case 0x8232: // R8UI
      return 1;
    case 0x822b: // RG8
    case 0x190a: // LUMINANCE_ALPHA
    case 0x822d: // R16F
    case 0x81a5: // DEPTH_COMPONENT16
    case 0x8056: // RGBA4
    case 0x8d62: // RGB565
    case 0x8057: // RGB5_A1
      return 2;
    case 0x8051: // RGB8
    case 0x8c41: // SRGB8
      return 3;
    case 0x881b: // RGB16F
      return 6;
    case 0x822f: // RG16F
    case 0x822e: // R32F
    case 0x8c3a: // R11F_G11F_B10F
    case 0x8059: // RGB10_A2
    case 0x81a6: // DEPTH_COMPONENT24
    case 0x8cac: // DEPTH_COMPONENT32F
    case 0x88f0: // DEPTH24_STENCIL8
    case 0x8058: // RGBA8
    case 0x8c43: // SRGB8_ALPHA8
      return 4;
    case 0x881a: // RGBA16F
    case 0x8230: // RG32F
    case 0x8cad: // DEPTH32F_STENCIL8
      return 8;
    case 0x8815: // RGB32F
      return 12;
    case 0x8814: // RGBA32F
      return 16;
    case 0x1908: // RGBA (unsized): by type
      return type === 0x1406 ? 16 : type === 0x140b ? 8 : 4;
    case 0x1907: // RGB (unsized)
      return type === 0x1406 ? 12 : type === 0x140b ? 6 : 3;
    default:
      return 4;
  }
}

function srcSize(src: unknown): [number, number] {
  const s = src as { videoWidth?: number; videoHeight?: number; naturalWidth?: number; naturalHeight?: number; displayWidth?: number; displayHeight?: number; width?: number; height?: number } | null;
  if (!s) return [0, 0];
  const w = s.videoWidth || s.naturalWidth || s.displayWidth || s.width || 0;
  const h = s.videoHeight || s.naturalHeight || s.displayHeight || s.height || 0;
  return [w, h];
}

const CUBE_FACE0 = 0x8515;

function boundTexture(gl: WebGL2RenderingContext, target: number): WebGLTexture | null {
  let pname = 0x8069; // TEXTURE_BINDING_2D
  if (target >= CUBE_FACE0 && target <= CUBE_FACE0 + 5) pname = 0x8514; // TEXTURE_BINDING_CUBE_MAP
  else if (target === 0x8513) pname = 0x8514;
  else if (target === 0x806f) pname = 0x806a; // TEXTURE_3D → TEXTURE_BINDING_3D
  else if (target === 0x8c1a) pname = 0x8c1d; // TEXTURE_2D_ARRAY → TEXTURE_BINDING_2D_ARRAY
  return gl.getParameter(pname) as WebGLTexture | null;
}

function bufferBinding(target: number): number {
  switch (target) {
    case 0x8892: return 0x8894; // ARRAY_BUFFER
    case 0x8893: return 0x8895; // ELEMENT_ARRAY_BUFFER
    case 0x8a11: return 0x8a28; // UNIFORM_BUFFER
    case 0x88eb: return 0x88ed; // PIXEL_PACK_BUFFER
    case 0x88ec: return 0x88ef; // PIXEL_UNPACK_BUFFER
    case 0x8c8e: return 0x8c8f; // TRANSFORM_FEEDBACK_BUFFER
    default: return target; // COPY_READ / COPY_WRITE: binding enum = target enum
  }
}

function texRec(t: WebGLTexture): TexRec {
  let r = texs.get(t);
  if (!r) {
    r = { parts: new Map(), bytes: 0, w: 0, h: 0, d: 1, fmt: 0 };
    texs.set(t, r);
  }
  return r;
}

function setPart(t: WebGLTexture | null, key: number, bytes: number, w: number, h: number, d: number, fmt: number): void {
  if (!t) return;
  const r = texRec(t);
  const old = r.parts.get(key) ?? 0;
  r.parts.set(key, bytes);
  r.bytes += bytes - old;
  gpuMemory.textureBytes += bytes - old;
  if (key === -1 || (key & 31) === 0) {
    r.w = w;
    r.h = h;
    r.d = d;
    r.fmt = fmt;
  }
  gpuMemory.uploads++;
}

function mipBytes(w: number, h: number, d: number, levels: number, bpp: number, shrinkDepth: boolean): number {
  let sum = 0;
  for (let l = 0; l < Math.max(1, levels); l++) {
    sum += Math.max(1, w >> l) * Math.max(1, h >> l) * (shrinkDepth ? Math.max(1, d >> l) : d);
  }
  return sum * bpp;
}

/** Wrap the allocating WebGL calls of `gl` (once per context). */
export function installGpuMemory(gl: WebGL2RenderingContext, msaa: boolean): void {
  if ((gl as unknown as { __gm?: boolean }).__gm) return;
  (gl as unknown as { __gm?: boolean }).__gm = true;
  gpuMemory.installed = true;
  gpuMemory.gl = gl;
  gpuMemory.msaa = msaa;
  const anyGl = gl as unknown as Record<string, (...a: unknown[]) => unknown>;
  const wrap = (name: string, before: (a: IArguments) => void): void => {
    const orig = anyGl[name];
    if (typeof orig !== 'function') return;
    anyGl[name] = function (this: unknown) {
      try {
        before(arguments);
      } catch {
        /* bookkeeping must never break a GL call */
      }
      return orig.apply(gl, arguments as unknown as unknown[]);
    };
  };

  wrap('texImage2D', (a) => {
    const target = a[0] as number;
    const level = a[1] as number;
    const internal = a[2] as number;
    let w: number, h: number, type: number;
    if (a.length >= 8 && typeof a[3] === 'number' && typeof a[4] === 'number' && typeof a[5] === 'number') {
      w = a[3] as number;
      h = a[4] as number;
      type = a[7] as number;
    } else {
      [w, h] = srcSize(a[5]);
      type = a[4] as number;
    }
    const face = target >= CUBE_FACE0 && target <= CUBE_FACE0 + 5 ? target - CUBE_FACE0 : 0;
    setPart(boundTexture(gl, target), face * 32 + level, w * h * bppOf(internal, type), w, h, 1, internal);
  });
  wrap('texImage3D', (a) => {
    const target = a[0] as number;
    const level = a[1] as number;
    const internal = a[2] as number;
    const w = a[3] as number;
    const h = a[4] as number;
    const d = a[5] as number;
    setPart(boundTexture(gl, target), level, w * h * d * bppOf(internal, a[8] as number), w, h, d, internal);
  });
  wrap('texStorage2D', (a) => {
    const target = a[0] as number;
    const levels = a[1] as number;
    const internal = a[2] as number;
    const w = a[3] as number;
    const h = a[4] as number;
    const faces = target === 0x8513 ? 6 : 1;
    setPart(boundTexture(gl, target), -1, mipBytes(w, h, 1, levels, bppOf(internal, 0), false) * faces, w, h, faces, internal);
  });
  wrap('texStorage3D', (a) => {
    const target = a[0] as number;
    const levels = a[1] as number;
    const internal = a[2] as number;
    const w = a[3] as number;
    const h = a[4] as number;
    const d = a[5] as number;
    setPart(boundTexture(gl, target), -1, mipBytes(w, h, d, levels, bppOf(internal, 0), target === 0x806f), w, h, d, internal);
  });
  wrap('compressedTexImage2D', (a) => {
    const target = a[0] as number;
    const level = a[1] as number;
    const data = a[6] as ArrayBufferView | number | undefined;
    const bytes = typeof data === 'number' ? data : (data?.byteLength ?? 0);
    const face = target >= CUBE_FACE0 && target <= CUBE_FACE0 + 5 ? target - CUBE_FACE0 : 0;
    setPart(boundTexture(gl, target), face * 32 + level, bytes, a[3] as number, a[4] as number, 1, a[2] as number);
  });
  wrap('deleteTexture', (a) => {
    const t = a[0] as WebGLTexture | null;
    if (!t) return;
    const r = texs.get(t);
    if (!r) return;
    gpuMemory.textureBytes -= r.bytes;
    texs.delete(t);
  });

  wrap('bufferData', (a) => {
    const target = a[0] as number;
    const src = a[1] as number | ArrayBufferView | ArrayBuffer | null;
    let bytes = 0;
    if (typeof src === 'number') bytes = src;
    else if (src) {
      const bpe = (src as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
      if (a.length >= 5 && typeof a[4] === 'number' && (a[4] as number) > 0) bytes = (a[4] as number) * bpe;
      else bytes = src.byteLength - (a.length >= 4 && typeof a[3] === 'number' ? (a[3] as number) * bpe : 0);
    }
    const b = gl.getParameter(bufferBinding(target)) as WebGLBuffer | null;
    if (!b) return;
    const old = bufs.get(b) ?? 0;
    bufs.set(b, bytes);
    gpuMemory.bufferBytes += bytes - old;
    gpuMemory.uploads++;
  });
  wrap('deleteBuffer', (a) => {
    const b = a[0] as WebGLBuffer | null;
    if (!b) return;
    const old = bufs.get(b);
    if (old === undefined) return;
    gpuMemory.bufferBytes -= old;
    bufs.delete(b);
  });

  const rbStore = (internal: number, w: number, h: number, samples: number): void => {
    const rb = gl.getParameter(0x8ca7) as WebGLRenderbuffer | null; // RENDERBUFFER_BINDING
    if (!rb) return;
    const bytes = w * h * bppOf(internal, 0) * Math.max(1, samples);
    const old = rbs.get(rb) ?? 0;
    rbs.set(rb, bytes);
    gpuMemory.renderbufferBytes += bytes - old;
  };
  wrap('renderbufferStorage', (a) => rbStore(a[1] as number, a[2] as number, a[3] as number, 1));
  wrap('renderbufferStorageMultisample', (a) => rbStore(a[2] as number, a[3] as number, a[4] as number, a[1] as number));
  wrap('deleteRenderbuffer', (a) => {
    const rb = a[0] as WebGLRenderbuffer | null;
    if (!rb) return;
    const old = rbs.get(rb);
    if (old === undefined) return;
    gpuMemory.renderbufferBytes -= old;
    rbs.delete(rb);
  });
}

const mb = (b: number) => (b / 1048576).toFixed(1);

/** Text report: totals by kind + the largest textures (allocates: commands / debug only). */
export function gpuMemoryReport(top = 8): string {
  if (!gpuMemory.installed) return 'gpu memory: not tracked';
  const list = [...texs.values()].sort((a, b) => b.bytes - a.bytes).slice(0, top);
  const lines = [
    `gpu memory ≈ ${mb(gpuMemory.totalBytes())} MB · textures ${mb(gpuMemory.textureBytes)} (${texs.size}) · buffers ${mb(gpuMemory.bufferBytes)} (${bufs.size}) · renderbuffers ${mb(gpuMemory.renderbufferBytes)} (${rbs.size}) · canvas ${mb(gpuMemory.drawingBytes())}`,
  ];
  if (list.length) lines.push('largest textures: ' + list.map((r) => `${r.w}×${r.h}${r.d > 1 ? '×' + r.d : ''} ${mb(r.bytes)} MB`).join(' · '));
  return lines.join('\n');
}

/** Numbers for gca.json / the tour. */
export function gpuMemoryJson(): Record<string, number> {
  return {
    totalMB: +mb(gpuMemory.totalBytes()),
    texturesMB: +mb(gpuMemory.textureBytes),
    textures: texs.size,
    buffersMB: +mb(gpuMemory.bufferBytes),
    buffers: bufs.size,
    renderbuffersMB: +mb(gpuMemory.renderbufferBytes),
    canvasMB: +mb(gpuMemory.drawingBytes()),
  };
}
