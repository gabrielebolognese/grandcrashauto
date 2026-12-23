import * as THREE from 'three';
import { defineFeatureConfig } from '../game/features';
import { addUpdateRange } from '../core/nogc';
import type { FxSharedUniforms } from './ParticlePool';

/**
 * Z06 · GPU debris: thousands of tumbling mesh fragments (glass shards, concrete chunks, planks, metal panels, shell
 * casings) that fly, bounce twice and settle ENTIRELY in the vertex shader. The CPU writes one 16-float record per
 * fragment at spawn (ring buffer per shape, oldest overwritten) and uploads only the written range; nothing per frame.
 *
 * Record (instanced, interleaved):  dbA = p0.xyz, birth   dbB = v0.xyz, life   dbC = spin axis.xyz, spin rate
 *                                   dbD = scale, packed linear rgb (8:8:8), floorY, bounce + heat·8 (integer part)
 * Motion (closed form, gravity `CONFIG.physics.gravity` along −Y): ballistic arc → 1st floor contact (vy·−bounce,
 * tangential × 0.55) → hop → 2nd contact → a small hop → rest (rotation eases flat during the hops and stops at rest);
 * shrink-out over the last 0.6 s. Re-arm: 8 blast slots (root-space centre, radius, time, strength) relaunch fragments
 * that were RESTING when the blast hit (chained in time order), so a block after a fight is a field of sparkle that a
 * second blast throws up again. Positions live in the fx root's space (core shifts the root on floating-origin moves),
 * so live fragments move with the world for free. Kill paths shared with the billboard pools: uClear (fx.clearAll),
 * uCut (crash-replay rewind window), uKill spheres (fx.clearNear).
 * Draw calls: one mesh per shape (shard / chunk / plank / panel) = ≤ 4, each hidden while nothing on it lives.
 */

export type DebrisKind = 'glass' | 'concrete' | 'wood' | 'metal' | 'casing';
export const DEBRIS_KINDS: readonly DebrisKind[] = ['glass', 'concrete', 'wood', 'metal', 'casing'];

export interface DebrisOpts {
  /** LOCAL (scene) position of the burst centre. */
  position: THREE.Vector3;
  /** Inherited velocity (m/s), added to every fragment. */
  velocity?: THREE.Vector3;
  count: number;
  /** Launch speed (m/s); each fragment gets 0.3–1 × it. */
  speed: number;
  /** 0 = a fountain straight up … 1 = a full sphere. */
  spread: number;
  /** Fragment size (m, longest edge ≈ size). */
  size: number;
  kind: DebrisKind;
  color?: THREE.ColorRepresentation;
  /** Floor height (LOCAL y); default: the ground under the centre (one query per burst). */
  floorY?: number;
  /** Seconds before a fragment shrinks away (default per kind: glass 60 s, the glitter storm). */
  life?: number;
  /** Spawn volume radius (m, default size × 1.5). */
  radius?: number;
  /** 0..1: glowing hot (orange emissive that cools over ~2 s): blasts. */
  heat?: number;
  /** Seconds after now (negative = sub-frame past). */
  delay?: number;
}

export const DEBRIS = defineFeatureConfig('gpudebris', {
  /** Share of the quality cap (`quality.current.debrisChunks`) per shape buffer. */
  shares: { shard: 0.4, chunk: 0.3, plank: 0.15, panel: 0.15 } as Record<string, number>,
  /** Per kind: life (s), bounce (restitution), spin (rad/s max), colour jitter. */
  kinds: {
    glass: { life: 60, bounce: 0.32, spin: 22, color: '#d4f1ff', jitter: 0.12 },
    concrete: { life: 16, bounce: 0.22, spin: 9, color: '#b8b0a2', jitter: 0.22 },
    wood: { life: 16, bounce: 0.35, spin: 12, color: '#a0703f', jitter: 0.2 },
    metal: { life: 16, bounce: 0.4, spin: 14, color: '#8f969f', jitter: 0.18 },
    casing: { life: 9, bounce: 0.55, spin: 30, color: '#d9a441', jitter: 0.1 },
  } as Record<DebrisKind, { life: number; bounce: number; spin: number; color: string; jitter: number }>,
  /** Glass sparkle: extra sun glint (emissive) strength. */
  glint: 2.2,
  /** Re-arm: a blast relaunches resting fragments within radius × this (of the blast's damage radius). */
  rearmK: 2.2,
  /** Hot fragments: emissive strength. */
  heatGlow: 3.5,
});

