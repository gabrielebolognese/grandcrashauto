import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { SKY_UNIFORMS } from '../../world/env/shaders';

/**
 * T4-N06 · shard rivers: up to 3 sheets of glittering blue sky-glass that skate outward from a flat pane's landing
 * (a fan along the pane's slide + a short ring all round), hop, spin, slow down with friction and fade at 20 s.
 * ONE instanced draw, CPU-free: every shard's path is analytic in the shader from its random seed and its river's
 * uniforms (LOCAL centre + spawn time, direction, reach, heal start). Heal: the shards stream back up to the hole.
 */

const VERT = /* glsl */ `
uniform vec4 uRiv[3];
uniform vec4 uRivD[3];
uniform vec3 uHole;
uniform float uT;
uniform float uLife;
attribute vec4 aR;
attribute float aK;
varying float vGlint;
varying float vFade;
varying vec3 vN;
varying vec3 vW;
void main() {
  int k = int(aK + 0.5);
  vec4 R = uRiv[k];
  vec4 D = uRivD[k];
  float t = uT - R.w;
  vFade = 0.0;
  vGlint = 0.0;
  vN = vec3(0.0, 1.0, 0.0);
  vW = vec3(0.0);
  if (R.w < -1.0 || t < 0.0 || t > uLife) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float s1 = fract(aR.w * 7.13);
  float s2 = fract(aR.w * 13.71);
  float mainA = atan(D.y, D.x);
  float fan = step(aR.w, 0.62);
  float ang = mix(aR.x * 6.2831853, mainA + (aR.x - 0.5) * 1.8, fan);
  float reach = D.z * mix(0.35 * (0.3 + 0.7 * aR.y), 0.3 + 0.7 * aR.y, fan);
  float kf = 0.7 + 0.5 * s1;
  float e = 1.0 - exp(-kf * t);
  float s = reach * e;
  vec2 dir = vec2(cos(ang), sin(ang));
  vec2 perp = vec2(-dir.y, dir.x);
  vec2 xz = R.xz + dir * s + perp * (s2 - 0.5) * 7.0 * sqrt(e);
  float hop = 2.2 * aR.y * abs(sin(t * (5.0 + 4.0 * s1) + aR.w * 10.0)) * exp(-2.2 * t);
  vec3 p = vec3(xz.x, R.y + 0.1 + hop, xz.y);
  float size = aR.z * (1.0 - smoothstep(uLife - 4.0, uLife, t));
  // heal: stream up to the hole
  if (D.w > -0.5) {
    float h = clamp((uT - D.w - aR.w * 1.8) / 4.5, 0.0, 1.0);
    h = h * h * (3.0 - 2.0 * h);
    vec3 tgt = uHole + vec3((aR.x - 0.5) * 160.0, (s1 - 0.5) * 60.0, (s2 - 0.5) * 160.0);
    vec3 mid = mix(p, tgt, 0.5) + vec3(0.0, 120.0 * s1, 0.0);
    p = mix(mix(p, mid, h), mix(mid, tgt, h), h);
    size *= 1.0 - smoothstep(0.85, 1.0, h);
  }
  // spin about Y, tilt while hopping
  float rot = aR.w * 6.2831853 + (1.0 - exp(-kf * t)) * (6.0 + 10.0 * s1);
  float c = cos(rot), sn = sin(rot);
  vec3 lp = position * size;
  lp = vec3(c * lp.x - sn * lp.z, lp.y, sn * lp.x + c * lp.z);
  float tilt = (s1 - 0.5) * 0.5 + hop * 0.4;
  lp.y += lp.x * tilt;
  vN = normalize(vec3(-tilt * c, 1.0, -tilt * sn));
  vec3 wp = p + lp;
  vW = wp;
  vFade = 1.0;
  vGlint = aR.w;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform vec3 uSkyMid;
uniform vec3 uZenith;
uniform vec3 uSkySun;
uniform float uT;
varying float vGlint;
varying float vFade;
varying vec3 vN;
varying vec3 vW;
void main() {
  if (vFade < 0.01) discard;
  vec3 n = normalize(vN);
  vec3 v = normalize(cameraPosition - vW);
  if (dot(n, v) < 0.0) n = -n;
  vec3 base = mix(uSkyMid, uZenith, 0.4) * 1.3 + vec3(0.12, 0.16, 0.22);
  float fr = pow(1.0 - abs(dot(n, v)), 3.0);
  float spec = pow(max(dot(reflect(-v, n), normalize(uSkySun)), 0.0), 48.0);
  float tw = pow(0.5 + 0.5 * sin(uT * (6.0 + vGlint * 9.0) + vGlint * 80.0), 24.0);
  vec3 col = base + vec3(0.8, 0.9, 1.0) * fr * 0.6 + vec3(2.5, 2.6, 2.8) * (spec * 2.0 + tw * 1.4);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class ShardRiver {
  readonly mesh: THREE.Mesh;
  readonly mat: THREE.ShaderMaterial;
  private readonly geo: THREE.InstancedBufferGeometry;
  readonly riv: THREE.Vector4[];
  readonly rivD: THREE.Vector4[];
  /** ABSOLUTE centres (x, z) + spawn time per river (the uniforms are rewritten LOCAL every frame). */
  readonly ax = new Float64Array(3);
  readonly az = new Float64Array(3);
  readonly ay = new Float64Array(3);
  readonly t0 = new Float64Array(3).fill(-1e9);
  readonly heal = new Float64Array(3).fill(-1);
  readonly reach = new Float64Array(3);
  readonly dx = new Float64Array(3);
  readonly dz = new Float64Array(3);
  private next = 0;
  time = 0;

  constructor(private readonly ctx: GameContext, perRiver: number) {
    const base = new THREE.BufferGeometry();
    base.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0.7, -0.3, 0, -0.45, 0.35, 0, -0.35], 3));
    this.geo = new THREE.InstancedBufferGeometry();
    this.geo.index = null;
    this.geo.setAttribute('position', base.getAttribute('position'));
    const n = perRiver * 3;
    const R = new Float32Array(n * 4);
    const K = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      R[i * 4] = Math.random();
      R[i * 4 + 1] = Math.random();
      R[i * 4 + 2] = 0.35 + Math.pow(Math.random(), 3) * 1.6;
      R[i * 4 + 3] = Math.random();
      K[i] = Math.floor(i / perRiver);
    }
    this.geo.setAttribute('aR', new THREE.InstancedBufferAttribute(R, 4));
    this.geo.setAttribute('aK', new THREE.InstancedBufferAttribute(K, 1));
    this.geo.instanceCount = n;
    this.riv = [new THREE.Vector4(0, 0, 0, -1e9), new THREE.Vector4(0, 0, 0, -1e9), new THREE.Vector4(0, 0, 0, -1e9)];
    this.rivD = [new THREE.Vector4(1, 0, 100, -1), new THREE.Vector4(1, 0, 100, -1), new THREE.Vector4(1, 0, 100, -1)];
    this.mat = new THREE.ShaderMaterial({
      name: 'skybreak.shards',
      uniforms: {
        uRiv: { value: this.riv },
        uRivD: { value: this.rivD },
        uHole: { value: new THREE.Vector3() },
        uT: { value: 0 },
        uLife: { value: 20 },
        uSkyMid: SKY_UNIFORMS.uSkyMid,
        uZenith: SKY_UNIFORMS.uZenith,
        uSkySun: SKY_UNIFORMS.uSkySun,
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.userData.owner = 'skybreak';
    this.mesh.userData.noOriginShift = true;
    ctx.engine.scene.add(this.mesh);
    try {
      warmMaterials(ctx, [{ material: this.mat, geometry: this.geo }]);
    } catch {
      /* best effort */
    }
  }

  /** Start a river at ABSOLUTE (ax, y, az) sliding along (dx, dz); returns its index. */
  spawn(ax: number, y: number, az: number, dx: number, dz: number, reach: number): number {
    // a free river first, else the oldest
    let k = -1;
    for (let i = 0; i < 3; i++) if (!this.alive(i)) { k = i; break; }
    if (k < 0) {
      k = this.next;
      this.next = (this.next + 1) % 3;
    }
    const l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1e-3) {
      const a = Math.random() * Math.PI * 2;
      dx = Math.cos(a);
      dz = Math.sin(a);
    } else {
      dx /= l;
      dz /= l;
    }
    this.ax[k] = ax;
    this.ay[k] = y;
    this.az[k] = az;
    this.dx[k] = dx;
    this.dz[k] = dz;
    this.reach[k] = reach;
    this.t0[k] = this.time;
    this.heal[k] = -1;
    return k;
  }

  alive(k: number, life = 20): boolean {
    const t = this.time - this.t0[k];
    return t >= 0 && t < (this.heal[k] >= 0 ? Math.min(life, this.heal[k] - this.t0[k] + 7) : life);
  }

  /** Is the LOCAL point on a live river's sheet (grip loss, tyre glitter)? Returns the river or −1. */
  riverAt(x: number, y: number, z: number, ox: number, oz: number, life: number): number {
    for (let k = 0; k < 3; k++) {
      if (!this.alive(k, life) || this.heal[k] >= 0) continue;
      if (Math.abs(y - this.ay[k]) > 3) continue;
      const t = this.time - this.t0[k];
      const s = this.reach[k] * (1 - Math.exp(-0.9 * t));
      // the fan reaches `s` along the slide, the ring ~0.35 s all round
      const rx = x + ox - this.ax[k], rz = z + oz - this.az[k];
      const along = rx * this.dx[k] + rz * this.dz[k];
      const d2 = rx * rx + rz * rz;
      if (d2 < (0.35 * s) ** 2) return k;
      if (along > 0 && along < s && d2 - along * along < (along * 0.95 + 6) ** 2) return k;
    }
    return -1;
  }

  healAll(): void {
    for (let k = 0; k < 3; k++) if (this.alive(k) && this.heal[k] < 0) this.heal[k] = this.time;
  }

  clear(): void {
    this.t0.fill(-1e9);
    this.heal.fill(-1);
  }

  /** Per frame: LOCAL uniforms; hole = LOCAL point the healing dust streams to. */
  update(dt: number, ox: number, oz: number, hole: THREE.Vector3, life: number): void {
    this.time += dt;
    let any = false;
    for (let k = 0; k < 3; k++) {
      const on = this.alive(k, life);
      any ||= on;
      this.riv[k].set(this.ax[k] - ox, this.ay[k], this.az[k] - oz, on ? this.t0[k] : -1e9);
      this.rivD[k].set(this.dx[k], this.dz[k], this.reach[k], this.heal[k]);
    }
    const U = this.mat.uniforms;
    U.uT.value = this.time;
    U.uLife.value = life;
    (U.uHole.value as THREE.Vector3).copy(hole);
    this.mesh.visible = any;
  }

  dispose(): void {
    this.ctx.engine.scene.remove(this.mesh);
    this.geo.dispose();
    this.mat.dispose();
  }
}
