import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { DCFG } from './config';

/**
 * X06 · the mushroom cloud that climbs to 6 km and stays on the horizon for minutes. ONE instanced draw per mushroom
 * (≤ 4 live): every puff is an icosphere whose centre is computed in the vertex shader from its role (stem / cap torus /
 * ground skirt / condensation collar), its parameters and the mushroom's age, so the climb costs no CPU. Far puffs are
 * pulled inside the camera's far plane along their view ray (same screen position: the 6 km cap is never clipped).
 * Its own aerial perspective (`hazeL`) instead of the scene fog (a 30 km fog would erase it). Scene child: the floating
 * origin shifts it. Shared geometry + one material program (per-mushroom uniforms: clones share the compiled program).
 */

const VS = /* glsl */ `
attribute vec4 aPuff; // role (0 stem, 1 cap, 2 skirt, 3 collar), u 0..1, angle, rnd 0..1
uniform float uAge, uTop, uRiseS, uR, uFade, uFar, uSpin;
varying vec3 vN;
varying float vHeat;
varying float vDist;
varying float vRole;
varying float vUp;
void main() {
  float role = aPuff.x, u = aPuff.y, ang = aPuff.z, rnd = aPuff.w;
  float k = 1.0 - exp(-3.0 * uAge / max(1.0, uRiseS));
  float h = max(uR * 1.3, uTop * k);
  float capR = 0.17 * h + uR * 0.7;
  vec3 c;
  float s;
  if (role < 0.5) {
    float y = u * h * 0.93;
    float rr = (0.04 * h + uR * 0.38) * (0.55 + 0.45 * u + 0.4 * smoothstep(0.75, 1.0, u)) * (0.25 + 0.75 * rnd);
    float a = ang + uAge * uSpin * (1.4 - u);
    c = vec3(cos(a) * rr, y, sin(a) * rr);
    s = (0.055 * h + uR * 0.42) * (0.75 + 0.5 * rnd) * (0.8 + 0.4 * u);
  } else if (role < 1.5) {
    float tube = capR * 0.48;
    float v = u * 6.2831853 - uAge * uSpin * 2.5; // the cap rolls outward over the top
    float a = ang + uAge * uSpin * 0.3;
    float R = capR * (0.55 + 0.45 * rnd) + cos(v) * tube;
    c = vec3(cos(a) * R, h + sin(v) * tube * 0.7 + tube * 0.2, sin(a) * R);
    s = tube * (0.62 + 0.5 * rnd);
  } else if (role < 2.5) {
    float g = 1.0 - exp(-uAge / 7.0);
    float R = (0.06 * uTop + uR * 1.2) * (0.4 + 1.5 * g) * (0.8 + 0.4 * rnd);
    s = (uR * 0.45 + 0.016 * uTop) * (0.7 + 0.6 * rnd) * (0.6 + 0.6 * g);
    c = vec3(cos(ang) * R, s * 0.35, sin(ang) * R);
  } else {
    float R = (0.12 * h + uR * 0.55) * (0.92 + 0.16 * rnd);
    c = vec3(cos(ang) * R, h * 0.56 + (rnd - 0.5) * 0.03 * h, sin(ang) * R);
    s = (0.028 * h + uR * 0.12) * (1.0 - smoothstep(8.0, 32.0, uAge)) * smoothstep(1.5, 4.0, uAge);
  }
  s *= uFade * smoothstep(0.0, 0.8, uAge);
  vec3 p = c + position * s;
  vN = normalize(normal + 0.4 * sin(position.yzx * 4.0 + rnd * 31.0));
  float young = 1.0 - smoothstep(3.0, 26.0, uAge);
  vHeat = young * (role < 0.5 ? 1.0 - 0.55 * u : role < 1.5 ? (0.55 - 0.45 * sin(u * 6.2831853)) : role < 2.5 ? 0.35 : 0.0);
  vRole = role;
  vUp = role < 0.5 ? u * 0.6 : role < 1.5 ? 0.75 + 0.25 * sin(u * 6.2831853) : role < 2.5 ? 0.0 : 0.5;
  vec4 mv = viewMatrix * modelMatrix * vec4(p, 1.0);
  float d = length(mv.xyz);
  vDist = d;
  if (d > uFar) mv.xyz *= uFar / d;
  gl_Position = projectionMatrix * mv;
}`;

