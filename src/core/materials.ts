import * as THREE from 'three';
import type { GameContext } from '../game/contracts';

/**
 * Z03 · Shared materials: 8 lanes converge on a handful of materials (and programs) instead of one `new
 * MeshStandardMaterial` per object. Texture-free: colour comes from vertex colours (`vc.*`) or a per-instance colour
 * (`ic.*`, InstancedMesh.setColorAt / InstancedPool colors).
 *
 *   sharedMaterial(key, make)       any material, created once per key
 *   libMaterial('vc.flat', ctx?)    the library below ('foliage' gets env.patchMaterial when ctx is given)
 *   sharedStandard({ color, roughness, metalness, flatShading, … })  / sharedBasic({ … })
 *                                   one material per distinct parameter set (what the audit's "share me" asks for)
 *
 * Library:
 *   vc.flat      vertex colours, flat shading, rough 0.9 (buildings, rocks, props)
 *   vc.smooth    vertex colours, smooth, rough 0.85
 *   vc.glossy    vertex colours, glossy paint (cars: rough 0.32, metal 0.3)
 *   ic.flat      white base × instance colour, flat, rough 0.9 (instanced crowds of one shape in many colours)
 *   ic.glossy    white base × instance colour, glossy (instanced cars)
 *   glass        bluish see-through glass (no depth write)
 *   emissive.neon  unlit vertex colours, not tone-mapped (bloom picks it up): signs, neon strips, beacons
 *   foliage      vertex colours, flat, rough 0.95 (+ the weather patch: wet / snow)
 *
 * vc.* need a `color` attribute on the geometry (without one, WebGL reads black). Shared materials are never
 * disposed by accident: their `dispose()` is a no-op (disposeObject on a tree that uses one is safe); a program
 * deleted mid-game would compile again (a hitch). `releaseSharedMaterial(key)` really disposes one. Owner: T1.
 */

export type LibMaterialKey = 'vc.flat' | 'vc.smooth' | 'vc.glossy' | 'ic.flat' | 'ic.glossy' | 'glass' | 'emissive.neon' | 'foliage';

const SHARED = new Map<string, THREE.Material>();
const NOOP = () => {};

/** Create once per key; later calls return the same material. */
export function sharedMaterial<T extends THREE.Material>(key: string, make: () => T): T {
  let m = SHARED.get(key) as T | undefined;
  if (m) return m;
  m = make();
  if (!m.name) m.name = key;
  m.userData.shared = key;
  m.dispose = NOOP; // shared: never disposed by one user
  SHARED.set(key, m);
  return m;
}

/** Really dispose a shared material (its programs go when unused elsewhere). Rare: shared materials live for the session. */
export function releaseSharedMaterial(key: string): void {
  const m = SHARED.get(key);
  if (!m) return;
  SHARED.delete(key);
  delete (m as { dispose?: unknown }).dispose; // the prototype's again
  m.dispose();
}

/** Debug: how many shared materials exist and their keys. */
export function sharedMaterialStats(): { count: number; keys: string[] } {
  return { count: SHARED.size, keys: [...SHARED.keys()] };
}

const LIBRARY: Record<LibMaterialKey, () => THREE.Material> = {
  'vc.flat': () => new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.9, metalness: 0 }),
  'vc.smooth': () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 }),
  'vc.glossy': () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.32, metalness: 0.3 }),
  'ic.flat': () => new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 0.9, metalness: 0 }),
  'ic.glossy': () => new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.32, metalness: 0.3 }),
  glass: () => new THREE.MeshStandardMaterial({ color: 0x9fd4e6, roughness: 0.08, metalness: 0.6, transparent: true, opacity: 0.55, depthWrite: false }),
  'emissive.neon': () => new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false }),
  foliage: () => new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.95, metalness: 0 }),
};

/** A library material (see the file header). `ctx` lets 'foliage' get the weather patch (wet / snow). */
export function libMaterial(key: LibMaterialKey, ctx?: GameContext): THREE.Material {
  const m = sharedMaterial(`lib:${key}`, LIBRARY[key]);
  if (key === 'foliage' && ctx?.env?.patchMaterial) ctx.env.patchMaterial(m, 'foliage'); // idempotent (env marks it)
  return m;
}

type ColorLike = THREE.ColorRepresentation;

export interface SharedStandardParams {
  color?: ColorLike;
  emissive?: ColorLike;
  emissiveIntensity?: number;
  roughness?: number;
  metalness?: number;
  flatShading?: boolean;
  vertexColors?: boolean;
  transparent?: boolean;
  opacity?: number;
  side?: THREE.Side;
  depthWrite?: boolean;
  fog?: boolean;
  toneMapped?: boolean;
}

export interface SharedBasicParams {
  color?: ColorLike;
  vertexColors?: boolean;
  transparent?: boolean;
  opacity?: number;
  side?: THREE.Side;
  depthWrite?: boolean;
  fog?: boolean;
  toneMapped?: boolean;
  blending?: THREE.Blending;
}

const _c = new THREE.Color();

/** Stable key of a parameter object (colours as hex, numbers rounded, keys sorted). */
function paramsKey(p: object): string {
  const rec = p as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  let s = '';
  for (const k of keys) {
    const v = rec[k];
    if (v === undefined) continue;
    if (k === 'color' || k === 'emissive') s += `${k}=${_c.set(v as ColorLike).getHexString()};`;
    else if (typeof v === 'number') s += `${k}=${+v.toFixed(4)};`;
    else s += `${k}=${String(v)};`;
  }
  return s;
}

/** One MeshStandardMaterial per distinct parameter set (the audit's "share me" fix). */
export function sharedStandard(p: SharedStandardParams): THREE.MeshStandardMaterial {
  return sharedMaterial(`std:${paramsKey(p)}`, () => new THREE.MeshStandardMaterial(p));
}

/** One MeshBasicMaterial per distinct parameter set. */
export function sharedBasic(p: SharedBasicParams): THREE.MeshBasicMaterial {
  return sharedMaterial(`basic:${paramsKey(p)}`, () => new THREE.MeshBasicMaterial(p));
}
