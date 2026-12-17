import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * Y04 · procedural mothership geometry + materials (one hull draw call, one rim-lights draw call, one glow-ball draw
 * call for the 8 pods + core + laser charge). Model space: centre of the disc at the origin, Ø 420 m, rim at y ≈ 0,
 * top bridge +36, underside −6…−26, lower dome (two bay doors) hangs to ≈ −58. The group is scaled for other diameters.
 *
 * Hull vertex attributes: color (albedo, also the emissive colour), aGlow (> 0 = steady glow × uGlow, < 0 = torn cut
 * face × uCap), aUfo (x = part: 0 hull / 1 left bay door / 2 right bay door, y = half: −1 (x < 0) / +1). The vertex
 * shader swings the doors open about their outer hinges (uOpen rad) and moves each half by uHalfA / uHalfB (the split).
 */

export const HULL_R = 211;
/** Underside where the dome hangs, the dome radius and depth, the well (cavity) radius. */
export const DOME_Y = -26;
export const DOME_R = 59;
export const DOME_D = 32;
export const WELL_R = 58;
/** The core ball (model space) and its radius. */
export const CORE_Y = -20;
export const CORE_R = 20;
/** Pods: radius on the disc, height, ball radius. */
export const POD_R = 200;
export const POD_Y = -9;
export const POD_SIZE = 10;
/** Tractor-beam emitter (bottom of the closed dome). */
export const EMIT_Y = DOME_Y - DOME_D;

// [r, y, colour, glow]
const PEARL = 0xdfe1ee, SILVER = 0xb9bccd, STEEL = 0x8b8fa6, DARK = 0x4a4e66, DEEP = 0x2c2f40, CYAN = 0x6ff4ff, AMBER = 0xffc36b;
const PROFILE: [number, number, number, number][] = [
  [0, -4.5, DEEP, 0],
  [30, -4.8, DEEP, 0],
  [38, -5, CYAN, 1.4],
  [40, -5.2, DEEP, 0],
  [WELL_R, -6, DARK, 0],
  [WELL_R, -16, CYAN, 0.9],
  [WELL_R, -26, DARK, 0],
  [61, -26, STEEL, 0],
  [75, -24, DARK, 0],
  [108, -20.3, DARK, 0],
  [110, -20, CYAN, 2.2],
  [112, -19.7, DARK, 0],
  [148, -15.3, STEEL, 0],
  [172, -11.8, DARK, 0],
  [174, -11.5, CYAN, 1.6],
  [176, -11.2, DARK, 0],
  [204, -6.5, STEEL, 0],
  [210, -4, DEEP, 0],
  [211, -1.5, AMBER, 0.6],
  [208, 0.8, SILVER, 0],
  [200, 2.5, PEARL, 0],
  [180, 5.5, PEARL, 0],
  [150, 9, SILVER, 0],
  [148, 9.3, STEEL, 0],
  [110, 13, PEARL, 0],
  [70, 16.5, PEARL, 0],
  [46, 18.6, STEEL, 0],
  [44, 19, AMBER, 1.1],
  [38, 22, SILVER, 0],
  [30, 28, PEARL, 0],
  [20, 33, PEARL, 0],
  [10, 35.5, PEARL, 0],
  [0, 36, PEARL, 0],
];

const _c = new THREE.Color();

