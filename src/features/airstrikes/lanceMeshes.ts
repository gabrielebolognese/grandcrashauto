import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * X05 · Sky Lance meshes (3 draw calls while one is up, none otherwise): the COLUMN (a glowing tube from the head to
 * the top of the visible sky), the SHIMMER cone (a heat / shock cone riding on the head) and the DOME (the target ring
 * painted on the ground during the descent, then the 120 m heave of dirt and asphalt with glowing cracks). Positions
 * come from uniforms (LOCAL), the meshes sit at the origin (`noOriginShift`, frustumCulled off).
 */

const COL_VS = /* glsl */ `
uniform vec3 uHead;
uniform float uTop;
uniform float uR;
varying vec3 vW;
varying vec3 vN;
varying float vAlong;
void main() {
  vec3 p = vec3(uHead.x + position.x * uR, mix(uHead.y, uTop, position.y), uHead.z + position.z * uR);
  vN = normalize(vec3(position.x, 0.0, position.z));
  vW = p;
  vAlong = p.y - uHead.y;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`;

const COL_FS = /* glsl */ `
uniform float uTime;
uniform float uI;
varying vec3 vW;
varying vec3 vN;
varying float vAlong;
void main() {
  vec3 v = normalize(cameraPosition - vW);
  vec3 h = normalize(vec3(v.x, 0.0, v.z));
  float f = abs(dot(vN, h));
  float glow = pow(f, 2.2) * 0.5;
  float core = pow(f, 16.0) * 2.4;
  float fade = 0.25 + 0.75 * exp(-vAlong / 2600.0);
  float shimmer = 0.86 + 0.14 * sin(vW.y * 0.045 - uTime * 38.0);
  float a = (glow + core) * fade * shimmer * uI;
  if (a < 0.003) discard;
  vec3 c = mix(vec3(0.55, 0.72, 1.45), vec3(1.25, 1.25, 1.4), clamp(core * 0.9, 0.0, 1.0));
  gl_FragColor = vec4(c * a, a);
}`;

const CONE_VS = /* glsl */ `
uniform vec3 uHead;
uniform float uLen;
uniform float uR;
varying vec3 vW;
varying vec3 vN;
varying float vY;
void main() {
  // apex (y = 0) at the head, opening upward
  float k = position.y;
  vec3 p = vec3(uHead.x + position.x * uR * k, uHead.y + k * uLen, uHead.z + position.z * uR * k);
  vN = normalize(vec3(position.x, 0.35, position.z));
  vW = p;
  vY = k;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`;

const CONE_FS = /* glsl */ `
uniform float uTime;
uniform float uI;
varying vec3 vW;
varying vec3 vN;
varying float vY;
void main() {
  vec3 v = normalize(cameraPosition - vW);
  float f = 1.0 - abs(dot(vN, v));
  float bands = 0.5 + 0.5 * sin(vY * 40.0 - uTime * 32.0);
  float a = pow(f, 1.6) * (0.25 + 0.75 * bands) * (1.0 - vY) * (1.0 - vY) * smoothstep(0.0, 0.06, vY) * uI;
  if (a < 0.003) discard;
  gl_FragColor = vec4(vec3(0.9, 0.95, 1.2) * a, a);
}`;

const DOME_VS = /* glsl */ `
attribute float aBase;
uniform vec3 uC;
uniform float uR;
uniform float uH;
uniform float uLift;
uniform float uTime;
varying vec3 vW;
varying vec3 vN;
varying vec2 vQ;
void main() {
  vec2 q = position.xz;
  float r = length(q);
  float b = 1.0 - r * r;
  float bump = b * b;
  float lump = 1.0 + 0.1 * sin(q.x * 9.0 + uTime * 4.0) * sin(q.y * 7.0 - uTime * 3.0);
  float h = uLift * uH * bump * lump;
  vec3 p = vec3(uC.x + q.x * uR, uC.y + aBase + h + 0.3, uC.z + q.y * uR);
  float s = -4.0 * uLift * uH * r * b / uR;
  vec2 d = r > 1e-4 ? q / r : vec2(0.0);
  vN = normalize(vec3(-s * d.x, 1.0, -s * d.y));
  vQ = q;
  vW = p;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`;

