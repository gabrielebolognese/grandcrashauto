import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { type BodyRing, B_P, P_KIND, P_POS, P_YAW } from './BodyRing';

const VERT = /* glsl */ `
varying vec3 vN;
varying vec3 vV;
void main() {
  vec4 lp = vec4(position, 1.0);
  vec3 n = normal;
  #ifdef USE_INSTANCING
    lp = instanceMatrix * lp;
    n = mat3(instanceMatrix) * n;
  #endif
  vec4 wp = modelMatrix * lp;
  vN = normalize(mat3(modelMatrix) * n);
  vV = normalize(cameraPosition - wp.xyz);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FRAG = /* glsl */ `
uniform float uA;
uniform float uT;
varying vec3 vN;
varying vec3 vV;
void main() {
  float f = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 2.2);
  float flick = 0.85 + 0.15 * sin(uT * 31.0 + gl_FragCoord.y * 0.35);
  vec3 gold = vec3(1.0, 0.74, 0.32);
  gl_FragColor = vec4(gold * (0.1 + 1.35 * f) * uA * flick, 1.0);
}
`;

const FR = 8; // t, p xyz, q xyzw

/**
 * T2-N05 · The echo: after a branch, the undone future plays for `echoS` s as gold additive fresnel ghosts, so both
 * futures run side by side: up to `ghosts` bodies that moved the most (one instanced draw of boxes sized by their
 * first collider) + your car as a gold clone of its model (other modes: a box). Built at init (pool + material);
 * the car clone is made per branch (rare) and shares the car's geometry (never disposed here).
 */
export class Echo {
  private mat: THREE.ShaderMaterial | null = null;
  private boxes: THREE.InstancedMesh | null = null;
  private clone: THREE.Object3D | null = null;
  private readonly n: number;
  private readonly frames: number;
  private readonly data: Float64Array;
  private readonly len: Int32Array;
  private readonly half: Float32Array;
  private count = 0;
  private player = -1; // ghost index of the player (-1 = none)
  private t = 0;
  private t0 = 0;
  private dur = 0;
  active = false;
  // pick scratch
  private readonly cand: Float64Array;
  private readonly score: Float64Array;

  constructor(
    private readonly ctx: GameContext,
    ghosts: number,
    hz: number,
    maxS: number,
  ) {
    this.n = ghosts + 1;
    this.frames = Math.ceil(maxS * hz) + 3;
    this.data = new Float64Array(this.n * this.frames * FR);
    this.len = new Int32Array(this.n);
    this.half = new Float32Array(this.n * 3);
    this.cand = new Float64Array(ghosts);
    this.score = new Float64Array(ghosts);
  }

  get material(): THREE.ShaderMaterial | null {
    return this.mat;
  }

  init(): void {
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uA: { value: 0 }, uT: { value: 0 } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
      toneMapped: false,
    });
    const b = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), this.mat, this.n);
    b.name = 'rewind-echo';
    b.count = 0;
    b.frustumCulled = false;
    b.visible = false;
    b.renderOrder = 20;
    b.userData.owner = 'rewind';
    b.userData.noOriginShift = true;
    b.userData.replayIgnore = true;
    this.boxes = b;
    this.ctx.engine.scene.add(b);
  }

  /**
   * Copy the undone future out of the ring before it is truncated: logical frames (cursor frame i0 … last), the
   * player (`chassis` handle for a car, else the player block) + the `ghosts` bodies that moved the most.
   */
  capture(ring: BodyRing, i0: number, tc: number, chassis: number, playerObj: THREE.Object3D | null, echoS: number): void {
    this.stop();
    if (!this.mat || ring.count < 2) return;
    const last = ring.count - 1;
    if (i0 >= last) return;
    let i1 = i0;
    while (i1 < last && ring.time(i1) - tc < echoS) i1++;
    if (i1 <= i0) return;
    const S = ring.slots;
    const D = ring.data;
    // candidates: bodies in the first future frame, scored by how far they go
    const g = this.cand.length;
    let nc = 0;
    const fa = Math.min(last, i0 + 1);
    for (let s = 0; s < S; s++) {
      const oa = ring.at(fa, s);
      const h = D[oa];
      if (h !== h || h === chassis) continue;
      // where is it at the end of the window (same slot while awake)
      let ob = -1;
      for (let i = i1; i > fa; i--) {
        const o = ring.at(i, s);
        if (D[o] === h) {
          ob = o;
          break;
        }
      }
      if (ob < 0) continue;
      const dx = D[ob + B_P] - D[oa + B_P], dy = D[ob + B_P + 1] - D[oa + B_P + 1], dz = D[ob + B_P + 2] - D[oa + B_P + 2];
      const sc = dx * dx + dy * dy + dz * dz;
      if (sc < 1) continue;
      // insert into the sorted top-g
      let k = nc < g ? nc++ : g - 1;
      if (k === g - 1 && nc === g && sc <= this.score[k]) continue;
      while (k > 0 && this.score[k - 1] < sc) {
        this.score[k] = this.score[k - 1];
        this.cand[k] = this.cand[k - 1];
        k--;
      }
      this.score[k] = sc;
      this.cand[k] = h;
    }
    const world = this.ctx.physics.world;
    this.count = 0;
    this.player = -1;
    // the player first
    const isCar = chassis === chassis;
    {
      const gi = this.count;
      let n = 0;
      for (let i = i0; i <= i1 && n < this.frames; i++) {
        const q = ring.plAt(i);
        if (ring.pl[q + P_KIND] === 0) continue;
        const o = (gi * this.frames + n) * FR;
        this.data[o] = ring.time(i);
        if (isCar) {
          const so = this.find(ring, i, chassis);
          if (so < 0) continue;
          for (let k = 0; k < 7; k++) this.data[o + 1 + k] = D[so + B_P + k];
        } else {
          this.data[o + 1] = ring.pl[q + P_POS];
          this.data[o + 2] = ring.pl[q + P_POS + 1] + 0.9;
          this.data[o + 3] = ring.pl[q + P_POS + 2];
          const y = ring.pl[q + P_YAW] * 0.5;
          this.data[o + 4] = 0;
          this.data[o + 5] = Math.sin(y);
          this.data[o + 6] = 0;
          this.data[o + 7] = Math.cos(y);
        }
        n++;
      }
      if (n >= 2) {
        this.len[gi] = n;
        this.player = gi;
        this.half[gi * 3] = 0.45;
        this.half[gi * 3 + 1] = 0.9;
        this.half[gi * 3 + 2] = 0.45;
        this.count++;
      }
    }
    for (let c = 0; c < nc && this.count < this.n; c++) {
      const h = this.cand[c];
      const gi = this.count;
      let n = 0;
      for (let i = i0; i <= i1 && n < this.frames; i++) {
        const so = this.find(ring, i, h);
        if (so < 0) continue;
        const o = (gi * this.frames + n) * FR;
        this.data[o] = ring.time(i);
        for (let k = 0; k < 7; k++) this.data[o + 1 + k] = D[so + B_P + k];
        n++;
      }
      if (n < 2) continue;
      this.len[gi] = n;
      let hx = 0.5, hy = 0.5, hz = 0.5;
      const b = world.getRigidBody(h);
      if (b && b.numColliders() > 0) {
        const he = b.collider(0).halfExtents(_he);
        if (he) {
          hx = he.x;
          hy = he.y;
          hz = he.z;
        }
      }
      this.half[gi * 3] = Math.min(8, Math.max(0.15, hx));
      this.half[gi * 3 + 1] = Math.min(8, Math.max(0.15, hy));
      this.half[gi * 3 + 2] = Math.min(8, Math.max(0.15, hz));
      this.count++;
    }
    if (!this.count) return;
    // the car: a gold clone of its model (shares geometry)
    if (isCar && playerObj && this.player >= 0) {
      try {
        const c = playerObj.clone(true);
        c.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh) {
            m.material = this.mat!;
            m.castShadow = false;
            m.receiveShadow = false;
          }
          if ((o as THREE.Light).isLight) o.visible = false;
        });
        c.matrixAutoUpdate = true;
        c.userData = { owner: 'rewind', noOriginShift: true, replayIgnore: true };
        this.clone = c;
        this.ctx.engine.scene.add(c);
      } catch {
        this.clone = null;
      }
    }
    this.t0 = tc;
    this.t = tc;
    this.dur = echoS;
    this.active = true;
  }

  private find(ring: BodyRing, i: number, h: number): number {
    const D = ring.data;
    for (let s = 0; s < ring.slots; s++) {
      const o = ring.at(i, s);
      if (D[o] === h) return o;
    }
    return -1;
  }

  /** dt = game time (the echo runs with the world it shadows). */
  update(dt: number): void {
    const b = this.boxes;
    const mat = this.mat;
    if (!this.active || !b || !mat) return;
    this.t += dt;
    const age = this.t - this.t0;
    if (age > this.dur) {
      this.stop();
      return;
    }
    const fadeIn = Math.min(1, age / 0.15 + 0.2);
    const fadeOut = Math.min(1, (this.dur - age) / 0.8);
    mat.uniforms.uA.value = 0.85 * fadeIn * fadeOut;
    mat.uniforms.uT.value = age;
    let k = 0;
    for (let gi = 0; gi < this.count; gi++) {
      if (!this.pose(gi, this.t)) continue;
      if (gi === this.player && this.clone) {
        this.clone.position.copy(_p);
        this.clone.quaternion.copy(_q);
        this.clone.visible = true;
        continue;
      }
      _s.set(this.half[gi * 3] * 2, this.half[gi * 3 + 1] * 2, this.half[gi * 3 + 2] * 2);
      _m.compose(_p, _q, _s);
      b.setMatrixAt(k++, _m);
    }
    if (this.clone && this.player >= 0 && !this.pose(this.player, this.t)) this.clone.visible = false;
    b.count = k;
    b.instanceMatrix.needsUpdate = k > 0;
    b.visible = k > 0;
  }

  /** Ghost gi at time t → _p / _q; false = outside its track. */
  private pose(gi: number, t: number): boolean {
    const n = this.len[gi];
    const base = gi * this.frames;
    const D = this.data;
    if (n < 2 || t < D[base * FR] || t > D[(base + n - 1) * FR]) return false;
    let i = 0;
    while (i < n - 2 && D[(base + i + 1) * FR] <= t) i++;
    const a = (base + i) * FR, c = (base + i + 1) * FR;
    const ta = D[a], tb = D[c];
    const u = tb > ta ? Math.min(1, Math.max(0, (t - ta) / (tb - ta))) : 0;
    _p.set(D[a + 1] + (D[c + 1] - D[a + 1]) * u, D[a + 2] + (D[c + 2] - D[a + 2]) * u, D[a + 3] + (D[c + 3] - D[a + 3]) * u);
    _q.set(D[a + 4], D[a + 5], D[a + 6], D[a + 7]);
    _q2.set(D[c + 4], D[c + 5], D[c + 6], D[c + 7]);
    _q.slerp(_q2, u);
    return true;
  }

  stop(): void {
    this.active = false;
    this.count = 0;
    if (this.boxes) {
      this.boxes.visible = false;
      this.boxes.count = 0;
    }
    if (this.clone) {
      this.clone.removeFromParent(); // shared geometry + our material: nothing to dispose
      this.clone = null;
    }
  }

  shift(dx: number, dz: number): void {
    const D = this.data;
    for (let gi = 0; gi < this.count; gi++) {
      const base = gi * this.frames;
      for (let i = 0; i < this.len[gi]; i++) {
        const o = (base + i) * FR;
        D[o + 1] -= dx;
        D[o + 3] -= dz;
      }
    }
  }

  dispose(): void {
    this.stop();
    if (this.boxes) {
      this.boxes.removeFromParent();
      this.boxes.geometry.dispose();
      this.boxes.dispose();
    }
    this.mat?.dispose();
    this.boxes = null;
    this.mat = null;
  }
}

const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _he = { x: 0, y: 0, z: 0 };
