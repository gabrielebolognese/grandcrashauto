import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * F05 · the X-ray flash: glowing skeletons over the struck people for a few frames (C01 tints their bodies dark with
 * `npcs.xray?`; the skeletons are ours). ONE InstancedMesh (+1 draw call only while a flash is alive), additive,
 * strobing, pulled 0.6 m toward the camera in the vertex shader so it draws over the body it sits in while
 * buildings in front still hide it. Ring buffer of MAX instances, birth time per instance (no per-frame uploads).
 */

const MAX = 32;
const UP = new THREE.Vector3(0, 1, 0);

/** A ~1.75 m skeleton (feet at y 0, facing +Z), ~450 triangles of thin boxes + a skull. */
function skeletonGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const d = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const bone = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, th: number) => {
    a.set(x0, y0, z0);
    b.set(x1, y1, z1);
    d.subVectors(b, a);
    const len = d.length();
    if (len < 1e-4) return;
    d.divideScalar(len);
    const g = new THREE.BoxGeometry(th, len + th * 0.5, th);
    q.setFromUnitVectors(UP, d);
    g.applyQuaternion(q);
    g.translate((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5);
    parts.push(g);
  };
  const both = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, th: number) => {
    bone(x0, y0, z0, x1, y1, z1, th);
    bone(-x0, y0, z0, -x1, y1, z1, th);
  };
  // skull + jaw
  const skull = new THREE.SphereGeometry(0.1, 8, 6);
  skull.scale(0.92, 1.08, 1.1);
  skull.translate(0, 1.63, 0.01);
  parts.push(skull);
  bone(-0.05, 1.53, 0.07, 0.05, 1.53, 0.07, 0.03);
  // spine, neck, sternum
  bone(0, 1.52, -0.02, 0, 1.0, -0.05, 0.045);
  bone(0, 1.37, 0.1, 0, 1.17, 0.11, 0.03);
  // ribs: 4 hoops open at the front
  for (let r = 0; r < 4; r++) {
    const y = 1.37 - r * 0.07;
    const rx = 0.145 - r * 0.004;
    const rz = 0.11;
    // from the spine (behind, angle π) around the side to near the sternum (angle 0.45), drooping toward the front
    let px = 0;
    let py = y;
    let pz = -rz;
    for (let k = 1; k <= 3; k++) {
      const th = Math.PI - (k / 3) * (Math.PI - 0.45);
      const nx = rx * Math.sin(th);
      const ny = y - 0.014 * k;
      const nz = rz * Math.cos(th);
      both(px, py, pz, nx, ny, nz, 0.026);
      px = nx;
      py = ny;
      pz = nz;
    }
  }
  // clavicles, pelvis
  both(0.02, 1.44, 0.04, 0.19, 1.46, -0.01, 0.035);
  bone(-0.15, 0.98, -0.03, 0.15, 0.98, -0.03, 0.06);
  both(0.04, 0.92, 0.02, 0.14, 1.03, -0.03, 0.05);
  // arms: shoulder → elbow → wrist → hand
  both(0.2, 1.44, -0.01, 0.27, 1.14, -0.03, 0.045);
  both(0.27, 1.14, -0.03, 0.3, 0.87, 0.02, 0.038);
  both(0.3, 0.87, 0.02, 0.31, 0.76, 0.04, 0.05);
  // legs: hip → knee → ankle → toes
  both(0.1, 0.95, -0.01, 0.105, 0.52, 0.01, 0.055);
  both(0.105, 0.52, 0.01, 0.11, 0.08, -0.02, 0.045);
  both(0.11, 0.06, -0.05, 0.12, 0.03, 0.13, 0.055);
  const g = mergeGeometries(parts, false) ?? new THREE.BoxGeometry(0.2, 1.7, 0.2);
  for (const p of parts) p.dispose();
  g.deleteAttribute('uv');
  g.computeBoundingSphere();
  return g;
}

