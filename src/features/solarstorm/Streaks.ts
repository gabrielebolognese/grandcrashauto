import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { setUpdateRange } from '../../core/nogc';

/**
 * T4-N05 · Fireball streaks + plasma sheaths: ONE instanced draw for every burning thing in the sky (satellites, their
 * fragments, the station's pieces). Each instance is a camera-facing ribbon from a tail point to a head point (LOCAL,
 * written every frame) with a white-hot head, an orange body and a fading tail; additive; depth clamped to the far
 * plane (they cross the whole sky from 40 km up). Instances are re-packed every frame (begin / add / end).
 */

const CAP = 64;

const VERT = /* glsl */ `
precision highp float;
attribute vec2 aQ;
attribute vec4 aHead;
attribute vec4 aTail;
varying vec2 vQ;
varying float vHeat;
void main() {
  vec3 h = aHead.xyz;
  vec3 t = aTail.xyz;
  vec3 ax = h - t;
  float L = max(length(ax), 1e-3);
  ax /= L;
  float along = aQ.y;
  // beyond 1 = the round head ahead of the head point
  vec3 P = along <= 1.0 ? mix(t, h, along) : h + ax * aHead.w * (along - 1.0) * 6.0;
  vec3 toCam = normalize(cameraPosition - P);
  vec3 side = cross(ax, toCam);
  float sl = length(side);
  side = sl > 1e-4 ? side / sl : vec3(1.0, 0.0, 0.0);
  float w = aHead.w * (along <= 1.0 ? mix(0.18, 1.0, pow(along, 0.6)) : 1.0);
  vec3 wp = P + side * aQ.x * w;
  vQ = vec2(aQ.x, along);
  vHeat = aTail.w;
  vec4 clip = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const FRAG = /* glsl */ `
precision highp float;
uniform float uDay;
varying vec2 vQ;
varying float vHeat;
void main() {
  float u = vQ.x;
  float a = vQ.y;
  float core = exp(-u * u * 5.0);
  float body = a <= 1.0 ? pow(a, 1.6) : 1.0 - smoothstep(1.0, 1.17, a);
  float head = a > 0.85 ? exp(-pow((a - 1.0) * 7.0, 2.0)) : 0.0;
  vec3 c = mix(vec3(1.0, 0.32, 0.08), vec3(1.0, 0.75, 0.35), pow(a, 3.0));
  c = mix(c, vec3(1.0, 0.97, 0.9), head * exp(-u * u * 9.0));
  float k = core * body * (0.6 + 1.8 * head) * vHeat;
  gl_FragColor = vec4(c * k * uDay, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class Streaks {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly head: THREE.InstancedBufferAttribute;
  private readonly tail: THREE.InstancedBufferAttribute;
  private n = 0;

  constructor(ctx: GameContext) {
    const g = new THREE.InstancedBufferGeometry();
    // a strip of 6 rows along + the head cap: (side, along)
    const rows = [0, 0.2, 0.45, 0.7, 0.9, 1.0, 1.08, 1.17];
    const q: number[] = [];
    const pos: number[] = [];
    for (const r of rows) {
      q.push(-1, r, 1, r);
      pos.push(0, 0, 0, 0, 0, 0);
    }
    const idx: number[] = [];
    for (let i = 0; i < rows.length - 1; i++) {
      const a = i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aQ', new THREE.Float32BufferAttribute(q, 2));
    g.setIndex(idx);
    this.head = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    this.tail = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    this.head.setUsage(THREE.DynamicDrawUsage);
    this.tail.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aHead', this.head);
    g.setAttribute('aTail', this.tail);
    g.instanceCount = 0;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.geo = g;
    this.mat = new THREE.ShaderMaterial({
      name: 'solarstorm.streaks',
      uniforms: { uDay: { value: 1 } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 5;
    this.mesh.userData.owner = 'solarstorm';
    this.mesh.userData.noOriginShift = true;
    ctx.engine.scene.add(this.mesh);
    try {
      warmMaterials(ctx, [{ material: this.mat, geometry: this.geo }]);
    } catch {
      /* best effort */
    }
  }

  begin(): void {
    this.n = 0;
  }

  /** One ribbon: head / tail LOCAL, width (m), heat 0..2. */
  add(hx: number, hy: number, hz: number, tx: number, ty: number, tz: number, width: number, heat: number): void {
    if (this.n >= CAP) return;
    const i = this.n++ * 4;
    const H = this.head.array as Float32Array;
    const T = this.tail.array as Float32Array;
    H[i] = hx;
    H[i + 1] = hy;
    H[i + 2] = hz;
    H[i + 3] = width;
    T[i] = tx;
    T[i + 1] = ty;
    T[i + 2] = tz;
    T[i + 3] = heat;
  }

  end(night: number): void {
    this.geo.instanceCount = this.n;
    this.mesh.visible = this.n > 0;
    if (this.n > 0) {
      setUpdateRange(this.head, this.n * 4);
      setUpdateRange(this.tail, this.n * 4);
      this.head.needsUpdate = true;
      this.tail.needsUpdate = true;
      this.mat.uniforms.uDay.value = 1.2 + 1.3 * (1 - night);
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
