import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { SKY_UNIFORMS } from '../../world/env/shaders';
import { CELL_GLSL, GRID, SPACE_GLSL, type CapFrame } from './cells';

/**
 * T4-N06 · the broken shell, two meshes sharing the cell uniforms:
 *  - `cap` (inside view, ONE draw): a polar patch of the shell around the impact direction, drawn at the far plane
 *    (depth-clamped, transparent pass right after the sky, premultiplied): the crack web (Voronoi borders + radial
 *    cracks, growing with `uGrow`, glowing white-cyan) and the void in every open cell (deep space by VIEW direction:
 *    stars + nebula, a glowing broken rim). Terrain, buildings and clouds still cover it.
 *  - `outer` (only "behind the sky"): the dome seen from outside, real depth, opaque: a faceted glassy blue
 *    hemisphere, cracks bright, open cells discarded = the hole you see the world through.
 * Positions are uC (LOCAL centre, rewritten every frame from ABSOLUTE) + direction × S: no origin-shift handler.
 */

const CAP_RINGS = 44;
const CAP_SEGS = 120;

const CAP_VERT = /* glsl */ `
uniform vec3 uC;
uniform float uS;
uniform float uCapMax;
uniform vec3 uSbD0;
uniform vec3 uSbE1;
uniform vec3 uSbE2;
varying vec3 vDir;
varying vec3 vWorld;
void main() {
  float th = position.x * uCapMax;
  float ps = position.y;
  vec3 d = uSbD0 * cos(th) + (uSbE1 * cos(ps) + uSbE2 * sin(ps)) * sin(th);
  vDir = d;
  vec3 wp = uC + d * uS;
  vWorld = wp;
  vec4 clip = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  clip.z = clip.w * 0.999999;
  gl_Position = clip;
}
`;

const CAP_FRAG = /* glsl */ `
uniform float uTime;
uniform float uGrow;
uniform float uCap;
uniform float uWebK;
uniform float uVoidK;
varying vec3 vDir;
varying vec3 vWorld;
${CELL_GLSL}
${SPACE_GLSL}
void main() {
  vec3 d = normalize(vDir);
  float th;
  vec2 q = sbQ(d, th);
  float edge, rim, own, hid;
  ivec2 bc = sbCells(q, edge, rim, own, hid);
  float px = max(length(fwidth(q)), 1e-4);
  float ang = atan(dot(d, uSbE2), dot(d, uSbE1));
  float front = uGrow * (0.93 + 0.07 * sin(ang * 7.0 + hid * 3.0));
  float capE = uCap * (0.94 + 0.12 * hid);
  float inWeb = step(th, front) * step(th, capE);
  float w = max(0.028, px * 0.7);
  float line = (1.0 - smoothstep(w, w + px * 1.4, edge)) * inWeb;
  // radial cracks from the impact point (only on intact cells)
  float rq = length(q);
  float N = 9.0;
  float a = (ang + 0.06 * sin(rq * 2.7)) * N / 6.2831853;
  float k = floor(a + 0.5);
  float rh = fract(sin(k * 12.9898 + uSbSeed * 0.001) * 43758.5453);
  float rd = abs(a - k) * 6.2831853 / N * rq;
  float rlen = (1.2 + 3.2 * rh) * step(0.25, rh);
  float radial = (1.0 - smoothstep(w * 0.8, w * 0.8 + px * 1.4, rd)) * step(rq, min(rlen, front / uSbCell)) * (1.0 - step(0.5, own));
  float tip = exp(-abs(th - front) / 0.012) * step(th, capE) * step(0.002, uGrow) * step(front, uCap * 1.02);
  float shimmer = 0.75 + 0.25 * sin(uTime * 4.0 + hid * 31.0 + th * 90.0);
  vec3 crack = vec3(1.25, 1.6, 2.1) * max(line, radial) * shimmer * uWebK;
  crack += vec3(0.9, 1.2, 1.8) * tip * 0.6 * uWebK;
  // faint refraction shimmer over the cracked cells
  crack += vec3(0.05, 0.07, 0.1) * inWeb * step(own, 0.5) * (0.5 + 0.5 * sin(uTime * 1.3 + hid * 17.0)) * uWebK;
  float o = clamp(own * uVoidK, 0.0, 1.0);
  vec3 col = crack;
  float al = 0.0;
  if (o > 0.002) {
    vec3 vd = normalize(vWorld - cameraPosition);
    vec3 sp = sbSpace(vd, uTime);
    float rimG = exp(-rim * 9.0) * 1.6 + (1.0 - smoothstep(w, w + px * 2.0, rim)) * 2.5;
    col = sp * o + vec3(0.6, 0.85, 1.4) * rimG * o + crack * (1.0 - o);
    al = o;
  }
  if (al < 0.002 && dot(col, vec3(1.0)) < 0.004) discard;
  gl_FragColor = vec4(col, al);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const OUT_VERT = /* glsl */ `
