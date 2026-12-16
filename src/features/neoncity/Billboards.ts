import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { hash2 } from '../../terrain/gen/noise';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS, FAR_SQUASH_PARS } from '../../terrain/horizon';
import { NEON_DISTRICT_RGB } from '../../terrain/neon/kit';
import { K_SLAB, K_TWIST, K_ZIG, PLAZA_R, type Metro } from './gen';
import { NC_UNIFORMS } from './materials';
import type { Pixels } from './Pixels';
import { F_DOWN, F_HIDDEN, lin } from './Towers';
import type { CellRec } from './NeonCity';

/**
 * B27 · Holographic billboards: instanced quads (≤ 400 nearest drawn), one additive-premultiplied scanline shader with
 * five invented contents (glyph tickers, rotating wireframe shapes, a dancing silhouette, a looking eye, an equalizer;
 * never real brands), a dark frame with a lit rim. Three placements: rooftop signs on slabs / ziggurats, wall screens
 * on slabs / twisted towers, and 8 giant screens on pylons ringing the plaza (fly through them). Each billboard within
 * 1.5 km is a D01 destructible (120 dp: a missile, a burst of cannon, a crash); dying or flown through, it glitches
 * 0.3 s, tears, then bursts into its pixels (Pixels) while its frame falls as one D01 debris body.
 */

export interface BB {
  key: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  w: number;
  h: number;
  type: number;
  seed: number;
  r: number;
  g: number;
  b: number;
  /** 0 standing, 1 glitching (since t), 2 gone. */
  state: number;
  t: number;
  /** Owner tower (cell + index) or null (plaza pylons). */
  cell: CellRec | null;
  q: number;
  handle: DestructibleHandle | null;
  /** Pylon height (plaza screens: drawn as a post under it), 0 = none. */
  post: number;
}

const MAX_DRAW: Record<string, number> = { low: 100, medium: 200, high: 400 };
const HP = 120;
const GLITCH = 0.45;

const VERT = /* glsl */ `
${FAR_SQUASH_PARS}
attribute vec4 aB;
uniform float uTime;
varying vec2 vUv;
varying vec3 vCol;
varying vec4 vB;
varying vec2 vSize;
varying float vDist;
varying vec3 vWorld;
varying float vG;
float bbHash(float n) { return fract(sin(n * 12.9898 + 4.1414) * 43758.5453); }
void main() {
  vec3 S = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), 1.0);
  vec3 p = position;
  float g = aB.z > 0.0 ? clamp((uTime - aB.z) / ${GLITCH.toFixed(2)}, 0.0, 1.0) : 0.0;
  // the tear: bands slide apart in the last part of the glitch
  if (g > 0.55) {
    float band = floor((p.y + 0.5) * 6.0);
    p.x += (bbHash(band + aB.y * 13.0) - 0.5) * (g - 0.55) * 1.6;
    p.y += (bbHash(band * 3.1 + aB.y) - 0.5) * (g - 0.55) * 0.3;
  }
  vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
  vWorld = wp.xyz;
  vUv = uv;
  vB = aB;
  vG = g;
  vSize = S.xy;
  vec3 c = vec3(1.0);
#ifdef USE_INSTANCING_COLOR
  c = instanceColor;
#endif
  vCol = c;
  vDist = length(wp.xyz - cameraPosition);
  gl_Position = projectionMatrix * farSquash(viewMatrix * wp);
}
`;

