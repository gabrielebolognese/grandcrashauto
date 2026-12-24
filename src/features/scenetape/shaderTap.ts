/**
 * FR-0031 · what a material's `onBeforeCompile` hook made of its shader.
 *
 * A replay rebuilds every material without the code that created it. For the 130+ materials whose shader is patched in
 * `onBeforeCompile`, the patched source exists nowhere after the compile (three keeps the program, not the text). This
 * tap keeps it: `material.onBeforeCompile = fn` stores a wrapper that runs `fn` and remembers the shader object it
 * left behind (sources before includes are resolved + the uniforms object three then uses).
 *
 * Installed only in pages that can film (`?agent`, which the recorder adds): live play is untouched. It must be in
 * before the first material gets its hook, so src/main.ts imports this file first.
 *  - the wrapper answers `toString()` like the hook it wraps: three's default program cache key is unchanged;
 *  - one wrapper per hook function: reading the property twice gives the same object (code that compares hooks works);
 *  - an unhooked material still answers with three's own empty hook (core/materialVariants.ts compares against it).
 */
import * as THREE from 'three';

export interface TappedShader {
  vertexShader: string;
  fragmentShader: string;
  uniforms: Record<string, { value: unknown }>;
}

type Hook = (this: unknown, shader: TappedShader, renderer: THREE.WebGLRenderer) => void;
type Wrapped = Hook & { __raw?: Hook };

const SLOT = Symbol('gca.shaderTap');
const taps = new WeakMap<object, TappedShader>();
const wrappers = new WeakMap<Hook, Wrapped>();
let installed = false;

/** The material a draw-time variant (Object.create(material), core/materialVariants.ts) stands for. */
function ownerOf(m: unknown): object | null {
  let o = m as object | null;
  while (o && o !== THREE.Material.prototype) {
    if (Object.prototype.hasOwnProperty.call(o, SLOT)) return o;
    o = Object.getPrototypeOf(o) as object | null;
  }
  return null;
}

function wrap(raw: Hook): Wrapped {
  let w = wrappers.get(raw);
  if (w) return w;
  w = function (this: unknown, shader: TappedShader, renderer: THREE.WebGLRenderer): void {
    raw.call(this, shader, renderer);
    const owner = ownerOf(this);
    if (owner && shader && typeof shader.vertexShader === 'string') taps.set(owner, { vertexShader: shader.vertexShader, fragmentShader: shader.fragmentShader, uniforms: shader.uniforms });
  };
  w.toString = () => raw.toString();
  w.__raw = raw;
  wrappers.set(raw, w);
  return w;
}

export function installShaderTap(): void {
  if (installed) return;
  installed = true;
  const proto = THREE.Material.prototype as unknown as Record<string | symbol, unknown>;
  const base = proto.onBeforeCompile as Hook;
  Object.defineProperty(proto, 'onBeforeCompile', {
    configurable: true,
    enumerable: false,
    get(this: Record<symbol, Wrapped | undefined>): Hook {
      return this[SLOT] ?? base;
    },
    set(this: object, fn: Wrapped | null | undefined): void {
      const v = typeof fn !== 'function' || fn === base ? undefined : wrap(fn.__raw ?? fn);
      Object.defineProperty(this, SLOT, { value: v, configurable: true, writable: true, enumerable: false });
    },
  });
}

/** A hook assigned before the tap was installed is an own property that hides the tap: move it under it. */
export function adoptHook(mat: object): void {
  const m = mat as THREE.Material;
  if (!installed) return;
  const d = Object.getOwnPropertyDescriptor(m, 'onBeforeCompile');
  if (!d || typeof d.value !== 'function') return;
  delete (m as unknown as Record<string, unknown>).onBeforeCompile;
  m.onBeforeCompile = d.value as typeof m.onBeforeCompile;
}

export function shaderTapOn(): boolean {
  return installed;
}

/** Has this material a shader hook (whether or not it has been compiled yet)? */
export function hasShaderHook(m: object): boolean {
  return (m as unknown as Record<symbol, unknown>)[SLOT] !== undefined;
}

/** What the hook left of the material's shader at its last compile (undefined = never compiled since the tap is in). */
export function tappedShader(m: object): TappedShader | undefined {
  return taps.get(m);
}

// self-install: only where a recorder can ask for a tape
try {
  if (typeof location !== 'undefined' && /[?&](agent|tape)\b/.test(location.search)) installShaderTap();
} catch {
  /* no location (a worker bundle that pulled this file in): nothing to tap */
}