/** One half lathe (phi range π): colour + glow from the profile, radial panel grooves, aUfo. */
function halfLathe(segs: number, half: -1 | 1): THREE.BufferGeometry {
  const pts = PROFILE.map(([r, y]) => new THREE.Vector2(r, y));
  // LatheGeometry: x = r sin φ, z = r cos φ → φ ∈ [0, π] is x ≥ 0 (half +1), [π, 2π] is x ≤ 0 (half −1)
  const g = new THREE.LatheGeometry(pts, segs, half > 0 ? 0 : Math.PI, Math.PI);
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const n = pos.count;
  const col = new Float32Array(n * 3), glow = new Float32Array(n), ufo = new Float32Array(n * 2);
  const P = PROFILE.length;
  for (let i = 0; i < n; i++) {
    const pi = i % P; // lathe vertex order: for each segment column, every profile point
    const [r, , hex, gl] = PROFILE[pi];
    _c.setHex(hex);
    const x = pos.getX(i), z = pos.getZ(i);
    const a = Math.atan2(x, z);
    // 24 radial panel grooves on the top, 16 on the underside (a soft darker line)
    const k = pi > 17 ? 24 : 16;
    const f = Math.abs(((a / (Math.PI * 2)) * k + 1000.5) % 1 - 0.5);
    if (r > 50 && f < 0.035) _c.multiplyScalar(0.55);
    col[i * 3] = _c.r;
    col[i * 3 + 1] = _c.g;
    col[i * 3 + 2] = _c.b;
    glow[i] = gl;
    ufo[i * 2] = 0;
    ufo[i * 2 + 1] = half;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aGlow', new THREE.BufferAttribute(glow, 1));
  g.setAttribute('aUfo', new THREE.BufferAttribute(ufo, 2));
  g.deleteAttribute('uv');
  return g;
}

/** The cut faces of one half (shown when it splits): the profile polygon in the plane x = 0, both sides of the axis. */
function halfCaps(half: -1 | 1): THREE.BufferGeometry {
  const shape = new THREE.Shape(PROFILE.map(([r, y]) => new THREE.Vector2(r, y)));
  const parts: THREE.BufferGeometry[] = [];
  for (const side of [1, -1]) {
    const s = new THREE.ShapeGeometry(shape, 1);
    const p = s.getAttribute('position') as THREE.BufferAttribute;
    const nrm = s.getAttribute('normal') as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) {
      const r = p.getX(i), y = p.getY(i);
      p.setXYZ(i, 0, y, r * side);
      nrm.setXYZ(i, -half, 0, 0);
    }
    const c = p.count;
    const col = new Float32Array(c * 3), glow = new Float32Array(c), ufo = new Float32Array(c * 2);
    _c.setHex(0xff6a2a);
    for (let i = 0; i < c; i++) {
      col[i * 3] = _c.r;
      col[i * 3 + 1] = _c.g;
      col[i * 3 + 2] = _c.b;
      glow[i] = -1;
      ufo[i * 2] = 0;
      ufo[i * 2 + 1] = half;
    }
    s.setAttribute('color', new THREE.BufferAttribute(col, 3));
    s.setAttribute('aGlow', new THREE.BufferAttribute(glow, 1));
    s.setAttribute('aUfo', new THREE.BufferAttribute(ufo, 2));
    s.deleteAttribute('uv');
    parts.push(s);
  }
  const m = mergeGeometries(parts, false)!;
  for (const g of parts) g.dispose();
  return m;
}

