import * as THREE from 'three';
import { CONFIG } from '../config';

/**
 * Z02-b · main-pass material variants (owner: T1, core).
 *
 * three keeps ONE current program per material. Two everyday cases make a material switch program on every draw, and
 * every switch re-runs getParameters (a ~100-field object), the program cache key (an array joined into a long string)
 * and rebuilds the uniform list: CPU and garbage every frame (BEFORE tour: getParameters + join ≈ 3 MB/s):
 *  1. one material drawn by meshes of different kinds: InstancedMesh (± instance colours / morphs) next to plain
 *     meshes, skinned or batched meshes, geometries with and without RGBA vertex colours;
 *  2. transparent + DoubleSide materials (no forceSinglePass): three's renderObject draws them twice, BackSide then
 *     FrontSide, with `needsUpdate = true` before each pass (a version bump: getProgram twice per object per frame).
 * Every main-pass draw (scene !== null; the shadow pass is core/shadowDepth.ts) uses a VARIANT per (kind, pass) instead:
 * `Object.create(original)`, so every property (colour, maps, uniforms, defines, hooks, userData) stays live through the
 * prototype. A variant owns only its id, its event listeners (three's dispose hook), its `version` (bumped by real
 * changes of the original, never by three's double-pass flips) and, for the double pass, its `side`. Each variant
 * keeps ONE program, and that program is the original's (same cache key: the program cache hands it over, no compile).
 * The original's 'dispose' disposes its variants. Built-in materials with an onBeforeCompile hook share one uniforms
 * object across the family, as three does across the programs of one material. Kill switch:
 * CONFIG.perf.materialVariants (live, ?debug).
 */

type RBD = (camera: THREE.Camera, scene: THREE.Scene | null, geometry: THREE.BufferGeometry, material: THREE.Material, object: THREE.Object3D, group: unknown) => void;

/** The part of three's per-material renderer state used here (renderer.properties.get(material)). */
interface MatProps {
  uniforms?: unknown;
  uniformsList?: unknown;
}

interface Family {
  orig: THREE.Material;
  /** Kind of the original's own draws (the first kind it was drawn with). */
  home: number;
  /** Variant keys (kind * 3 + pass) and their variants, parallel; tiny, scanned linearly. */
  keys: number[];
  mats: THREE.Material[];
  /** The original's version at its last draw. */
  seen: number;
  /** The version the variants carry: bumped by real changes only. */
  real: number;
  /** three draws it twice a frame (transparent + DoubleSide): learned from its first BackSide → FrontSide pair. */
  dp: boolean;
  /** Built-in material with an onBeforeCompile hook: one shared uniforms object for the family. */
  hook: boolean;
  uniforms: unknown;
}

type Probe = {
  isInstancedMesh?: boolean;
  instanceColor?: unknown;
  morphTexture?: unknown;
  isSkinnedMesh?: boolean;
  isBatchedMesh?: boolean;
  _colorsTexture?: unknown;
};

/** Live counts (perf counters, debug). */
export const materialVariantStats = { families: 0, variants: 0, doublePass: 0 };

/** Every material's family (one renderer installs the wrapper). */
const fams = new WeakMap<THREE.Material, Family>();
const NONE: readonly THREE.Material[] = [];

/** The variants three draws in place of `m` (Perf: a new program may belong to a variant, not to `m` itself). */
export function materialVariantsOf(m: THREE.Material): readonly THREE.Material[] {
  return fams.get(m)?.mats ?? NONE;
}

const BUILTIN_HOOK = THREE.Material.prototype.onBeforeCompile;
/** Variant ids: far above three's material counter. */
let nextId = 1_000_000_000;

function hasHook(m: THREE.Material): boolean {
  return m.onBeforeCompile !== BUILTIN_HOOK && (m as THREE.ShaderMaterial).isShaderMaterial !== true;
}

