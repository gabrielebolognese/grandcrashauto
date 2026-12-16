/**
 * S08 slice C · the valley flood: a 25 m foaming wall racing down a precomputed steepest-descent path.
 *
 * Render: ONE mesh (≤ 4k triangles) whose vertices are placed in the vertex shader from a 256×2 float texture holding
 * the path (LOCAL centre, bed height, direction, half widths): 72 trail rows from the dam to 260 m behind the front and
 * 54 front rows packed toward the wall, 17 columns across the valley. The water surface is flat across, so on the
 * valley sides it dives under the terrain (a natural shoreline). Foam / streaks scroll with the flow (arc length:
 * origin independent). The mesh is top-level and `noOriginShift`: the texture is rewritten on origin shifts.
 * Front effects (every `tick` s): radial push behind the wall (bodies surf forward), traffic blasts, trees flattened in
 * a 60 m swathe, D01 'flood' hits (buildings, parked planes, props), animals launched, spray along the crest.
 */
import * as THREE from 'three';
import { G } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { CameraOverride, CameraOverridePose } from '../../game/contracts';
import { patchChainMaterial } from '../chain/farMaterial';
import { DAMS } from './config';
import type { FloodPath } from './gen';
import type { WaterInfo } from '../../terrain/gen/water';
import { FLOOD_HOOK } from './floodHook';

const TRAIL_ROWS = 72;
const FRONT_ROWS = 54;
const COLS = 17;
const TEX_W = 256;

const _p = new THREE.Vector3();
const _c = new THREE.Vector3();
const _v = new THREE.Vector3();
const _sv = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);

/** Build the parametric strip geometry: position = (lateral −1…1, row param 0…1, kind 0 trail / 1 front). */
function stripGeometry(): THREE.BufferGeometry {
  const rowsK = [TRAIL_ROWS, FRONT_ROWS];
  let nv = 0;
  for (const r of rowsK) nv += r * COLS;
  const pos = new Float32Array(nv * 3);
  const nor = new Float32Array(nv * 3);
  const idx: number[] = [];
  let v = 0;
  for (let kind = 0; kind < 2; kind++) {
    const rows = rowsK[kind];
    const v0 = v;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < COLS; c++) {
        pos[v * 3] = (c / (COLS - 1)) * 2 - 1;
        pos[v * 3 + 1] = r / (rows - 1);
        pos[v * 3 + 2] = kind;
        nor[v * 3 + 1] = 1;
        v++;
      }
    }
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < COLS - 1; c++) {
        const a = v0 + r * COLS + c;
        const b = a + COLS;
        // rows run downstream for the trail (p up = s up) and upstream for the front (p up = further behind):
        // wind both so the faces point up
        if (kind === 0) idx.push(a, b, a + 1, a + 1, b, b + 1);
        else idx.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
  return g;
}

const VERT_PARS = /* glsl */ `
uniform sampler2D uFPath;
uniform vec4 uFA; // front s, wave height, path length, ds
uniform vec4 uFB; // trail depth, drain 0..1, n samples, time
varying float vFFoam;
varying float vFS;
varying float vFV;
vec4 fRow(int row, float s) {
  float fi = clamp(s / uFA.w, 0.0, uFB.z - 1.001);
  int i0 = int(floor(fi));
  int i1 = min(i0 + 1, int(uFB.z) - 1);
  return mix(texelFetch(uFPath, ivec2(i0, row), 0), texelFetch(uFPath, ivec2(i1, row), 0), fi - float(i0));
}
float fH(float dB, float trail) {
  if (dB < 0.0) {
    float k = clamp(-dB / 12.0, 0.0, 1.0);
    return mix(uFA.y, -4.0, k * k);
  }
  return trail + (uFA.y - trail) * exp(-dB / 70.0);
}
`;