/** One bay door: a quarter of the lower dome hemisphere (x < 0 → part 1, x > 0 → part 2). */
function door(side: -1 | 1, segs: number): THREE.BufferGeometry {
  // SphereGeometry: x = −r cos φ sin θ → φ ∈ [−π/2, π/2] gives x ≤ 0, φ ∈ [π/2, 3π/2] gives x ≥ 0
  const g = new THREE.SphereGeometry(DOME_R, segs, 8, side < 0 ? -Math.PI / 2 : Math.PI / 2, Math.PI, Math.PI / 2, Math.PI / 2);
  g.scale(1, DOME_D / DOME_R, 1);
  g.translate(0, DOME_Y, 0);
  g.computeVertexNormals();
  const p = g.getAttribute('position') as THREE.BufferAttribute;
  const c = p.count;
  const col = new Float32Array(c * 3), glow = new Float32Array(c), ufo = new Float32Array(c * 2);
  for (let i = 0; i < c; i++) {
    const y = p.getY(i);
    const t = (DOME_Y - y) / DOME_D; // 0 at the hinge line, 1 at the bottom
    const ring = Math.abs(t - 0.55) < 0.06 || t > 0.93;
    _c.setHex(ring ? CYAN : t > 0.4 ? 0x3d4766 : DARK);
    col[i * 3] = _c.r;
    col[i * 3 + 1] = _c.g;
    col[i * 3 + 2] = _c.b;
    glow[i] = ring ? 1.8 : 0;
    ufo[i * 2] = side < 0 ? 1 : 2;
    ufo[i * 2 + 1] = side;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aGlow', new THREE.BufferAttribute(glow, 1));
  g.setAttribute('aUfo', new THREE.BufferAttribute(ufo, 2));
  g.deleteAttribute('uv');
  return g;
}

/** The whole hull in one geometry (≈ 5–6k triangles at 96 segments). */
export function buildHullGeometry(segs: number): THREE.BufferGeometry {
  const parts = [halfLathe(segs >> 1, -1), halfLathe(segs >> 1, 1), halfCaps(-1), halfCaps(1), door(-1, segs >> 2), door(1, segs >> 2)];
  const g = mergeGeometries(parts.map((p) => (p.index ? p.toNonIndexed() : p)), false)!;
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  if (g.boundingSphere) g.boundingSphere.radius = 300; // the halves move apart when it splits
  return g;
}

/** A small attack saucer (Ø 12 m) with the hull's attributes (instanced with the hull material). */
export function buildDroneGeometry(): THREE.BufferGeometry {
  const prof: [number, number, number, number][] = [
    [0, -1.6, DEEP, 0], [2.2, -1.5, CYAN, 2.5], [3, -1.2, DARK, 0], [5.6, -0.4, STEEL, 0], [6, 0, AMBER, 1.5],
    [5.6, 0.4, SILVER, 0], [3, 1, PEARL, 0], [1.8, 1.8, 0x9fe8ff, 0.8], [0, 2.2, 0x9fe8ff, 0.8],
  ];
  const g = new THREE.LatheGeometry(prof.map(([r, y]) => new THREE.Vector2(r, y)), 16);
  const n = g.getAttribute('position').count;
  const P = prof.length;
  const col = new Float32Array(n * 3), glow = new Float32Array(n), ufo = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const [, , hex, gl] = prof[i % P];
    _c.setHex(hex);
    col[i * 3] = _c.r;
    col[i * 3 + 1] = _c.g;
    col[i * 3 + 2] = _c.b;
    glow[i] = gl;
    ufo[i * 2 + 1] = 1;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aGlow', new THREE.BufferAttribute(glow, 1));
  g.setAttribute('aUfo', new THREE.BufferAttribute(ufo, 2));
  g.deleteAttribute('uv');
  return g;
}

export interface HullUniforms {
  uOpen: { value: number };
  uGlow: { value: number };
  uCap: { value: number };
  uHalfA: { value: THREE.Matrix4 };
  uHalfB: { value: THREE.Matrix4 };
}

/** The hull material (MeshStandard + vertex colours, patched): shared by the disc and the drones. */
export function makeHullMaterial(): { material: THREE.MeshStandardMaterial; uniforms: HullUniforms } {
  const uniforms: HullUniforms = {
    uOpen: { value: 0 },
    uGlow: { value: 1 },
    uCap: { value: 0 },
    uHalfA: { value: new THREE.Matrix4() },
    uHalfB: { value: new THREE.Matrix4() },
  };
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.72, roughness: 0.3, side: THREE.DoubleSide });
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec2 aUfo;
attribute float aGlow;
uniform float uOpen;
uniform mat4 uHalfA;
uniform mat4 uHalfB;
varying float vUfoGlow;`,
      )
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
float ufoAng = aUfo.x < 0.5 ? 0.0 : (aUfo.x < 1.5 ? -uOpen : uOpen);
float ufoC = cos(ufoAng), ufoS = sin(ufoAng);
mat3 ufoRd = mat3(ufoC, ufoS, 0.0, -ufoS, ufoC, 0.0, 0.0, 0.0, 1.0);
vec3 ufoHinge = vec3(aUfo.x < 1.5 ? ${(-DOME_R).toFixed(1)} : ${DOME_R.toFixed(1)}, ${DOME_Y.toFixed(1)}, 0.0);
mat4 ufoH = aUfo.y < 0.0 ? uHalfA : uHalfB;
mat3 ufoR = mat3(ufoH) * ufoRd;
vec3 ufoT = (ufoH * vec4(ufoHinge - ufoRd * ufoHinge, 1.0)).xyz;
objectNormal = ufoR * objectNormal;
vUfoGlow = aGlow;`,
      )
      .replace('#include <begin_vertex>', 'vec3 transformed = ufoR * vec3(position) + ufoT;');
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uGlow;
uniform float uCap;
varying float vUfoGlow;`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
#ifdef USE_COLOR
totalEmissiveRadiance += vColor.rgb * (vUfoGlow > 0.0 ? vUfoGlow * uGlow : -vUfoGlow * uCap);
#endif`,
      );
  };
  m.customProgramCacheKey = () => 'ufo-hull-v1';
  return { material: m, uniforms };
}

