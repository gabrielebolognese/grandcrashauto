import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { WONDER_UNIFORMS } from '../wonders/material';

/**
 * F07 · the funnels: every shell of every tornado in ONE instanced draw (instance = tornado × shell), every wall cloud
 * in a second one. The CPU writes a few floats per instance per frame (LOCAL base, shape, look); the vertex shader
 * bends, snakes and flares the unit cylinder, the fragment shader scrolls a periodic noise round it (faster low down),
 * fades the silhouette edges (fresnel) and hazes with distance like the wonders. The meshes sit at the origin with
 * `noOriginShift`: the owner keeps the tornado positions shifted and rewrites them each frame.
 */

export const MAX_TWISTERS = 3;
const SHELLS = 3;

const NOISE = /* glsl */ `
float tw_h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
// value noise, periodic in x with period per (an integer): no seam round the funnel
float tw_n(vec2 p, float per) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float x0 = mod(i.x, per), x1 = mod(i.x + 1.0, per);
  return mix(mix(tw_h(vec2(x0, i.y)), tw_h(vec2(x1, i.y)), f.x), mix(tw_h(vec2(x0, i.y + 1.0)), tw_h(vec2(x1, i.y + 1.0)), f.x), f.y);
}
`;

const HAZE = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uFogDensity;
uniform vec4 uWHaze;
float tw_haze(float d) {
  float fogK = clamp(uFogDensity, 0.0, 1.0);
  float hd = mix(uWHaze.x, max(uFogFar * 0.8, 60.0), fogK);
  float hz = 1.0 - exp(-pow(d / hd, 1.25));
  return clamp(min(hz, mix(uWHaze.y, 1.0, fogK)), 0.0, 1.0);
}
`;

const SHELL_VS = /* glsl */ `
attribute vec4 iBase;   // LOCAL base x y z, shell 0..2
attribute vec4 iShape;  // rc, top, bend x, bend z (top offset from the base)
attribute vec4 iLook;   // k (touch-down 0..1), fire, water, rope
attribute vec4 iExtra;  // seed, spin rad/s, intensity, 0
uniform float uTime;
varying vec2 vUv;
varying float vH;
varying float vFres;
varying float vDist;
varying vec4 vLook;
varying vec4 vExtra;
varying float vShell;
varying float vSun;
float prof(float h) { return 0.55 + 0.45 * h + 2.6 * h * h * h; }
void main() {
  float h = position.y;
  float ang = uv.x * 6.2831853;
  float rc = iShape.x, top = iShape.y, rope = iLook.w;
  float sh = iBase.w < 0.5 ? 0.62 : (iBase.w < 1.5 ? 1.0 : 1.38);
  float r = rc * prof(h) * mix(1.0, 0.1 + 0.22 * h, rope) * sh;
  r *= 1.0 + 0.09 * sin(h * 23.0 - uTime * 3.1 + iExtra.x * 7.0 + ang * 2.0) + 0.05 * sin(h * 61.0 + uTime * 5.3 + iBase.w * 2.0);
  float hb = pow(h, 1.4);
  float sn = rc * (0.35 + 2.2 * rope) * h * (1.0 - h) * 4.0;
  vec2 axis = iShape.zw * hb * (1.0 + 1.5 * rope)
    + vec2(sin(h * 5.0 + uTime * 0.7 + iExtra.x), cos(h * 4.0 + uTime * 0.6 + iExtra.x * 2.0)) * sn;
  vec3 dir = vec3(sin(ang), 0.0, cos(ang));
  vec3 wp = iBase.xyz + vec3(axis.x, h * top, axis.y) + dir * r;
  vec3 V = cameraPosition - wp;
  vDist = length(V);
  vFres = abs(dot(dir, V / max(vDist, 0.001)));
  vSun = dot(dir, uSunDir) * 0.5 + 0.5;
  vUv = uv;
  vH = h;
  vLook = iLook;
  vExtra = iExtra;
  vShell = iBase.w;
  vec4 clip = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const SHELL_FS = /* glsl */ `
uniform float uTime;
uniform vec3 uSunColor;
uniform float uNight;
uniform float uLightning;
varying vec2 vUv;
varying float vH;
varying float vFres;
varying float vDist;
varying vec4 vLook;
varying vec4 vExtra;
varying float vShell;
varying float vSun;
${NOISE}
${HAZE}
void main() {
  float h = vH;
  float k = vLook.x, fire = vLook.y, water = vLook.z, rope = vLook.w;
  // the funnel drops out of the cloud: below hMin it is not there yet
  float hMin = (1.0 - k) * 0.92;
  float vis = smoothstep(hMin, hMin + 0.08, h) * (1.0 - smoothstep(0.86, 1.0, h));
  if (vis < 0.002) discard;
  // rotation: faster low down (narrow), spiral bands climbing
  float spin = vExtra.y * uTime / 6.2831853 * (1.0 + 1.8 * (1.0 - h));
  float u = vUv.x + spin + vShell * 0.37;
  float rise = uTime * (0.35 + 0.2 * vShell);
  float n = tw_n(vec2(u * 8.0 + h * 5.0, h * 34.0 - rise * 6.0), 8.0) * 0.55
          + tw_n(vec2(u * 16.0 + h * 9.0, h * 70.0 - rise * 11.0), 16.0) * 0.3
          + tw_n(vec2(u * 32.0, h * 140.0 - rise * 19.0), 32.0) * 0.15;
  float streak = smoothstep(0.25, 0.8, n);
  float shellA = vShell < 0.5 ? 0.95 : (vShell < 1.5 ? 0.72 : 0.36);
  float edge = pow(clamp(vFres, 0.0, 1.0), 0.7);
  float a = (0.28 + 0.72 * streak) * edge * shellA * vis * vExtra.z;
  // the base is a dense dust skirt, the top melts into the cloud
  a *= 0.85 + 0.35 * (1.0 - smoothstep(0.0, 0.12, h));
  a *= 1.0 - 0.45 * rope;
  if (a < 0.003) discard;
  float day = 1.0 - 0.82 * uNight;
  vec3 dust = mix(vec3(0.33, 0.29, 0.25), vec3(0.36, 0.40, 0.37), smoothstep(0.05, 0.6, h));
  vec3 col = dust * (0.55 + 0.45 * n) * (0.45 + 0.55 * vSun * uSunColor) * day;
  col = mix(col, vec3(0.86, 0.9, 0.95) * (0.6 + 0.5 * n) * (0.5 + 0.5 * vSun) * day, water);
  // firenado: an orange, self-lit pillar
  vec3 hot = mix(vec3(1.7, 0.42, 0.06), vec3(2.6, 1.3, 0.35), streak) * (0.6 + 0.8 * n) * (1.0 - 0.5 * h);
  col = mix(col, hot, fire * (0.55 + 0.45 * streak));
  col += vec3(0.6, 0.7, 1.0) * uLightning * 0.35 * h;
  float hz = tw_haze(vDist);
  col = mix(col, uFogColor * uWHaze.z, hz * (1.0 - 0.6 * fire));
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const DISC_VS = /* glsl */ `
attribute vec4 iBase;  // LOCAL centre x, cloud base y, z, radius
attribute vec4 iLook;  // k, fire, sag (m), seed
uniform float uTime;
varying vec2 vP;
varying float vR;
varying float vDist;
varying vec4 vLook;
void main() {
  float r = position.x;          // 0..1
  float a = position.z;          // 0..2pi
  float R = iBase.w;
  // the wall cloud: a lowered, rotating lip over the funnel
  float sag = iLook.z * exp(-r * r * 26.0) + iLook.z * 0.18 * (1.0 - r);
  vec3 wp = vec3(iBase.x + sin(a) * r * R, iBase.y - sag + sin(a * 3.0 + uTime * 0.2) * R * 0.01, iBase.z + cos(a) * r * R);
  vec3 V = cameraPosition - wp;
  vDist = length(V);
  vP = vec2(a / 6.2831853, r);
  vR = r;
  vLook = iLook;
  vec4 clip = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const DISC_FS = /* glsl */ `
uniform float uTime;
uniform vec3 uSunColor;
uniform float uNight;
uniform float uLightning;
varying vec2 vP;
varying float vR;
varying float vDist;
varying vec4 vLook;
${NOISE}
${HAZE}
void main() {
  float r = vR;
  float u = vP.x + uTime * 0.012 * (1.0 + 3.0 * (1.0 - r));
  float n = tw_n(vec2(u * 16.0 + r * 3.0, r * 12.0 + vLook.w), 16.0) * 0.6 + tw_n(vec2(u * 32.0, r * 26.0 - uTime * 0.05), 32.0) * 0.4;
  float a = (1.0 - smoothstep(0.45 + 0.25 * n, 1.0, r)) * (0.7 + 0.3 * n) * vLook.x;
  if (a < 0.003) discard;
  float day = 1.0 - 0.85 * uNight;
  vec3 col = mix(vec3(0.17, 0.2, 0.19), vec3(0.34, 0.38, 0.36), n) * (0.55 + 0.45 * uSunColor) * day;
  col += vec3(1.6, 0.5, 0.1) * vLook.y * exp(-r * r * 18.0) * (0.5 + 0.5 * n);
  col += vec3(0.55, 0.62, 0.9) * uLightning * (0.6 + 0.4 * n);
  col = mix(col, uFogColor * uWHaze.z, tw_haze(vDist) * 0.85);
  gl_FragColor = vec4(col, a * 0.92);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** What the renderer needs from a tornado each frame (LOCAL). */
export interface FunnelView {
  x: number;
  y: number;
  z: number;
  rc: number;
  top: number;
  bendX: number;
  bendZ: number;
  k: number;
  fire: number;
  water: number;
  rope: number;
  seed: number;
  spin: number;
}

export class FunnelRenderer {
  private shellGeo: THREE.InstancedBufferGeometry;
  private discGeo: THREE.InstancedBufferGeometry;
  private shellMat: THREE.ShaderMaterial;
  private discMat: THREE.ShaderMaterial;
  readonly shells: THREE.Mesh;
  readonly discs: THREE.Mesh;
  private sBase: THREE.InstancedBufferAttribute;
  private sShape: THREE.InstancedBufferAttribute;
  private sLook: THREE.InstancedBufferAttribute;
  private sExtra: THREE.InstancedBufferAttribute;
  private dBase: THREE.InstancedBufferAttribute;
  private dLook: THREE.InstancedBufferAttribute;
  private nShell = 0;
  private nDisc = 0;
  /** Shells drawn per tornado (quality: low 1, medium 2, high 3). */
  shellCount = 3;

  constructor(private readonly ctx: GameContext) {
    // unit open cylinder, y ∈ [0, 1], uv.x round it (seam duplicated), denser near the ground
    const cyl = new THREE.CylinderGeometry(1, 1, 1, 28, 26, true);
    cyl.translate(0, 0.5, 0);
    const pos = cyl.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) pos.setY(i, Math.pow(pos.getY(i), 1.35));
    this.shellGeo = new THREE.InstancedBufferGeometry();
    this.shellGeo.setIndex(cyl.getIndex());
    this.shellGeo.setAttribute('position', pos);
    this.shellGeo.setAttribute('uv', cyl.getAttribute('uv'));
    const cap = MAX_TWISTERS * SHELLS;
    this.sBase = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.sShape = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.sLook = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.sExtra = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.shellGeo.setAttribute('iBase', this.sBase);
    this.shellGeo.setAttribute('iShape', this.sShape);
    this.shellGeo.setAttribute('iLook', this.sLook);
    this.shellGeo.setAttribute('iExtra', this.sExtra);
    this.shellGeo.instanceCount = 0;
    cyl.dispose();

    // polar disc: position.x = r 0..1, position.z = angle 0..2π (seam duplicated)
    const RINGS = 9, SEG = 40;
    const dp: number[] = [];
    const di: number[] = [];
    for (let j = 0; j <= RINGS; j++) {
      const r = Math.pow(j / RINGS, 1.3);
      for (let s = 0; s <= SEG; s++) dp.push(r, 0, (s / SEG) * Math.PI * 2);
    }
    for (let j = 0; j < RINGS; j++)
      for (let s = 0; s < SEG; s++) {
        const a = j * (SEG + 1) + s, b = a + SEG + 1;
        di.push(a, b, a + 1, a + 1, b, b + 1);
      }
    this.discGeo = new THREE.InstancedBufferGeometry();
    this.discGeo.setIndex(di);
    this.discGeo.setAttribute('position', new THREE.Float32BufferAttribute(dp, 3));
    this.dBase = new THREE.InstancedBufferAttribute(new Float32Array(MAX_TWISTERS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.dLook = new THREE.InstancedBufferAttribute(new Float32Array(MAX_TWISTERS * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.discGeo.setAttribute('iBase', this.dBase);
    this.discGeo.setAttribute('iLook', this.dLook);
    this.discGeo.instanceCount = 0;

    const G = GLOBAL_UNIFORMS;
    const common = {
      uTime: { value: 0 },
      uSunDir: G.uSunDir,
      uSunColor: G.uSunColor,
      uNight: G.uNight,
      uLightning: G.uLightning,
      uFogColor: G.uFogColor,
      uFogFar: G.uFogFar,
      uFogDensity: G.uFogDensity,
      uWHaze: WONDER_UNIFORMS.uWHaze,
    };
    this.shellMat = new THREE.ShaderMaterial({
      vertexShader: 'uniform vec3 uSunDir;\n' + SHELL_VS,
      fragmentShader: SHELL_FS,
      uniforms: common,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.discMat = new THREE.ShaderMaterial({
      vertexShader: DISC_VS,
      fragmentShader: DISC_FS,
      uniforms: common,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.shells = new THREE.Mesh(this.shellGeo, this.shellMat);
    this.discs = new THREE.Mesh(this.discGeo, this.discMat);
    for (const m of [this.shells, this.discs]) {
      m.frustumCulled = false;
      m.visible = false;
      m.userData.noOriginShift = true;
      m.userData.owner = 'tornado';
    }
    this.discs.renderOrder = 2;
    this.shells.renderOrder = 3;
  }

  init(): void {
    this.ctx.engine.scene.add(this.shells, this.discs);
  }

  get materials(): THREE.ShaderMaterial[] {
    return [this.shellMat, this.discMat];
  }

  begin(time: number): void {
    this.nShell = 0;
    this.nDisc = 0;
    this.shellMat.uniforms.uTime.value = time;
  }

  add(v: FunnelView): void {
    const nS = Math.max(1, Math.min(SHELLS, this.shellCount | 0));
    // outermost shells first when fewer are drawn: low quality keeps the main (1) shell
    const order = nS === 1 ? ONE : nS === 2 ? TWO : THREE_S;
    for (let s = 0; s < nS; s++) {
      const i = this.nShell++;
      if (i >= MAX_TWISTERS * SHELLS) return;
      const o = i * 4;
      const b = this.sBase.array as Float32Array, sh = this.sShape.array as Float32Array;
      const l = this.sLook.array as Float32Array, e = this.sExtra.array as Float32Array;
      b[o] = v.x;
      b[o + 1] = v.y;
      b[o + 2] = v.z;
      b[o + 3] = order[s];
      sh[o] = v.rc;
      sh[o + 1] = v.top;
      sh[o + 2] = v.bendX;
      sh[o + 3] = v.bendZ;
      l[o] = v.k;
      l[o + 1] = v.fire;
      l[o + 2] = v.water;
      l[o + 3] = v.rope;
      e[o] = v.seed;
      e[o + 1] = v.spin;
      e[o + 2] = nS === 1 ? 1.25 : 1;
      e[o + 3] = 0;
    }
    const j = this.nDisc++;
    if (j >= MAX_TWISTERS) return;
    const o = j * 4;
    const db = this.dBase.array as Float32Array, dl = this.dLook.array as Float32Array;
    db[o] = v.x + v.bendX;
    db[o + 1] = v.y + v.top * 0.97;
    db[o + 2] = v.z + v.bendZ;
    db[o + 3] = Math.max(700, v.rc * 9 + v.top * 0.6);
    dl[o] = Math.min(1, v.k * 1.6) * (1 - 0.55 * v.rope);
    dl[o + 1] = v.fire;
    dl[o + 2] = v.rc * 1.6;
    dl[o + 3] = v.seed;
  }

  end(): void {
    this.shellGeo.instanceCount = this.nShell;
    this.discGeo.instanceCount = this.nDisc;
    this.shells.visible = this.nShell > 0;
    this.discs.visible = this.nDisc > 0;
    if (this.nShell > 0) {
      for (const a of [this.sBase, this.sShape, this.sLook, this.sExtra]) a.needsUpdate = true;
      this.dBase.needsUpdate = true;
      this.dLook.needsUpdate = true;
    }
  }

  dispose(): void {
    this.shells.removeFromParent();
    this.discs.removeFromParent();
    this.shellGeo.dispose();
    this.discGeo.dispose();
    this.shellMat.dispose();
    this.discMat.dispose();
  }
}

const ONE = [1];
const TWO = [0, 1];
const THREE_S = [0, 1, 2];
