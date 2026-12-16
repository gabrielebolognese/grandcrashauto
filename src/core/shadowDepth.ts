import * as THREE from 'three';

/**
 * Z02 · shadow-pass depth variants (owner: T1, core). three renders every ordinary shadow caster with ONE internal
 * MeshDepthMaterial; instanced, instanced-with-colour, skinned and plain casters are different programs, so as the
 * shadow pass walks the scene that one material keeps switching program: every switch re-runs three's
 * getParameters + program-cache-key (hitch tour: ~25 per frame, ~2 MB/s of garbage and ~1 ms of CPU). Here the shadow
 * pass draws instanced / skinned casters with their own depth material each (same state copied from what three just
 * set up), so every depth material keeps one program. Custom depth materials and three's alpha-test / displacement /
 * clipping clones are left alone. One wrapper on renderer.renderBufferDirect: a null-scene check per draw call.
 */

type RBD = (camera: THREE.Camera, scene: THREE.Scene | null, geometry: THREE.BufferGeometry, material: THREE.Material, object: THREE.Object3D, group: unknown) => void;

type DepthLike = THREE.MeshDepthMaterial & { clipShadows: boolean; clipIntersection: boolean };

function makeDepth(name: string): DepthLike {
  const m = new THREE.MeshDepthMaterial() as DepthLike;
  m.name = name;
  return m;
}

/** Does three give this caster material its own depth clone (then it never flips the shared one)? */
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
  const inst = makeDepth('z02.depth.instanced');
  const instColor = makeDepth('z02.depth.instancedColor');
  const skinned = makeDepth('z02.depth.skinned');
  r.renderBufferDirect = function (this: unknown, camera, scene, geometry, material, object, group) {
    if (scene === null && (material as DepthLike).isMeshDepthMaterial === true && (object as THREE.Mesh).customDepthMaterial === undefined) {
      const im = object as THREE.InstancedMesh;
      const sub = im.isInstancedMesh ? (im.instanceColor !== null ? instColor : inst) : (object as THREE.SkinnedMesh).isSkinnedMesh ? skinned : null;
      if (sub) {
        const own = (object as THREE.Mesh).material;
        const src = Array.isArray(own) ? (group as { materialIndex?: number } | null)?.materialIndex !== undefined ? own[(group as { materialIndex: number }).materialIndex] : own[0] : own;
        if (src && !special(renderer, src)) {
          const m = material as DepthLike;
          sub.visible = m.visible;
          sub.wireframe = m.wireframe;
          sub.side = m.side;
          sub.alphaMap = m.alphaMap;
          sub.alphaTest = m.alphaTest;
          sub.map = m.map;
          sub.clipShadows = m.clipShadows;
          sub.clippingPlanes = m.clippingPlanes;
          sub.clipIntersection = m.clipIntersection;
          sub.displacementMap = m.displacementMap;
          sub.displacementScale = m.displacementScale;
          sub.displacementBias = m.displacementBias;
          sub.wireframeLinewidth = m.wireframeLinewidth;
          material = sub;
        }
      }
    }
    return orig.call(this, camera, scene, geometry, material, object, group);
  } as RBD;
}
