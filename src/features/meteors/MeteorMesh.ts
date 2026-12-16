import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * F04 meteor visuals, two draw calls for every rock in the sky (meteors, airburst fragments, burning ejecta):
 *  - ROCKS: one InstancedMesh of a noise-displaced, faceted icosphere. Dark basalt crust lit by the sun, glowing
 *    cracks that pulse, and a white-hot ablating face toward the direction of travel (per-instance aHeat = velocity
 *    direction + heat). Drawn in the transparent pass with its depth clamped inside the far plane, so a rock 10 km up is
 *    never clipped and the sky dome never paints over it.
 *  - SHEATHS: one instanced mesh of a plasma streak (an axial billboard stretched back along the velocity, white-hot at
 *    the bow, orange in the tail, a violet fringe at the shock) + a round head glow that never shrinks below a few
 *    pixels: from 10 km away a meteor is a point of light that grows into a burning boulder.
 * Both are plain scene children flagged noOriginShift: instance data is rebuilt every frame from the simulation, which
 * shifts its own positions. E09 moonfall / E01 lava bombs may reuse this class (setRock / setSheath / commit).
 */

export const ROCK_CAP = 96;

/** Deterministic 3-D value noise (CPU, for the rock shape). */
function hash3(x: number, y: number, z: number): number {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0;
  h = (h ^ (h >>> 13)) * 1274126177;
  h = h ^ (h >>> 16);
  return (h & 0xffff) / 0xffff;
}
function vnoise(x: number, y: number, z: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = x - ix, fy = y - iy, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), uz = fz * fz * (3 - 2 * fz);
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  const c = (dx: number, dy: number, dz: number) => hash3(ix + dx, iy + dy, iz + dz);
  return l(
    l(l(c(0, 0, 0), c(1, 0, 0), ux), l(c(0, 1, 0), c(1, 1, 0), ux), uy),
    l(l(c(0, 0, 1), c(1, 0, 1), ux), l(c(0, 1, 1), c(1, 1, 1), ux), uy),
    uz,
  );
}

/** A lumpy potato rock, radius ≈ 1, flat-shaded facets (180 triangles). */
function makeRockGeometry(): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(1, 2);
  const pos = g.attributes.position as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).normalize();
    const n = vnoise(v.x * 1.7 + 11, v.y * 1.7 + 3, v.z * 1.7 + 7) * 0.65 + vnoise(v.x * 4.1, v.y * 4.1, v.z * 4.1) * 0.35;
    const r = 0.78 + 0.42 * n;
    pos.setXYZ(i, v.x * r * 1.05, v.y * r * 0.86, v.z * r * 1.1);
  }
  g.computeVertexNormals();
  return g;
}

const ROCK_VS = /* glsl */ `
attribute vec4 aHeat;
varying vec3 vN;
varying vec3 vObj;
varying vec4 vHeat;
varying float vDist;
void main() {
  mat4 im = mat4(1.0);
  #ifdef USE_INSTANCING
    im = instanceMatrix;
  #endif
  vec4 wp = modelMatrix * im * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * mat3(im) * normal);
  vObj = position;
  vHeat = aHeat;
  vDist = length(cameraPosition - wp.xyz);
  vec4 clip = projectionMatrix * viewMatrix * wp;
  clip.z = min(clip.z, clip.w * 0.999999); // 10 km up is beyond the far plane: never clipped
  gl_Position = clip;
}
`;