const STRIDE = 16;
const SLOTS = 8;

const enum Shape {
  Shard = 0,
  Chunk = 1,
  Plank = 2,
  Panel = 3,
}
const SHAPE_NAMES = ['shard', 'chunk', 'plank', 'panel'];
const KIND_SHAPE: Record<DebrisKind, Shape> = { glass: Shape.Shard, concrete: Shape.Chunk, wood: Shape.Plank, metal: Shape.Panel, casing: Shape.Plank };

// ───────────────────────────── shader ─────────────────────────────
const VERT_PARS = /* glsl */ `
uniform float uFxTime;
uniform float uClear;
uniform vec2 uCut;
uniform vec4 uKill[4];
uniform vec4 uKillT;
uniform float uDbG;
uniform vec4 uDbBl[${SLOTS}];
uniform vec4 uDbBt[${SLOTS}];
uniform float uDbHeat;
uniform float uDbLast;
attribute vec4 dbA;
attribute vec4 dbB;
attribute vec4 dbC;
attribute vec4 dbD;
attribute float dbLow;
varying vec3 vDbCol;
varying vec3 vDbEmi;
float dbHash(float n) { return fract(sin(n) * 43758.5453); }
// one launch: flight → contact 1 → hop → contact 2 → small hop → rest. t = time since launch.
void dbFly(vec3 p0, vec3 v0, float fy, float e, float t, out vec3 p, out float spinT, out float t1, out float tRest, out vec3 pRest) {
  float g = uDbG;
  if (g > -0.01) {
    p = p0 + v0 * t; spinT = t; t1 = 1e9; tRest = 1e9; pRest = p; return;
  }
  float h = max(p0.y - fy, 0.0);
  float D = v0.y * v0.y - 2.0 * g * h;
  t1 = (-v0.y - sqrt(max(D, 0.0))) / g;
  vec2 x1 = p0.xz + v0.xz * t1;
  float u1 = -(v0.y + g * t1) * e;
  vec2 h1 = v0.xz * 0.55;
  float d1 = -2.0 * u1 / g;
  vec2 x2 = x1 + h1 * d1;
  float u2 = u1 * e;
  vec2 h2 = h1 * 0.55;
  float d2 = -2.0 * u2 / g;
  tRest = t1 + d1 + d2;
  pRest = vec3(x2 + h2 * d2, fy);
  if (t < t1) {
    p = vec3(p0.x + v0.x * t, p0.y + v0.y * t + 0.5 * g * t * t, p0.z + v0.z * t);
    p.y = max(p.y, fy);
    spinT = t;
  } else if (t < t1 + d1) {
    float s = t - t1;
    p = vec3(x1.x + h1.x * s, fy + u1 * s + 0.5 * g * s * s, x1.y + h1.y * s);
    spinT = t1 + 0.5 * s;
  } else if (t < tRest) {
    float s = t - t1 - d1;
    p = vec3(x2.x + h2.x * s, fy + u2 * s + 0.5 * g * s * s, x2.y + h2.y * s);
    spinT = t1 + 0.5 * d1 + 0.25 * s;
  } else {
    p = pRest;
    spinT = t1 + 0.5 * d1 + 0.25 * d2;
  }
}
vec3 dbRot(vec4 q, vec3 v) { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
`;

