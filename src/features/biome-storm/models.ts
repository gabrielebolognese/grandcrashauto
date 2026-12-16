import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { STORM } from '../../terrain/storm/kit';

/**
 * B25 · geometry + the ONE material of the realm's big things (tesla towers, anvils, the lightning tree). Every vertex
 * carries a colour and `aGlow` (rgb = glow colour, w = how much it glows at rest); every instance an `aFlash` (0 rest,
 * 1+ = a strike / an overload: the glowing parts blaze). The material is a MeshStandardMaterial patch: wet dark iron,
 * glowing coils / veins / glass breathing slowly (uTime). Model space: metres or unit pieces scaled per instance.
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _s = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color();

/** A piece: geometry (non-indexed) + flat colour + glow. */
function paint(g: THREE.BufferGeometry, color: number, glow = 0, glowColor: number = STORM.tesla, shade = 0): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  if (ng !== g) g.dispose();
  ng.deleteAttribute('uv');
  ng.deleteAttribute('uv1');
  const n = ng.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  const glw = new Float32Array(n * 4);
  _c.set(color);
  const gc = new THREE.Color(glowColor);
  const pos = ng.getAttribute('position');
  for (let i = 0; i < n; i++) {
    // a little vertical shading (darker toward the bottom of each piece) for depth
    const k = shade ? 1 - shade * 0.5 + shade * 0.5 * Math.sign(pos.getY(i)) : 1;
    col[i * 3] = _c.r * k;
    col[i * 3 + 1] = _c.g * k;
    col[i * 3 + 2] = _c.b * k;
    glw[i * 4] = gc.r;
    glw[i * 4 + 1] = gc.g;
    glw[i * 4 + 2] = gc.b;
    glw[i * 4 + 3] = glow;
  }
  ng.setAttribute('color', new THREE.BufferAttribute(col, 3));
  ng.setAttribute('aGlow', new THREE.BufferAttribute(glw, 4));
  if (!ng.getAttribute('normal')) ng.computeVertexNormals();
  return ng;
}

/** A box beam from a to b (thickness t × t). */
function beam(a: THREE.Vector3, b: THREE.Vector3, t: number, color: number, glow = 0, glowColor?: number): THREE.BufferGeometry {
  _d.subVectors(b, a);
  const L = _d.length();
  const g = new THREE.BoxGeometry(t, L, t);
  _q.setFromUnitVectors(UP, _d.normalize());
  _m.compose(_s.addVectors(a, b).multiplyScalar(0.5), _q, _a.set(1, 1, 1));
  g.applyMatrix4(_m);
  return paint(g, color, glow, glowColor);
}

/** A tapered tube from a (r0) to b (r1). */
function tube(a: THREE.Vector3, b: THREE.Vector3, r0: number, r1: number, seg: number, color: number, glow = 0, glowColor?: number, open = false): THREE.BufferGeometry {
  _d.subVectors(b, a);
  const L = _d.length();
  const g = new THREE.CylinderGeometry(r1, r0, L, seg, 1, open);
  _q.setFromUnitVectors(UP, _d.normalize());
  _m.compose(_s.addVectors(a, b).multiplyScalar(0.5), _q, _a.set(1, 1, 1));
  g.applyMatrix4(_m);
  return paint(g, color, glow, glowColor);
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  return g;
}

// ─────────────────────────────── tesla towers ───────────────────────────────

/** Width ratio top / bottom of one tower section (exponential taper: sections join without a step). */
export const TESLA_Q = 0.82;
/** Sections (D03 segments) per tower. */
export const TESLA_N = 6;
/** Base width (m) per metre of height, head radius per metre of height. */
export const TESLA_W0 = 0.085;
export const TESLA_CR = 0.075;

const IRON = 0x2c2f38;
const IRON2 = 0x3a3e4a;

/**
 * One lattice section in UNIT space: y 0 → 1, half-width 0.5 at the bottom → 0.5·q at the top, 4 legs, X bracing on
 * every face, a ring at the top. Instances scale it (w, hs, w).
 */
