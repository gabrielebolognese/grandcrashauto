import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';
import { warmMaterials } from '../../../core/warm';
import type { GameContext } from '../../../game/contracts';
import { createGlowMaterial } from '../../../terrain/material';

/**
 * B14-b · Structure kit: a tiny flat-shaded geometry builder (position, normal, linear vertex colour, `aGlow` for the
 * shared W03 glow material: emissive = colour code × night, breathing), the shared materials (glow + see-through
 * glass), and `Batch`: ONE BatchedMesh per structure (every solid part = an instance, 1 draw call) whose instances can
 * ride D03 collapse segments (`bindSegment` + `write`). Everything is built once per structure, in ctx.tasks slices.
 */

/** aGlow value of a part: glow code (src/terrain/gen/violet.ts GLOW) + intensity 0..1. */
export const glowOf = (code: number, intensity: number): number => 2 * code + Math.max(0, Math.min(1, intensity));

const _c = new THREE.Color();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

const ICO: Float32Array[] = [];
function ico(detail: 0 | 1): Float32Array {
  if (!ICO[detail]) {
    const g = new THREE.IcosahedronGeometry(1, detail);
    const ng = g.index ? g.toNonIndexed() : g;
    ICO[detail] = new Float32Array((ng.getAttribute('position') as THREE.BufferAttribute).array);
    g.dispose();
    if (ng !== g) ng.dispose();
  }
  return ICO[detail];
}

/** Ring point scratch (≤ 24 sides). */
const RX = new Float32Array(25 * 3);
const RY = new Float32Array(25 * 3);

export class Kit {
  private pos: number[] = [];
  private nor: number[] = [];
  private col: number[] = [];
  private glw: number[] = [];
  /** Current transform of every primitive. */
  readonly m = new THREE.Matrix4();
  private stack: THREE.Matrix4[] = [];
  private seed: number;

  constructor(seed = 1) {
    this.seed = (seed >>> 0) || 1;
  }

  get tris(): number {
    return this.pos.length / 9;
  }