const VERT_NORMAL = /* glsl */ `
  float fdB;
  float fs;
  if (position.z > 0.5) {
    fdB = mix(-14.0, 260.0, position.y * position.y);
    fs = uFA.x - fdB;
  } else {
    fs = position.y * max(0.0, uFA.x - 260.0);
    fdB = uFA.x - fs;
  }
  fs = clamp(fs, 0.0, uFA.z);
  vec4 fa = fRow(0, fs);
  vec4 fb = fRow(1, fs);
  vec2 fdir = normalize(fb.xy + vec2(1e-5, 0.0));
  vec2 frt = vec2(fdir.y, -fdir.x);
  float fw = position.x < 0.0 ? fb.z : fb.w;
  float ftrail = uFB.x * uFB.y * (0.35 + 0.65 * exp(-max(fdB, 0.0) / 2500.0)) - (1.0 - uFB.y) * 3.0;
  float fcurve = 1.0 - 0.3 * position.x * position.x;
  float fh = fH(fdB, ftrail) * fcurve;
  // slope along the flow (height grows toward the front = against dB)
  float fg = (fH(fdB - 3.0, ftrail) - fH(fdB + 3.0, ftrail)) / 6.0 * fcurve;
  vec3 fPos = vec3(fa.x + frt.x * position.x * fw, fa.y + fh, fa.z + frt.y * position.x * fw);
  vec3 objectNormal = normalize(vec3(-fg * fdir.x, 1.0, -fg * fdir.y));
  vFFoam = clamp(exp(-max(fdB, 0.0) / 45.0) + (fdB < 0.0 ? 1.0 : 0.0), 0.0, 1.0);
  vFS = fs;
  vFV = position.x;
  #ifdef USE_TANGENT
    vec3 objectTangent = vec3(1.0, 0.0, 0.0);
  #endif
`;

const FRAG_PARS = /* glsl */ `
uniform vec4 uFB;
varying float vFFoam;
varying float vFS;
varying float vFV;
float fHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float fNoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(fHash(i), fHash(i + vec2(1, 0)), f.x), mix(fHash(i + vec2(0, 1)), fHash(i + vec2(1, 1)), f.x), f.y);
}
float fFoamAmt;
`;

const FRAG_COLOR = /* glsl */ `
  {
    float t = uFB.w;
    float st = fNoise(vec2(vFS * 0.045 - t * 1.6, vFV * 7.0)) * 0.6 + fNoise(vec2(vFS * 0.16 - t * 4.2, vFV * 19.0)) * 0.4;
    float edge = smoothstep(0.75, 1.0, abs(vFV));
    fFoamAmt = clamp(vFFoam * (0.75 + 0.5 * st) + smoothstep(0.62, 0.9, st) * 0.55 + edge * 0.25, 0.0, 1.0);
    vec3 water = mix(vec3(0.20, 0.25, 0.20), vec3(0.33, 0.36, 0.28), st);
    diffuseColor.rgb = mix(water, vec3(0.93, 0.95, 0.94), fFoamAmt);
  }
`;

const FRAG_ROUGH = /* glsl */ `
  #include <roughnessmap_fragment>
  roughnessFactor = mix(0.12, 0.85, fFoamAmt);
`;

export class Flood {
  readonly mesh: THREE.Mesh;
  private readonly mat: THREE.MeshStandardMaterial;
  private readonly tex: THREE.DataTexture;
  private readonly data = new Float32Array(TEX_W * 2 * 4);
  private uA = new THREE.Vector4();
  private uB = new THREE.Vector4();
  path: FloodPath | null = null;
  /** front arc length (m), wave height (m), seconds since the breach, drain 1 → 0, live */
  front = 0;
  height = 0;
  t = 0;
  drain = 1;
  active = false;
  /** the wave reached the end of its path (pools / reaches the sea) */
  arrived = false;
  private endT = 0;
  private dryT = 0;
  private tickT = 0;
  private dmgT = 0;
  private slowT = 0;
  private soundT = 0;
  private name = '';
  /** stats */
  pushes = 0;
  trees = 0;
  /** D01 keeps apply inputs (dedupe / deferred): own vectors, never the module temps */
  private readonly dmgPos = new THREE.Vector3();
  private readonly dmgDir = new THREE.Vector3();
  readonly cam: FloodCam;
  /** current front speed (m/s) */
  v = 0;
  /** S08-b raster: nearest path sample per cell (ABSOLUTE grid over the path's swathe), −1 = outside */
  private gIdx: Int16Array | null = null;
  private gD: Float32Array | null = null;
  private gx0 = 0;
  private gz0 = 0;
  private gc = 48;
  private gw = 0;
  private gh = 0;