const DOME_FS = /* glsl */ `
uniform float uSolid;
uniform float uRing;
uniform float uCrack;
uniform float uWater;
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uOrigin;
varying vec3 vW;
varying vec3 vN;
varying vec2 vQ;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  // radius / angle per fragment (an interpolated atan would smear across the disk's seam)
  float vR = length(vQ);
  float vAng = atan(vQ.y, vQ.x);
  vec3 a = vW + uOrigin;
  float n = hash(floor(a.xz * 0.6));
  float slab = step(0.5, hash(floor(a.xz * 0.06)));
  vec3 dirt = mix(vec3(0.31, 0.25, 0.19), vec3(0.43, 0.36, 0.28), n);
  vec3 base = mix(dirt, vec3(0.22, 0.23, 0.26) + n * 0.04, slab * 0.75);
  base = mix(base, vec3(0.62, 0.78, 0.86) + n * 0.08, uWater);
  float lam = max(0.0, dot(vN, normalize(uSunDir)));
  vec3 col = base * (0.45 + 0.8 * lam);
  // cracks: 24 jagged spokes + rings, glowing hotter as the dome rises
  float sp = abs(fract(vAng * 3.8197 + n * 0.12 + vR * 0.7) - 0.5);
  float rg = abs(fract(vR * 4.0 + n * 0.05) - 0.5);
  float crack = (1.0 - smoothstep(0.0, 0.025 + 0.035 * vR, sp)) * step(0.12, vR) + (1.0 - smoothstep(0.0, 0.03, rg)) * 0.55;
  col += mix(vec3(3.4, 1.4, 0.35), vec3(1.6, 2.2, 2.6), uWater) * crack * uCrack * (1.0 - 0.55 * vR);
  float alpha = uSolid * (1.0 - smoothstep(0.88, 1.0, vR));
  // the target painted on the ground during the descent: two rings, a centre disc, a cross
  float ring = (1.0 - smoothstep(0.0, 0.012, abs(vR - 0.96))) + 0.7 * (1.0 - smoothstep(0.0, 0.01, abs(vR - 0.58)));
  ring += 1.0 - smoothstep(0.02, 0.04, vR);
  float axis = min(abs(sin(vAng)), abs(cos(vAng))) * vR;
  ring += 0.55 * (1.0 - smoothstep(0.0, 0.006, axis)) * step(vR, 0.98) * step(0.08, vR);
  float pulse = 0.6 + 0.4 * sin(uTime * 9.0 - vR * 7.0);
  float ra = clamp(ring * pulse * uRing, 0.0, 1.0);
  vec3 rc = vec3(3.0, 0.45, 0.25) * ring * pulse * uRing;
  col = mix(rc, col + rc * 0.25, uSolid);
  alpha = max(alpha, ra);
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(col, alpha);
}`;

export const DOME_RINGS = 14;
export const DOME_SEGS = 48;