export interface RimUniforms {
  uTime: { value: number };
  uPower: { value: number };
}

/** Rim lights: 72 crawling amber lamps on the rim + 40 cyan ones on the underside, one InstancedMesh. */
export function buildRimLights(): { mesh: THREE.InstancedMesh; uniforms: RimUniforms; material: THREE.MeshBasicMaterial } {
  const NA = 72, NB = 40;
  const geo = new THREE.BoxGeometry(5, 2.2, 2.6);
  geo.deleteAttribute('uv');
  const rim = new Float32Array((NA + NB) * 2);
  const uniforms: RimUniforms = { uTime: { value: 0 }, uPower: { value: 1 } };
  const mat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec2 aRim;
uniform float uTime;
uniform float uPower;
varying vec3 vRim;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
float rimA = aRim.y < 0.5
  ? pow(0.5 + 0.5 * sin(aRim.x * 6.2832 * 6.0 - uTime * 2.6), 6.0)
  : pow(0.5 + 0.5 * sin(aRim.x * 6.2832 * 4.0 + uTime * 3.4), 10.0);
float rimB = (0.18 + 5.0 * rimA) * uPower;
vRim = (aRim.y < 0.5 ? vec3(1.0, 0.78, 0.45) : vec3(0.45, 0.95, 1.0)) * rimB;`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vRim;')
      .replace('vec4 diffuseColor = vec4( diffuse, opacity );', 'vec4 diffuseColor = vec4( vRim, opacity );');
  };
  mat.customProgramCacheKey = () => 'ufo-rim-v1';
  const mesh = new THREE.InstancedMesh(geo, mat, NA + NB);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3(1, 1, 1);
  const up = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < NA + NB; i++) {
    const ring = i < NA ? 0 : 1;
    const f = ring ? (i - NA) / NB : i / NA;
    const a = f * Math.PI * 2;
    const r = ring ? 150 : 211.6;
    p.set(Math.sin(a) * r, ring ? -15.6 : -1.4, Math.cos(a) * r);
    q.setFromAxisAngle(up, a + Math.PI / 2);
    s.set(ring ? 3 : 1, ring ? 0.5 : 1, ring ? 1.4 : 1);
    m.compose(p, q, s);
    mesh.setMatrixAt(i, m);
    rim[i * 2] = f;
    rim[i * 2 + 1] = ring;
  }
  geo.setAttribute('aRim', new THREE.InstancedBufferAttribute(rim, 2));
  mesh.instanceMatrix.needsUpdate = true;
  mesh.frustumCulled = false;
  return { mesh, uniforms, material: mat };
}

/** Glow balls: 8 pods + the core (8) + the laser charge (9). Unlit, HDR instance colours. */
export function buildGlowBalls(): { mesh: THREE.InstancedMesh; material: THREE.MeshBasicMaterial } {
  const geo = new THREE.IcosahedronGeometry(1, 2);
  geo.deleteAttribute('uv');
  const mat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const mesh = new THREE.InstancedMesh(geo, mat, 10);
  mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(30), 3);
  mesh.frustumCulled = false;
  return { mesh, material: mat };
}

/** Model-space position of pod i (of n). */
export function podPos(i: number, n: number, out: THREE.Vector3): THREE.Vector3 {
  const a = ((i + 0.5) / n) * Math.PI * 2;
  return out.set(Math.sin(a) * POD_R, POD_Y, Math.cos(a) * POD_R);
}