  constructor(private ctx: GameContext) {
    this.tex = new THREE.DataTexture(this.data, TEX_W, 2, THREE.RGBAFormat, THREE.FloatType);
    this.tex.minFilter = this.tex.magFilter = THREE.NearestFilter;
    this.tex.needsUpdate = true;
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.3, metalness: 0.05 });
    const uni = { uFPath: { value: this.tex }, uFA: { value: this.uA }, uFB: { value: this.uB } };
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, uni);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
        .replace('#include <beginnormal_vertex>', VERT_NORMAL)
        .replace('#include <begin_vertex>', 'vec3 transformed = fPos;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
        .replace('#include <color_fragment>', `#include <color_fragment>\n${FRAG_COLOR}`)
        .replace('#include <roughnessmap_fragment>', FRAG_ROUGH);
    };
    mat.customProgramCacheKey = () => 's08-flood';
    // far view (a 15 km flood runs past the ground far plane): W04 squash + haze, chained after our own patch
    patchChainMaterial(mat, 's08-flood-far');
    this.mat = mat;
    this.mesh = new THREE.Mesh(stripGeometry(), mat);
    this.mesh.name = 'dams.flood';
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.receiveShadow = true;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'dams';
    ctx.engine.scene.add(this.mesh);
    this.cam = new FloodCam(this);
    FLOOD_HOOK.fn = (x, z, out) => this.waterAt(x, z, out);
  }

  /** The swathe raster (once per flood): every path sample stamps the cells within its valley width. */
  private raster(P: FloodPath): void {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, maxW = 0;
    for (let i = 0; i < P.n; i++) {
      minX = Math.min(minX, P.x[i]);
      maxX = Math.max(maxX, P.x[i]);
      minZ = Math.min(minZ, P.z[i]);
      maxZ = Math.max(maxZ, P.z[i]);
      maxW = Math.max(maxW, P.wl[i], P.wr[i]);
    }
    const pad = maxW + P.ds + 20;
    minX -= pad;
    minZ -= pad;
    maxX += pad;
    maxZ += pad;
    let c = 48;
    while (((maxX - minX) / c + 1) * ((maxZ - minZ) / c + 1) > 160000) c *= 1.4;
    const gw = Math.ceil((maxX - minX) / c) + 1, gh = Math.ceil((maxZ - minZ) / c) + 1;
    const N = gw * gh;
    if (!this.gIdx || this.gIdx.length < N) {
      this.gIdx = new Int16Array(N);
      this.gD = new Float32Array(N);
    }
    const I = this.gIdx, D = this.gD!;
    I.fill(-1, 0, N);
    D.fill(Infinity, 0, N);
    this.gx0 = minX;
    this.gz0 = minZ;
    this.gc = c;
    this.gw = gw;
    this.gh = gh;
    for (let i = 0; i < P.n; i++) {
      const R = Math.max(P.wl[i], P.wr[i]) + P.ds * 0.75 + c;
      const i0 = Math.max(0, Math.floor((P.x[i] - R - minX) / c)), i1 = Math.min(gw - 1, Math.ceil((P.x[i] + R - minX) / c));
      const j0 = Math.max(0, Math.floor((P.z[i] - R - minZ) / c)), j1 = Math.min(gh - 1, Math.ceil((P.z[i] + R - minZ) / c));
      for (let j = j0; j <= j1; j++) {
        const dz = minZ + (j + 0.5) * c - P.z[i];
        for (let k = i0; k <= i1; k++) {
          const dx = minX + (k + 0.5) * c - P.x[i];
          const d2 = dx * dx + dz * dz;
          if (d2 > R * R) continue;
          const q = j * gw + k;
          if (d2 < D[q]) {
            D[q] = d2;
            I[q] = i;
          }
        }
      }
    }
  }

  private floatN = 0;
  private floatTick = 0.1;
  private skipH = -1;
  private readonly wi: WaterInfo = { level: NaN, depth: 0, kind: 'none', flowX: 0, flowZ: 0, bodyId: '', ground: 0 };
  private readonly ft = { x: 0, y: 0, z: 0 };
  private readonly fv = { x: 0, y: 0, z: 0 };
  /** One active dynamic body: in the flood → lift toward the surface + drag toward the current (≤ 48 per tick). */
  private readonly floatFn = (b: import('@dimforge/rapier3d-compat').RigidBody): void => {
    if (this.floatN >= 48 || !b.isDynamic() || b.handle === this.skipH) return;
    const m = b.mass();
    if (m < 40 || m > 9e4) return;
    const t = b.translation(this.ft as never) as unknown as { x: number; y: number; z: number };
    const I = this.ctx.terrain?.waterInfo?.(t.x, t.z, this.wi);
    if (!I || I.bodyId !== 'flood') return;
    const sub = Math.min(1, Math.max(0, (I.level - t.y + 0.8) / 2));
    if (sub <= 0) return;
    this.floatN++;
    const k = this.floatTick;
    const v = b.linvel(this.fv as never) as unknown as { x: number; y: number; z: number };
    const a = Math.min(1, 2.5 * k * sub);
    this.fv.x = v.x + (I.flowX - v.x) * a;
    this.fv.y = v.y + 9.81 * 1.3 * sub * k - v.y * Math.min(1, 3 * k * sub);
    this.fv.z = v.z + (I.flowZ - v.z) * a;
    b.setLinvel(this.fv, true);
  };

  /** Wave height over the bed at dB m behind the front (the vertex shader's fH). */
  private fH(dB: number, trail: number): number {
    if (dB < 0) {
      const k = Math.min(1, -dB / 12);
      return this.height + (-4 - this.height) * k * k;
    }
    return trail + (this.height - trail) * Math.exp(-dB / 70);
  }

  /**
   * S08-b (FLOOD_HOOK): raise a terrain.waterInfo answer at LOCAL (x, z) to the flood surface where the wave is (the
   * same surface the shader draws): kind 'river', bodyId 'flood', the current = the front speed near the wall.
   */
  waterAt(x: number, z: number, out: WaterInfo): void {
    const P = this.path, G = this.gIdx;
    if (!this.active || !P || !G || P.n < 2) return;
    const o = this.ctx.origin.offset;
    const ax = x + o.x, az = z + o.z;
    const cx = Math.floor((ax - this.gx0) / this.gc), cz = Math.floor((az - this.gz0) / this.gc);
    if (cx < 0 || cz < 0 || cx >= this.gw || cz >= this.gh) return;
    const i = G[cz * this.gw + cx];
    if (i < 0) return;
    let best = Infinity, bk = 0, bt = 0;
    for (let k = Math.max(0, i - 1); k <= Math.min(P.n - 2, i); k++) {
      const x0 = P.x[k], z0 = P.z[k], ex = P.x[k + 1] - x0, ez = P.z[k + 1] - z0;
      const L2 = ex * ex + ez * ez || 1;
      const t = Math.max(0, Math.min(1, ((ax - x0) * ex + (az - z0) * ez) / L2));
      const dx = x0 + ex * t - ax, dz = z0 + ez * t - az;
      const d2 = dx * dx + dz * dz;
      if (d2 < best) {
        best = d2;
        bk = k;
        bt = t;
      }
    }
    const k = bk, t = bt;
    const fdB = this.front - (k + t) * P.ds;
    if (fdB < -14) return;
    let hx = P.hx[k] + (P.hx[k + 1] - P.hx[k]) * t, hz = P.hz[k] + (P.hz[k + 1] - P.hz[k]) * t;
    const hl = Math.sqrt(hx * hx + hz * hz) || 1;
    hx /= hl;
    hz /= hl;
    const lat = (ax - (P.x[k] + (P.x[k + 1] - P.x[k]) * t)) * hz - (az - (P.z[k] + (P.z[k + 1] - P.z[k]) * t)) * hx;
    const w = lat < 0 ? P.wl[k] + (P.wl[k + 1] - P.wl[k]) * t : P.wr[k] + (P.wr[k + 1] - P.wr[k]) * t;
    if (w <= 0 || Math.abs(lat) > w) return;
    const dr = Math.max(0, this.drain);
    const trail = 7 * dr * (0.35 + 0.65 * Math.exp(-Math.max(fdB, 0) / 2500)) - (1 - dr) * 3;
    const q = lat / w;
    const h = this.fH(fdB, trail) * (1 - 0.3 * q * q);
    if (h <= 0.05) return;
    const level = P.y[k] + (P.y[k + 1] - P.y[k]) * t + h;
    if (out.kind !== 'none' && out.level >= level) return;
    const g = out.ground;
    if (!(level > g + 0.05)) return;
    out.kind = 'river';
    out.bodyId = 'flood';
    out.level = level;
    out.depth = level - g;
    const cur = fdB < 250 ? this.v : Math.max(2.5, this.v * Math.exp(-(fdB - 250) / 1500));
    out.flowX = hx * cur;
    out.flowZ = hz * cur;
  }

  get material(): THREE.Material {
    return this.mat;
  }

  /** Length of the path (m). */
  get length(): number {
    return this.path ? (this.path.n - 1) * this.path.ds : 0;
  }

  /** Upload the path (LOCAL = ABSOLUTE − origin offset). */
  private upload(): void {
    const P = this.path;
    if (!P) return;
    const o = this.ctx.origin.offset;
    const d = this.data;
    for (let i = 0; i < TEX_W; i++) {
      const k = Math.min(i, P.n - 1);
      const a = i * 4;
      const b = (TEX_W + i) * 4;
      d[a] = P.x[k] - o.x;
      d[a + 1] = P.y[k];
      d[a + 2] = P.z[k] - o.z;
      d[a + 3] = 0;
      d[b] = P.hx[k];
      d[b + 1] = P.hz[k];
      d[b + 2] = P.wl[k];
      d[b + 3] = P.wr[k];
    }
    this.tex.needsUpdate = true;
  }

  start(path: FloodPath, name: string): void {
    this.path = path;
    this.name = name;
    this.front = 0;
    this.t = 0;
    this.drain = 1;
    this.arrived = false;
    this.endT = 0;
    this.dryT = 0;
    this.tickT = this.dmgT = this.soundT = 0;
    this.slowT = 0;
    this.pushes = this.trees = 0;
    this.height = DAMS.flood.h0;
    this.active = true;
    this.v = DAMS.flood.speed;
    this.raster(path);
    this.upload();
    this.mesh.visible = path.n > 1;
  }

  stop(): void {
    this.active = false;
    this.mesh.visible = false;
    this.path = null;
    this.cam.stop();
  }

  onOriginShift(): void {
    if (this.active) this.upload();
    this.cam.shift();
  }

  /** Point on the path at arc length s (LOCAL) + direction; out.y = bed height. */
  at(s: number, out: THREE.Vector3, dir?: THREE.Vector3): THREE.Vector3 {
    const P = this.path;
    if (!P || P.n === 0) return out.set(0, 0, 0);
    const o = this.ctx.origin.offset;
    const fi = Math.max(0, Math.min(P.n - 1.001, s / P.ds));
    const i0 = Math.floor(fi);
    const i1 = Math.min(P.n - 1, i0 + 1);
    const f = fi - i0;
    out.set(P.x[i0] + (P.x[i1] - P.x[i0]) * f - o.x, P.y[i0] + (P.y[i1] - P.y[i0]) * f, P.z[i0] + (P.z[i1] - P.z[i0]) * f - o.z);
    if (dir) dir.set(P.hx[i0] + (P.hx[i1] - P.hx[i0]) * f, 0, P.hz[i0] + (P.hz[i1] - P.hz[i0]) * f).normalize();
    return out;
  }

  /** Half width of the valley at s (max of both sides). */
  widthAt(s: number): number {
    const P = this.path;
    if (!P || P.n === 0) return 40;
    const i = Math.max(0, Math.min(P.n - 1, Math.round(s / P.ds)));
    return Math.max(P.wl[i], P.wr[i]);
  }

  /** Game-time step. `drain` = the lake's remaining fraction (1 → 0), set by the owner. */
  update(dt: number, realDt: number): void {
    if (!this.active || !this.path) return;
    const F = DAMS.flood;
    const L = Math.max(1, this.length);
    this.t += dt;
    // after the lake is empty the wave starves: it shrinks to nothing over 90 s
    if (this.drain <= 0) this.dryT += dt;
    const starve = Math.max(0, 1 - this.dryT / 90);
    if (!this.arrived) {
      const k = Math.min(1, this.front / 15000);
      const v = F.speed * Math.max(0.35, 1 - F.speedDecay * k) * (0.4 + 0.6 * starve);
      this.front = Math.min(L, this.front + v * dt);
      this.v = v;
      this.height = (F.h1 + (F.h0 - F.h1) * Math.pow(1 - k, 1.5)) * starve;
      if (this.front >= L - 0.5) {
        this.arrived = true;
        this.endT = 0;
      }
    } else {
      // pooled at the end (a basin / the sea): the wall slumps
      this.endT += dt;
      this.height = Math.max(0, this.height - dt * 2.5);
      this.v = Math.max(0, this.v - dt * 3);
    }
    // gone when the lake is empty and the wave starved / pooled
    if (this.drain <= 0 && (starve <= 0 || (this.arrived && this.endT > 30))) {
      this.stop();
      return;
    }
    this.uA.set(this.front, this.height, L, this.path.ds);
    this.uB.set(7, Math.max(0, this.drain), this.path.n, this.t);
    this.frontFx(dt, realDt);
  }

  /** Push, damage, trees, spray, sound at the wave front. */
  private frontFx(dt: number, realDt: number): void {
    const ctx = this.ctx;
    const F = DAMS.flood;
    if (this.height < 1.5) return;
    const dir = _v;
    const c = this.at(this.front, _c, dir);
    const w = this.widthAt(this.front);
    const lowQ = ctx.quality.level === 'low';
    // spray along the crest, every frame (cheap emitters)
    const fx = ctx.fx;
    if (fx.spraySheet) {
      const n = Math.max(1, Math.round(F.spray * (lowQ ? 0.4 : 1)));
      for (let k = 0; k < n; k++) {
        const lat = ((k + 0.5) / n) * 2 - 1;
        _p.set(c.x + dir.z * lat * w * 0.8, c.y + this.height * (1 - 0.3 * lat * lat), c.z - dir.x * lat * w * 0.8);
        const sp = F.speed * 0.8;
        fx.spraySheet(_p, _sv.set(dir.x * sp, 6 + this.height * 0.3, dir.z * sp), Math.min(1, this.height / 12));
      }
    }
    this.tickT -= dt;
    if (this.tickT <= 0) {
      this.tickT = F.tick;
      const R = Math.min(F.pushR, w + 30);
      // behind the wall: bodies in the water are pushed forward (and outward a little)
      _p.set(c.x - dir.x * R * 0.6, c.y + this.height * 0.4, c.z - dir.z * R * 0.6);
      try {
        this.pushes += ctx.physics.applyRadialImpulse(_p, R, F.pushDv * Math.min(1.4, this.height / 15 + 0.4), G.PLAYER | G.PARKED | G.DEBRIS | G.PROP | G.NPC, 0.3);
      } catch {
        /* physics busy */
      }
      try {
        this.trees += ctx.terrain?.blastTrees?.(_p.set(c.x, c.y, c.z), F.treeR) ?? 0;
      } catch {
        /* terrain */
      }
      // S08-b: whatever is in the water floats and rides the current (the player's car: the water feature does it)
      this.floatN = 0;
      this.floatTick = F.tick;
      this.skipH = ctx.vehicle?.chassis?.handle ?? -1;
      try {
        ctx.physics.world.forEachActiveRigidBody(this.floatFn);
      } catch {
        /* physics busy */
      }
    }
    this.dmgT -= dt;
    if (this.dmgT <= 0) {
      this.dmgT = F.damageTick;
      const dp = this.dmgPos.set(c.x, c.y + this.height * 0.5, c.z);
      this.dmgDir.copy(dir);
      _p.copy(dp);
      try {
        ctx.damage?.apply({
          position: dp, radius: Math.min(90, w + 20), impulse: 2e5 * (this.height / 25), kind: 'flood', source: 'dams.flood',
          damage: F.damage * Math.min(1, this.height / 12), dir: this.dmgDir, falloff: 'linear', push: true,
        });
      } catch {
        /* D01 */
      }
      try {
        ctx.features.traffic?.blast(_p, Math.min(120, w + 25), 1.1);
      } catch {
        /* traffic */
      }
      try {
        ctx.features.animals?.launchAt?.(_p, Math.min(90, w), 10);
      } catch {
        /* animals */
      }
    }
    // the roar: a crash at the wall every ~1.6 s (audio waits for the sound to reach you)
    this.soundT -= realDt;
    if (this.soundT <= 0) {
      this.soundT = 1.6;
      ctx.events.emit('collapse.impact', { position: new THREE.Vector3(c.x, c.y + this.height * 0.5, c.z), energy: 400 * this.height, size: this.height * 3, kind: 'flood' });
    }
    // slow-mo breath when the wall reaches you
    this.slowT -= realDt;
    const cam = ctx.engine.camera.position;
    const dd = (cam.x - c.x) * (cam.x - c.x) + (cam.z - c.z) * (cam.z - c.z);
    if (this.slowT <= 0 && dd < 160 * 160 && this.height > 6) {
      this.slowT = 25;
      ctx.game.holdTimeScale?.('dams.flood', 0.35);
      window.setTimeout(() => ctx.game.holdTimeScale?.('dams.flood', null), 1500);
      ctx.events.emit('toast', { text: `🌊 THE ${this.name.toUpperCase()} FLOOD IS ON YOU`, ms: 2200 });
    }
  }

  dispose(): void {
    if (FLOOD_HOOK.fn) FLOOD_HOOK.fn = null;
    this.cam.stop();
    this.ctx.engine.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mat.dispose();
    this.tex.dispose();
  }
}