const FS = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uNight;
uniform float uHazeL;
uniform float uFogDensity;
uniform float uFlash;
varying vec3 vN;
varying float vHeat;
varying float vDist;
varying float vRole;
varying float vUp;
void main() {
  vec3 n = normalize(vN);
  float sun = max(dot(n, normalize(uSunDir)), 0.0);
  float sky = 0.5 + 0.5 * n.y;
  vec3 smoke = mix(vec3(0.34, 0.3, 0.29), vec3(0.78, 0.72, 0.66), vUp);
  if (vRole > 2.5) smoke = vec3(0.95, 0.96, 1.0);
  if (vRole > 1.5 && vRole < 2.5) smoke = vec3(0.62, 0.55, 0.47);
  float day = 1.0 - 0.82 * uNight;
  vec3 col = smoke * (uSunColor * sun * 0.85 * day + vec3(0.42, 0.45, 0.55) * sky * (0.35 + 0.65 * day));
  // the fire inside: a hot core under the cap, glowing through the smoke's underside (bloom)
  float under = 0.55 + 0.45 * max(0.0, -n.y);
  col += vec3(3.2, 1.25, 0.32) * vHeat * vHeat * under;
  col += vec3(1.6, 0.75, 0.35) * uFlash * under;
  float haze = clamp(1.0 - exp(-vDist / max(1000.0, uHazeL * (1.0 - 0.7 * uFogDensity))), 0.0, 0.82);
  col = mix(col, uFogColor, haze);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

let sharedGeo: THREE.InstancedBufferGeometry | null = null;
let sharedN = 0;
let baseMat: THREE.ShaderMaterial | null = null;

function makeMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: VS,
    fragmentShader: FS,
    uniforms: {
      uAge: { value: 0 },
      uTop: { value: 6000 },
      uRiseS: { value: 40 },
      uR: { value: 240 },
      uFade: { value: 1 },
      uFar: { value: 5000 },
      uSpin: { value: 0.06 },
      uHazeL: { value: 30000 },
      uFlash: { value: 0 },
      uSunDir: GLOBAL_UNIFORMS.uSunDir,
      uSunColor: GLOBAL_UNIFORMS.uSunColor,
      uFogColor: GLOBAL_UNIFORMS.uFogColor,
      uNight: GLOBAL_UNIFORMS.uNight,
      uFogDensity: GLOBAL_UNIFORMS.uFogDensity,
    },
    fog: false,
  });
}

/** The puff geometry for `n` puffs (made once; quality changes rebuild it on the next mushroom). */
function geometry(n: number): THREE.InstancedBufferGeometry {
  if (sharedGeo && sharedN === n) return sharedGeo;
  const ico = new THREE.IcosahedronGeometry(1, 1);
  const g = new THREE.InstancedBufferGeometry();
  g.index = ico.index;
  g.setAttribute('position', ico.getAttribute('position'));
  g.setAttribute('normal', ico.getAttribute('normal'));
  const a = new Float32Array(n * 4);
  // deterministic layout (a mushroom always looks like a mushroom): stem 34 %, cap 46 %, skirt 12 %, collar 8 %
  let seed = 1234567;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const nStem = Math.round(n * 0.34), nCap = Math.round(n * 0.46), nSkirt = Math.round(n * 0.12);
  for (let i = 0; i < n; i++) {
    let role = 3, u = 0;
    let ang = rnd() * Math.PI * 2;
    if (i < nStem) {
      role = 0;
      u = (i + rnd() * 0.8) / nStem;
    } else if (i < nStem + nCap) {
      role = 1;
      const j = i - nStem;
      u = ((j * 0.618034) % 1) + rnd() * 0.05;
      ang = (j / nCap) * Math.PI * 2 * 7.31 + rnd() * 0.4;
    } else if (i < nStem + nCap + nSkirt) {
      role = 2;
      const j = i - nStem - nCap;
      ang = (j / nSkirt) * Math.PI * 2 + rnd() * 0.3;
      u = rnd();
    } else {
      const j = i - nStem - nCap - nSkirt;
      ang = (j / Math.max(1, n - nStem - nCap - nSkirt)) * Math.PI * 2;
      u = rnd();
    }
    a[i * 4] = role;
    a[i * 4 + 1] = u;
    a[i * 4 + 2] = ang;
    a[i * 4 + 3] = rnd();
  }
  g.setAttribute('aPuff', new THREE.InstancedBufferAttribute(a, 4));
  g.instanceCount = n;
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
  // the old one may still draw a live mushroom: it is dropped (GC), not disposed
  sharedGeo = g;
  sharedN = n;
  return g;
}