const VERT_STATE = /* glsl */ `
  float dbAge = uFxTime - dbA.w;
  float dbDeath = dbA.w + dbB.w;
  bool dbDead = dbAge < 0.0 || dbA.w < uClear || (dbA.w > uCut.x && dbA.w < uCut.y);
  // cheap early-out (most slots of a big ring are dead): past its death and no blast since that could have relaunched it
  if (dbDead || (uFxTime > dbDeath && uFxTime > uDbLast + 10.0)) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vDbCol = vec3(0.0);
    vDbEmi = vec3(0.0);
    return;
  }
  float dbSeed = dbHash(dbA.w * 13.17 + dbA.x * 0.731 + dbA.z * 1.373 + dbB.x * 0.19);
  float dbS2 = dbHash(dbSeed * 91.7 + 3.1);
  float dbBounce = fract(dbD.w);
  float dbHeatQ = floor(dbD.w) * 0.125;
  float dbLift = dbLow * dbD.x;
  float dbFloor = dbD.z + dbLift;
  vec3 dbP0 = dbA.xyz;
  vec3 dbV0 = dbB.xyz;
  float dbL = dbA.w;
  vec3 dbP; float dbSpinT; float dbT1; float dbTR; vec3 dbPR;
  dbFly(dbP0, dbV0, dbFloor, dbBounce, max(dbAge, 0.0), dbP, dbSpinT, dbT1, dbTR, dbPR);
  float dbRelaunch = 0.0;
  for (int i = 0; i < ${SLOTS}; i++) {
    vec4 bl = uDbBl[i];
    vec4 bt = uDbBt[i];
    if (bt.x > dbL + dbTR && bt.x <= uFxTime && bt.x < dbDeath) {
      vec3 d = dbPR - bl.xyz;
      float dl = length(d.xz);
      if (dl < bl.w && abs(d.y) < bl.w) {
        float k = 1.0 - dl / bl.w;
        vec2 hd = dl > 0.05 ? d.xz / dl : vec2(cos(dbSeed * 6.283), sin(dbSeed * 6.283));
        float sp = bt.y * (0.35 + 0.65 * k) * (0.5 + 0.9 * dbS2);
        dbV0 = vec3(hd.x * sp * 0.6, sp * (0.9 + 0.5 * dbSeed), hd.y * sp * 0.6);
        dbP0 = dbPR + vec3(0.0, 0.02, 0.0);
        dbL = bt.x;
        dbDeath = max(dbDeath, bt.x + 6.0 + 4.0 * dbS2);
        dbRelaunch = 1.0;
        dbFly(dbP0, dbV0, dbFloor, dbBounce, uFxTime - dbL, dbP, dbSpinT, dbT1, dbTR, dbPR);
      }
    }
  }
  for (int i = 0; i < 4; i++) {
    vec3 kd = dbP - uKill[i].xyz;
    if (dbA.w < uKillT[i] && dot(kd, kd) < uKill[i].w) dbDead = true;
  }
  if (uFxTime >= dbDeath) dbDead = true;
  float dbT = uFxTime - dbL;
  float dbAng = dbC.w * dbSpinT + dbSeed * 6.283;
  vec3 dbAx = normalize(dbC.xyz + vec3(1e-4, 0.0, 0.0));
  vec4 dbQ = vec4(dbAx * sin(dbAng * 0.5), cos(dbAng * 0.5));
  float dbYaw = dbS2 * 6.283;
  vec4 dbQF = vec4(0.0, sin(dbYaw * 0.5), 0.0, cos(dbYaw * 0.5));
  float dbFlat = smoothstep(dbT1, max(dbTR, dbT1 + 1e-3), dbT);
  if (dot(dbQ, dbQF) < 0.0) dbQF = -dbQF;
  dbQ = normalize(mix(dbQ, dbQF, dbFlat));
  float dbShrink = clamp((dbDeath - uFxTime) / 0.6, 0.0, 1.0);
  vec3 dbSc = dbD.x * dbShrink * vec3(0.7 + 0.6 * dbSeed, 0.8 + 0.4 * dbS2, 0.65 + 0.7 * fract(dbSeed * 7.3));
  if (dbDead) dbSc = vec3(0.0);
  float dbPk = dbD.y;
  float dbR = floor(dbPk / 65536.0);
  float dbG8 = floor((dbPk - dbR * 65536.0) / 256.0);
  float dbB8 = dbPk - dbR * 65536.0 - dbG8 * 256.0;
  vDbCol = vec3(dbR, dbG8, dbB8) / 255.0 * (0.82 + 0.36 * dbS2);
  float dbHot = dbHeatQ * exp(-max(dbAge, 0.0) * 0.9) * (1.0 - dbRelaunch);
  vDbEmi = vec3(1.0, 0.36, 0.08) * dbHot * uDbHeat;
  vec3 objectNormal = normalize(dbRot(dbQ, normal / max(dbSc, vec3(1e-4))));
`;

