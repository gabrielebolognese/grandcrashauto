import * as THREE from 'three';
import { addUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';

/**
 * E07-b · heat shimmer over fresh lava: ONE instanced draw of tall camera-facing (Y-axis) sprites that rise off the
 * molten skin and wobble — faint warm wavy streaks that make the air above the river boil. Positions are ABSOLUTE
 * (aP.xyz, the shader subtracts uOrigin): the mesh is flagged `noOriginShift`, no bookkeeping. Each sprite carries its
 * own birth / life on the lava clock (uLavaT), so a spawn = one instance write and nothing runs per frame on the CPU.
 */

const VS = /* glsl */ `
attribute vec4 aP;   // abs x, y, abs z, birth (lava clock)
attribute vec4 aS;   // width, height, life, seed
uniform float uLavaT;
uniform vec3 uOrigin;
varying vec2 vUv;
varying float vA;
varying float vSeed;
void main() {
  float age = uLavaT - aP.w;
  float k = age / aS.z;
  vA = (k < 0.0 || k > 1.0) ? 0.0 : sin(3.14159 * k);
  if (vA <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec3 c = vec3(aP.x - uOrigin.x, aP.y + age * (1.2 + aS.w * 1.5), aP.z - uOrigin.z);
  vec3 to = cameraPosition - c;
  to.y = 0.0;
  vec3 right = normalize(vec3(to.z, 0.0, -to.x) + vec3(1e-4, 0.0, 0.0));
  float grow = 0.7 + 0.5 * k;
  vec3 wp = c + right * position.x * aS.x * grow + vec3(0.0, (position.y + 0.5) * aS.y * grow, 0.0);
  vUv = uv;
  vSeed = aS.w;
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  // fade with distance (they only read up close)
  vA *= 1.0 - smoothstep(700.0, 1300.0, -mv.z);
  gl_Position = projectionMatrix * mv;
}`;

const FS = /* glsl */ `
uniform float uTime;
uniform float uNight;
varying vec2 vUv;
varying float vA;
varying float vSeed;
void main() {
  if (vA <= 0.0) discard;
  float y = vUv.y;
  float s = vSeed * 6.2831;
  float w = sin(y * 13.0 - uTime * 6.5 + s) * 0.07 + sin(y * 29.0 - uTime * 10.0 + s * 1.7) * 0.035;
  float x = vUv.x - 0.5 + w;
  float band = 0.5 + 0.5 * sin(x * 46.0 + y * 6.0 - uTime * 3.0 + s * 3.0);
  float edge = (1.0 - smoothstep(0.12, 0.48, abs(x))) * smoothstep(0.0, 0.22, y) * (1.0 - smoothstep(0.5, 1.0, y));
  float a = edge * (0.25 + 0.75 * band * band) * vA;
  // hot orange near the lava, colourless higher up; brighter at night (the river lights its own haze)
  vec3 col = mix(vec3(1.0, 0.42, 0.12), vec3(0.9, 0.85, 0.8), smoothstep(0.05, 0.6, y));
  float k = 0.11 + 0.16 * uNight;
  gl_FragColor = vec4(col * a * k, 1.0);
}`;

export class LavaShimmer {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly aP: THREE.InstancedBufferAttribute;
  private readonly aS: THREE.InstancedBufferAttribute;
  readonly cap: number;
  private next = 0;
  /** Lava-clock time when the last live sprite dies (mesh hidden after). */
  private until = -1;

  constructor(private readonly ctx: GameContext, cap: number, private readonly uLavaT: { value: number }) {
    this.cap = Math.max(4, cap | 0);
    const base = new THREE.PlaneGeometry(1, 1);
    const g = (this.geo = new THREE.InstancedBufferGeometry());
    g.index = base.index;
    g.setAttribute('position', base.getAttribute('position'));
    g.setAttribute('uv', base.getAttribute('uv'));
    const P = new Float32Array(this.cap * 4);
    const S = new Float32Array(this.cap * 4);
    for (let i = 0; i < this.cap; i++) {
      P[i * 4 + 3] = -1e6; // long dead
      S[i * 4 + 2] = 1;
    }
    this.aP = new THREE.InstancedBufferAttribute(P, 4).setUsage(THREE.DynamicDrawUsage);
    this.aS = new THREE.InstancedBufferAttribute(S, 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aP', this.aP);
    g.setAttribute('aS', this.aS);
    g.instanceCount = this.cap;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'lava.shimmer',
      vertexShader: VS,
      fragmentShader: FS,
      uniforms: { uTime: G.uTime, uNight: G.uNight, uOrigin: G.uOrigin, uLavaT: this.uLavaT },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const m = (this.mesh = new THREE.Mesh(g, this.mat));
    m.name = 'lava.shimmer';
    m.frustumCulled = false;
    m.visible = false;
    m.renderOrder = 3;
    m.userData.owner = 'lava';
    m.userData.noOriginShift = true; // ABSOLUTE positions, the shader subtracts uOrigin
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.geo }]);
  }

  /** One sprite at an ABSOLUTE point (y LOCAL = absolute). */
  spawn(ax: number, y: number, az: number, w: number, h: number, life: number): void {
    const i = this.next;
    this.next = (this.next + 1) % this.cap;
    const now = this.uLavaT.value;
    const P = this.aP.array as Float32Array;
    const S = this.aS.array as Float32Array;
    const o = i * 4;
    P[o] = ax;
    P[o + 1] = y;
    P[o + 2] = az;
    P[o + 3] = now;
    S[o] = w;
    S[o + 1] = h;
    S[o + 2] = life;
    S[o + 3] = Math.random();
    addUpdateRange(this.aP, o, 4);
    addUpdateRange(this.aS, o, 4);
    this.aP.needsUpdate = true;
    this.aS.needsUpdate = true;
    if (now + life > this.until) this.until = now + life;
    this.mesh.visible = true;
  }

  update(): void {
    if (this.mesh.visible && this.uLavaT.value > this.until) this.mesh.visible = false;
  }

  clear(): void {
    const P = this.aP.array as Float32Array;
    for (let i = 0; i < this.cap; i++) P[i * 4 + 3] = -1e6;
    this.aP.clearUpdateRanges();
    this.aP.needsUpdate = true;
    this.until = -1;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