export function teslaSectionGeo(): THREE.BufferGeometry {
  const q = TESLA_Q;
  const parts: THREE.BufferGeometry[] = [];
  const c = [
    [1, 1],
    [-1, 1],
    [-1, -1],
    [1, -1],
  ];
  for (let k = 0; k < 4; k++) {
    const [x, z] = c[k];
    const [x2, z2] = c[(k + 1) % 4];
    // leg
    parts.push(beam(_a.set(x * 0.5, 0, z * 0.5).clone(), _b.set(x * 0.5 * q, 1, z * 0.5 * q).clone(), 0.055, IRON));
    // X bracing on the face k → k+1
    parts.push(beam(new THREE.Vector3(x * 0.5, 0.02, z * 0.5), new THREE.Vector3(x2 * 0.5 * q, 0.98, z2 * 0.5 * q), 0.028, IRON2));
    parts.push(beam(new THREE.Vector3(x2 * 0.5, 0.02, z2 * 0.5), new THREE.Vector3(x * 0.5 * q, 0.98, z * 0.5 * q), 0.028, IRON2));
    // the ring at the top (a faint cyan insulator line)
    parts.push(beam(new THREE.Vector3(x * 0.5 * q, 0.985, z * 0.5 * q), new THREE.Vector3(x2 * 0.5 * q, 0.985, z2 * 0.5 * q), 0.035, IRON2, 0.18));
  }
  return merge(parts);
}

/** Far LOD of a section: a dark tapered square prism (no caps). */
export function teslaSectionFarGeo(): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(0.5 * TESLA_Q * Math.SQRT2 * 0.55, 0.5 * Math.SQRT2 * 0.55, 1, 4, 1, true);
  g.rotateY(Math.PI / 4);
  g.translate(0, 0.5, 0);
  return paint(g, IRON, 0);
}

/**
 * The head in UNIT space (1 = the head radius), centred where D03 puts the crown (0.55 above the mast top): a big
 * glowing toroid, a spark sphere above it, a collar down to the mast.
 */
export function teslaHeadGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const tor = new THREE.TorusGeometry(1, 0.3, 8, 18);
  tor.rotateX(Math.PI / 2);
  parts.push(paint(tor, 0x4a5060, 0.85));
  const tor2 = new THREE.TorusGeometry(0.62, 0.14, 6, 14);
  tor2.rotateX(Math.PI / 2);
  tor2.translate(0, -0.42, 0);
  parts.push(paint(tor2, 0x3a3e4a, 0.5));
  const sph = new THREE.IcosahedronGeometry(0.42, 1);
  sph.translate(0, 0.5, 0);
  parts.push(paint(sph, 0x9fd0ff, 1.2, 0x9ff8ff));
  parts.push(tube(new THREE.Vector3(0, -0.62, 0), new THREE.Vector3(0, 0.2, 0), 0.22, 0.16, 8, IRON2));
  return merge(parts);
}

// ─────────────────────────────── floating anvils ───────────────────────────────

/** Box piece centred at c with size [x, y, z]. */
function box(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color: number, glow = 0, glowColor?: number): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(sx, sy, sz);
  g.translate(cx, cy, cz);
  return paint(g, color, glow, glowColor);
}

/** Jagged downward root (floating-island style): a tapered 6-sided tube with a jittered tip. */
function root(x: number, y: number, z: number, r: number, len: number, lean: number, color: number): THREE.BufferGeometry {
  const g = tube(new THREE.Vector3(x, y, z), new THREE.Vector3(x + lean, y - len, z + lean * 0.4), r, r * 0.06, 6, color);
  return g;
}

/**
 * A floating anvil in UNIT space (length 1 along +X, origin at the waist): a flat iron-rock top slab with a horn and a
 * square heel, a waist, feet, and jagged rock roots hanging below like a torn-off island. Charged cyan veins along the
 * top edges, violet cracks on the waist, a St. Elmo glow on the horn tip. Instances scale it (size, size·ky, size·kz).
 */