uniform vec3 uC;
uniform float uS;
varying vec3 vDir;
varying vec3 vWorld;
void main() {
  vDir = position;
  vec3 wp = uC + position * uS;
  vWorld = wp;
  vec4 clip = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const OUT_FRAG = /* glsl */ `
uniform float uTime;
uniform float uCap;
uniform float uVoidK;
uniform vec3 uSkySun;
varying vec3 vDir;
varying vec3 vWorld;
${CELL_GLSL}
void main() {
  vec3 d = normalize(vDir);
  float th;
  vec2 q = sbQ(d, th);
  float edge = 1e9, rim = 1e9, own = 0.0, hid = 0.0;
  if (th < uCap * 1.15) sbCells(q, edge, rim, own, hid);
  if (own * uVoidK > 0.5) discard;
  vec3 n = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
  vec3 v = normalize(cameraPosition - vWorld);
  if (dot(n, v) < 0.0) n = -n;
  float fr = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 3.0);
  float sun = 0.5 + 0.5 * dot(n, normalize(uSkySun));
  vec3 base = mix(vec3(0.05, 0.22, 0.48), vec3(0.32, 0.62, 0.95), sun);
  base = mix(base, vec3(0.75, 0.9, 1.1), fr * 0.8);
  // glassy facets
  float facet = fract(sin(dot(floor(d * 60.0), vec3(12.9898, 78.233, 37.719))) * 43758.5453);
  base *= 0.85 + 0.3 * facet;
  float px = max(length(fwidth(q)), 1e-4);
  float w = max(0.03, px * 0.7);
  float inCap = step(th, uCap * (0.94 + 0.12 * hid));
  float line = (1.0 - smoothstep(w, w + px * 1.4, edge)) * inCap;
  float rimG = exp(-rim * 6.0) * 2.0 + (1.0 - smoothstep(w, w + px * 2.0, rim)) * 3.0;
  vec3 col = base + vec3(1.3, 1.7, 2.3) * line * (0.8 + 0.2 * sin(uTime * 4.0 + hid * 20.0)) + vec3(0.7, 0.95, 1.5) * rimG * uVoidK;
  // the horizon rim glows sky blue
  col += vec3(0.25, 0.55, 1.0) * pow(1.0 - clamp(d.y, 0.0, 1.0), 6.0) * 0.8;
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class Shell {
  readonly cap: THREE.Mesh;
  readonly outer: THREE.Mesh;
  readonly capMat: THREE.ShaderMaterial;
  readonly outerMat: THREE.ShaderMaterial;
  readonly openTex: THREE.DataTexture;
  private readonly openData = new Uint8Array(GRID * 2 * GRID * 2 * 4);
  /** Open value per cell (packed index, 0..1). */
  readonly open = new Float32Array(GRID * 2 * GRID * 2);
  private dirty = false;
  readonly U: Record<string, THREE.IUniform>;

  constructor(private readonly ctx: GameContext) {
    this.openTex = new THREE.DataTexture(this.openData, GRID * 2, GRID * 2, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.openTex.magFilter = THREE.NearestFilter;
    this.openTex.minFilter = THREE.NearestFilter;
    this.openTex.generateMipmaps = false;
    this.openTex.needsUpdate = true;
    this.U = {
      uC: { value: new THREE.Vector3() },
      uS: { value: 4000 },
      uCapMax: { value: 0.5 },
      uCap: { value: 0.4 },
      uGrow: { value: 0 },
      uWebK: { value: 0 },
      uVoidK: { value: 1 },
      uSbSeed: { value: 1 },
      uSbJit: { value: 0.8 },
      uSbCell: { value: 0.06 },
      uSbD0: { value: new THREE.Vector3(0, 1, 0) },
      uSbE1: { value: new THREE.Vector3(1, 0, 0) },
      uSbE2: { value: new THREE.Vector3(0, 0, 1) },
      uSbOpen: { value: this.openTex },
      uTime: GLOBAL_UNIFORMS.uTime,
      uSkySun: SKY_UNIFORMS.uSkySun,
    };
    // cap: polar grid (x = θ / θmax, y = ψ)
    const pos: number[] = [];
    const idx: number[] = [];
    pos.push(0, 0, 0);
    for (let r = 1; r <= CAP_RINGS; r++) {
      const u = Math.pow(r / CAP_RINGS, 0.85);
      for (let s = 0; s < CAP_SEGS; s++) pos.push(u, (s / CAP_SEGS) * Math.PI * 2, 0);
    }
    for (let s = 0; s < CAP_SEGS; s++) idx.push(0, 1 + s, 1 + ((s + 1) % CAP_SEGS));
    for (let r = 1; r < CAP_RINGS; r++) {
      const a0 = 1 + (r - 1) * CAP_SEGS, a1 = 1 + r * CAP_SEGS;
      for (let s = 0; s < CAP_SEGS; s++) {
        const s2 = (s + 1) % CAP_SEGS;
        idx.push(a0 + s, a1 + s, a1 + s2, a0 + s, a1 + s2, a0 + s2);
      }
    }
    const capGeo = new THREE.BufferGeometry();
    capGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    capGeo.setIndex(idx);
    this.capMat = new THREE.ShaderMaterial({
      name: 'skybreak.web',
      uniforms: this.U,
      vertexShader: CAP_VERT,
      fragmentShader: CAP_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      fog: false,
    });
    this.cap = new THREE.Mesh(capGeo, this.capMat);
    this.cap.frustumCulled = false;
    this.cap.renderOrder = -7;
    this.cap.visible = false;
    this.cap.userData.owner = 'skybreak';
    this.cap.userData.noOriginShift = true;
    // outer dome: lat-long, pole up, down to −15°
    const LAT = 30, LON = 80;
    const op: number[] = [];
    const oi: number[] = [];
    for (let a = 0; a <= LAT; a++) {
      const el = Math.PI / 2 - (a / LAT) * (Math.PI / 2 + 0.26);
      for (let b = 0; b <= LON; b++) {
        const az = (b / LON) * Math.PI * 2;
        op.push(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
      }
    }
    for (let a = 0; a < LAT; a++)
      for (let b = 0; b < LON; b++) {
        const i0 = a * (LON + 1) + b, i1 = i0 + LON + 1;
        oi.push(i0, i0 + 1, i1, i0 + 1, i1 + 1, i1);
      }
    const outGeo = new THREE.BufferGeometry();
    outGeo.setAttribute('position', new THREE.Float32BufferAttribute(op, 3));
    outGeo.setIndex(oi);
    this.outerMat = new THREE.ShaderMaterial({
      name: 'skybreak.dome',
      uniforms: this.U,
      vertexShader: OUT_VERT,
      fragmentShader: OUT_FRAG,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.outer = new THREE.Mesh(outGeo, this.outerMat);
    this.outer.frustumCulled = false;
    this.outer.visible = false;
    this.outer.userData.owner = 'skybreak';
    this.outer.userData.noOriginShift = true;
    ctx.engine.scene.add(this.cap, this.outer);
    try {
      warmMaterials(ctx, [{ material: this.capMat, geometry: capGeo }, { material: this.outerMat, geometry: outGeo }]);
    } catch {
      /* warm-up is best effort */
    }
  }

  setFrame(f: CapFrame, S: number, capRad: number): void {
    const U = this.U;
    U.uSbD0.value.set(f.d0x, f.d0y, f.d0z);
    U.uSbE1.value.set(f.e1x, f.e1y, f.e1z);
    U.uSbE2.value.set(f.e2x, f.e2y, f.e2z);
    U.uSbSeed.value = f.seed;
    U.uSbJit.value = f.jitter;
    U.uSbCell.value = f.cell;
    U.uS.value = S;
    U.uCap.value = capRad;
    U.uCapMax.value = Math.min(Math.PI * 0.6, capRad + f.cell * 2.5);
  }

  setOpen(cell: number, v: number): void {
    if (cell < 0 || cell >= this.open.length) return;
    const c = Math.max(0, Math.min(1, v));
    if (Math.abs(this.open[cell] - c) < 1 / 255) return;
    this.open[cell] = c;
    this.openData[cell * 4] = Math.round(c * 255);
    this.dirty = true;
  }

  clearOpen(): void {
    this.open.fill(0);
    this.openData.fill(0);
    this.dirty = true;
  }

  /** Per frame: LOCAL centre, upload the open texture when it changed. */
  update(cx: number, cy: number, cz: number): void {
    this.U.uC.value.set(cx, cy, cz);
    if (this.dirty) {
      this.dirty = false;
      this.openTex.needsUpdate = true;
    }
  }

  dispose(): void {
    this.ctx.engine.scene.remove(this.cap, this.outer);
    this.cap.geometry.dispose();
    this.outer.geometry.dispose();
    this.capMat.dispose();
    this.outerMat.dispose();
    this.openTex.dispose();
  }
}