const FRAG_PARS = /* glsl */ `
varying vec3 vDbCol;
varying vec3 vDbEmi;
uniform float uDbGlint;
uniform vec3 uDbSunView;
`;

function patch(mat: THREE.MeshStandardMaterial, u: FxSharedUniforms, extra: Record<string, THREE.IUniform>, glass: boolean): void {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uFxTime = u.uFxTime;
    sh.uniforms.uClear = u.uClear;
    sh.uniforms.uCut = u.uCut;
    sh.uniforms.uKill = u.uKill;
    sh.uniforms.uKillT = u.uKillT;
    for (const k in extra) sh.uniforms[k] = extra[k];
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <beginnormal_vertex>', VERT_STATE)
      .replace('#include <begin_vertex>', 'vec3 transformed = dbP + dbRot(dbQ, position * dbSc);');
    let frag = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n  diffuseColor.rgb *= vDbCol;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n  totalEmissiveRadiance += vDbEmi;');
    if (glass) {
      // sun glint: a hard specular sparkle from the flat face (on top of the standard BRDF) → glitter on the ground
      frag = frag.replace(
        '#include <lights_fragment_begin>',
        `#include <lights_fragment_begin>
  {
    vec3 gv = normalize(-vViewPosition);
    vec3 gr = reflect(gv, normal);
    float gs = pow(max(dot(gr, uDbSunView), 0.0), 90.0);
    totalEmissiveRadiance += vDbCol * gs * uDbGlint;
  }`,
      );
    }
    sh.fragmentShader = frag;
  };
  mat.customProgramCacheKey = () => (glass ? 'z06-debris-glass' : 'z06-debris');
}

