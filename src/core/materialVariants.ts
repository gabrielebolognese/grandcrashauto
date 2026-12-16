import * as THREE from 'three';
import { CONFIG } from '../config';

/**
 * Z02-b · main-pass material variants (owner: T1, core).
 *
 * three keeps ONE current program per material. Two everyday cases make a material switch program on every draw, and
 * every switch re-runs getParameters (a ~100-field object), the program cache key (an array joined into a long string)
 * and rebuilds the uniform list: CPU and garbage every frame (BEFORE tour: getParameters + join ≈ 3 MB/s):
 *  1. one material drawn by meshes of different kinds: InstancedMesh (± instance colours / morphs) next to plain
 *     meshes, skinned or batched meshes, geometries with and without RGBA vertex colours / tangents / morph targets;
 *  2. transparent + DoubleSide materials (no forceSinglePass): three's renderObject draws them twice, BackSide then
 *     FrontSide, with `needsUpdate = true` before each pass (a version bump: getProgram twice per object per frame).
 * Every main-pass draw (scene !== null) uses a VARIANT per (kind, pass) instead:
 * `Object.create(original)`, so every property (colour, maps, uniforms, defines, hooks, userData) stays live through the
 * prototype. A variant owns only its id, its event listeners (three's dispose hook), its `version` (bumped by real
 * changes of the original, never by three's double-pass flips) and, for the double pass, its `side`. Each variant
 * keeps ONE program, and that program is the original's (same cache key: the program cache hands it over, no compile).
 * The original's 'dispose' disposes its variants. Built-in materials with an onBeforeCompile hook share one uniforms
 * object across the family, as three does across the programs of one material.
 *
 * Z02-c · the shadow pass (scene === null) too, for the depth materials three draws per caster: custom ones
 * (customDepthMaterial) and three's per-caster clones (map / alphaMap + alphaTest, displacement, clip shadows). They get
 * variants per mesh kind the same way. three also copies the CASTER's alphaTest onto them before every draw, and
 * crossing 0 bumps their version (a recompile at the next draw): once a depth material's casters differ in
 * alphaTest > 0, every draw goes through a variant keyed by that bit as well. three's ONE shared depth material never
 * gets here: core/shadowDepth.ts (installed around this wrapper) draws it as substitutes of its own, marked stable.
 * Kill switch: CONFIG.perf.materialVariants (live, ?debug).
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
  /** Shadow pass: the alphaTest > 0 bit of its last draw … */
  alpha: number;
  /** … and whether it ever changed between draws (then every draw is a variant keyed by it). */
  ab: boolean;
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

type MorphProbe = { position?: unknown[]; normal?: unknown[]; color?: unknown[] };
type MapProbe = { normalMap?: unknown; anisotropy?: number };

/** Live counts (perf counters, debug). */
export const materialVariantStats = { families: 0, variants: 0, doublePass: 0, shadowFamilies: 0, alphaMixed: 0 };

/** Every material's main-pass family (one renderer installs the wrapper). */
const fams = new WeakMap<THREE.Material, Family>();
/** Shadow-pass families (separate: a material drawn in both passes has a different version history in each). */
const sfams = new WeakMap<THREE.Material, Family>();
/** Depth materials that are drawn by one kind only by construction (core/shadowDepth.ts substitutes): left alone. */
const stable = new WeakSet<THREE.Material>();
const NONE: readonly THREE.Material[] = [];

/** core/shadowDepth.ts: this shadow-pass material never switches program (no family, no variants). */
export function markStableShadowMaterial(m: THREE.Material): void {
  stable.add(m);
}

/** The variants three draws in place of `m` (Perf: a new program may belong to a variant, not to `m` itself). */
export function materialVariantsOf(m: THREE.Material): readonly THREE.Material[] {
  const a = fams.get(m)?.mats;
  if (a !== undefined && a.length !== 0) return a;
  return sfams.get(m)?.mats ?? a ?? NONE;
}

/**
 * What three's needsProgramChange compares per draw besides the material itself, as bits: instancing (1, ± instance
 * colour 2, ± morph texture 4), skinning 8, batching 16 (± colour 48), RGBA vertex colours 64 (vertexColors
 * materials), tangents 128 (normal-mapped / anisotropic materials), morph targets 256 / 512 / 1024 (position / normal /
 * colour) + their count × 2048. No allocation.
 */
export function meshKind(object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material): number {
  const o = object as unknown as Probe;
  let kind = 0;
  if (o.isInstancedMesh === true) {
    kind = 1;
    if (o.instanceColor != null) kind |= 2;
    if (o.morphTexture != null) kind |= 4;
  } else if (o.isSkinnedMesh === true) kind = 8;
  else if (o.isBatchedMesh === true) kind = o._colorsTexture != null ? 48 : 16;
  const at = geometry.attributes;
  if (material.vertexColors === true) {
    const c = at.color;
    if (c !== undefined && c.itemSize === 4) kind |= 64;
  }
  if (at.tangent !== undefined) {
    const mm = material as unknown as MapProbe;
    if (!!mm.normalMap || (mm.anisotropy ?? 0) > 0) kind |= 128;
  }
  const ma = geometry.morphAttributes as MorphProbe;
  const mp = ma.position;
  const mn = ma.normal;
  const mc = ma.color;
  if (mp !== undefined || mn !== undefined || mc !== undefined) {
    if (mp !== undefined) kind |= 256;
    if (mn !== undefined) kind |= 512;
    if (mc !== undefined) kind |= 1024;
    kind += (mp ?? mn ?? mc)!.length * 2048;
  }
  return kind;
}