const FRAG = /* glsl */ `
${HAZE_AMOUNT_PARS}
uniform float uTime;
uniform float uBeat;
uniform float uFogFar;
uniform vec4 uCut;
uniform vec4 uCutB;
uniform vec4 uCity;
varying vec2 vUv;
varying vec3 vCol;
varying vec4 vB;
varying vec2 vSize;
varying float vDist;
varying vec3 vWorld;
varying float vG;
float h1(float n) { return fract(sin(n * 12.9898 + 4.1414) * 43758.5453); }
float h2(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float seg(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float t = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * t);
}
// power at the billboard (same rule as the towers, simplified: no spark front)
float bbPower(vec3 wp, float seed) {
  float p = 1.0;
  if (uCutB.w > 0.5) {
    float d = length(wp.xz - uCut.xy);
    float r = min(uCut.w, max(0.0, uTime - uCut.z) * uCutB.z);
    float inside = 1.0 - smoothstep(r - 40.0, r, d);
    float back = uCutB.x + seed * uCutB.y;
    float rt = uTime - back;
    float on = rt < 0.0 ? 0.0 : (rt < 0.7 ? step(0.45, h1(floor(uTime * 22.0) + seed * 91.0)) : 1.0);
    p = mix(1.0, on, inside);
  }
  if (uCity.w > 0.0) {
    float d = length(wp.xz - uCity.xy);
    p *= 1.0 - uCity.w * (1.0 - smoothstep(uCity.z, uCity.z + 250.0, d));
  }
  return p;
}
void main() {
  vec2 uv = vUv;
  vec2 m = uv * vSize;
  float seed = vB.y;
  float type = vB.x;
  // frame: 1.5 % of the short side, at least ~1 px
  float fw = max(min(vSize.x, vSize.y) * 0.035, length(fwidth(m)) * 1.5);
  float ed = min(min(m.x, vSize.x - m.x), min(m.y, vSize.y - m.y));
  float frame = 1.0 - step(fw, ed);
  float rim = (1.0 - smoothstep(0.0, fw * 0.5, abs(ed - fw))) ;
  vec3 col = vec3(0.0);
  float t = uTime;
  vec3 dc = vCol;
  vec3 ac = mix(vec3(1.0) - dc * 0.6, vec3(1.0), 0.3);
  // content space: centred, aspect-correct, 1 = half the short side
  vec2 c = (m - vSize * 0.5) / (min(vSize.x, vSize.y) * 0.5);
  float px = length(fwidth(c));
  if (type < 0.5) {
    // invented glyph ticker: 3 rows of 5x7 glyphs scrolling at their own speed
    float rows = 3.0;
    float ry = uv.y * rows;
    float row = floor(ry);
    float fy = fract(ry);
    float gh = vSize.y / rows * 0.72;
    float gw = gh * 5.0 / 7.0 * 1.25;
    float speed = (h1(row + seed * 7.0) - 0.5) * 2.0 * gw * 1.6;
    float xm = m.x + t * speed;
    float gi = floor(xm / gw);
    vec2 gp = vec2(fract(xm / gw) * 1.25, (fy - 0.14) / 0.72);
    if (gp.x < 1.0 && gp.y > 0.0 && gp.y < 1.0) {
      vec2 bit = floor(gp * vec2(5.0, 7.0));
      float bx = bit.x > 2.0 ? 4.0 - bit.x : bit.x;
      float on = step(0.5, h2(vec2(gi * 1.7 + row * 31.0, bx * 7.0 + bit.y * 13.0) + seed * 5.0));
      float blank = step(0.82, h1(gi + row * 17.0 + seed));
      vec2 bf = fract(gp * vec2(5.0, 7.0));
      float dot_ = step(0.12, bf.x) * step(bf.x, 0.88) * step(0.12, bf.y) * step(bf.y, 0.88);
      float hi = step(0.9, h1(gi * 3.3 + row));
      col += mix(dc, vec3(1.0), hi * 0.7) * on * dot_ * (1.0 - blank) * 1.6;
    }
  } else if (type < 1.5) {
    // rotating wireframe shape + rings on the beat
    float n = 3.0 + floor(h1(seed * 3.0) * 4.0);
    float a = atan(c.y, c.x) + t * (0.6 + h1(seed) * 0.8);
    float r = length(c);
    float k = 6.2832 / n;
    float ap = mod(a, k) - k * 0.5;
    float R = 0.62 * cos(k * 0.5) / cos(ap);
    col += dc * (1.0 - smoothstep(0.015, 0.03 + px, abs(r - R))) * 2.2;
    float R2 = 0.4 * cos(k * 0.5) / cos(mod(-a * 1.7, k) - k * 0.5);
    col += ac * (1.0 - smoothstep(0.012, 0.024 + px, abs(r - R2))) * 1.4;
    float ring = fract(r * 2.5 - t * 0.8);
    col += dc * (1.0 - smoothstep(0.0, 0.06, abs(ring - 0.5))) * (0.25 + 0.6 * uBeat) * step(r, 0.95);
  } else if (type < 2.5) {
    // a dancing silhouette (original moves): stick figure
    float bt = t * 1.67 + seed * 10.0;
    float sw = sin(bt * 3.1416);
    vec2 hip = vec2(sw * 0.08, -0.15 + 0.04 * abs(sin(bt * 6.2832)));
    vec2 neck = hip + vec2(sw * 0.05, 0.5);
    vec2 head = neck + vec2(sw * 0.03, 0.14);
    float aL = 1.2 + 0.9 * sin(bt * 3.1416 + 1.0);
    float aR = 1.9 + 0.9 * sin(bt * 3.1416 + 2.4);
    vec2 sh = neck + vec2(0.0, -0.04);
    vec2 elL = sh + vec2(-cos(aL - 0.6), sin(aL - 0.6)) * 0.24;
    vec2 haL = elL + vec2(-cos(aL), sin(aL)) * 0.22;
    vec2 elR = sh + vec2(cos(aR - 0.6), sin(aR - 0.6)) * 0.24;
    vec2 haR = elR + vec2(cos(aR), sin(aR)) * 0.22;
    float kL = 0.35 + 0.3 * max(0.0, sin(bt * 3.1416));
    float kR = 0.35 + 0.3 * max(0.0, -sin(bt * 3.1416));
    vec2 knL = hip + vec2(-0.1 - kL * 0.1, -0.3);
    vec2 ftL = knL + vec2(-0.05 + kL * 0.12, -0.32);
    vec2 knR = hip + vec2(0.1 + kR * 0.1, -0.3);
    vec2 ftR = knR + vec2(0.05 - kR * 0.12, -0.32);
    float d = seg(c, hip, neck);
    d = min(d, seg(c, sh, elL)); d = min(d, seg(c, elL, haL));
    d = min(d, seg(c, sh, elR)); d = min(d, seg(c, elR, haR));
    d = min(d, seg(c, hip, knL)); d = min(d, seg(c, knL, ftL));
    d = min(d, seg(c, hip, knR)); d = min(d, seg(c, knR, ftR));
    d = min(d, length(c - head) - 0.07);
    col += dc * (1.0 - smoothstep(0.03, 0.05 + px, d)) * 2.0;
    col += ac * (1.0 - smoothstep(0.0, 0.25, d)) * 0.25;
  } else if (type < 3.5) {
    // the eye: an almond that looks around and blinks
    float blink = smoothstep(0.0, 0.08, abs(fract(t * 0.23 + seed) - 0.5) - 0.42);
    float lid = 0.42 * mix(0.06, 1.0, blink);
    float upper = lid * (1.0 - c.x * c.x / 0.81);
    float inEye = step(abs(c.x), 0.9) * step(abs(c.y), upper);
    float edge = 1.0 - smoothstep(0.01, 0.03 + px, abs(abs(c.y) - upper)) * step(abs(c.x), 0.9);
    vec2 look = vec2(sin(t * 0.7 + seed * 5.0) * 0.35, cos(t * 0.53 + seed) * 0.12);
    float ir = length(c - look);
    float iris = (1.0 - smoothstep(0.24, 0.26 + px, ir)) * inEye;
    float pupil = (1.0 - smoothstep(0.08, 0.1 + px, ir)) * inEye;
    float rays = 0.5 + 0.5 * sin(atan(c.y - look.y, c.x - look.x) * 18.0);
    col += dc * edge * 2.0 + mix(dc, ac, rays * 0.5) * iris * (1.0 - pupil) * 1.4 + vec3(1.0) * pupil * 0.05;
  } else {
    // equalizer
    float bars = 18.0;
    float bi = floor(uv.x * bars);
    float bxf = fract(uv.x * bars);
    float hb = h1(bi + seed * 11.0);
    float lvl = 0.25 + 0.35 * abs(sin(bi * 0.7 + t * (1.5 + hb * 2.0))) + 0.35 * uBeat * hb;
    float on = step(uv.y, lvl) * step(0.15, bxf) * step(bxf, 0.85) * step(0.3, fract(uv.y * 24.0));
    col += mix(dc, vec3(1.0, 0.95, 1.0), smoothstep(lvl - 0.15, lvl, uv.y)) * on * 1.6;
  }
  // scanlines, a rolling band, a flicker now and then
  float sl = 0.72 + 0.28 * step(0.5, fract(m.y / 0.9));
  float roll = smoothstep(0.96, 1.0, fract(uv.y * 0.8 - t * 0.35 + seed));
  float fl = 0.85 + 0.15 * step(0.08, h1(floor(t * 12.0) + seed * 37.0));
  col = col * sl * fl + dc * roll * 0.25;
  // background panel: faint tint
  col += dc * 0.05;
  // the glitch before it bursts: colour blocks, inverted bands, flashes
  if (vG > 0.0) {
    float band = floor(uv.y * 14.0 + floor(t * 40.0));
    float blk = step(0.55, h2(vec2(floor(uv.x * 9.0), band) + floor(t * 30.0)));
    vec3 gc = h1(band + seed) < 0.5 ? vec3(0.1, 1.0, 1.0) : vec3(1.0, 0.15, 0.8);
    col = mix(col, gc * 2.2 * blk, 0.7) + vec3(1.0) * step(0.8, h1(floor(t * 30.0))) * 0.6 * vG;
  }
  float pw = bbPower(vWorld, seed);
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  vec3 light = col * max(pw, 0.0) * (1.0 - 0.8 * hz);
  float alpha = 0.35;
  if (frame > 0.5) {
    light = dc * rim * 1.8 * max(pw, 0.0) * (1.0 - 0.8 * hz) + vec3(0.02, 0.02, 0.03);
    alpha = 1.0;
  }
  gl_FragColor = vec4(light, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _sph = new THREE.Sphere();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

export class Billboards {
  readonly root = new THREE.Group();
  mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aB: THREE.InstancedBufferAttribute | null = null;
  private B = new Float32Array(400 * 4);
  /** Every billboard of the active metropolis (cells + plaza ring). */
  readonly all: BB[] = [];
  private byCell = new Map<CellRec, BB[]>();
  private plaza: BB[] = [];
  private drawList: BB[] = [];
  private regT = 0;
  drawn = 0;
  bursts = 0;
  /** Set by the system: frames fall through D01 debris, pixels burst here. */
  pixels: Pixels | null = null;

  constructor(private readonly ctx: GameContext) {
    this.root.name = 'neoncity.billboards';
    this.root.userData.perfOwner = 'neoncity';
  }

  init(): void {
    const geo = new THREE.PlaneGeometry(1, 1, 1, 6);
    this.aB = new THREE.InstancedBufferAttribute(this.B, 4);
    this.aB.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aB', this.aB);
    this.mat = new THREE.ShaderMaterial({
      name: 'neoncity.billboard',
      uniforms: {
        uTime: GLOBAL_UNIFORMS.uTime,
        uFogFar: GLOBAL_UNIFORMS.uFogFar,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
        uBeat: NC_UNIFORMS.uBeat,
        uCut: NC_UNIFORMS.uCut,
        uCutB: NC_UNIFORMS.uCutB,
        uCity: NC_UNIFORMS.uCity,
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      fog: false,
    });
    const mesh = new THREE.InstancedMesh(geo, this.mat, 400);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(400 * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.renderOrder = 3;
    mesh.name = 'neoncity.billboards';
    mesh.userData.perfOwner = 'neoncity';
    this.mesh = mesh;
    this.root.add(mesh);
    this.ctx.engine.scene.add(this.root);
  }

  material(): THREE.ShaderMaterial | null {
    return this.mat;
  }

  // ─────────────────────────────── data ───────────────────────────────

  /** The active metropolis changed: forget everything, add the plaza ring. */
  setMetro(m: Metro | null): void {
    for (const b of this.all) this.unregister(b);
    this.all.length = 0;
    this.byCell.clear();
    this.plaza = [];
    if (!m) return;
    const n = 8;
    for (let k = 0; k < n; k++) {
      const a = m.rot + (k / n) * Math.PI * 2 + Math.PI / n;
      const r = PLAZA_R - 25;
      const x = m.ax + Math.sin(a) * r;
      const z = m.az + Math.cos(a) * r;
      const s = hash2(m.seed, k, 3, 27500);
      const w = 80 + 30 * s;
      const h = w * (0.5 + 0.2 * hash2(m.seed, k, 4, 27500));
      const post = 38 + 20 * hash2(m.seed, k, 5, 27500);
      const di = k % 5;
      const b: BB = {
        key: -1 - k, x, y: m.y + post + h * 0.5, z, yaw: a + Math.PI, w, h, type: k % 5, seed: hash2(m.seed, k, 6, 27500),
        r: lin(NEON_DISTRICT_RGB[di * 3]), g: lin(NEON_DISTRICT_RGB[di * 3 + 1]), b: lin(NEON_DISTRICT_RGB[di * 3 + 2]),
        state: 0, t: 0, cell: null, q: -1, handle: null, post,
      };
      this.plaza.push(b);
      this.all.push(b);
    }
  }

  /** Billboards of a newly generated cell (deterministic per tower). */
  addCell(c: CellRec): void {
    const cell = c.cell;
    const list: BB[] = [];
    const seed = CONFIG.game.seed;
    for (let q = 0; q < cell.n; q++) {
      const kind = cell.kind[q];
      const h = cell.h[q];
      const hr = hash2(seed, c.cell.cx * 4096 + q, c.cell.cz, 27510);
      const w = cell.w[q];
      const d = cell.d[q];
      const yaw = cell.yaw[q];
      const cy = Math.cos(yaw);
      const sy = Math.sin(yaw);
      const face = Math.floor(hash2(seed, c.cell.cx * 4096 + q, c.cell.cz, 27511) * 4);
      // local face normal / half extent / face width
      const fx = face === 0 ? 1 : face === 1 ? -1 : 0;
      const fz = face === 2 ? 1 : face === 3 ? -1 : 0;
      const along = fx !== 0 ? d : w;
      const ext = fx !== 0 ? w * 0.5 : d * 0.5;
      let bx = 0;
      let by = 0;
      let bz = 0;
      let bw = 0;
      let bh = 0;
      let byaw = 0;
      if ((kind === K_SLAB || kind === K_ZIG) && h < 700 && hr < 0.3) {
        // rooftop sign on the top section
        const top = kind === K_SLAB ? 0.58 : 1 - 0.17 * 4;
        bw = Math.min(140, along * top * 0.9);
        bh = bw * (0.28 + 0.2 * hash2(seed, q, c.cell.cx, 27512));
        const lx = 0;
        const lz = 0;
        bx = cell.x[q] + cy * lx + sy * lz;
        bz = cell.z[q] - sy * lx + cy * lz;
        by = cell.y + h + 8 + bh * 0.5;
        // the quad faces local +Z: turn it to the chosen face's normal
        byaw = yaw + Math.atan2(fx, fz);
      } else if ((kind === K_SLAB || kind === K_TWIST) && hr > 0.62) {
        // a wall screen 30–60 % up
        const yf = 0.3 + 0.3 * hash2(seed, q, c.cell.cz, 27513);
        const tw = kind === K_TWIST ? cell.param[q] * yf : 0;
        const wf = kind === K_TWIST ? 1 - 0.16 * yf : 1;
        bw = Math.min(160, along * wf * 0.72);
        bh = Math.min(bw * (0.45 + 0.9 * hash2(seed, q, 5, 27514)), h * 0.25);
        const off = ext * wf + 3;
        const lx = fx * off;
        const lz = fz * off;
        const a = yaw + tw;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        bx = cell.x[q] + ca * lx + sa * lz;
        bz = cell.z[q] - sa * lx + ca * lz;
        by = cell.y + h * yf;
        // the quad faces local +Z: turn it to the face normal
        byaw = a + Math.atan2(fx, fz);
      } else continue;
      if (bw < 12 || bh < 6) continue;
      const di = cell.district[q];
      list.push({
        key: c.serial * 4096 + q, x: bx, y: by, z: bz, yaw: byaw, w: bw, h: bh,
        type: Math.floor(hash2(seed, q, c.cell.cx + c.cell.cz, 27515) * 5),
        seed: hash2(seed, q, c.serial, 27516),
        r: lin(NEON_DISTRICT_RGB[di * 3]), g: lin(NEON_DISTRICT_RGB[di * 3 + 1]), b: lin(NEON_DISTRICT_RGB[di * 3 + 2]),
        state: 0, t: 0, cell: c, q, handle: null, post: 0,
      });
    }
    if (list.length) {
      this.byCell.set(c, list);
      for (const b of list) this.all.push(b);
    }
  }

  // ─────────────────────────────── drawing ───────────────────────────────

  /** Pick the nearest billboards in view and write the instances (with the tower rebuild). */
  rebuild(frustum: THREE.Frustum, camAx: number, camAz: number, offX: number, offZ: number, rootAbsX: number, rootAbsZ: number, drawR: number): void {
    const mesh = this.mesh;
    if (!mesh || !this.aB) return;
    this.root.position.set(rootAbsX - offX, 0, rootAbsZ - offZ);
    const max = MAX_DRAW[this.ctx.quality.level] ?? 400;
    const list = this.drawList;
    list.length = 0;
    const r2 = drawR * drawR;
    for (const b of this.all) {
      if (b.state === 2) continue;
      if (b.cell && b.cell.flags[b.q] & (F_HIDDEN | F_DOWN)) continue;
      const d2 = (b.x - camAx) ** 2 + (b.z - camAz) ** 2;
      if (d2 > r2) continue;
      _sph.center.set(b.x - offX, b.y, b.z - offZ);
      _sph.radius = Math.max(b.w, b.h) * 0.6;
      if (!frustum.intersectsSphere(_sph)) continue;
      list.push(b);
    }
    if (list.length > max) {
      list.sort((a, b) => (a.x - camAx) ** 2 + (a.z - camAz) ** 2 - ((b.x - camAx) ** 2 + (b.z - camAz) ** 2));
      list.length = max;
    }
    const M = mesh.instanceMatrix.array as Float32Array;
    const C = mesh.instanceColor!.array as Float32Array;
    const B = this.B;
    let n = 0;
    for (const b of list) {
      const c = Math.cos(b.yaw);
      const s = Math.sin(b.yaw);
      const o = n * 16;
      M[o] = c * b.w;
      M[o + 1] = 0;
      M[o + 2] = -s * b.w;
      M[o + 3] = 0;
      M[o + 4] = 0;
      M[o + 5] = b.h;
      M[o + 6] = 0;
      M[o + 7] = 0;
      M[o + 8] = s;
      M[o + 9] = 0;
      M[o + 10] = c;
      M[o + 11] = 0;
      M[o + 12] = b.x - rootAbsX;
      M[o + 13] = b.y;
      M[o + 14] = b.z - rootAbsZ;
      M[o + 15] = 1;
      C[n * 3] = b.r;
      C[n * 3 + 1] = b.g;
      C[n * 3 + 2] = b.b;
      B[n * 4] = b.type;
      B[n * 4 + 1] = b.seed;
      B[n * 4 + 2] = b.state === 1 ? b.t : 0;
      B[n * 4 + 3] = 1;
      n++;
    }
    mesh.count = n;
    mesh.visible = n > 0;
    this.drawn = n;
    if (n > 0) {
      setUpdateRange(mesh.instanceMatrix, n * 16);
      mesh.instanceMatrix.needsUpdate = true;
      setUpdateRange(mesh.instanceColor!, n * 3);
      mesh.instanceColor!.needsUpdate = true;
      setUpdateRange(this.aB, n * 4);
      this.aB.needsUpdate = true;
    }
  }

  // ─────────────────────────────── damage ───────────────────────────────

  /** D01 registration within `radius` of the focus (≤ budget per call); unregister beyond radius + 400. */
  physics(fx: number, fz: number, radius: number, budget: number): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const o = this.ctx.origin.offset;
    const r2 = radius * radius;
    const out2 = (radius + 400) ** 2;
    let n = 0;
    for (const b of this.all) {
      const d2 = (b.x - fx) ** 2 + (b.z - fz) ** 2;
      if (!b.handle && b.state === 0 && d2 < r2) {
        if (b.cell && b.cell.flags[b.q] & (F_HIDDEN | F_DOWN)) continue;
        const bb = b;
        b.handle = dmg.register({
          kind: 'misc',
          material: 'neon',
          center: _p.set(b.x - o.x, b.y, b.z - o.z),
          half: new THREE.Vector3(b.w * 0.5, b.h * 0.5, 2),
          yaw: b.yaw,
          hp: HP,
          owner: b,
          noTarget: true,
          height: b.h,
          onHit: () => {},
          onDestroyed: (_h, hit) => {
            if (hit) _v.copy(hit.dir);
            else _v.set(0, 0, 0);
            this.kill(bb, _v.x, _v.y, _v.z);
          },
          onRestore: () => this.revive(bb),
        });
        if (++n >= budget) break;
      } else if (b.handle && d2 > out2) this.unregister(b);
    }
  }

  private unregister(b: BB): void {
    if (!b.handle) return;
    const h = b.handle;
    b.handle = null;
    try {
      h.unregister();
    } catch {
      /* already gone */
    }
  }

  /** Start the end: glitch → tear → burst (after GLITCH s). */
  kill(b: BB, dx = 0, dy = 0, dz = 0): boolean {
    if (b.state !== 0) return false;
    b.state = 1;
    b.t = GLOBAL_UNIFORMS.uTime.value;
    // one rebuild writes the glitch start into its instance; the shader runs the glitch from there
    this.dirty = true;
    this.pendDir.set(b, [dx, dy, dz]);
    const o = this.ctx.origin.offset;
    this.ctx.events.emit('lightning.sfx', { kind: 'zap', position: new THREE.Vector3(b.x - o.x, b.y, b.z - o.z), radius: Math.max(6, b.w * 0.3) });
    return true;
  }
  private pendDir = new Map<BB, number[]>();

  /** Set when a billboard came back (the system rebuilds). */
  dirty = false;

  revive(b: BB): void {
    if (b.state === 0) return;
    b.state = 0;
    b.t = 0;
    this.pendDir.delete(b);
    this.dirty = true;
  }

  /** World restore: every billboard of the city lights up again. */
  reviveAll(): void {
    for (const b of this.all) this.revive(b);
  }

  /** Per frame: finish glitches (burst + falling frame). Returns true when something changed (rebuild). */
  update(): boolean {
    let changed = false;
    const now = GLOBAL_UNIFORMS.uTime.value;
    for (const [b, dir] of this.pendDir) {
      if (now - b.t < GLITCH) continue;
      this.pendDir.delete(b);
      b.state = 2;
      changed = true;
      this.burst(b, dir[0], dir[1], dir[2]);
    }
    return changed;
  }

  private burst(b: BB, dx: number, dy: number, dz: number): void {
    this.bursts++;
    const o = this.ctx.origin.offset;
    const cols = Math.max(4, Math.min(16, Math.round(b.w / 7)));
    const rows = Math.max(3, Math.min(10, Math.round(b.h / 7)));
    const r = b.r;
    const g = b.g;
    const bl = b.b;
    const seed = b.seed;
    this.pixels?.burst(b.x, b.y, b.z, b.yaw, b.w, b.h, cols, rows, (i, j, out) => {
      const k = hash2(Math.floor(seed * 1e6), i, j, 27520);
      const white = k > 0.78;
      const comp = k < 0.18;
      out[0] = (white ? 2.4 : comp ? 2.2 - r : r * 2.6) + 0.05;
      out[1] = (white ? 2.4 : comp ? 2.2 - g : g * 2.6) + 0.05;
      out[2] = (white ? 2.6 : comp ? 2.2 - bl : bl * 2.6) + 0.05;
    }, 9 + Math.min(14, b.w * 0.08), dx * 8, dy * 8, dz * 8);
    // a neon pop + the frame falls as one physical body
    _p.set(b.x - o.x, b.y, b.z - o.z);
    try {
      this.ctx.fx.blast?.({ position: _p.clone(), tier: b.w > 70 ? 'medium' : 'small', fireball: Math.min(14, b.w * 0.12), style: 'neon', damage: false, chunks: false, fires: false, source: 'neoncity.billboard' });
    } catch {
      /* fx absent */
    }
    const deb = this.ctx.damage?.debris;
    if (deb) {
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, b.yaw, 0));
      deb.spawn({
        position: _p.clone(),
        quaternion: q,
        half: new THREE.Vector3(b.w * 0.5, Math.max(1, b.h * 0.06), 0.6),
        shape: 'slab',
        look: 'metal',
        color: 0x1a1a26,
        velocity: new THREE.Vector3(Math.sin(b.yaw) * 3 + dx * 4, 1, Math.cos(b.yaw) * 3 + dz * 4),
        angular: new THREE.Vector3((Math.random() - 0.5) * 1.2, (Math.random() - 0.5) * 0.4, (Math.random() - 0.5) * 1.2),
        mass: 2000 + b.w * b.h * 4,
        life: 40,
        settle: 'rubble',
      });
    }
    this.ctx.events.emit('lightning.sfx', { kind: 'pop', position: _p.clone(), radius: Math.max(8, b.w * 0.4) });
    this.ctx.events.emit('neoncity.billboard', { position: _p.clone(), width: b.w });
  }

  /** Fly-through: the segment a → b (LOCAL) crossing a standing billboard kills it. */
  flyThrough(ax: number, ay: number, az: number, bx: number, by: number, bz: number, offX: number, offZ: number): BB | null {
    const mx = (ax + bx) * 0.5 + offX;
    const mz = (az + bz) * 0.5 + offZ;
    const seg = Math.sqrt((bx - ax) ** 2 + (by - ay) ** 2 + (bz - az) ** 2);
    for (const b of this.all) {
      if (b.state !== 0) continue;
      const lim = Math.max(b.w, b.h) * 0.6 + seg + 10;
      if (Math.abs(b.x - mx) > lim || Math.abs(b.z - mz) > lim) continue;
      // signed distances to the billboard plane (normal = local +Z)
      const nx = Math.sin(b.yaw);
      const nz = Math.cos(b.yaw);
      const px = b.x - offX;
      const pz = b.z - offZ;
      const da = (ax - px) * nx + (az - pz) * nz;
      const db = (bx - px) * nx + (bz - pz) * nz;
      if ((da > 0) === (db > 0) && Math.abs(db) > 3) continue;
      const t = Math.abs(da - db) > 1e-6 ? da / (da - db) : 0.5;
      const cx = ax + (bx - ax) * t - px;
      const cy = ay + (by - ay) * t - b.y;
      const cz = az + (bz - az) * t - pz;
      // along the billboard (local +X = (cos, −sin))
      const u = cx * Math.cos(b.yaw) - cz * Math.sin(b.yaw);
      if (Math.abs(u) <= b.w * 0.5 + 2 && Math.abs(cy) <= b.h * 0.5 + 2) return b;
    }
    return null;
  }

  dispose(): void {
    for (const b of this.all) this.unregister(b);
    this.all.length = 0;
    this.mesh?.geometry.dispose();
    this.mesh?.dispose();
    this.mat?.dispose();
    this.root.removeFromParent();
  }

  /** Count of standing billboards (status). */
  standing(): number {
    let n = 0;
    for (const b of this.all) if (b.state === 0) n++;
    return n;
  }
}
