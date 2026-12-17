import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { patchChainMaterial } from '../chain/farMaterial';
import { barrierGeometry, blockGeometry, capGeometry, pierGeometry, rebarGeometry, spanGeometry, trussGeometry } from './geo';

/** T5-N06 · shared geometries + materials of every works site (built once, never disposed: sites share them). */
export interface WorksKit {
  mat: THREE.MeshStandardMaterial;
  far: THREE.MeshStandardMaterial;
  span: THREE.BufferGeometry;
  pier: THREE.BufferGeometry;
  cap: THREE.BufferGeometry;
  rebar: THREE.BufferGeometry;
  barrier: THREE.BufferGeometry;
  block: THREE.BufferGeometry;
  truss: THREE.BufferGeometry;
  /** the two halves of a folded Launcher (rear: no nose, front: nose), 60 m each, centred */
  halfRear: THREE.BufferGeometry;
  halfFront: THREE.BufferGeometry;
}

/** Vertex / instance colours, flat, double-sided; the floodlight colour (1, 0.98, 0.9) glows at night; W04 squash. */
function worksMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('works.vc', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.88, metalness: 0, side: THREE.DoubleSide });
    m.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
#ifdef USE_COLOR
  if (vColor.r > 0.995 && vColor.g > 0.972 && vColor.g < 0.988 && vColor.b > 0.885 && vColor.b < 0.915) totalEmissiveRadiance += vec3(1.0, 0.93, 0.78) * (0.15 + 5.0 * uNight);
#endif`,
      );
    };
    m.customProgramCacheKey = () => 'works.vc';
    patchChainMaterial(m, 'works.vc');
    return m;
  });
}

function farMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('works.far', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 1, metalness: 0, side: THREE.DoubleSide });
    patchChainMaterial(m, 'works.far');
    return m;
  });
}

let kit: WorksKit | null = null;

export function worksKit(ctx: GameContext): WorksKit {
  if (kit) return kit;
  kit = {
    mat: worksMaterial(),
    far: farMaterial(),
    span: spanGeometry(),
    pier: pierGeometry(),
    cap: capGeometry(),
    rebar: rebarGeometry(),
    barrier: barrierGeometry(),
    block: blockGeometry(),
    truss: trussGeometry(),
    halfRear: trussGeometry(60, false),
    halfFront: trussGeometry(60, true),
  };
  warmMaterials(ctx, [
    { material: kit.mat, instanced: true, geometry: kit.span, shadow: true },
    { material: kit.mat, instanced: 'color', geometry: kit.block, shadow: true },
    { material: kit.mat, geometry: kit.truss, shadow: true },
    { material: kit.far, geometry: kit.truss },
  ]);
  return kit;
}