export const ANVIL_TOP = 0.21;
export const ANVIL_BOTTOM = -0.78;
export function anvilGeo(): THREE.BufferGeometry {
  const A = STORM.anvil;
  const SIDE = 0x2c2f38;
  const ROCK = 0x24242c;
  const parts: THREE.BufferGeometry[] = [
    box(0.05, 0.13, 0, 1.0, 0.16, 0.4, A),
    box(-0.5, 0.12, 0, 0.16, 0.14, 0.32, SIDE),
    tube(new THREE.Vector3(0.52, 0.15, 0), new THREE.Vector3(0.96, 0.18, 0), 0.1, 0.012, 7, A),
    box(0, -0.04, 0, 0.42, 0.18, 0.26, SIDE),
    box(0, -0.18, 0, 0.64, 0.1, 0.42, SIDE),
    root(0, -0.23, 0, 0.24, 0.55, 0.05, ROCK),
    root(0.2, -0.22, 0.1, 0.1, 0.3, 0.07, ROCK),
    root(-0.22, -0.22, -0.08, 0.12, 0.36, -0.06, ROCK),
    // charged veins on the top edges, cracks on the waist, the horn's St. Elmo glow
    box(0.05, ANVIL_TOP + 0.002, 0.19, 0.92, 0.01, 0.012, 0x9ff8ff, 0.9),
    box(0.05, ANVIL_TOP + 0.002, -0.19, 0.92, 0.01, 0.012, 0x9ff8ff, 0.9),
    box(0.211, -0.04, 0.02, 0.006, 0.14, 0.012, 0xb08aff, 0.8, STORM.violet),
    box(-0.211, -0.02, -0.04, 0.006, 0.12, 0.012, 0xb08aff, 0.8, STORM.violet),
    box(0.05, -0.04, 0.131, 0.22, 0.01, 0.006, 0xb08aff, 0.7, STORM.violet),
  ];
  const tip = new THREE.IcosahedronGeometry(0.03, 0);
  tip.translate(0.96, 0.18, 0);
  parts.push(paint(tip, 0xe8f0ff, 1.6, 0xb8fcff));
  return merge(parts);
}

// ─────────────────────────────── the lightning tree ───────────────────────────────

/** Trunk sections (D03 segments), taper per section, base radius per metre of height. */
export const TREE_N = 5;
export const TREE_Q = 0.7;
export const TREE_R0 = 0.034;

/**
 * One charred trunk section in UNIT space (y 0 → 1, radius 0.5 → 0.5·q): deep-grooved black bark with blue glass
 * seams glowing in the cracks (the current's old paths).
 */
export function treeSectionGeo(): THREE.BufferGeometry {
  const q = TREE_Q;
  const parts: THREE.BufferGeometry[] = [];
  const bark = new THREE.CylinderGeometry(0.5 * q, 0.5, 1, 11, 3, true);
  bark.translate(0, 0.5, 0);
  // grooves: push every other column of vertices inward
  const pos = bark.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const a = Math.atan2(z, x);
    const k = Math.round((a / (Math.PI * 2)) * 11);
    const g = k % 2 === 0 ? 0.88 : 1.04;
    pos.setX(i, x * g);
    pos.setZ(i, z * g);
  }
  parts.push(paint(bark, STORM.charred));
  // glowing glass seams in three of the grooves
  for (let k = 0; k < 3; k++) {
    const a = (k / 3) * Math.PI * 2 + 0.3;
    const r0 = 0.5 * 0.9;
    const r1 = 0.5 * q * 0.9;
    parts.push(beam(new THREE.Vector3(Math.cos(a) * r0, 0, Math.sin(a) * r0), new THREE.Vector3(Math.cos(a + 0.15) * r1, 1, Math.sin(a + 0.15) * r1), 0.025, STORM.glassDeep, 0.85, STORM.glassEdge));
  }
  return merge(parts);
}

/**
 * One glass branch in UNIT space: base at the origin, reaching 1 along +Y; charred for its first fifth, then blue glass
 * (deep → pale tips) that glows, forking twice near the end. Roots use it too (scaled, pointing down and out).
 */