  private rand(): number {
    let t = (this.seed = (this.seed + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Multiply the current transform by `m` (saved: `pop()` restores it). */
  push(m: THREE.Matrix4): this {
    this.stack.push(this.m.clone());
    this.m.multiply(m);
    return this;
  }

  /** push(translate (x, y, z) · rotateY(yaw)). */
  at(x: number, y: number, z: number, yaw = 0): this {
    _q.setFromAxisAngle(UP, yaw);
    return this.push(_m.compose(_v.set(x, y, z), _q, _s.set(1, 1, 1)));
  }

  pop(): this {
    const m = this.stack.pop();
    if (m) this.m.copy(m);
    return this;
  }

  /** One triangle in the current frame (counter-clockwise = front). */
  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, color: number, glow = 0): void {
    _a.set(ax, ay, az).applyMatrix4(this.m);
    _b.set(bx, by, bz).applyMatrix4(this.m);
    _v.set(cx, cy, cz).applyMatrix4(this.m);
    _d.subVectors(_b, _a);
    _w.subVectors(_v, _a);
    _u.crossVectors(_d, _w);
    const l = _u.length();
    if (l < 1e-9) return;
    _u.multiplyScalar(1 / l);
    _c.set(color);
    const k = (0.86 + 0.14 * (_u.y * 0.5 + 0.5)) * (0.95 + 0.1 * this.rand());
    this.pos.push(_a.x, _a.y, _a.z, _b.x, _b.y, _b.z, _v.x, _v.y, _v.z);
    for (let i = 0; i < 3; i++) {
      this.nor.push(_u.x, _u.y, _u.z);
      this.col.push(_c.r * k, _c.g * k, _c.b * k);
      this.glw.push(glow);
    }
  }

  quad(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, x3: number, y3: number, z3: number, color: number, glow = 0): void {
    this.tri(x0, y0, z0, x1, y1, z1, x2, y2, z2, color, glow);
    this.tri(x0, y0, z0, x2, y2, z2, x3, y3, z3, color, glow);
  }

  /** Axis-aligned box in the current frame (centre, half extents), optional yaw about its centre. */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, color: number, glow = 0, yaw = 0): void {
    if (yaw) this.at(cx, cy, cz, yaw);
    else this.at(cx, cy, cz);
    const top = color;
    // +Y, −Y, +X, −X, +Z, −Z
    this.quad(-hx, hy, hz, hx, hy, hz, hx, hy, -hz, -hx, hy, -hz, top, glow);
    this.quad(-hx, -hy, -hz, hx, -hy, -hz, hx, -hy, hz, -hx, -hy, hz, color, glow);
    this.quad(hx, -hy, hz, hx, -hy, -hz, hx, hy, -hz, hx, hy, hz, color, glow);
    this.quad(-hx, -hy, -hz, -hx, -hy, hz, -hx, hy, hz, -hx, hy, -hz, color, glow);
    this.quad(-hx, -hy, hz, hx, -hy, hz, hx, hy, hz, -hx, hy, hz, color, glow);
    this.quad(hx, -hy, -hz, -hx, -hy, -hz, -hx, hy, -hz, hx, hy, -hz, color, glow);
    this.pop();
  }

  /** Box from `a` to `b` (its long axis), `w` wide (horizontal-ish side), `t` thick. */
  beam(ax: number, ay: number, az: number, bx: number, by: number, bz: number, w: number, t: number, color: number, glow = 0): void {
    _d.set(bx - ax, by - ay, bz - az);
    const L = _d.length();
    if (L < 1e-6) return;
    _d.multiplyScalar(1 / L);
    // side axis: horizontal perpendicular (or X for vertical beams)
    _u.crossVectors(UP, _d);
    if (_u.lengthSq() < 1e-6) _u.set(1, 0, 0);
    _u.normalize();
    _w.crossVectors(_d, _u).normalize();
    _m.makeBasis(_u, _w, _d).setPosition((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
    this.push(_m);
    this.box(0, 0, 0, w / 2, t / 2, L / 2, color, glow);
    this.pop();
  }

  /** A tube from a to b (n sides, radius r0 → r1, optional caps, deterministic jitter 0..1). */
  tube(ax: number, ay: number, az: number, bx: number, by: number, bz: number, r0: number, r1: number, n: number, color: number, glow = 0, caps = true, jitter = 0, color1 = color, inward = false): void {
    n = Math.max(3, Math.min(24, n | 0));
    _d.set(bx - ax, by - ay, bz - az);
    const L = _d.length();
    if (L < 1e-6) return;
    _d.multiplyScalar(1 / L);
    _u.crossVectors(Math.abs(_d.y) > 0.95 ? _v.set(1, 0, 0) : UP, _d).normalize();
    _w.crossVectors(_d, _u).normalize();
    for (let k = 0; k <= n; k++) {
      const t = (k % n) / n;
      const ang = t * Math.PI * 2;
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const j0 = jitter ? 1 + (this.rand() - 0.5) * jitter : 1;
      const j1 = jitter ? 1 + (this.rand() - 0.5) * jitter : 1;
      if (k === n) {
        RX[k * 3] = RX[0];
        RX[k * 3 + 1] = RX[1];
        RX[k * 3 + 2] = RX[2];
        RY[k * 3] = RY[0];
        RY[k * 3 + 1] = RY[1];
        RY[k * 3 + 2] = RY[2];
        break;
      }
      RX[k * 3] = ax + (_u.x * c + _w.x * s) * r0 * j0;
      RX[k * 3 + 1] = ay + (_u.y * c + _w.y * s) * r0 * j0;
      RX[k * 3 + 2] = az + (_u.z * c + _w.z * s) * r0 * j0;
      RY[k * 3] = bx + (_u.x * c + _w.x * s) * r1 * j1;
      RY[k * 3 + 1] = by + (_u.y * c + _w.y * s) * r1 * j1;
      RY[k * 3 + 2] = bz + (_u.z * c + _w.z * s) * r1 * j1;
    }
    for (let k = 0; k < n; k++) {
      const i = k * 3;
      const j = (k + 1) * 3;
      if (inward) {
        this.tri(RX[i], RX[i + 1], RX[i + 2], RY[j], RY[j + 1], RY[j + 2], RX[j], RX[j + 1], RX[j + 2], color, glow);
        if (r1 > 1e-4) this.tri(RX[i], RX[i + 1], RX[i + 2], RY[i], RY[i + 1], RY[i + 2], RY[j], RY[j + 1], RY[j + 2], color1, glow);
        continue;
      }
      this.tri(RX[i], RX[i + 1], RX[i + 2], RX[j], RX[j + 1], RX[j + 2], RY[j], RY[j + 1], RY[j + 2], color, glow);
      if (r1 > 1e-4) this.tri(RX[i], RX[i + 1], RX[i + 2], RY[j], RY[j + 1], RY[j + 2], RY[i], RY[i + 1], RY[i + 2], color1, glow);
    }
    if (caps) {
      for (let k = 1; k + 1 < n; k++) {
        const i = k * 3;
        const j = (k + 1) * 3;
        this.tri(RX[0], RX[1], RX[2], RX[j], RX[j + 1], RX[j + 2], RX[i], RX[i + 1], RX[i + 2], color, glow);
        if (r1 > 1e-4) this.tri(RY[0], RY[1], RY[2], RY[i], RY[i + 1], RY[i + 2], RY[j], RY[j + 1], RY[j + 2], color1, glow);
      }
    }
  }

  /** Icosphere blob (detail 0 = 20 faces, 1 = 80), radii rx/ry/rz, deterministic jitter. */
  blob(cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, color: number, glow = 0, detail: 0 | 1 = 0, jitter = 0.2): void {
    const P = ico(detail);
    const jk = this.rand() * 91.7;
    const J = (x: number, y: number, z: number) => {
      if (!jitter) return 1;
      const h = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719 + jk) * 43758.5453;
      return 1 + (h - Math.floor(h) - 0.5) * jitter;
    };
    for (let i = 0; i < P.length; i += 9) {
      const f0 = J(P[i], P[i + 1], P[i + 2]);
      const f1 = J(P[i + 3], P[i + 4], P[i + 5]);
      const f2 = J(P[i + 6], P[i + 7], P[i + 8]);
      this.tri(
        cx + P[i] * rx * f0, cy + P[i + 1] * ry * f0, cz + P[i + 2] * rz * f0,
        cx + P[i + 3] * rx * f1, cy + P[i + 4] * ry * f1, cz + P[i + 5] * rz * f1,
        cx + P[i + 6] * rx * f2, cy + P[i + 7] * ry * f2, cz + P[i + 8] * rz * f2,
        color, glow,
      );
    }
  }

  /** Flat disc / polygon slab (n sides) centred at (cx, cy, cz), top at cy + t/2. */
  disc(cx: number, cy: number, cz: number, r: number, t: number, n: number, color: number, glow = 0): void {
    this.tube(cx, cy - t / 2, cz, cx, cy + t / 2, cz, r, r, n, color, glow, true);
  }

  /** The built geometry (non-indexed; `aGlow` always present for the glow material). */
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aGlow', new THREE.Float32BufferAttribute(this.glw, 1));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }

  /** Start over (keeps the PRNG running). */
  reset(): this {
    this.pos.length = 0;
    this.nor.length = 0;
    this.col.length = 0;
    this.glw.length = 0;
    this.m.identity();
    this.stack.length = 0;
    return this;
  }
}

// ─────────────────────────────── shared materials ───────────────────────────────

/** See-through glass (lodge walls, dome panels): fresnel alpha, instance tint glowing at night (lit interiors). */
function createVioletGlass(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, transparent: true, opacity: 0.26, roughness: 0.04, metalness: 0.1, envMapIntensity: 2.2, depthWrite: false, side: THREE.DoubleSide });
  mat.name = 'violet.glass';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
{
  float vgFr = pow(1.0 - abs(dot(normalize(vViewPosition), normal)), 2.5);
  diffuseColor.a = mix(opacity, 0.92, vgFr);
#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
  totalEmissiveRadiance += vColor.rgb * (0.04 + 0.55 * uNight) * (1.0 - 0.6 * vgFr);
#endif
}`,
      );
  };
  mat.customProgramCacheKey = () => 'violet-glass-v1';
  return mat;
}

export interface VioletMaterials {
  glow: THREE.MeshStandardMaterial;
  glass: THREE.MeshStandardMaterial;
  /** Unit geometries shared by the instanced parts (planks / ropes / posts: a unit box; pods: an icosphere; panes). */
  unitBox: THREE.BufferGeometry;
  pod: THREE.BufferGeometry;
  pane: THREE.BufferGeometry;
  tri: THREE.BufferGeometry;
}

let MATS: VioletMaterials | null = null;
let warmBatch: THREE.BatchedMesh | null = null;

/** The shared violet structure materials (created once, disposed with the feature). */
export function violetMaterials(ctx: GameContext): VioletMaterials {
  if (MATS) return MATS;
  const k = new Kit(7);
  k.box(0, 0, 0, 0.5, 0.5, 0.5, 0xffffff, 0);
  const unitBox = k.geometry();
  k.reset();
  k.blob(0, 0, 0, 1, 1.25, 1, 0xffd47a, glowOf(4, 1), 0, 0.12);
  const pod = k.geometry();
  // a glass pane: unit square in XY (−0.5..0.5), 1 thick in Z (instances scale it)
  const pane = new THREE.BoxGeometry(1, 1, 1);
  // a glass triangle: (0,0) (1,0) (0,1) in XY, ±0.5 in Z (instances map it onto a dome face: an affine matrix)
  const tri = new THREE.BufferGeometry();
  const tp = [0, 0, 0.5, 1, 0, 0.5, 0, 1, 0.5, 0, 0, -0.5, 0, 1, -0.5, 1, 0, -0.5];
  tri.setAttribute('position', new THREE.Float32BufferAttribute(tp, 3));
  tri.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1], 3));
  tri.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0], 2));
  tri.computeBoundingSphere();
  MATS = { glow: createGlowMaterial(ctx), glass: createVioletGlass(), unitBox, pod, pane, tri };
  MATS.glow.name = 'violet.structures';
  return MATS;
}

/** Compile every program the structures use behind the loading screen (Z02): mesh, instanced, batched, glass. */
export function warmVioletMaterials(ctx: GameContext): void {
  const M = violetMaterials(ctx);
  warmMaterials(ctx, [
    { material: M.glow, geometry: M.unitBox, shadow: true },
    { material: M.glow, instanced: 'color', geometry: M.unitBox, shadow: true },
    { material: M.glass, instanced: 'color', geometry: M.pane },
  ]);
  if (!warmBatch) {
    // a hidden BatchedMesh keeps the batched variant (+ its shadow depth) compiled before the first structure streams in
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0.01, 0, 0, 0, 0, 0.01], 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
    g.setAttribute('aGlow', new THREE.Float32BufferAttribute([0, 0, 0], 1));
    const b = new THREE.BatchedMesh(1, 3, 0, M.glow);
    b.addInstance(b.addGeometry(g));
    g.dispose();
    b.visible = false;
    b.castShadow = true;
    b.frustumCulled = false;
    b.userData.warmup = true;
    b.userData.noOriginShift = true;
    b.name = 'violet.warmup';
    ctx.engine.scene.add(b);
    warmBatch = b;
  }
}

export function disposeVioletMaterials(): void {
  if (warmBatch) {
    warmBatch.removeFromParent();
    warmBatch.dispose();
    warmBatch = null;
  }
  if (!MATS) return;
  MATS.glow.dispose();
  MATS.glass.dispose();
  MATS.unitBox.dispose();
  MATS.pod.dispose();
  MATS.pane.dispose();
  MATS.tri.dispose();
  MATS = null;
}

// ─────────────────────────────── one BatchedMesh per structure ───────────────────────────────

const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

/**
 * Every solid part of one structure in ONE BatchedMesh (1 draw call). The mesh is a top-level scene child at the
 * structure's anchor (core moves it on origin shifts); instance matrices are stored relative to it. Instances may be
 * bound to D03 segments (`bindSegment`): D03's `write(i, m)` then moves every instance of segment i rigidly.
 */
export class Batch {
  readonly mesh: THREE.BatchedMesh;
  private geoIds: number[] = [];
  /** Rest matrices (relative to the mesh) per instance. */
  private rest: THREE.Matrix4[] = [];
  /** Per segment: instance ids + their offsets in the segment's rest frame. */
  private segIds: number[][] = [];
  private segOff: THREE.Matrix4[][] = [];

  constructor(ctx: GameContext, name: string, geos: THREE.BufferGeometry[], maxInstances: number, anchor: THREE.Vector3) {
    let verts = 0;
    for (const g of geos) verts += g.getAttribute('position').count;
    const M = violetMaterials(ctx);
    const b = new THREE.BatchedMesh(Math.max(1, maxInstances), Math.max(3, verts), 0, M.glow);
    b.name = name;
    b.sortObjects = false;
    b.frustumCulled = false; // per-instance culling inside (pieces fly far when they fall)
    b.perObjectFrustumCulled = true;
    b.castShadow = ctx.quality.current.shadows;
    b.receiveShadow = true;
    b.userData.owner = 'violet';
    b.position.copy(anchor);
    for (const g of geos) {
      this.geoIds.push(b.addGeometry(g));
      g.dispose();
    }
    this.mesh = b;
    ctx.engine.scene.add(b);
  }

  /** A new instance of geometry `gi` with a LOCAL world matrix. */
  add(gi: number, world: THREE.Matrix4): number {
    const id = this.mesh.addInstance(this.geoIds[gi]);
    const r = world.clone();
    r.elements[12] -= this.mesh.position.x;
    r.elements[13] -= this.mesh.position.y;
    r.elements[14] -= this.mesh.position.z;
    this.mesh.setMatrixAt(id, r);
    this.rest[id] = r;
    return id;
  }

  /** LOCAL world matrix of an instance's rest pose → out. */
  restWorld(id: number, out: THREE.Matrix4): THREE.Matrix4 {
    out.copy(this.rest[id]);
    out.elements[12] += this.mesh.position.x;
    out.elements[13] += this.mesh.position.y;
    out.elements[14] += this.mesh.position.z;
    return out;
  }

  /** Move an instance (LOCAL world matrix; null hides it). */
  setWorld(id: number, world: THREE.Matrix4 | null): void {
    if (!world) {
      this.mesh.setMatrixAt(id, ZERO);
      return;
    }
    _m.copy(world);
    _m.elements[12] -= this.mesh.position.x;
    _m.elements[13] -= this.mesh.position.y;
    _m.elements[14] -= this.mesh.position.z;
    this.mesh.setMatrixAt(id, _m);
  }

  /** Back to the rest pose. */
  resetInstance(id: number): void {
    this.mesh.setMatrixAt(id, this.rest[id]);
  }

  /** Instances riding D03 segment `seg` whose rest frame (LOCAL world) is `frame`. */
  bindSegment(seg: number, frame: THREE.Matrix4, ids: number[]): void {
    const inv = _m.copy(frame).invert();
    const offs: THREE.Matrix4[] = [];
    for (const id of ids) offs.push(new THREE.Matrix4().multiplyMatrices(inv, this.restWorld(id, new THREE.Matrix4())));
    this.segIds[seg] = ids;
    this.segOff[seg] = offs;
  }

  /** D03 segment frame (LOCAL world, no scale) → its instances; null hides them. */
  readonly write = (seg: number, m: THREE.Matrix4 | null): void => {
    const ids = this.segIds[seg];
    if (!ids) return;
    const offs = this.segOff[seg];
    for (let k = 0; k < ids.length; k++) {
      if (!m) this.mesh.setMatrixAt(ids[k], ZERO);
      else {
        _m.multiplyMatrices(m, offs[k]);
        _m.elements[12] -= this.mesh.position.x;
        _m.elements[13] -= this.mesh.position.y;
        _m.elements[14] -= this.mesh.position.z;
        this.mesh.setMatrixAt(ids[k], _m);
      }
    }
  };

  setVisible(on: boolean): void {
    this.mesh.visible = on;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}

/** Compose a LOCAL world matrix (position, yaw) into `out`. */
export function poseM(out: THREE.Matrix4, x: number, y: number, z: number, yaw = 0): THREE.Matrix4 {
  _q.setFromAxisAngle(UP, yaw);
  return out.compose(_v.set(x, y, z), _q, _s.set(1, 1, 1));
}