export function installMaterialVariants(renderer: THREE.WebGLRenderer): void {
  const r = renderer as unknown as { renderBufferDirect: RBD; properties: { get(o: object): MatProps }; __z02Variants?: boolean };
  if (r.__z02Variants) return;
  r.__z02Variants = true;
  const orig = r.renderBufferDirect;
  const props = r.properties;
  let lastMat: THREE.Material | null = null;
  let lastObj: THREE.Object3D | null = null;
  let lastSide = -1;

  const onOrigDispose = (e: { target?: unknown }): void => {
    const src = e.target as THREE.Material;
    src.removeEventListener('dispose', onOrigDispose);
    const f = fams.get(src);
    if (!f) return;
    fams.delete(src);
    if (f.mats.length) materialVariantStats.families--;
    materialVariantStats.variants -= f.mats.length;
    if (f.dp) materialVariantStats.doublePass--;
    // each variant dispatches 'dispose' on its OWN listeners: three releases the programs it referenced
    for (const v of f.mats) v.dispose();
    if (lastMat === src) lastMat = null;
  };

  const makeVariant = (f: Family, key: number, pass: number): THREE.Material => {
    const src = f.orig;
    const v = Object.create(src) as THREE.Material;
    const w = v as unknown as Record<string, unknown>;
    Object.defineProperty(v, 'id', { value: nextId++ });
    w._listeners = {}; // own EventDispatcher store: three's dispose hook must not land on the original's
    w.version = f.real;
    if (pass === 1) w.side = THREE.BackSide;
    else if (pass === 2) w.side = THREE.FrontSide;
    if ((src as THREE.ShaderMaterial).isShaderMaterial === true) {
      // three clears it after an upload: forward to the original instead of shadowing it
      Object.defineProperty(v, 'uniformsNeedUpdate', {
        get: () => (src as THREE.ShaderMaterial).uniformsNeedUpdate,
        set: (x: boolean) => {
          (src as THREE.ShaderMaterial).uniformsNeedUpdate = x;
        },
      });
    }
    if (f.mats.length === 0) {
      src.addEventListener('dispose', onOrigDispose);
      materialVariantStats.families++;
    }
    f.hook = hasHook(src);
    f.keys.push(key);
    f.mats.push(v);
    materialVariantStats.variants++;
    return v;
  };

  /** A family member compiled a new program (new uniforms object): every member adopts it (three's own semantics). */
  const shareUniforms = (f: Family, drawn: THREE.Material): void => {
    const u = props.get(drawn).uniforms;
    if (u === undefined || u === f.uniforms) return;
    f.uniforms = u;
    adopt(f.orig, drawn, u);
    for (let i = 0; i < f.mats.length; i++) adopt(f.mats[i], drawn, u);
  };
  const adopt = (m: THREE.Material, drawn: THREE.Material, u: unknown): void => {
    if (m === drawn) return;
    const p = props.get(m);
    if (p.uniforms === undefined || p.uniforms === u) return;
    p.uniforms = u;
    p.uniformsList = null;
  };

  r.renderBufferDirect = function (this: unknown, camera, scene, geometry, material, object, group) {
    if (scene === null || CONFIG.perf.materialVariants === false) return orig.call(this, camera, scene, geometry, material, object, group);
    // what three's needsProgramChange compares per object
    const o = object as unknown as Probe;
    let kind = 0;
    if (o.isInstancedMesh === true) {
      kind = 1;
      if (o.instanceColor != null) kind |= 2;
      if (o.morphTexture != null) kind |= 4;
    } else if (o.isSkinnedMesh === true) kind = 8;
    else if (o.isBatchedMesh === true) kind = o._colorsTexture != null ? 48 : 16;
    if (material.vertexColors === true) {
      const c = geometry.attributes.color;
      if (c !== undefined && c.itemSize === 4) kind |= 64;
    }
    let f = fams.get(material);
    if (f === undefined) {
      f = { orig: material, home: kind, keys: [], mats: [], seen: material.version, real: 0, dp: false, hook: false, uniforms: undefined };
      fams.set(material, f);
    }
    const ver = material.version;
    const d = ver - f.seen;
    f.seen = ver;
    if (d !== 0 && f.mats.length !== 0) f.hook = hasHook(material); // a hook set later takes effect with a recompile
    const side = material.side;
    let pass = 0;
    if (side !== THREE.DoubleSide && material.transparent === true && material.forceSinglePass === false) {
      if (f.dp) {
        if (d > 0) {
          pass = side === THREE.BackSide ? 1 : 2;
          if (d > 1) f.real++; // something besides three's flip changed it
        }
      } else if (side === THREE.FrontSide && d === 1 && lastSide === THREE.BackSide && lastMat === material && lastObj === object) {
        f.dp = true; // three's BackSide → FrontSide pair of a transparent DoubleSide material
        materialVariantStats.doublePass++;
        pass = 2;
      } else if (d !== 0) f.real++;
    } else if (d !== 0) f.real++;
    lastMat = material;
    lastObj = object;
    lastSide = side;
    if (pass === 0 && kind === f.home) {
      orig.call(this, camera, scene, geometry, material, object, group);
      if (f.hook && f.mats.length !== 0) shareUniforms(f, material);
      return;
    }
    const key = kind * 3 + pass;
    const keys = f.keys;
    let i = 0;
    while (i < keys.length && keys[i] !== key) i++;
    const v = i < keys.length ? f.mats[i] : makeVariant(f, key, pass);
    if (v.version !== f.real) (v as unknown as { version: number }).version = f.real;
    orig.call(this, camera, scene, geometry, v, object, group);
    if (f.hook) shareUniforms(f, v);
  } as RBD;
}
