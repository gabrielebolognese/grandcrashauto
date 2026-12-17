import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * Y07 · the thin blue line: an additive ribbon standing on the planet's limb (the tangent circle of the curved orbital
 * ground around the camera: distance √(alt / c), height −alt), brightest at the limb, fading up into black, warmer and
 * brighter on the sun's side, a faint airglow at night. One draw, only above the sky tint height.
 */
const SEG = 160;

const VERT = /* glsl */ `
uniform vec3 uCam;
uniform float uDist;
uniform float uLimbY;
uniform float uThick;
varying float vV;
varying vec3 vDir;
void main() {
  vV = position.y;
  vDir = vec3(position.x, 0.0, position.z);
  vec3 p = vec3(uCam.x + position.x * uDist, uLimbY + (position.y - 0.22) * uThick, uCam.z + position.z * uDist);
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uSun;
uniform float uDay;
uniform float uK;
varying float vV;
varying vec3 vDir;
void main() {
  float v = max(vV - 0.22, 0.0) / 0.78;
  float core = exp(-v * 9.0) + 0.35 * exp(-v * 2.6);
  float below = smoothstep(0.0, 0.22, vV);
  vec3 sd = normalize(vec3(uSun.x, 0.0, uSun.z) + 1e-5);
  float face = 0.5 + 0.5 * dot(normalize(vDir), sd);
  float lit = mix(0.12, 0.55 + 0.75 * face, uDay);
  vec3 col = mix(vec3(0.12, 0.35, 0.3), uColor, uDay) * lit;
  // the sunward limb blushes at dawn / dusk
  col += vec3(1.0, 0.45, 0.2) * pow(face, 6.0) * uDay * (1.0 - uDay) * 2.0 * exp(-v * 14.0);
  gl_FragColor = vec4(col * core * below * uK, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class Limb {
  readonly mesh: THREE.Mesh;
  readonly mat: THREE.ShaderMaterial;
  private geo: THREE.BufferGeometry;

  constructor() {
    const pos = new Float32Array((SEG + 1) * 2 * 3);
    const idx: number[] = [];
    for (let i = 0; i <= SEG; i++) {
      const a = (i / SEG) * Math.PI * 2;
      const c = Math.cos(a);
      const s = Math.sin(a);
      pos.set([c, 0, s, c, 1, s], i * 6);
      if (i < SEG) {
        const b = i * 2;
        idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
      }
    }
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.geo.setIndex(idx);
    this.mat = new THREE.ShaderMaterial({
      name: 'spacejump.limb',
      uniforms: {
        uCam: { value: new THREE.Vector3() },
        uDist: { value: 1 },
        uLimbY: { value: 0 },
        uThick: { value: 1 },
        uColor: { value: new THREE.Color('#6fb6ff') },
        uSun: GLOBAL_UNIFORMS.uSunDir,
        uDay: { value: 1 },
        uK: { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.name = 'spacejump.limb';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -4;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'spacejump';
  }

  /** k = visibility 0..1; dist / limbY / thick in metres (LOCAL camera). */
  frame(k: number, cam: THREE.Vector3, dist: number, limbY: number, thick: number, day: number): void {
    this.mesh.visible = k > 0.002;
    if (!this.mesh.visible) return;
    const u = this.mat.uniforms;
    (u.uCam.value as THREE.Vector3).copy(cam);
    u.uDist.value = dist;
    u.uLimbY.value = limbY;
    u.uThick.value = thick;
    u.uDay.value = day;
    u.uK.value = k;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
