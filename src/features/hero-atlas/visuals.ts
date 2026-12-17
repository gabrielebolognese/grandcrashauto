import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * T8-N01 · Atlas visuals. ONE additive light column (an open cylinder 30 m wide, 2 km tall: it punches through the
 * cloud layer while he grows) and ONE wisps mesh (two twisted cloud ribbons rising off his shoulders while giant).
 * Both are top-level, `noOriginShift`, re-placed every frame from the hero's LOCAL centre. +1 / +1 draw calls while seen.
 */

const COL_VERT = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vN;
  varying vec3 vV;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vN = normalize(mat3(modelMatrix) * normal);
    vV = normalize(cameraPosition - wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;

const COL_FRAG = /* glsl */ `
  uniform float uK;
  uniform float uT;
  uniform vec3 uColor;
  varying vec2 vUv;
  varying vec3 vN;
  varying vec3 vV;
  void main() {
    // brightest along the silhouette's centre (the column reads solid), streaks racing up
    float f = abs(dot(normalize(vN), normalize(vV)));
    float core = pow(f, 1.6);
    float streak = 0.65 + 0.35 * sin(vUv.x * 40.0 + vUv.y * 9.0 - uT * 14.0);
    float top = 1.0 - smoothstep(0.55, 1.0, vUv.y);
    float base = 0.6 + 1.4 * (1.0 - smoothstep(0.0, 0.08, vUv.y));
    float a = uK * core * streak * top * base;
    if (a < 0.003) discard;
    vec3 c = mix(uColor, vec3(1.0), 0.55 * core) * a * 2.2;
    gl_FragColor = vec4(c, a);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`;

const WISP_VERT = /* glsl */ `
  uniform float uT;
  uniform float uOrig;
  attribute float aSide;
  varying vec2 vUv;
  varying float vSide;
  void main() {
    vUv = uv;
    vSide = aSide;
    vec3 p = position;
    // rising, drifting outward and curling as they climb (v = 0 at the shoulder, 1 at the tip)
    float v = uv.y;
    float ang = v * 2.6 + uT * 0.6 + aSide * 3.1;
    p.x += aSide * v * v * 1.4 + sin(ang) * 0.35 * v;
    p.z += cos(ang) * 0.35 * v - v * 0.6;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }`;

const WISP_FRAG = /* glsl */ `
  uniform float uT;
  uniform float uK;
  uniform vec3 uColor;
  varying vec2 vUv;
  varying float vSide;
  float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float n(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y);
  }
  void main() {
    float v = vUv.y;
    float across = 1.0 - abs(vUv.x * 2.0 - 1.0);
    float cloud = n(vec2(vUv.x * 5.0 + vSide * 7.0, v * 6.0 - uT * 0.9)) * 0.6 + n(vec2(vUv.x * 11.0, v * 13.0 - uT * 1.7)) * 0.4;
    float a = uK * smoothstep(0.0, 0.12, v) * (1.0 - smoothstep(0.55, 1.0, v)) * smoothstep(0.15, 0.6, across * cloud + across * 0.25);
    if (a < 0.004) discard;
    vec3 c = mix(uColor, vec3(1.0), 0.45) * a * 1.4;
    gl_FragColor = vec4(c, a * 0.8);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`;

export class AtlasVisuals {
  readonly column: THREE.Mesh;
  readonly colMat: THREE.ShaderMaterial;
  readonly wisps: THREE.Mesh;
  readonly wispMat: THREE.ShaderMaterial;
  private readonly cu = { uK: { value: 0 }, uT: { value: 0 }, uColor: { value: new THREE.Color(1, 0.78, 0.42) } };
  private readonly wu = { uK: { value: 0 }, uT: GLOBAL_UNIFORMS.uTime, uOrig: { value: 0 }, uColor: { value: new THREE.Color(1, 0.86, 0.6) } };
  private t = 0;

  constructor() {
    // the column: radius 1, height 1 (scaled to 15 × 2000 m), base at y = 0
    const cg = new THREE.CylinderGeometry(1, 1.25, 1, 28, 1, true).translate(0, 0.5, 0);
    this.colMat = new THREE.ShaderMaterial({
      uniforms: this.cu, vertexShader: COL_VERT, fragmentShader: COL_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
    });
    this.column = new THREE.Mesh(cg, this.colMat);
    this.column.name = 'heroAtlas-column';
    this.column.frustumCulled = false;
    this.column.visible = false;
    this.column.renderOrder = 3;
    this.column.userData.noOriginShift = true;
    this.column.userData.owner = 'heroAtlas';
    // the wisps: two ribbons (x across 0..1 → −0.5..0.5 of a 1-unit body, y 0..1 up), side ±1, in body units (× scale)
    const geos: THREE.BufferGeometry[] = [];
    for (const side of [-1, 1]) {
      const g = new THREE.PlaneGeometry(0.22, 1.1, 1, 16).translate(side * 0.2, 0.55, -0.05);
      const n = g.getAttribute('position').count;
      g.setAttribute('aSide', new THREE.BufferAttribute(new Float32Array(n).fill(side), 1));
      geos.push(g);
    }
    const wg = mergeTwo(geos[0], geos[1]);
    geos[0].dispose();
    geos[1].dispose();
    this.wispMat = new THREE.ShaderMaterial({
      uniforms: this.wu, vertexShader: WISP_VERT, fragmentShader: WISP_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
    });
    this.wisps = new THREE.Mesh(wg, this.wispMat);
    this.wisps.name = 'heroAtlas-wisps';
    this.wisps.frustumCulled = false;
    this.wisps.visible = false;
    this.wisps.renderOrder = 3;
    this.wisps.userData.noOriginShift = true;
    this.wisps.userData.owner = 'heroAtlas';
  }

  /** Column strength k (0 = hidden) at the LOCAL ground point under him. realDt: it runs on real time. */
  columnAt(x: number, y: number, z: number, k: number, realDt: number): void {
    this.t += realDt;
    this.cu.uT.value = this.t;
    this.cu.uK.value = k;
    this.column.visible = k > 0.01;
    if (!this.column.visible) return;
    const r = 15 * (0.6 + 0.4 * k);
    this.column.position.set(x, y - 5, z);
    this.column.scale.set(r, 2000, r);
    this.column.updateMatrixWorld();
  }

  /** Wisps on his shoulders: LOCAL pelvis, body yaw, body scale (45 = full), strength k. */
  wispsAt(c: THREE.Vector3, yaw: number, scale: number, k: number): void {
    this.wu.uK.value = k;
    this.wisps.visible = k > 0.01 && scale > 4;
    if (!this.wisps.visible) return;
    // the shoulders are ~0.48 body units over the pelvis; ribbons are in body units
    this.wisps.position.set(c.x, c.y + 0.42 * scale, c.z);
    this.wisps.rotation.set(0, yaw, 0);
    this.wisps.scale.setScalar(scale);
    this.wisps.updateMatrixWorld();
  }

  hide(): void {
    this.column.visible = false;
    this.wisps.visible = false;
  }

  dispose(): void {
    this.column.removeFromParent();
    this.wisps.removeFromParent();
    this.column.geometry.dispose();
    this.wisps.geometry.dispose();
    this.colMat.dispose();
    this.wispMat.dispose();
  }
}

/** Merge two indexed geometries with the same attributes (position, normal, uv, aSide). */
function mergeTwo(a: THREE.BufferGeometry, b: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'uv', 'aSide']) {
    const A = a.getAttribute(name) as THREE.BufferAttribute;
    const B = b.getAttribute(name) as THREE.BufferAttribute;
    const arr = new Float32Array(A.array.length + B.array.length);
    arr.set(A.array as Float32Array, 0);
    arr.set(B.array as Float32Array, A.array.length);
    out.setAttribute(name, new THREE.BufferAttribute(arr, A.itemSize));
  }
  const ia = a.getIndex()!.array, ib = b.getIndex()!.array;
  const na = a.getAttribute('position').count;
  const idx = new Uint16Array(ia.length + ib.length);
  idx.set(ia, 0);
  for (let i = 0; i < ib.length; i++) idx[ia.length + i] = ib[i] + na;
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}