// ───────────────────────────── shapes ─────────────────────────────
/** Unit-ish shapes (longest edge ≈ 1) lying flat at rest (thin along Y); non-indexed → flat normals. */
function shapeGeometry(s: Shape): THREE.BufferGeometry {
  let g: THREE.BufferGeometry;
  if (s === Shape.Shard) {
    // a thin irregular triangular plate (8 tris)
    const t = 0.03;
    const P = [
      [0.5, 0.05],
      [-0.42, 0.3],
      [-0.2, -0.38],
    ];
    const pos: number[] = [];
    const top = P.map(([x, z]) => [x, t, z]);
    const bot = P.map(([x, z]) => [x, -t, z]);
    pos.push(...top[0], ...top[1], ...top[2]);
    pos.push(...bot[0], ...bot[2], ...bot[1]);
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      pos.push(...top[i], ...bot[i], ...bot[j], ...top[i], ...bot[j], ...top[j]);
    }
    g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  } else if (s === Shape.Chunk) {
    // a jittered octahedron-ish rock (20 tris)
    const ico = new THREE.IcosahedronGeometry(0.5, 0);
    const p = ico.getAttribute('position') as THREE.BufferAttribute;
    const key = (i: number) => `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
    const jit = new Map<string, number>();
    let seed = 7;
    for (let i = 0; i < p.count; i++) {
      const k = key(i);
      if (!jit.has(k)) {
        seed = (seed * 16807) % 2147483647;
        jit.set(k, 0.72 + 0.5 * (seed / 2147483647));
      }
    }
    for (let i = 0; i < p.count; i++) {
      const f = jit.get(key(i)) ?? 1;
      p.setXYZ(i, p.getX(i) * f, p.getY(i) * f * 0.7, p.getZ(i) * f);
    }
    g = ico.index ? ico.toNonIndexed() : ico;
  } else if (s === Shape.Plank) {
    const b = new THREE.BoxGeometry(1, 0.12, 0.26);
    g = b.toNonIndexed();
    b.dispose();
  } else {
    // a bent metal panel: two thin slabs at an angle (24 tris)
    const a = new THREE.BoxGeometry(0.5, 0.04, 0.7);
    a.translate(-0.25, 0, 0);
    a.rotateZ(-0.22);
    const c = new THREE.BoxGeometry(0.5, 0.04, 0.7);
    c.translate(0.25, 0, 0);
    c.rotateZ(0.22);
    const an = a.toNonIndexed();
    const cn = c.toNonIndexed();
    a.dispose();
    c.dispose();
    const pa = an.getAttribute('position').array as Float32Array;
    const pc = cn.getAttribute('position').array as Float32Array;
    const all = new Float32Array(pa.length + pc.length);
    all.set(pa, 0);
    all.set(pc, pa.length);
    an.dispose();
    cn.dispose();
    g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(all, 3));
  }
  for (const k of Object.keys(g.attributes)) if (k !== 'position') g.deleteAttribute(k);
  g.computeVertexNormals();
  // rest lift: −min y (the fragment's centre sits this × scale above the floor)
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  let minY = 0;
  for (let i = 0; i < pos.count; i++) minY = Math.min(minY, pos.getY(i));
  const low = new Float32Array(pos.count).fill(-minY);
  g.setAttribute('dbLow', new THREE.BufferAttribute(low, 1));
  return g;
}

// ───────────────────────────── buffers ─────────────────────────────
class ShapeBuffer {
  readonly mesh: THREE.Mesh;
  capacity = 0;
  private geo: THREE.InstancedBufferGeometry;
  private buf!: THREE.InstancedInterleavedBuffer;
  private data!: Float32Array;
  private head = 0;
  private high = 0;
  private pendStart = 0;
  private pendCount = 0;
  lastDeath = -1;
  spawned = 0;
  private warm = 0;

  constructor(
    readonly shape: Shape,
    private readonly template: THREE.BufferGeometry,
    capacity: number,
    material: THREE.Material,
  ) {
    this.geo = this.build(capacity);
    this.mesh = new THREE.Mesh(this.geo, material);
    this.mesh.name = 'fx-debris-' + SHAPE_NAMES[shape];
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.visible = false;
    this.mesh.userData.owner = 'fx';
  }

  private build(capacity: number): THREE.InstancedBufferGeometry {
    this.capacity = Math.max(32, Math.floor(capacity));
    this.data = new Float32Array(this.capacity * STRIDE);
    this.buf = new THREE.InstancedInterleavedBuffer(this.data, STRIDE, 1);
    this.buf.setUsage(THREE.DynamicDrawUsage);
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', this.template.getAttribute('position'));
    g.setAttribute('normal', this.template.getAttribute('normal'));
    g.setAttribute('dbLow', this.template.getAttribute('dbLow'));
    g.setAttribute('dbA', new THREE.InterleavedBufferAttribute(this.buf, 4, 0));
    g.setAttribute('dbB', new THREE.InterleavedBufferAttribute(this.buf, 4, 4));
    g.setAttribute('dbC', new THREE.InterleavedBufferAttribute(this.buf, 4, 8));
    g.setAttribute('dbD', new THREE.InterleavedBufferAttribute(this.buf, 4, 12));
    g.instanceCount = 0;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.head = 0;
    this.high = 0;
    this.pendStart = 0;
    this.pendCount = 0;
    this.lastDeath = -1;
    return g;
  }

  resize(capacity: number): void {
    if (Math.max(32, Math.floor(capacity)) === this.capacity) return;
    const old = this.geo;
    this.geo = this.build(capacity);
    this.mesh.geometry = this.geo;
    old.dispose();
  }

  warmup(frames: number): void {
    this.warm = frames;
  }

  get live(): number {
    return this.high;
  }

  /** Next record slot (ring): returns the float offset. */
  slot(): number {
    const i = this.head;
    if (this.pendCount === 0) this.pendStart = i;
    this.pendCount++;
    this.head = i + 1 >= this.capacity ? 0 : i + 1;
    if (i + 1 > this.high) this.high = i + 1;
    this.spawned++;
    return i * STRIDE;
  }

  get array(): Float32Array {
    return this.data;
  }

  update(now: number): void {
    const alive = now <= this.lastDeath;
    if (!alive && this.high > 0 && this.pendCount === 0) {
      this.head = 0;
      this.high = 0;
    }
    if (this.warm > 0) {
      this.warm--;
      this.mesh.visible = true;
      this.geo.instanceCount = Math.max(1, this.high);
    } else {
      this.mesh.visible = alive && this.high > 0;
      this.geo.instanceCount = this.high;
    }
    if (this.pendCount > 0) {
      const cap = this.capacity;
      if (this.pendCount >= cap) addUpdateRange(this.buf, 0, cap * STRIDE);
      else if (this.pendStart + this.pendCount <= cap) addUpdateRange(this.buf, this.pendStart * STRIDE, this.pendCount * STRIDE);
      else {
        addUpdateRange(this.buf, this.pendStart * STRIDE, (cap - this.pendStart) * STRIDE);
        addUpdateRange(this.buf, 0, (this.pendStart + this.pendCount - cap) * STRIDE);
      }
      this.pendCount = 0;
    }
  }

  clear(): void {
    this.lastDeath = -1;
    this.mesh.visible = this.warm > 0;
  }

  dispose(): void {
    this.geo.dispose();
  }
}

const _base = new THREE.Color();

/** sRGB colour → packed linear 8:8:8 (exact in a float32). */
function packColor(c: THREE.Color, jitter: number): number {
  const j = 1 + (Math.random() * 2 - 1) * jitter;
  const r = Math.min(255, Math.max(0, Math.round(c.r * j * 255)));
  const g = Math.min(255, Math.max(0, Math.round(c.g * j * 255)));
  const b = Math.min(255, Math.max(0, Math.round(c.b * j * 255)));
  return r * 65536 + g * 256 + b;
}

export class GpuDebris {
  readonly shapes: ShapeBuffer[] = [];
  private readonly templates: THREE.BufferGeometry[] = [];
  readonly materials: THREE.MeshStandardMaterial[] = [];
  private readonly extra: Record<string, THREE.IUniform>;
  private readonly bl: THREE.Vector4[] = [];
  private readonly bt: THREE.Vector4[] = [];
  private cap = 0;
  bursts = 0;
  rearms = 0;

  constructor(
    private readonly u: FxSharedUniforms,
    private readonly root: THREE.Object3D,
    cap: number,
    private readonly ground: (x: number, z: number) => number,
  ) {
    for (let i = 0; i < SLOTS; i++) {
      this.bl.push(new THREE.Vector4(0, -1e6, 0, 0));
      this.bt.push(new THREE.Vector4(-1e9, 0, 0, 0));
    }
    this.extra = {
      uDbG: { value: -9.81 },
      uDbBl: { value: this.bl },
      uDbBt: { value: this.bt },
      uDbHeat: { value: DEBRIS.heatGlow },
      uDbLast: { value: -1e9 },
      uDbGlint: { value: DEBRIS.glint },
      uDbSunView: u.uSunView,
    };
    const solid = new THREE.MeshStandardMaterial({ name: 'fx-debris', color: 0xffffff, roughness: 0.82, metalness: 0.08, flatShading: true });
    const glass = new THREE.MeshStandardMaterial({ name: 'fx-debris-glass', color: 0xffffff, roughness: 0.06, metalness: 0.35, flatShading: true, emissive: 0x1a2a33 });
    patch(solid, u, this.extra, false);
    patch(glass, u, this.extra, true);
    this.materials.push(solid, glass);
    this.cap = cap;
    for (let s = 0; s < 4; s++) {
      const t = shapeGeometry(s as Shape);
      this.templates.push(t);
      const b = new ShapeBuffer(s as Shape, t, this.shareCap(s, cap), s === Shape.Shard ? glass : solid);
      b.mesh.renderOrder = 2;
      this.shapes.push(b);
      root.add(b.mesh);
    }
  }

  private shareCap(s: number, cap: number): number {
    return Math.round(cap * (DEBRIS.shares[SHAPE_NAMES[s]] ?? 0.25));
  }

  get capacity(): number {
    return this.cap;
  }

  /** T1 hook (Z10): share of every burst that is written (the quality governor's debrisChunks step), null = all. */
  share: (() => number) | null = null;

  /** Quality change: reallocate (drops live fragments). */
  resize(cap: number): void {
    if (cap === this.cap) return;
    this.cap = cap;
    for (const b of this.shapes) b.resize(this.shareCap(b.shape, cap));
  }

  warmup(frames: number): void {
    for (const b of this.shapes) b.warmup(frames);
  }

  /** One burst: CPU ≈ a few µs per hundred fragments (one record each, no per-fragment allocation). */
  emit(o: DebrisOpts, now: number): number {
    const k = DEBRIS.kinds[o.kind] ?? DEBRIS.kinds.concrete;
    const buf = this.shapes[KIND_SHAPE[o.kind] ?? Shape.Chunk];
    const n = Math.min(buf.capacity, Math.max(0, Math.ceil(Math.floor(o.count) * (this.share?.() ?? 1))));
    if (n <= 0) return 0;
    this.bursts++;
    _base.set(o.color ?? k.color);
    const rp = this.root.position;
    const P = o.position;
    const floorAbs = o.floorY ?? this.ground(P.x, P.z);
    const fy = (Number.isFinite(floorAbs) ? floorAbs : P.y - 50) - rp.y;
    const life = Math.max(0.5, o.life ?? k.life);
    const t0 = now + (o.delay ?? 0);
    const R = o.radius ?? o.size * 1.5;
    const spread = Math.min(1, Math.max(0, o.spread));
    const vx = o.velocity?.x ?? 0;
    const vy = o.velocity?.y ?? 0;
    const vz = o.velocity?.z ?? 0;
    const heatQ = Math.round(Math.min(1, Math.max(0, o.heat ?? 0)) * 8);
    const casing = o.kind === 'casing';
    const d = buf.array;
    for (let i = 0; i < n; i++) {
      // random direction: sphere, pulled toward +Y as spread → 0
      let dx = 0;
      let dy = 1;
      let dz = 0;
      let l = 0;
      for (let tries = 0; tries < 6; tries++) {
        const x = Math.random() * 2 - 1;
        const y = Math.random() * 2 - 1;
        const z = Math.random() * 2 - 1;
        const q = x * x + y * y + z * z;
        if (q > 1e-4 && q <= 1) {
          l = Math.sqrt(q);
          dx = x / l;
          dy = y / l;
          dz = z / l;
          break;
        }
      }
      dy = dy * spread + Math.abs(dy) * (1 - spread) + (1 - spread) * 1.2;
      l = Math.sqrt(dx * dx + dy * dy + dz * dz);
      dx /= l;
      dy /= l;
      dz /= l;
      const sp = o.speed * (0.3 + 0.7 * Math.random());
      const r = R * Math.cbrt(Math.random());
      const o0 = buf.slot();
      d[o0] = P.x - rp.x + dx * r;
      d[o0 + 1] = Math.max(P.y - rp.y + dy * r * 0.6, fy + 0.02);
      d[o0 + 2] = P.z - rp.z + dz * r;
      d[o0 + 3] = t0 + (casing ? i * 0.004 : 0);
      d[o0 + 4] = vx + dx * sp;
      d[o0 + 5] = vy + dy * sp;
      d[o0 + 6] = vz + dz * sp;
      d[o0 + 7] = life * (0.8 + 0.4 * Math.random());
      // spin axis (random) + rate
      let ax = Math.random() * 2 - 1;
      let ay = Math.random() * 2 - 1;
      let az = Math.random() * 2 - 1;
      const al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
      ax /= al;
      ay /= al;
      az /= al;
      d[o0 + 8] = ax;
      d[o0 + 9] = ay;
      d[o0 + 10] = az;
      d[o0 + 11] = k.spin * (0.25 + 0.75 * Math.random()) * (Math.random() < 0.5 ? -1 : 1);
      const sc = o.size * (0.45 + 0.75 * Math.random() * Math.random() + 0.25 * Math.random());
      d[o0 + 12] = casing ? o.size * (0.9 + 0.2 * Math.random()) : sc;
      d[o0 + 13] = packColor(_base, k.jitter);
      d[o0 + 14] = fy;
      d[o0 + 15] = heatQ + Math.min(0.95, Math.max(0, k.bounce * (0.8 + 0.4 * Math.random())));
    }
    const death = t0 + life * 1.2 + 0.5;
    if (death > buf.lastDeath) buf.lastDeath = death;
    return n;
  }

  /** A blast relaunches every RESTING fragment within `radius` of `center` (LOCAL), up to `strength` m/s. */
  rearm(center: THREE.Vector3, radius: number, strength: number, now: number): void {
    if (radius <= 0 || strength <= 0) return;
    // keep the 8 slots in time order (oldest first): the shader chains them
    const bl = this.bl;
    const bt = this.bt;
    const b0 = bl[0];
    const t0 = bt[0];
    for (let i = 0; i < SLOTS - 1; i++) {
      bl[i] = bl[i + 1];
      bt[i] = bt[i + 1];
    }
    const rp = this.root.position;
    bl[SLOTS - 1] = b0.set(center.x - rp.x, center.y - rp.y, center.z - rp.z, radius);
    bt[SLOTS - 1] = t0.set(now, strength, 0, 0);
    this.extra.uDbLast.value = now;
    this.rearms++;
    // relaunched fragments live ≥ 10 s more
    for (const b of this.shapes) if (b.live > 0 && now + 10 > b.lastDeath) b.lastDeath = now + 10;
  }

  /** Per frame. */
  update(now: number, gravity: number, sunGlint: number): void {
    this.extra.uDbG.value = gravity;
    this.extra.uDbHeat.value = DEBRIS.heatGlow;
    this.extra.uDbGlint.value = DEBRIS.glint * sunGlint;
    for (const b of this.shapes) b.update(now);
  }

  /** Instant kill (the shader side is the shared uClear). Also forgets the re-arm slots. */
  clear(): void {
    for (const b of this.shapes) b.clear();
    for (let i = 0; i < SLOTS; i++) this.bt[i].set(-1e9, 0, 0, 0);
    this.extra.uDbLast.value = -1e9;
  }

  get live(): number {
    let n = 0;
    for (const b of this.shapes) n += b.live;
    return n;
  }

  get spawned(): number {
    let n = 0;
    for (const b of this.shapes) n += b.spawned;
    return n;
  }

  get drawn(): number {
    let n = 0;
    for (const b of this.shapes) if (b.mesh.visible) n++;
    return n;
  }

  dispose(): void {
    for (const b of this.shapes) {
      b.mesh.removeFromParent();
      b.dispose();
    }
    for (const t of this.templates) t.dispose();
    for (const m of this.materials) m.dispose();
  }
}

/** Default kind colours (sRGB hex) for callers. */
export function debrisColor(kind: DebrisKind): string {
  return (DEBRIS.kinds[kind] ?? DEBRIS.kinds.concrete).color;
}

