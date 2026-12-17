import * as THREE from 'three';
import { GLSL_ENV_PARS, GLSL_OUTPUT, envUniforms } from '../../world/env/shaders';
import { ISLE } from './layout';

/**
 * B15 · the cloud sea: ONE camera-following polar disc at y = −150 m (dense rings near the camera, 8k triangles),
 * billowing tops displaced in the vertex shader from ABSOLUTE coordinates (worldPos + uOrigin, scrolling with the
 * wind), sun wrap lighting in the env cloud colours, soft shadows of the nearest isles (projected along the sun),
 * the env haze. Drawn only while the isles biome is around (visible flag). Mesh flagged noOriginShift: it follows the
 * camera every frame.
 */

export const SEA_ISLES = 12;

const VERT = /* glsl */ `
uniform vec3 uOrigin;
uniform float uTime;
uniform vec3 uWind;
uniform float uAmp;
uniform float uWake;    // 0..1 how strongly the wake list carves the tops
uniform vec4 uWakeP[4]; // LOCAL x, z, radius, strength 0..1 (something fell in: a crater in the tops)
varying vec3 vWorld;
varying vec3 vN;
varying float vH;
float hs(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hs(i), hs(i + vec2(1.0, 0.0)), u.x), mix(hs(i + vec2(0.0, 1.0)), hs(i + vec2(1.0, 1.0)), u.x), u.y);
}
float puff(vec2 a) {
  vec2 w = uWind.xz * uTime * 0.35;
  float h = 0.0;
  h += (1.0 - abs(vn((a - w) / 210.0) * 2.0 - 1.0)) * 0.6;
  h += vn((a - w * 1.3) / 85.0 + 3.1) * 0.3;
  h += vn((a - w * 1.6) / 31.0 - 7.7) * 0.1;
  return h;
}
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec2 a = wp.xz + uOrigin.xz;
  float d = length(wp.xz - cameraPosition.xz);
  float amp = uAmp * (1.0 - smoothstep(9000.0, 16000.0, d));
  float e = 6.0 + d * 0.01;
  float h0 = puff(a);
  float hx = puff(a + vec2(e, 0.0));
  float hz = puff(a + vec2(0.0, e));
  float carve = 0.0;
  for (int i = 0; i < 4; i++) {
    vec4 k = uWakeP[i];
    if (k.w <= 0.0) continue;
    float q = length(wp.xz - k.xy) / max(k.z, 1.0);
    carve += k.w * (1.0 - smoothstep(0.4, 1.0, q));
  }
  carve = min(carve, 1.0);
  wp.y += (h0 - 0.5) * amp - carve * amp * 1.6;
  vN = normalize(vec3(-(hx - h0) * amp / e, 1.0, -(hz - h0) * amp / e));
  vH = h0;
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FRAG = /* glsl */ `
${GLSL_ENV_PARS}
uniform vec4 uIsle[${SEA_ISLES}]; // LOCAL x, z, rim radius, isle top y (0 radius = none)
uniform float uSeaHaze;
varying vec3 vWorld;
varying vec3 vN;
varying float vH;
void main() {
  vec3 toCam = cameraPosition - vWorld;
  float dist = length(toCam);
  vec3 V = toCam / max(dist, 1.0);
  vec3 n = normalize(vN);
  vec3 L = uSunDir;
  float wrap = dot(n, L) * 0.5 + 0.5;
  float lit = wrap * mix(0.55, 1.0, smoothstep(0.2, 0.9, vH));
  // isle shadows: the sea point traced back along the sun to each isle's height
  float sh = 0.0;
  float ly = max(L.y, 0.12);
  for (int i = 0; i < ${SEA_ISLES}; i++) {
    vec4 s = uIsle[i];
    if (s.z <= 0.0) continue;
    float up = s.w - vWorld.y;
    vec2 p = vWorld.xz + L.xz / ly * up * 0.75;
    float q = length(p - s.xy) / s.z;
    sh = max(sh, (1.0 - smoothstep(0.55, 1.15, q)) * 0.55);
  }
  lit *= 1.0 - sh;
  vec3 col = mix(uCloudShade, uCloudLit, smoothstep(0.1, 0.85, lit));
  float rim = pow(1.0 - clamp(abs(dot(n, V)), 0.0, 1.0), 4.0);
  col += uCloudLit * rim * 0.18;
  col *= 1.32;
  col += uFlashTint * uLightning * 0.6;
  float haze = 1.0 - exp(-dist / uSeaHaze);
  col = envHaze(col, -V, haze * 0.9);
  gl_FragColor = vec4(col, 1.0);
  ${GLSL_OUTPUT}
}
`;

function discGeometry(rings: number, sectors: number, radius: number): THREE.BufferGeometry {
  const pos: number[] = [0, 0, 0];
  for (let k = 1; k <= rings; k++) {
    const t = k / rings;
    const r = radius * t * t * t * 0.9 + radius * t * 0.1;
    for (let s = 0; s < sectors; s++) {
      const a = (s / sectors) * Math.PI * 2 + (k % 2) * (Math.PI / sectors);
      pos.push(Math.cos(a) * r, 0, Math.sin(a) * r);
    }
  }
  const idx: number[] = [];
  for (let s = 0; s < sectors; s++) idx.push(0, 1 + ((s + 1) % sectors), 1 + s);
  for (let k = 1; k < rings; k++) {
    const a0 = 1 + (k - 1) * sectors;
    const b0 = 1 + k * sectors;
    for (let s = 0; s < sectors; s++) {
      const s1 = (s + 1) % sectors;
      idx.push(a0 + s, a0 + s1, b0 + s, a0 + s1, b0 + s1, b0 + s);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), radius);
  return g;
}

export class CloudSea {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private isles: THREE.Vector4[] = [];
  private wakes: THREE.Vector4[] = [];
  private wakeT = [0, 0, 0, 0];
  private wakeLife = [1, 1, 1, 1];
  private wakeR = [0, 0, 0, 0];
  /** Top level (m): fog weather raises it 80 m. */
  level: number = ISLE.sea;

  constructor(lowQuality: boolean) {
    for (let i = 0; i < SEA_ISLES; i++) this.isles.push(new THREE.Vector4());
    for (let i = 0; i < 4; i++) this.wakes.push(new THREE.Vector4());
    this.material = new THREE.ShaderMaterial({
      name: 'isles.cloudsea',
      uniforms: { ...envUniforms(), uAmp: { value: 46 }, uWake: { value: 1 }, uWakeP: { value: this.wakes }, uIsle: { value: this.isles }, uSeaHaze: { value: 9000 } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      fog: false,
    });
    this.mesh = new THREE.Mesh(discGeometry(lowQuality ? 30 : 48, lowQuality ? 56 : 84, 16000), this.material);
    this.mesh.name = 'isles.cloudsea';
    this.mesh.userData.owner = 'isles';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = -1;
  }

  /** Isle shadows: slot i = LOCAL x, z, rim radius, top (radius 0 = none). */
  setIsle(i: number, x: number, z: number, r: number, top: number): void {
    if (i < SEA_ISLES) this.isles[i].set(x, z, r, top);
  }

  /** Something plunged into the sea at LOCAL (x, z): a crater in the tops that closes over `life` s. */
  splash(x: number, z: number, r: number, life = 12): void {
    let slot = 0;
    let best = Infinity;
    for (let i = 0; i < 4; i++) {
      const left = this.wakes[i].w <= 0 ? -1 : this.wakeLife[i] - this.wakeT[i];
      if (left < best) {
        best = left;
        slot = i;
      }
    }
    this.wakes[slot].set(x, z, r, 1);
    this.wakeT[slot] = 0;
    this.wakeLife[slot] = life;
    this.wakeR[slot] = r;
  }

  update(dt: number, camera: THREE.Camera, visible: boolean, viewFar: number): void {
    this.mesh.visible = visible;
    if (!visible) return;
    this.mesh.position.set(camera.position.x, this.level, camera.position.z);
    this.material.uniforms.uSeaHaze.value = Math.max(3000, viewFar * 1.4);
    for (let i = 0; i < 4; i++) {
      const w = this.wakes[i];
      if (w.w <= 0) continue;
      this.wakeT[i] += dt;
      const x = this.wakeT[i] / this.wakeLife[i];
      w.z = this.wakeR[i] * (1 + 0.6 * Math.min(1, x * 3));
      w.w = x >= 1 ? 0 : 1 - x * x;
    }
  }

  onOriginShift(dx: number, dz: number): void {
    for (const w of this.wakes) {
      w.x -= dx;
      w.y -= dz;
    }
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