export function treeBranchGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const P = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  parts.push(tube(P(0, -0.02, 0), P(0.02, 0.22, 0), 0.05, 0.04, 7, STORM.charred));
  parts.push(tube(P(0.02, 0.22, 0), P(0.0, 0.62, 0.03), 0.04, 0.026, 6, STORM.glassDeep, 0.7, STORM.glassDeep));
  parts.push(tube(P(0.0, 0.62, 0.03), P(-0.03, 1.0, 0.0), 0.026, 0.004, 6, 0x6ab0ff, 1.0, STORM.glassEdge));
  parts.push(tube(P(0.0, 0.5, 0.02), P(0.2, 0.82, -0.04), 0.02, 0.003, 5, 0x6ab0ff, 1.0, STORM.glassEdge));
  parts.push(tube(P(0.0, 0.7, 0.03), P(-0.16, 0.9, 0.12), 0.016, 0.003, 5, 0x9fd0ff, 1.1, STORM.glassEdge));
  parts.push(tube(P(0.01, 0.35, 0.0), P(0.12, 0.52, 0.1), 0.016, 0.003, 5, 0x6ab0ff, 0.9, STORM.glassEdge));
  return merge(parts);
}

// ─────────────────────────────── road lightning rods ───────────────────────────────

/** A 16 m roadside lightning rod in metres: a concrete foot, a steel mast with a collar, a glowing cyan tip. */
export function rodGeo(): THREE.BufferGeometry {
  const P = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const parts: THREE.BufferGeometry[] = [
    box(0, 0.4, 0, 1.1, 0.8, 1.1, 0x3a3a42),
    tube(P(0, 0.8, 0), P(0, 15.2, 0), 0.14, 0.08, 6, 0x7a808e),
    tube(P(0, 12.6, 0), P(0, 12.9, 0), 0.32, 0.32, 8, 0x6a707e, 0.25),
    tube(P(0, 15.2, 0), P(0, 16.3, 0), 0.08, 0.01, 5, 0xc0c8d8),
  ];
  const tip = new THREE.IcosahedronGeometry(0.2, 0);
  tip.translate(0, 16.1, 0);
  parts.push(paint(tip, 0x9ff8ff, 1.4));
  // reflective cyan stud at the foot (the road's studs)
  parts.push(box(0, 0.82, 0.56, 0.3, 0.12, 0.04, STORM.tesla, 0.8));
  return merge(parts);
}

// ─────────────────────────────── the material ───────────────────────────────

let MAT: THREE.MeshStandardMaterial | null = null;

/** The shared realm material (instanced meshes with `aFlash` per instance). */
export function stormMaterial(): THREE.MeshStandardMaterial {
  if (MAT) return MAT;
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.55 });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    sh.vertexShader = sh.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec4 aGlow;
attribute float aFlash;
varying vec4 vGlow;
varying float vFlash;
varying float vPh;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vGlow = aGlow;
vFlash = aFlash;
#ifdef USE_INSTANCING
vPh = instanceMatrix[3].x * 0.013 + instanceMatrix[3].z * 0.017;
#else
vPh = 0.0;
#endif`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uTime;
varying vec4 vGlow;
varying float vFlash;
varying float vPh;`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
{
  float breathe = 0.55 + 0.25 * sin(uTime * 2.3 + vPh) + 0.2 * sin(uTime * 17.0 + vPh * 3.0) * step(0.6, vGlow.w);
  totalEmissiveRadiance += vGlow.rgb * (vGlow.w * breathe * 1.6 + vFlash * (0.4 + vGlow.w) * 3.0);
}`,
      );
  };
  m.customProgramCacheKey = () => 'b25-storm-v1';
  MAT = m;
  return m;
}

/** An instanced mesh of the realm material with its `aFlash` attribute (cap instances, count 0). */
export function stormInstanced(geo: THREE.BufferGeometry, cap: number, owner: string): THREE.InstancedMesh {
  const mesh = new THREE.InstancedMesh(geo, stormMaterial(), cap);
  mesh.count = 0;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const flash = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
  flash.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('aFlash', flash);
  mesh.frustumCulled = false;
  mesh.userData.owner = owner;
  return mesh;
}
