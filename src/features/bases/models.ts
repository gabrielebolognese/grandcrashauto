import * as THREE from 'three';

/**
 * S09 · unit geometries of the base kit (one InstancedPool each, instance colours, the shared 'ic.flat' material):
 *  - box: 1 × 1 × 1 centred
 *  - prism: earth berm / bunker cover, a trapezoid (bottom 1 wide, top 0.34) along z, y ∈ [−0.5, 0.5]
 *  - arch: one slice of a barrel roof shell, x ∈ [−1, 1], y ∈ [0, 1] (springs at y 0), z ∈ [−0.5, 0.5]
 *  - half: a solid D (half disc prism, same outline as the arch): the hangar's back gable
 *  - dish: a radar dish (shallow paraboloid, both faces) of radius 1 facing +z, rim at z 0
 *  - cyl: radius 1, height 1, centred
 */

function nonIndexed(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const n = g.index ? g.toNonIndexed() : g;
  if (n !== g) g.dispose();
  n.deleteAttribute('uv');
  n.computeVertexNormals();
  return n;
}

export function boxGeo(): THREE.BufferGeometry {
  return nonIndexed(new THREE.BoxGeometry(1, 1, 1));
}

export function cylGeo(): THREE.BufferGeometry {
  return nonIndexed(new THREE.CylinderGeometry(1, 1, 1, 12, 1));
}

/** Push a quad (a b c d counter-clockwise seen from outside). */
function quad(out: number[], a: number[], b: number[], c: number[], d: number[]): void {
  out.push(...a, ...b, ...c, ...a, ...c, ...d);
}

export function prismGeo(): THREE.BufferGeometry {
  const t = 0.17;
  const P: number[] = [];
  const v = (x: number, y: number, z: number) => [x, y, z];
  const bl0 = v(-0.5, -0.5, -0.5), br0 = v(0.5, -0.5, -0.5), tr0 = v(t, 0.5, -0.5), tl0 = v(-t, 0.5, -0.5);
  const bl1 = v(-0.5, -0.5, 0.5), br1 = v(0.5, -0.5, 0.5), tr1 = v(t, 0.5, 0.5), tl1 = v(-t, 0.5, 0.5);
  quad(P, tl1, tr1, tr0, tl0); // top
  quad(P, br1, br0, tr0, tr1); // right slope
  quad(P, bl0, bl1, tl1, tl0); // left slope
  quad(P, bl1, br1, tr1, tl1); // front (z+)
  quad(P, br0, bl0, tl0, tr0); // back (z−)
  quad(P, bl0, br0, br1, bl1); // bottom
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.computeVertexNormals();
  return g;
}

const ARCH_SEG = 12;
const ARCH_T = 0.07;

export function archGeo(): THREE.BufferGeometry {
  const P: number[] = [];
  const pt = (a: number, r: number, z: number) => [Math.cos(a) * r, Math.sin(a) * (r === 1 ? 1 : 1 - ARCH_T), z];
  for (let k = 0; k < ARCH_SEG; k++) {
    const a0 = (k / ARCH_SEG) * Math.PI, a1 = ((k + 1) / ARCH_SEG) * Math.PI;
    const ri = 1 - ARCH_T;
    // outer (seen from above / outside): a goes 0 → π = right → left
    quad(P, pt(a0, 1, 0.5), pt(a0, 1, -0.5), pt(a1, 1, -0.5), pt(a1, 1, 0.5));
    // inner (seen from below)
    quad(P, pt(a1, ri, 0.5), pt(a1, ri, -0.5), pt(a0, ri, -0.5), pt(a0, ri, 0.5));
    // slice faces
    quad(P, pt(a0, ri, 0.5), pt(a0, 1, 0.5), pt(a1, 1, 0.5), pt(a1, ri, 0.5));
    quad(P, pt(a1, ri, -0.5), pt(a1, 1, -0.5), pt(a0, 1, -0.5), pt(a0, ri, -0.5));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.computeVertexNormals();
  return g;
}

export function halfGeo(): THREE.BufferGeometry {
  const P: number[] = [];
  const pt = (a: number, z: number) => [Math.cos(a), Math.sin(a), z];
  for (let k = 0; k < ARCH_SEG; k++) {
    const a0 = (k / ARCH_SEG) * Math.PI, a1 = ((k + 1) / ARCH_SEG) * Math.PI;
    quad(P, pt(a0, 0.5), pt(a0, -0.5), pt(a1, -0.5), pt(a1, 0.5));
    // caps (fans from the centre of the base line)
    P.push(0, 0, 0.5, ...pt(a0, 0.5), ...pt(a1, 0.5));
    P.push(0, 0, -0.5, ...pt(a1, -0.5), ...pt(a0, -0.5));
  }
  quad(P, [-1, 0, 0.5], [-1, 0, -0.5], [1, 0, -0.5], [1, 0, 0.5]); // floor
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.computeVertexNormals();
  return g;
}

export function dishGeo(): THREE.BufferGeometry {
  // closed lathe profile: the concave front from the centre to the rim, then back along the convex rear
  const pts: THREE.Vector2[] = [];
  const N = 7, depth = 0.28, back = 0.06;
  for (let i = 0; i <= N; i++) {
    const r = Math.max(0.001, i / N);
    pts.push(new THREE.Vector2(r, -depth * (1 - r * r)));
  }
  for (let i = N; i >= 0; i--) {
    const r = Math.max(0.001, i / N);
    pts.push(new THREE.Vector2(r * 0.98, -depth * (1 - r * r) - back));
  }
  pts.reverse(); // rear outward, then the concave front inward: three's lathe faces then point away from the shell
  const lathe = new THREE.LatheGeometry(pts, 14);
  lathe.rotateX(Math.PI / 2); // lathe axis y → z (front toward +z)
  return nonIndexed(lathe);
}