const BUILTIN_HOOK = THREE.Material.prototype.onBeforeCompile;
/** Variant ids: far above three's material counter. */
let nextId = 1_000_000_000;

function hasHook(m: THREE.Material): boolean {
  return m.onBeforeCompile !== BUILTIN_HOOK && (m as THREE.ShaderMaterial).isShaderMaterial !== true;
}

function newFamily(m: THREE.Material, kind: number, alpha: number): Family {
  return { orig: m, home: kind, keys: [], mats: [], seen: m.version, real: 0, dp: false, alpha, ab: false, hook: false, uniforms: undefined };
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

  const drop = (map: WeakMap<THREE.Material, Family>, src: THREE.Material, shadow: boolean): void => {
    const f = map.get(src);
    if (!f) return;
    map.delete(src);
    if (f.mats.length) {
      materialVariantStats.families--;
      if (shadow) materialVariantStats.shadowFamilies--;
    }
    materialVariantStats.variants -= f.mats.length;
    if (f.dp) materialVariantStats.doublePass--;
    if (f.ab) materialVariantStats.alphaMixed--;
    // each variant dispatches 'dispose' on its OWN listeners: three releases the programs it referenced
    for (const v of f.mats) v.dispose();
  };
  const onOrigDispose = (e: { target?: unknown }): void => {
    const src = e.target as THREE.Material;
    src.removeEventListener('dispose', onOrigDispose);
    drop(fams, src, false);
    drop(sfams, src, true);
    if (lastMat === src) lastMat = null;
  };

  /** side: the double pass's own BackSide / FrontSide, -1 = inherited. */
  const makeVariant = (f: Family, key: number, side: number, shadow: boolean): THREE.Material => {
    const src = f.orig;
    const v = Object.create(src) as THREE.Material;
    const w = v as unknown as Record<string, unknown>;
    Object.defineProperty(v, 'id', { value: nextId++ });
    w._listeners = {}; // own EventDispatcher store: three's dispose hook must not land on the original's
    w.version = f.real;
    if (side >= 0) w.side = side;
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
      src.addEventListener('dispose', onOrigDispose); // no duplicates: one listener for both of its families
      materialVariantStats.families++;
      if (shadow) materialVariantStats.shadowFamilies++;
    }
    f.hook = hasHook(src);
    f.keys.push(key);
    f.mats.push(v);
    materialVariantStats.variants++;
    return v;
  };

  const variantFor = (f: Family, key: number, side: number, shadow: boolean): THREE.Material => {
    const keys = f.keys;
    for (let i = 0; i < keys.length; i++) if (keys[i] === key) return f.mats[i];
    return makeVariant(f, key, side, shadow);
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

  /** Z02-c · one shadow-pass draw of a depth material three picked per caster (custom or clone). */
  const shadowDraw = (self: unknown, camera: THREE.Camera, geometry: THREE.BufferGeometry, material: THREE.Material, object: THREE.Object3D, group: unknown): void => {
    const kind = meshKind(object, geometry, material);
    const a = material.alphaTest > 0 ? 1 : 0;
    let f = sfams.get(material);
    if (f === undefined) {
      f = newFamily(material, kind, a);
      sfams.set(material, f);
    }
    const ver = material.version;
    const d = ver - f.seen;
    f.seen = ver;
    if (d !== 0) {
      if (a !== f.alpha) {
        // three's alphaTest setter bumped it (the caster's value copied over): not a change of the material itself
        if (!f.ab) {
          f.ab = true;
          materialVariantStats.alphaMixed++;
        }
        if (d > 1) f.real++;
      } else f.real++;
      if (f.mats.length !== 0) f.hook = hasHook(material);
    }
    f.alpha = a;
    if (!f.ab && kind === f.home) {
      orig.call(self, camera, null, geometry, material, object, group);
      if (f.hook && f.mats.length !== 0) shareUniforms(f, material);
      return;
    }
    const v = variantFor(f, f.ab ? kind * 3 + 1 + a : kind * 3, -1, true);
    if (v.version !== f.real) (v as unknown as { version: number }).version = f.real;
    orig.call(self, camera, null, geometry, v, object, group);
    if (f.hook) shareUniforms(f, v);
  };

  r.renderBufferDirect = function (this: unknown, camera, scene, geometry, material, object, group) {
    if (CONFIG.perf.materialVariants === false) return orig.call(this, camera, scene, geometry, material, object, group);
    if (scene === null) {
      // point-light shadows (none in this game) pass through: three keeps their light in the drawn material's properties
      if (stable.has(material) || (material as THREE.MeshDistanceMaterial).isMeshDistanceMaterial === true) return orig.call(this, camera, scene, geometry, material, object, group);
      return shadowDraw(this, camera, geometry, material, object, group);
    }
    // what three's needsProgramChange compares per object
    const kind = meshKind(object, geometry, material);
    let f = fams.get(material);
    if (f === undefined) {
      f = newFamily(material, kind, 0);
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
    const v = variantFor(f, kind * 3 + pass, pass === 1 ? THREE.BackSide : pass === 2 ? THREE.FrontSide : -1, false);
    if (v.version !== f.real) (v as unknown as { version: number }).version = f.real;
    orig.call(this, camera, scene, geometry, v, object, group);
    if (f.hook) shareUniforms(f, v);
  } as RBD;
}
