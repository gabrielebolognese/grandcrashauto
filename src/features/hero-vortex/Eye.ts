import * as THREE from 'three';

/**
 * T8-N08 · THE EYE: a cloud-hole disc high over the funnel (sky-blue circle, a ring of dark cloud wall spiralling
 * round it, fading into the sky at its rim) and a soft additive god-ray cone falling from the hole onto the hero.
 * 2 draws, only while the eye is on (`k` > 0). Both meshes are top-level and placed every frame (no cached world state).
 */
const DISC_V = /* glsl */ `
varying vec2 vXY;
void main() {
  vXY = position.xz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const DISC_F = /* glsl */ `
uniform float uK;
uniform float uTime;
uniform float uHole;
uniform vec3 uSky;
varying vec2 vXY;
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float n2(vec2 x) { vec2 i = floor(x); vec2 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y); }
void main() {
  float d = length(vXY);
  float a = atan(vXY.y, vXY.x);
  // the cloud wall spirals in
  float sp = a * 2.0 + log(max(d, 0.02)) * 5.0 - uTime * 0.35;
  vec2 q = vec2(cos(sp), sin(sp)) * 3.0 + vec2(d * 6.0, 0.0);
  float n = n2(q) * 0.6 + n2(q * 2.7 + 3.1) * 0.4;
  float inHole = 1.0 - smoothstep(uHole * 0.92, uHole * 1.05 + n * 0.05, d);
  vec3 sky = mix(uSky * 1.25, uSky, smoothstep(0.0, uHole, d));
  sky += vec3(1.0, 0.95, 0.8) * (1.0 - smoothstep(0.0, uHole * 0.35, d)) * 0.6;
  vec3 wall = mix(vec3(0.16, 0.17, 0.21), vec3(0.42, 0.44, 0.5), n);
  wall += vec3(1.0, 0.9, 0.7) * pow(1.0 - smoothstep(uHole, uHole * 1.25, d), 2.0) * 0.35;
  vec3 col = mix(wall, sky, inHole);
  float alpha = (1.0 - smoothstep(0.75, 1.0, d)) * uK;
  gl_FragColor = vec4(col, alpha);
}`;

const RAY_V = /* glsl */ `
varying float vY;
varying float vA;
void main() {
  vY = position.y;
  vA = atan(position.z, position.x);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const RAY_F = /* glsl */ `
uniform float uK;
uniform float uTime;
varying float vY;
varying float vA;
void main() {
  float shafts = 0.55 + 0.45 * sin(vA * 9.0 + uTime * 0.2) * sin(vA * 4.0 - uTime * 0.13);
  float a = shafts * smoothstep(0.0, 0.25, vY) * (1.0 - smoothstep(0.7, 1.0, vY)) * 0.22 * uK;
  gl_FragColor = vec4(vec3(1.0, 0.93, 0.76) * a, a);
}`;

export class EyeVisuals {
  readonly disc: THREE.Mesh;
  readonly rays: THREE.Mesh;
  readonly discMat: THREE.ShaderMaterial;
  readonly rayMat: THREE.ShaderMaterial;
  private readonly uK = { value: 0 };
  private readonly uTime = { value: 0 };
  private readonly uHole = { value: 0.28 };
  private readonly uSky = { value: new THREE.Color(0.38, 0.62, 0.95) };
  k = 0;

  constructor() {
    const dg = new THREE.CircleGeometry(1, 64);
    dg.rotateX(Math.PI / 2); // faces down (seen from below)
    this.discMat = new THREE.ShaderMaterial({
      name: 'heroVortex.eyeDisc',
      vertexShader: DISC_V,
      fragmentShader: DISC_F,
      uniforms: { uK: this.uK, uTime: this.uTime, uHole: this.uHole, uSky: this.uSky },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.disc = new THREE.Mesh(dg, this.discMat);
    // a cone: unit height (y 0 = the hero, 1 = the hole), radius 1 at the top
    const rg = new THREE.CylinderGeometry(1, 0.12, 1, 32, 1, true);
    rg.translate(0, 0.5, 0);
    this.rayMat = new THREE.ShaderMaterial({
      name: 'heroVortex.eyeRays',
      vertexShader: RAY_V,
      fragmentShader: RAY_F,
      uniforms: { uK: this.uK, uTime: this.uTime },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.rays = new THREE.Mesh(rg, this.rayMat);
    for (const m of [this.disc, this.rays]) {
      m.frustumCulled = false;
      m.visible = false;
      m.renderOrder = 4;
      m.userData.owner = 'heroVortex';
    }
  }

  /**
   * Place them (LOCAL): the hole centred over (x, z) at height `top`, disc radius R, hole radius `hole` (m); rays from
   * the hole down to `heroY`. k 0..1 = fade (0 hides both).
   */
  place(x: number, z: number, top: number, R: number, hole: number, heroY: number, k: number, time: number, lowQ: boolean): void {
    this.k = k;
    const on = k > 0.003;
    this.disc.visible = on;
    this.rays.visible = on && !lowQ;
    if (!on) return;
    this.uK.value = k;
    this.uTime.value = time;
    this.uHole.value = Math.min(0.6, hole / Math.max(1, R));
    this.disc.position.set(x, top, z);
    this.disc.scale.setScalar(R);
    const L = Math.max(10, top - heroY);
    this.rays.position.set(x, heroY, z);
    this.rays.scale.set(hole * 0.9, L, hole * 0.9);
  }

  dispose(): void {
    for (const m of [this.disc, this.rays]) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.discMat.dispose();
    this.rayMat.dispose();
  }
}
