import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';

/**
 * T6-N06 · the table's three static materials (vertex colours, chrome, neon) with the SECTION shader: every vertex
 * carries `aSec` = table slot × 8 + section; `uSec[aSec]` moves it (identity at rest, the section body's delta during
 * the collapse, zero = hidden: a broken bumper / ramp). One program per material for every table, no runtime defines.
 * Slot layout: 0..5 sections, 6 = static (backbox: never moves), 7 = hidden (zero matrix).
 */
export const SLOTS = 2;
export const PER_SLOT = 8;
export const SEC_STATIC = 6;
export const SEC_HIDDEN = 7;

const mats: THREE.Matrix4[] = [];
for (let i = 0; i < SLOTS * PER_SLOT; i++) mats.push(i % PER_SLOT === SEC_HIDDEN ? new THREE.Matrix4().makeScale(0, 0, 0) : new THREE.Matrix4());
export const SEC_UNIFORM = { value: mats };

function patch(m: THREE.Material, key: string): void {
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uSec = SEC_UNIFORM;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\nattribute float aSec;\nuniform mat4 uSec[${SLOTS * PER_SLOT}];`)
      .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nobjectNormal = mat3(uSec[int(aSec + 0.5)]) * objectNormal;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed = (uSec[int(aSec + 0.5)] * vec4(transformed, 1.0)).xyz;');
  };
  m.customProgramCacheKey = () => key;
}

export type SecKind = 'vc' | 'chrome' | 'neon';

export function secMaterial(kind: SecKind): THREE.Material {
  return sharedMaterial(`pinball.sec.${kind}`, () => {
    let m: THREE.Material;
    if (kind === 'neon') m = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
    else if (kind === 'chrome') m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.18, metalness: 0.85 });
    else m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.08 });
    patch(m, `pinball.sec.${kind}`);
    return m;
  });
}

/** Tiny geometry with the section attribute (warm-up: attributes are part of the program key). */
export function warmGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
  g.setAttribute('aSec', new THREE.Float32BufferAttribute([0, 0, 0], 1));
  return g;
}

/** Neon pulse (score events): the shared neon material's colour multiplies every vertex colour (a uniform). */
export function setNeonPulse(k: number): void {
  const m = secMaterial('neon') as THREE.MeshBasicMaterial;
  m.color.setScalar(k);
}
