import * as THREE from 'three';
import { logGeometry, pileLayout } from '../logGeo';
import { defineModelBuilder } from '../parts';

/** B03 · `builder: 'logpile'`: a whole static log pile as one model (logs + layout: ../logGeo.ts). */
export default defineModelBuilder('logpile', (recipe): THREE.BufferGeometry => {
  const one = logGeometry((recipe.height || 4.6) / 4.6);
  const P = one.getAttribute('position') as THREE.BufferAttribute;
  const N = one.getAttribute('normal') as THREE.BufferAttribute;
  const C = one.getAttribute('color') as THREE.BufferAttribute;
  const lay: number[] = [];
  const n = pileLayout(lay);
  const k = (recipe.height || 4.6) / 4.6;
  const pos = new Float32Array(P.count * 3 * n);
  const nor = new Float32Array(P.count * 3 * n);
  const col = new Float32Array(P.count * 3 * n);
  for (let l = 0; l < n; l++) {
    const y = lay[l * 2] * k;
    const z = lay[l * 2 + 1] * k;
    for (let i = 0; i < P.count; i++) {
      const o = (l * P.count + i) * 3;
      pos[o] = P.getX(i);
      pos[o + 1] = P.getY(i) + y;
      pos[o + 2] = P.getZ(i) + z;
      nor[o] = N.getX(i);
      nor[o + 1] = N.getY(i);
      nor[o + 2] = N.getZ(i);
      const sh = 0.9 + 0.1 * ((l * 7) % 3) * 0.5;
      col[o] = C.getX(i) * sh;
      col[o + 1] = C.getY(i) * sh;
      col[o + 2] = C.getZ(i) * sh;
    }
  }
  one.dispose();
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
});
