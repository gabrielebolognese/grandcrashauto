import * as THREE from 'three';
import { CONFIG } from '../config';
import { markStableShadowMaterial, meshKind } from './materialVariants';

/**
 * Z02 / Z02-c · shadow-pass depth substitutes (owner: T1, core).
 *
 * three draws every ordinary shadow caster with ONE internal MeshDepthMaterial and copies the caster's state onto it
 * before each draw. Its program depends on the caster's mesh kind (plain, instanced ± colour ± morph, skinned, batched
 * ± colour, morph targets) and on alphaTest > 0 (crossing 0 bumps its version), so as the shadow pass walks the scene
 * that one material keeps switching program, and every switch re-runs three's getParameters + program cache key +
 * uniform list (Z02 BEFORE tour: ~25 per frame, ~2 MB/s of garbage, ~1 ms of CPU). Z02 gave instanced and skinned
 * casters their own depth material; Z02-c found the rest in the AFTER tour (~0.24 MB/s): the BatchedMesh casters
 * (terrain scatter structures, traffic, wonders, titans, lake city) still flipped the shared one twice per caster.
 * Now EVERY draw of three's shared depth material is drawn with a depth material of our own per (mesh kind,
 * alphaTest > 0), with the state three just copied, so each keeps ONE program and three's own is never drawn. Maps
 * are dropped: a caster's map / alphaMap only matters with alphaTest > 0, and then three gives the caster a clone of
 * its own (special()), as it does for displacement, clip shadows and alphaToCoverage. Those clones and custom depth
 * materials (customDepthMaterial) pass through to core/materialVariants.ts (installed INSIDE this wrapper), which
 * gives them variants per kind. One wrapper on renderer.renderBufferDirect: an identity check per draw call.
 * Kill switch: CONFIG.perf.shadowDepth (live; materialVariants then handles three's shared material as a family).
 */

type RBD = (camera: THREE.Camera, scene: THREE.Scene | null, geometry: THREE.BufferGeometry, material: THREE.Material, object: THREE.Object3D, group: unknown) => void;

type DepthLike = THREE.MeshDepthMaterial & { clipShadows: boolean; clipIntersection: boolean; linewidth?: number };

/** Live count (perf counters): substitutes made, one per (mesh kind, alphaTest > 0) seen in the shadow pass. */
export const shadowDepthStats = { substitutes: 0 };

/** Does three give this caster material its own depth clone (three's getDepthMaterial condition, r187)? */
function special(renderer: THREE.WebGLRenderer, m: THREE.Material): boolean {
  const s = m as THREE.Material & { map?: unknown; alphaMap?: unknown; displacementMap?: unknown; displacementScale?: number };
  return (
    (renderer.localClippingEnabled && m.clipShadows === true && Array.isArray(m.clippingPlanes) && m.clippingPlanes.length !== 0) ||
    (!!s.displacementMap && s.displacementScale !== 0) ||
    (!!s.alphaMap && m.alphaTest > 0) ||
    (!!s.map && m.alphaTest > 0) ||
    m.alphaToCoverage === true
  );
}

export function installShadowDepthVariants(renderer: THREE.WebGLRenderer): void {
  const r = renderer as unknown as { renderBufferDirect: RBD; __z02ShadowDepth?: boolean };
  if (r.__z02ShadowDepth) return;
  r.__z02ShadowDepth = true;
  const orig = r.renderBufferDirect;
  /** three's ONE shared depth material, recognised at its first draw. */
  let shared: THREE.Material | null = null;
  /** Substitutes by key (mesh kind × 2 + alphaTest > 0), parallel; a handful, scanned linearly. */
  const keys: number[] = [];
  const subs: DepthLike[] = [];
  let lastKey = -1;
  let last: DepthLike | null = null;

  /** A shadow draw of three's shared material: no custom depth material, nothing that earns the caster a clone. */
  const isShared = (material: THREE.Material, object: THREE.Object3D, group: unknown): boolean => {
    if ((material as DepthLike).isMeshDepthMaterial !== true || (object as THREE.Mesh).customDepthMaterial !== undefined) return false;
    const own = (object as THREE.Mesh).material;
    const src = Array.isArray(own) ? own[(group as { materialIndex?: number } | null)?.materialIndex ?? 0] : own;
    if (!src || special(renderer, src)) return false;
    shared = material;
    return true;
  };

  const substitute = (key: number): DepthLike => {
    if (key === lastKey && last !== null) return last;
    let i = 0;
    while (i < keys.length && keys[i] !== key) i++;
    if (i === keys.length) {
      const m = new THREE.MeshDepthMaterial() as DepthLike;
      m.name = `z02.depth.k${key >> 1}${key & 1 ? '.alphaTest' : ''}`;
      markStableShadowMaterial(m); // one kind by construction: materialVariants leaves it alone
      keys.push(key);
      subs.push(m);
      shadowDepthStats.substitutes++;
    }
    lastKey = key;
    last = subs[i];
    return last;
  };

  r.renderBufferDirect = function (this: unknown, camera, scene, geometry, material, object, group) {
    if (scene === null && (material === shared || (shared === null && isShared(material, object, group))) && CONFIG.perf.shadowDepth !== false) {
      const m = material as DepthLike;
      const sub = substitute(meshKind(object, geometry, m) * 2 + (m.alphaTest > 0 ? 1 : 0));
      // the state three's getDepthMaterial just copied from the caster (maps stay null: see the header)
      sub.visible = m.visible;
      sub.wireframe = m.wireframe;
      sub.side = m.side;
      sub.alphaTest = m.alphaTest; // same side of 0 as its key: never bumps its version
      sub.clipShadows = m.clipShadows;
      sub.clippingPlanes = m.clippingPlanes;
      sub.clipIntersection = m.clipIntersection;
      sub.displacementScale = m.displacementScale;
      sub.displacementBias = m.displacementBias;
      sub.wireframeLinewidth = m.wireframeLinewidth;
      sub.linewidth = m.linewidth;
      material = sub;
    }
    return orig.call(this, camera, scene, geometry, material, object, group);
  } as RBD;
}