const ROCK_FS = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform float uTime;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
varying vec3 vN;
varying vec3 vObj;
varying vec4 vHeat;
varying float vDist;
float h3(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float vn(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h3(i), h3(i + vec3(1.0, 0.0, 0.0)), f.x), mix(h3(i + vec3(0.0, 1.0, 0.0)), h3(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(h3(i + vec3(0.0, 0.0, 1.0)), h3(i + vec3(1.0, 0.0, 1.0)), f.x), mix(h3(i + vec3(0.0, 1.0, 1.0)), h3(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
void main() {
  vec3 n = normalize(vN);
  float heat = vHeat.w;
  // crust: dark basalt, sun-lit, lavender shade (never black)
  float lam = max(0.0, dot(n, uSunDir)) * (1.0 - 0.85 * uNight);
  vec3 amb = vec3(0.32, 0.30, 0.42) * (1.0 - 0.7 * uNight);
  vec3 crust = vec3(0.17, 0.14, 0.13) * (amb + uSunColor * lam * 1.1);
  float fogK = smoothstep(uFogNear, uFogFar * 2.5, vDist) * 0.8;
  crust = mix(crust, uFogColor, fogK);
  // glowing cracks: thin ridges of a noise field, pulsing
  float k = vn(vObj * 2.7 + 5.0) * 0.65 + vn(vObj * 6.1 - 3.0) * 0.35;
  float crack = 1.0 - smoothstep(0.018, 0.07, abs(k - 0.52));
  float pulse = 0.75 + 0.25 * sin(uTime * 7.0 + k * 23.0);
  vec3 hot = mix(vec3(1.0, 0.3, 0.06), vec3(1.0, 0.78, 0.45), clamp(heat - 0.4, 0.0, 1.0));
  vec3 col = crust + hot * crack * pulse * (0.35 + 2.4 * heat);
  // the face toward the direction of travel ablates white-hot
  float lead = max(0.0, dot(n, vHeat.xyz));
  col += vec3(1.0, 0.72, 0.42) * pow(lead, 2.2) * heat * 3.2;
  col += vec3(1.0, 0.45, 0.15) * (0.08 + 0.12 * uNight) * heat;
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const SHEATH_VS = /* glsl */ `
attribute float aAlong;
attribute float aSide;
attribute float aPart;
attribute vec4 iPos;
attribute vec4 iDir;
attribute vec4 iLook;
uniform float uTime;
uniform float uPix;
varying vec2 vUv;
varying float vHeat;
varying float vPart;
varying float vSeed;
void main() {
  vec3 p = iPos.xyz;
  float dist = length(cameraPosition - p);
  float px = dist * uPix;
  vec4 clip;
  if (aPart < 0.5) {
    // plasma streak: an axial billboard stretched back along -velocity (iDir points backward)
    vec3 axis = iDir.xyz;
    float len = max(iDir.w, px * 30.0);
    float flick = 1.0 + 0.09 * sin(uTime * 37.0 + iLook.w) + 0.06 * sin(uTime * 71.0 + iLook.w * 1.7);
    vec3 q = p - axis * iPos.w * 1.15 + axis * (aAlong * len * flick);
    vec3 tc = normalize(cameraPosition - q);
    vec3 side = cross(axis, tc);
    float sl = length(side);
    side = sl > 1e-4 ? side / sl : vec3(1.0, 0.0, 0.0);
    float bulge = 0.8 + 0.45 * sin(min(1.0, aAlong * 2.2 + 0.25) * 3.14159);
    float w = max(iLook.x, px * 2.4) * bulge * (1.0 - aAlong * 0.88);
    q += side * aSide * w;
    clip = projectionMatrix * viewMatrix * vec4(q, 1.0);
  } else {
    // round head glow, never smaller than a few pixels (the point of light far away)
    vec4 mv = viewMatrix * vec4(p, 1.0);
    float s = max(iLook.y, px * 3.2);
    mv.xy += vec2(aSide, aAlong) * s;
    clip = projectionMatrix * mv;
  }
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
  vUv = vec2(aAlong, aSide);
  vHeat = iLook.z;
  vPart = aPart;
  vSeed = iLook.w;
}
`;

const SHEATH_FS = /* glsl */ `
uniform float uTime;
uniform float uNight;
varying vec2 vUv;
varying float vHeat;
varying float vPart;
varying float vSeed;
void main() {
  vec3 col;
  float a;
  if (vPart < 0.5) {
    float al = vUv.x;
    float s = abs(vUv.y);
    float edge = 1.0 - smoothstep(0.15, 1.0, s);
    float core = 1.0 - smoothstep(0.0, 0.55, s + al * 0.8);
    float tip = 1.0 - smoothstep(0.25, 1.0, al);
    float shimmer = 0.78 + 0.22 * sin(al * 34.0 - uTime * 64.0 + vSeed);
    col = mix(vec3(1.0, 0.36, 0.09), vec3(1.0, 0.76, 0.4), core);
    col = mix(col, vec3(1.0, 0.97, 0.92), core * (1.0 - al));
    col += vec3(0.3, 0.38, 1.0) * (1.0 - core) * (1.0 - al) * 0.4 * edge;
    a = edge * tip * shimmer;
  } else {
    float r = length(vUv);
    if (r >= 1.0) discard;
    float f = 1.0 - r;
    a = f * f * 0.7 + exp(-r * 9.0) * 1.3;
    col = mix(vec3(1.0, 0.5, 0.18), vec3(1.0, 0.95, 0.86), exp(-r * 5.0));
  }
  float I = a * vHeat * (1.5 + 0.9 * uNight);
  gl_FragColor = vec4(col * I, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const SKY_VS = /* glsl */ `
uniform float uR;
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  vec3 wp = cameraPosition + position * uR;
  vec4 clip = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const SKY_FS = /* glsl */ `
uniform vec3 uToward;
uniform float uK;
varying vec3 vDir;
void main() {
  float d = max(0.0, dot(normalize(vDir), uToward));
  float hor = 1.0 - smoothstep(0.0, 0.55, abs(vDir.y));
  float I = uK * (0.22 + 0.35 * hor + 1.4 * pow(d, 6.0) + 0.5 * pow(d, 2.0));
  vec3 col = mix(vec3(1.0, 0.38, 0.08), vec3(1.0, 0.72, 0.35), pow(d, 8.0));
  gl_FragColor = vec4(col * I, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();

export class MeteorMesh {
  readonly rocks: THREE.InstancedMesh;
  readonly sheath: THREE.Mesh;
  readonly sky: THREE.Mesh;
  private rockGeo: THREE.BufferGeometry;
  private rockMat: THREE.ShaderMaterial;
  private heat: THREE.InstancedBufferAttribute;
  private sheathGeo: THREE.InstancedBufferGeometry;
  private sheathMat: THREE.ShaderMaterial;
  private iPos: THREE.InstancedBufferAttribute;
  private iDir: THREE.InstancedBufferAttribute;
  private iLook: THREE.InstancedBufferAttribute;
  private skyGeo: THREE.SphereGeometry;
  private skyMat: THREE.ShaderMaterial;
  private nRock = 0;
  private nSheath = 0;

  constructor() {
    // ── rocks ──
    this.rockGeo = makeRockGeometry();
    this.heat = new THREE.InstancedBufferAttribute(new Float32Array(ROCK_CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.rockGeo.setAttribute('aHeat', this.heat);
    this.rockMat = new THREE.ShaderMaterial({
      name: 'meteors.rock',
      uniforms: {
        uSunDir: GLOBAL_UNIFORMS.uSunDir,
        uSunColor: GLOBAL_UNIFORMS.uSunColor,
        uNight: GLOBAL_UNIFORMS.uNight,
        uTime: GLOBAL_UNIFORMS.uTime,
        uFogColor: GLOBAL_UNIFORMS.uFogColor,
        uFogNear: GLOBAL_UNIFORMS.uFogNear,
        uFogFar: GLOBAL_UNIFORMS.uFogFar,
      },
      vertexShader: ROCK_VS,
      fragmentShader: ROCK_FS,
      transparent: true, // the transparent pass draws after the sky dome (far rocks are depth-clamped)
      depthWrite: true,
      depthTest: true,
      fog: false,
    });
    const rocks = (this.rocks = new THREE.InstancedMesh(this.rockGeo, this.rockMat, ROCK_CAP));
    rocks.name = 'meteors.rocks';
    rocks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    rocks.frustumCulled = false;
    rocks.renderOrder = 5;
    rocks.count = 0;
    rocks.visible = false;
    rocks.userData.noOriginShift = true;
    rocks.userData.warmup = true;

    // ── sheaths: streak (8 rows) + head quad ──
    const along: number[] = [], side: number[] = [], part: number[] = [], idx: number[] = [], pos: number[] = [];
    const rows = 8;
    for (let r = 0; r <= rows; r++) {
      for (const s of [-1, 1]) {
        along.push(r / rows);
        side.push(s);
        part.push(0);
        pos.push(0, 0, 0);
      }
      if (r < rows) {
        const i = r * 2;
        idx.push(i, i + 1, i + 2, i + 1, i + 3, i + 2);
      }
    }
    const h0 = (rows + 1) * 2;
    for (const [x, y] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      along.push(y);
      side.push(x);
      part.push(1);
      pos.push(0, 0, 0);
    }
    idx.push(h0, h0 + 1, h0 + 2, h0 + 1, h0 + 3, h0 + 2);
    const sg = (this.sheathGeo = new THREE.InstancedBufferGeometry());
    sg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    sg.setAttribute('aAlong', new THREE.Float32BufferAttribute(along, 1));
    sg.setAttribute('aSide', new THREE.Float32BufferAttribute(side, 1));
    sg.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1));
    sg.setIndex(idx);
    this.iPos = new THREE.InstancedBufferAttribute(new Float32Array(ROCK_CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.iDir = new THREE.InstancedBufferAttribute(new Float32Array(ROCK_CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.iLook = new THREE.InstancedBufferAttribute(new Float32Array(ROCK_CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    sg.setAttribute('iPos', this.iPos);
    sg.setAttribute('iDir', this.iDir);
    sg.setAttribute('iLook', this.iLook);
    sg.instanceCount = 0;
    this.sheathMat = new THREE.ShaderMaterial({
      name: 'meteors.sheath',
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uNight: GLOBAL_UNIFORMS.uNight, uPix: { value: 0.0009 } },
      vertexShader: SHEATH_VS,
      fragmentShader: SHEATH_FS,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      fog: false,
    });
    const sheath = (this.sheath = new THREE.Mesh(sg, this.sheathMat));
    sheath.name = 'meteors.sheath';
    sheath.frustumCulled = false;
    sheath.renderOrder = 8;
    sheath.visible = false;
    sheath.matrixAutoUpdate = false;
    sheath.userData.noOriginShift = true;
    sheath.userData.warmup = true;

    // ── extinction sky: an orange glow dome inside the far plane (only while an extinction rock comes in) ──
    this.skyGeo = new THREE.SphereGeometry(1, 24, 12);
    this.skyMat = new THREE.ShaderMaterial({
      name: 'meteors.skyglow',
      uniforms: { uR: { value: 1000 }, uToward: { value: new THREE.Vector3(0, 1, 0) }, uK: { value: 0 } },
      vertexShader: SKY_VS,
      fragmentShader: SKY_FS,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      side: THREE.BackSide,
      fog: false,
    });
    const sky = (this.sky = new THREE.Mesh(this.skyGeo, this.skyMat));
    sky.name = 'meteors.skyglow';
    sky.frustumCulled = false;
    sky.renderOrder = 2;
    sky.visible = false;
    sky.matrixAutoUpdate = false;
    sky.userData.noOriginShift = true;
    sky.userData.warmup = true;
  }

  addTo(scene: THREE.Scene): void {
    scene.add(this.rocks, this.sheath, this.sky);
  }

  /** World size of one pixel at 1 m this frame. */
  pix = 0.0009;

  /** Start a frame's instance list. */
  begin(cam: THREE.PerspectiveCamera, viewportH: number): void {
    this.nRock = 0;
    this.nSheath = 0;
    this.pix = (2 * Math.tan((cam.fov * Math.PI) / 360)) / Math.max(200, viewportH);
    this.sheathMat.uniforms.uPix.value = this.pix;
  }

  /** One rock: centre, orientation, radius, travel direction (unit) and heat 0..1.5. */
  rock(p: THREE.Vector3, q: THREE.Quaternion, r: number, dx: number, dy: number, dz: number, heat: number): void {
    const i = this.nRock;
    if (i >= ROCK_CAP) return;
    _s.set(r, r, r);
    _m.compose(p, q, _s);
    this.rocks.setMatrixAt(i, _m);
    const h = this.heat.array as Float32Array;
    h[i * 4] = dx;
    h[i * 4 + 1] = dy;
    h[i * 4 + 2] = dz;
    h[i * 4 + 3] = heat;
    this.nRock = i + 1;
  }

  /**
   * One plasma sheath: rock centre + radius, BACKWARD unit direction (−velocity), streak length, half width, head
   * glow size, heat, seed.
   */
  streak(p: THREE.Vector3, r: number, bx: number, by: number, bz: number, len: number, halfW: number, head: number, heat: number, seed: number): void {
    const i = this.nSheath;
    if (i >= ROCK_CAP) return;
    const P = this.iPos.array as Float32Array, D = this.iDir.array as Float32Array, L = this.iLook.array as Float32Array;
    const o = i * 4;
    P[o] = p.x;
    P[o + 1] = p.y;
    P[o + 2] = p.z;
    P[o + 3] = r;
    D[o] = bx;
    D[o + 1] = by;
    D[o + 2] = bz;
    D[o + 3] = len;
    L[o] = halfW;
    L[o + 1] = head;
    L[o + 2] = heat;
    L[o + 3] = seed;
    this.nSheath = i + 1;
  }

  /** Upload this frame's instances (only the used range). */
  commit(): void {
    const nr = this.nRock, ns = this.nSheath;
    this.rocks.count = nr;
    this.rocks.visible = nr > 0;
    if (nr > 0) {
      this.rocks.instanceMatrix.clearUpdateRanges();
      this.rocks.instanceMatrix.addUpdateRange(0, nr * 16);
      this.rocks.instanceMatrix.needsUpdate = true;
      this.heat.clearUpdateRanges();
      this.heat.addUpdateRange(0, nr * 4);
      this.heat.needsUpdate = true;
    }
    this.sheathGeo.instanceCount = ns;
    this.sheath.visible = ns > 0;
    if (ns > 0) {
      for (const a of [this.iPos, this.iDir, this.iLook]) {
        a.clearUpdateRanges();
        a.addUpdateRange(0, ns * 4);
        a.needsUpdate = true;
      }
    }
  }

  /** Extinction sky glow: k 0..1 toward world direction `toward` (unit), dome radius r (inside the far plane). */
  setSky(k: number, toward: THREE.Vector3 | null, r: number): void {
    this.sky.visible = k > 0.003;
    if (!this.sky.visible) return;
    const u = this.skyMat.uniforms;
    u.uK.value = k;
    u.uR.value = r;
    if (toward) u.uToward.value.copy(toward);
  }

  /** A rock orientation from a spin axis + angle (scratch quaternion; copy it if you keep it). */
  static spin(ax: number, ay: number, az: number, angle: number): THREE.Quaternion {
    _p.set(ax, ay, az);
    if (_p.lengthSq() < 1e-8) _p.set(0, 1, 0);
    return _q.setFromAxisAngle(_p.normalize(), angle);
  }

  dispose(): void {
    this.rocks.removeFromParent();
    this.sheath.removeFromParent();
    this.sky.removeFromParent();
    this.rocks.dispose();
    this.rockGeo.dispose();
    this.rockMat.dispose();
    this.sheathGeo.dispose();
    this.sheathMat.dispose();
    this.skyGeo.dispose();
    this.skyMat.dispose();
  }
}