const VERT = /* glsl */ `
uniform float uTime;
uniform float uLife;
attribute float aBorn;
varying float vA;
varying vec3 vN;
varying vec3 vV;
void main() {
  float age = uTime - aBorn;
  if (age < 0.0 || age > uLife) {
    gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
    vA = 0.0;
    vN = vec3(0.0, 0.0, 1.0);
    vV = vec3(0.0, 0.0, 1.0);
    return;
  }
  // strobing X-ray: bright frames and dim frames, a hard pop on, a fade over the last 40 %
  float strobe = 0.5 + 0.5 * step(0.38, fract(age * 24.0 + aBorn * 3.71));
  vA = strobe * (1.0 - smoothstep(uLife * 0.6, uLife, age)) * smoothstep(0.0, 0.015, age);
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vec4 mv = viewMatrix * wp;
  float d = length(mv.xyz);
  mv.xyz *= max(0.05, d - 0.6) / max(d, 1e-3);
  gl_Position = projectionMatrix * mv;
  vN = normalize(mat3(viewMatrix) * mat3(modelMatrix) * mat3(instanceMatrix) * normal);
  vV = normalize(-mv.xyz);
}
`;

const FRAG = /* glsl */ `
uniform vec3 uColor;
varying float vA;
varying vec3 vN;
varying vec3 vV;
void main() {
  if (vA <= 0.002) discard;
  float rim = 1.0 - abs(dot(normalize(vN), normalize(vV)));
  gl_FragColor = vec4(uColor * (0.45 + 1.1 * rim * rim), vA);
}
`;

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();

export class XRay {
  readonly mesh: THREE.InstancedMesh;
  private born: Float32Array;
  private bornAttr: THREE.InstancedBufferAttribute;
  private mat: THREE.ShaderMaterial;
  private head = 0;
  private until = -1;
  private now = 0;

  constructor() {
    const geo = skeletonGeometry();
    this.born = new Float32Array(MAX).fill(-1e6);
    this.bornAttr = new THREE.InstancedBufferAttribute(this.born, 1);
    this.bornAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aBorn', this.bornAttr);
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uLife: { value: 0.25 },
        uColor: { value: new THREE.Color(2.4, 3.1, 4.2) },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
      fog: false,
    });
    this.mesh = new THREE.InstancedMesh(geo, this.mat, MAX);
    this.mesh.name = 'lightning-xray';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 12;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.visible = false;
    this.mesh.userData.warmup = true;
    _m.makeScale(0, 0, 0);
    for (let i = 0; i < MAX; i++) this.mesh.setMatrixAt(i, _m);
  }

  /** One glowing skeleton: pelvis at (x, y, z) LOCAL, facing yaw, body scale; `life` seconds (game time). */
  add(x: number, y: number, z: number, yaw: number, scale: number, life: number): void {
    const i = this.head;
    this.head = (i + 1) % MAX;
    const mp = this.mesh.position;
    const sc = Number.isFinite(scale) && scale > 0.3 ? scale : 1;
    _p.set(x - mp.x, y - 0.95 * sc - mp.y, z - mp.z);
    _q.setFromAxisAngle(UP, Number.isFinite(yaw) ? yaw : 0);
    _s.setScalar(sc);
    _m.compose(_p, _q, _s);
    this.mesh.setMatrixAt(i, _m);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.born[i] = this.now;
    this.bornAttr.needsUpdate = true;
    this.mat.uniforms.uLife.value = life;
    this.until = Math.max(this.until, this.now + life);
    this.mesh.visible = true;
  }

  update(now: number): void {
    this.now = now;
    this.mat.uniforms.uTime.value = now;
    if (this.mesh.visible && now > this.until) this.mesh.visible = false;
  }

  clear(): void {
    this.born.fill(-1e6);
    this.bornAttr.needsUpdate = true;
    this.until = -1;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}