/** A unit disk (centre + rings × segments) in the XZ plane. */
function diskGeo(): THREE.BufferGeometry {
  const pos: number[] = [0, 0, 0];
  for (let r = 1; r <= DOME_RINGS; r++) {
    const rr = r / DOME_RINGS;
    for (let s = 0; s < DOME_SEGS; s++) {
      const a = (s / DOME_SEGS) * Math.PI * 2;
      pos.push(Math.cos(a) * rr, 0, Math.sin(a) * rr);
    }
  }
  const idx: number[] = [];
  for (let s = 0; s < DOME_SEGS; s++) idx.push(0, 1 + ((s + 1) % DOME_SEGS), 1 + s);
  for (let r = 1; r < DOME_RINGS; r++) {
    const a0 = 1 + (r - 1) * DOME_SEGS, a1 = 1 + r * DOME_SEGS;
    for (let s = 0; s < DOME_SEGS; s++) {
      const s1 = (s + 1) % DOME_SEGS;
      idx.push(a0 + s, a0 + s1, a1 + s, a0 + s1, a1 + s1, a1 + s);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aBase', new THREE.BufferAttribute(new Float32Array(pos.length / 3), 1).setUsage(THREE.DynamicDrawUsage));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
  return g;
}

function mesh(name: string, g: THREE.BufferGeometry, m: THREE.Material, order: number): THREE.Mesh {
  const o = new THREE.Mesh(g, m);
  o.name = name;
  o.frustumCulled = false;
  o.visible = false;
  o.renderOrder = order;
  o.userData.noOriginShift = true;
  o.userData.warmup = true;
  o.userData.perfOwner = 'airstrikes';
  return o;
}

export class LanceMeshes {
  readonly column: THREE.Mesh;
  readonly cone: THREE.Mesh;
  readonly dome: THREE.Mesh;
  readonly colMat: THREE.ShaderMaterial;
  readonly coneMat: THREE.ShaderMaterial;
  readonly domeMat: THREE.ShaderMaterial;
  readonly base: Float32Array;
  private baseAttr: THREE.BufferAttribute;

  constructor(scene: THREE.Scene) {
    const colGeo = new THREE.CylinderGeometry(1, 1, 1, 16, 1, true).translate(0, 0.5, 0);
    colGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.colMat = new THREE.ShaderMaterial({
      vertexShader: COL_VS, fragmentShader: COL_FS,
      uniforms: { uHead: { value: new THREE.Vector3() }, uTop: { value: 0 }, uR: { value: 7 }, uI: { value: 1 }, uTime: GLOBAL_UNIFORMS.uTime },
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false,
    });
    this.column = mesh('airstrikes-lance-column', colGeo, this.colMat, 9);
    const coneGeo = new THREE.CylinderGeometry(1, 1, 1, 20, 6, true).translate(0, 0.5, 0); // the VS tapers it to the apex
    coneGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.coneMat = new THREE.ShaderMaterial({
      vertexShader: CONE_VS, fragmentShader: CONE_FS,
      uniforms: { uHead: { value: new THREE.Vector3() }, uLen: { value: 90 }, uR: { value: 24 }, uI: { value: 1 }, uTime: GLOBAL_UNIFORMS.uTime },
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false,
    });
    this.cone = mesh('airstrikes-lance-cone', coneGeo, this.coneMat, 9);
    const domeGeo = diskGeo();
    this.baseAttr = domeGeo.getAttribute('aBase') as THREE.BufferAttribute;
    this.base = this.baseAttr.array as Float32Array;
    this.domeMat = new THREE.ShaderMaterial({
      vertexShader: DOME_VS, fragmentShader: DOME_FS,
      uniforms: {
        uC: { value: new THREE.Vector3() }, uR: { value: 60 }, uH: { value: 12 }, uLift: { value: 0 }, uSolid: { value: 0 }, uRing: { value: 1 },
        uCrack: { value: 0 }, uWater: { value: 0 }, uTime: GLOBAL_UNIFORMS.uTime, uSunDir: GLOBAL_UNIFORMS.uSunDir, uOrigin: GLOBAL_UNIFORMS.uOrigin,
      },
      transparent: true, depthWrite: true, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    this.dome = mesh('airstrikes-lance-dome', domeGeo, this.domeMat, 4);
    scene.add(this.column, this.cone, this.dome);
  }

  /** The dome's ground under each vertex, relative to the centre height (sample(x, z) = LOCAL ground; unit disk × R). */
  fitDome(cx: number, cy: number, cz: number, R: number, sample: (x: number, z: number) => number): void {
    const pos = (this.dome.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    const n = this.base.length;
    for (let i = 0; i < n; i++) {
      const x = pos[i * 3], z = pos[i * 3 + 2];
      const g = i === 0 ? cy : sample(cx + x * R, cz + z * R);
      this.base[i] = Number.isFinite(g) ? Math.max(-40, Math.min(40, g - cy)) : 0;
    }
    this.baseAttr.needsUpdate = true;
  }

  hide(): void {
    this.column.visible = this.cone.visible = this.dome.visible = false;
  }

  dispose(): void {
    for (const m of [this.column, this.cone, this.dome]) {
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
  }
}