interface Cloud {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  age: number;
  life: number;
  fade: number;
}

export class Mushrooms {
  private list: Cloud[] = [];
  private wind = new THREE.Vector3();

  constructor(private ctx: GameContext) {}

  /** The shared program, compiled behind the loading bar. */
  warm(): THREE.ShaderMaterial {
    if (!baseMat) baseMat = makeMaterial();
    return baseMat;
  }

  /** A mushroom from a LOCAL ground point: top (m), seconds to climb there, fireball radius (m), life (s). */
  add(at: THREE.Vector3, top: number, riseS: number, fireball: number, life: number): void {
    const M = DCFG.mushroom;
    const max = Math.max(1, M.max | 0);
    while (this.list.length >= max) this.drop(this.list.shift()!);
    const q = this.ctx.quality.level as string;
    const n = Math.max(40, (M.puffs[q] ?? M.puffs.medium ?? 170) | 0);
    const mat = this.warm().clone();
    mat.uniforms.uSunDir = GLOBAL_UNIFORMS.uSunDir;
    mat.uniforms.uSunColor = GLOBAL_UNIFORMS.uSunColor;
    mat.uniforms.uFogColor = GLOBAL_UNIFORMS.uFogColor;
    mat.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    mat.uniforms.uFogDensity = GLOBAL_UNIFORMS.uFogDensity;
    mat.uniforms.uTop.value = top;
    mat.uniforms.uRiseS.value = riseS;
    mat.uniforms.uR.value = fireball;
    mat.uniforms.uHazeL.value = M.hazeL;
    const mesh = new THREE.Mesh(geometry(n), mat);
    mesh.position.copy(at);
    mesh.frustumCulled = false;
    mesh.userData.owner = 'doomsday';
    mesh.renderOrder = -1;
    this.ctx.engine.scene.add(mesh);
    this.list.push({ mesh, mat, age: 0, life, fade: 1 });
  }

  /** Game dt: ages, the far-plane squash, the wind drift once the climb is done, the fade at the end of life. */
  update(dt: number): void {
    if (!this.list.length) return;
    const cam = this.ctx.engine.camera;
    const far = cam.far * 0.9;
    const W = GLOBAL_UNIFORMS.uWind.value;
    this.wind.set(W.x, 0, W.z);
    const wl = this.wind.length();
    const drift = DCFG.mushroom.drift;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const c = this.list[i];
      c.age += dt;
      const u = c.mat.uniforms;
      u.uAge.value = c.age;
      u.uFar.value = far;
      u.uFlash.value = Math.max(0, 1 - c.age / 1.5);
      if (c.age > u.uRiseS.value * 0.6 && wl > 0.01) c.mesh.position.addScaledVector(this.wind, (drift * dt) / wl);
      if (c.age > c.life) {
        c.fade -= dt / 20;
        u.uFade.value = Math.max(0, c.fade);
        if (c.fade <= 0) {
          this.drop(c);
          this.list.splice(i, 1);
        }
      }
    }
  }

  get count(): number {
    return this.list.length;
  }

  /** Every mushroom fades now (`doomsday clear`). */
  fadeAll(): void {
    for (const c of this.list) c.life = Math.min(c.life, c.age);
  }

  private drop(c: Cloud): void {
    c.mesh.removeFromParent();
    c.mat.dispose();
  }

  dispose(): void {
    for (const c of this.list) this.drop(c);
    this.list.length = 0;
  }
}
