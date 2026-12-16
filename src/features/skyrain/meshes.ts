import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * Y02 · Procedural meshes of the sky rain (original designs, vertex-coloured, one InstancedMesh each):
 * a concert grand piano (~900 tris: curved case, open lid on its stick, keyboard with black keys, three legs, lyre),
 * a blocky spotted cow, an explosive red barrel with hazard bands, and the landing-shadow blob quad.
 * Every geometry is centred on its centre of mass (the analytic fall rotates around it).
 */

const _c = new THREE.Color();

function paint(g: THREE.BufferGeometry, hex: number): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  if (ng !== g) g.dispose();
  ng.deleteAttribute('uv');
  ng.deleteAttribute('uv1');
  ng.deleteAttribute('uv2');
  _c.setHex(hex).convertSRGBToLinear();
  const n = ng.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    col[i * 3] = _c.r;
    col[i * 3 + 1] = _c.g;
    col[i * 3 + 2] = _c.b;
  }
  ng.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return ng;
}

function box(w: number, h: number, d: number, x: number, y: number, z: number, hex: number): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  g.translate(x, y, z);
  return paint(g, hex);
}

function finish(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeBoundingBox();
  const c = g.boundingBox!.getCenter(new THREE.Vector3());
  g.translate(-c.x, -c.y, -c.z);
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

/** Grand piano outline (top view, keyboard along y = 0, the tail towards +y). */
function pianoShape(): THREE.Shape {
  const s = new THREE.Shape();
  s.moveTo(-0.75, 0);
  s.lineTo(0.75, 0);
  s.lineTo(0.75, 0.55);
  s.bezierCurveTo(0.75, 1.0, 0.05, 1.05, -0.05, 1.6);
  s.bezierCurveTo(-0.15, 2.05, -0.55, 2.1, -0.75, 1.95);
  s.lineTo(-0.75, 0);
  return s;
}

export function pianoGeometry(): THREE.BufferGeometry {
  const BLACK = 0x0d0d10, WHITE = 0xf4f1e8, GOLD = 0xc9a24a, FELT = 0x7a1420;
  const parts: THREE.BufferGeometry[] = [];
  const shape = pianoShape();
  // case: extruded wing shape (extrude → -y, shape y → +z), turned around so the tail goes to -Z (bass side at +X)
  const body = new THREE.ExtrudeGeometry(shape, { depth: 0.32, bevelEnabled: false, curveSegments: 7 });
  body.rotateX(Math.PI / 2);
  body.rotateY(Math.PI);
  body.translate(0, 0.97, 0); // case from y 0.65 to 0.97
  parts.push(paint(body, BLACK));
  // red felt just under the lid
  const felt = new THREE.ExtrudeGeometry(shape, { depth: 0.012, bevelEnabled: false, curveSegments: 7 });
  felt.rotateX(Math.PI / 2);
  felt.rotateY(Math.PI);
  felt.scale(0.94, 1, 0.94);
  felt.translate(0, 0.985, -0.06);
  parts.push(paint(felt, FELT));
  // lid, open on its stick: hinged along the straight bass side (x = +0.75)
  const lid = new THREE.ExtrudeGeometry(shape, { depth: 0.03, bevelEnabled: false, curveSegments: 7 });
  lid.rotateX(Math.PI / 2);
  lid.rotateY(Math.PI);
  lid.translate(-0.75, 0, 0); // hinge at x = 0
  lid.rotateZ(-0.55);
  lid.translate(0.75, 1.0, 0);
  parts.push(paint(lid, BLACK));
  // lid stick
  const stick = new THREE.CylinderGeometry(0.012, 0.012, 0.85, 5);
  stick.rotateZ(0.25);
  stick.translate(-0.45, 1.35, -0.9);
  parts.push(paint(stick, BLACK));
  // keyboard: white bed, black keys, key slip + fallboard
  parts.push(box(1.5, 0.07, 0.24, 0, 0.84, 0.12, WHITE));
  for (let i = 0; i < 18; i++) {
    const oct = Math.floor(i / 5), k = i % 5;
    const x = -0.68 + oct * 0.36 + [0.04, 0.1, 0.19, 0.25, 0.31][k];
    if (x > 0.7) break;
    parts.push(box(0.03, 0.04, 0.13, x, 0.89, 0.07, BLACK));
  }
  parts.push(box(1.56, 0.1, 0.04, 0, 0.82, 0.255, BLACK)); // key slip
  parts.push(box(1.5, 0.16, 0.05, 0, 0.98, 0.0, BLACK)); // fallboard / music desk base
  parts.push(box(0.9, 0.3, 0.02, 0, 1.15, -0.12, BLACK)); // music desk
  parts.push(box(0.08, 0.18, 0.28, -0.76, 0.86, 0.1, BLACK)); // cheek blocks
  parts.push(box(0.08, 0.18, 0.28, 0.76, 0.86, 0.1, BLACK));
  // legs (tapered, gold casters)
  const LEGS: [number, number][] = [[-0.66, 0.08], [0.66, 0.08], [0.55, -1.75]];
  for (const [x, z] of LEGS) {
    const l = new THREE.CylinderGeometry(0.075, 0.05, 0.65, 8);
    l.translate(x, 0.325, z);
    parts.push(paint(l, BLACK));
    parts.push(box(0.09, 0.05, 0.09, x, 0.025, z, GOLD));
  }
  // lyre + pedals
  parts.push(box(0.2, 0.45, 0.05, 0, 0.42, -0.25, BLACK));
  parts.push(box(0.26, 0.03, 0.12, 0, 0.12, -0.2, GOLD));
  return finish(parts);
}

export function cowGeometry(): THREE.BufferGeometry {
  const WHITE = 0xf3efe6, BLACK = 0x1c1a1a, PINK = 0xf0a6a6, HORN = 0xe8dcc0, HOOF = 0x2a2522;
  const parts: THREE.BufferGeometry[] = [];
  parts.push(box(0.8, 0.78, 1.7, 0, 1.15, 0, WHITE)); // barrel
  // patches (thin plates proud of the sides / back)
  parts.push(box(0.03, 0.42, 0.6, 0.41, 1.2, 0.25, BLACK));
  parts.push(box(0.03, 0.35, 0.45, -0.41, 1.1, -0.35, BLACK));
  parts.push(box(0.03, 0.3, 0.38, 0.41, 1.05, -0.5, BLACK));
  parts.push(box(0.5, 0.03, 0.55, 0.05, 1.55, -0.2, BLACK));
  parts.push(box(0.36, 0.03, 0.3, -0.1, 1.55, 0.5, BLACK));
  // head + muzzle + ears + horns
  parts.push(box(0.44, 0.46, 0.5, 0, 1.36, 1.05, WHITE));
  parts.push(box(0.3, 0.18, 0.04, 0.0, 1.5, 1.31, BLACK));
  parts.push(box(0.4, 0.22, 0.2, 0, 1.2, 1.36, PINK));
  parts.push(box(0.22, 0.08, 0.12, 0.3, 1.5, 0.98, BLACK));
  parts.push(box(0.22, 0.08, 0.12, -0.3, 1.5, 0.98, BLACK));
  parts.push(box(0.06, 0.16, 0.06, 0.16, 1.66, 0.98, HORN));
  parts.push(box(0.06, 0.16, 0.06, -0.16, 1.66, 0.98, HORN));
  // legs + hooves, udder, tail
  for (const [x, z] of [[0.26, 0.62], [-0.26, 0.62], [0.26, -0.62], [-0.26, -0.62]] as [number, number][]) {
    parts.push(box(0.2, 0.62, 0.2, x, 0.45, z, WHITE));
    parts.push(box(0.21, 0.14, 0.21, x, 0.07, z, HOOF));
  }
  parts.push(box(0.3, 0.16, 0.3, 0, 0.7, -0.45, PINK));
  parts.push(box(0.06, 0.6, 0.06, 0, 1.15, -0.88, WHITE));
  parts.push(box(0.1, 0.14, 0.1, 0, 0.82, -0.88, BLACK));
  return finish(parts);
}

export function barrelGeometry(): THREE.BufferGeometry {
  const RED = 0xc8261c, YEL = 0xf2c230, DARK = 0x3a1210;
  const parts: THREE.BufferGeometry[] = [];
  const c = new THREE.CylinderGeometry(0.3, 0.3, 0.9, 14);
  parts.push(paint(c, RED));
  for (const y of [-0.26, 0.26]) {
    const r = new THREE.CylinderGeometry(0.312, 0.312, 0.07, 14, 1, true);
    r.translate(0, y, 0);
    parts.push(paint(r, YEL));
  }
  const lid = new THREE.CylinderGeometry(0.26, 0.26, 0.02, 14);
  lid.translate(0, 0.455, 0);
  parts.push(paint(lid, DARK));
  parts.push(box(0.08, 0.04, 0.08, 0.14, 0.47, 0, YEL)); // bung
  return finish(parts);
}

/** Flat unit quad in XZ for the landing shadows. */
export function shadowGeometry(): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(1, 1);
  g.rotateX(-Math.PI / 2);
  g.deleteAttribute('normal');
  return g;
}

/** Soft dark blob; per-instance darkness in `aDark` (0..1). Instanced (three injects instanceMatrix). */
export function shadowMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    vertexShader: /* glsl */ `
      attribute float aDark;
      varying vec2 vUv;
      varying float vDark;
      void main() {
        vUv = uv * 2.0 - 1.0;
        vDark = aDark;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      varying float vDark;
      void main() {
        float r = length(vUv);
        float a = vDark * (1.0 - smoothstep(0.35, 1.0, r));
        if (a < 0.004) discard;
        gl_FragColor = vec4(0.06, 0.05, 0.12, a);
      }`,
  });
}