/** `watch flood`: the camera rides `watchH` m above the wave front for `watchS` s, looking down the valley at the wall. */
export class FloodCam implements CameraOverride {
  readonly owner = 'dams.flood';
  blendIn = 1.4;
  blendOut = 1.2;
  shake = true;
  cancellable = true;
  private t = 0;
  private on = false;
  private init = false;
  private pos = new THREE.Vector3();
  private look = new THREE.Vector3();

  constructor(private flood: Flood) {}

  start(ctx: GameContext): boolean {
    if (!ctx.cameraRig.setOverride) return false;
    this.t = 0;
    this.init = false;
    this.on = true;
    this.ctx = ctx;
    ctx.cameraRig.setOverride?.(this);
    return true;
  }
  private ctx: GameContext | null = null;

  stop(): void {
    if (!this.on) return;
    this.on = false;
    const ctx = this.ctx;
    if (ctx && ctx.cameraRig.override === this) ctx.cameraRig.setOverride?.(null, this.blendOut);
  }

  shift(): void {
    const o = this.ctx?.origin;
    if (!o) return;
    // the rig shifts the camera; our smoothing state is LOCAL too: re-seed next frame
    this.init = false;
  }

  onEnd(): void {
    this.on = false;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const f = this.flood;
    if (!this.on || !f.active || !f.path) return (this.on = false);
    this.t += dt;
    if (this.t > DAMS.flood.watchS) return (this.on = false);
    const dir = _v;
    const c = f.at(f.front, _c, dir);
    // up and behind the wall, a little to the side; looking ahead of it, down the valley
    const H = DAMS.flood.watchH;
    _p.set(c.x - dir.x * 140 + dir.z * 40, c.y + f.height + H, c.z - dir.z * 140 - dir.x * 40);
    const k = this.init ? 1 - Math.exp(-dt * 2.2) : 1;
    this.init = true;
    this.pos.lerp(_p, k);
    _p.set(c.x + dir.x * 160, c.y + f.height * 0.5, c.z + dir.z * 160);
    this.look.lerp(_p, k);
    out.pos.copy(this.pos);
    _m.lookAt(this.pos, this.look, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = 62;
    return true;
  }
}
