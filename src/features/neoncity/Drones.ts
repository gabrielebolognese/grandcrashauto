import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { addUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import type { Metro } from './gen';
import { NC_UNIFORMS } from './materials';

/**
 * B27 · Drone show: 1500 / 800 / 400 light drones rise off the plaza and draw giant shapes in the sky (a heart, a
 * skull with red eyes, a koi, the silhouette of whatever you are driving or flying), then burst like a firework and
 * land. ONE additive InstancedMesh; every move is a morph in the vertex shader (from A to B with a per-drone delay
 * and a lift arc), so the CPU only writes A / B once per shape. Battery powered: a blackout doesn't stop it (it is
 * the only light left in a dark city). A blast knocks the drones it reaches out of the sky, sparking; a plane through
 * the swarm drops the 200 nearest its path.
 */

export const SHAPES = ['heart', 'skull', 'koi', 'car'] as const;
export type ShapeId = (typeof SHAPES)[number];
const CAPS: Record<string, number> = { low: 400, medium: 800, high: 1500 };
const MAX = 1500;
const MORPH = 4;

const VERT = /* glsl */ `
${FAR_SQUASH_PARS}
attribute vec4 aA;
attribute vec4 aB;
attribute vec3 aCa;
attribute vec4 aCb;
uniform float uTime;
uniform float uT0;
uniform float uDur;
uniform vec3 uCentre;
uniform float uPxAngle;
uniform float uSize;
varying vec3 vCol;
varying vec2 vQ;
varying float vSpark;
void main() {
  float t = uTime;
  float k = clamp((t - uT0 - aA.w) / uDur, 0.0, 1.0);
  float e = k * k * (3.0 - 2.0 * k);
  vec3 p = mix(aA.xyz, aB.xyz, e) + vec3(0.0, sin(3.14159 * e) * 25.0, 0.0);
  // hover jitter
  float hs = aCb.w * 61.0;
  p += vec3(sin(t * 1.3 + hs), sin(t * 1.7 + hs * 1.3), cos(t * 1.1 + hs * 0.7)) * 0.6;
  vec3 col = mix(aCa, aCb.rgb, e);
  vSpark = 0.0;
  // falling: aB.w = fall start (A == B = where it was hit)
  if (aB.w > 0.0 && t > aB.w) {
    float ft = t - aB.w;
    p = aB.xyz + vec3(sin(hs) * 6.0, 4.0, cos(hs) * 6.0) * ft + vec3(0.0, -4.9, 0.0) * ft * ft;
    vSpark = 1.0;
    col = mix(vec3(3.0, 1.6, 0.6), vec3(0.6, 0.15, 0.05), clamp(ft / 6.0, 0.0, 1.0)) * (0.4 + 0.6 * step(0.5, fract(t * 17.0 + hs)));
    if (p.y + uCentre.y < 2.0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); vCol = vec3(0.0); vQ = vec2(0.0); return; }
  }
  vec3 wp = uCentre + p;
  vec3 toCam = cameraPosition - wp;
  float dist = length(toCam);
  vec3 f = toCam / max(dist, 1e-3);
  vec3 r = normalize(cross(vec3(0.0, 1.0, 0.0), f) + vec3(1e-5, 0.0, 0.0));
  vec3 u = cross(f, r);
  float s = max(uSize, uPxAngle * dist * 3.0);
  wp += (r * position.x + u * position.y) * s;
  vQ = position.xy;
  // a far drone is a smaller share of its sprite: keep the light per drone constant
  vCol = col * min(1.0, uSize / s * 2.2 + 0.25);
  gl_Position = projectionMatrix * farSquash(viewMatrix * vec4(wp, 1.0));
}
`;

const FRAG = /* glsl */ `
varying vec3 vCol;
varying vec2 vQ;
varying float vSpark;
void main() {
  float d = length(vQ);
  float a = exp(-d * d * 5.0) - 0.007;
  if (a <= 0.0) discard;
  gl_FragColor = vec4(vCol * a, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const P2 = { x: 0, y: 0 };

/** Point i of n in a shape (metres on the show plane, y up) + its colour (linear HDR) → px/py, col. */
function shapePoint(shape: ShapeId | 'cloud' | 'burst' | 'ground', i: number, n: number, rnd: () => number, col: number[], vehicle: 'car' | 'plane' | 'foot'): { x: number; y: number } {
  const edge = i < n * 0.42;
  const set = (r: number, g: number, b: number) => {
    col[0] = r;
    col[1] = g;
    col[2] = b;
  };
  if (shape === 'heart') {
    const inHeart = (x: number, y: number) => {
      const X = x / 15;
      const Y = y / 15 + 0.6;
      const a = X * X + Y * Y - 1;
      return a * a * a - X * X * Y * Y * Y <= 0;
    };
    if (edge) {
      const t = (i / (n * 0.42)) * Math.PI * 2;
      P2.x = 16 * Math.pow(Math.sin(t), 3) * 15;
      P2.y = (13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)) * 15;
      set(4, 0.25, 1.4);
    } else {
      for (let k = 0; k < 40; k++) {
        P2.x = (rnd() - 0.5) * 520;
        P2.y = (rnd() - 0.6) * 480;
        if (inHeart(P2.x / 15, P2.y / 15)) break;
      }
      set(2.2, 0.15, 0.6);
    }
    return P2;
  }
  if (shape === 'skull') {
    // cranium + jaw, eye sockets and nose cut out, teeth gaps; the eyes glow red
    const eyeL = (x: number, y: number) => (x + 75) ** 2 + (y - 10) ** 2 < 55 * 55;
    const eyeR = (x: number, y: number) => (x - 75) ** 2 + (y - 10) ** 2 < 55 * 55;
    if (i < n * 0.12) {
      // eye glow (inside the sockets)
      const a = rnd() * Math.PI * 2;
      const r = Math.sqrt(rnd()) * 30;
      P2.x = (i % 2 ? 75 : -75) + Math.cos(a) * r;
      P2.y = 10 + Math.sin(a) * r;
      set(5, 0.2, 0.1);
      return P2;
    }
    for (let k = 0; k < 60; k++) {
      P2.x = (rnd() - 0.5) * 420;
      P2.y = (rnd() - 0.5) * 480;
      const x = P2.x;
      const y = P2.y;
      const cran = x * x / (200 * 200) + (y - 40) ** 2 / (190 * 190) < 1 && y > -70;
      const jaw = Math.abs(x) < 120 && y <= -70 && y > -230;
      const teeth = y < -150 && y > -200 && Math.abs((x / 24) % 1) < 0.12;
      const nose = y < -20 && y > -80 && Math.abs(x) < (y + 80) * 0.35;
      if ((cran || jaw) && !eyeL(x, y) && !eyeR(x, y) && !teeth && !nose) break;
    }
    set(2.4, 2.4, 2.6);
    return P2;
  }
  if (shape === 'koi') {
    // a fish swimming left → right: ellipse body, forked tail, fins; white with orange patches
    const L = 520;
    let x = 0;
    let y = 0;
    for (let k = 0; k < 60; k++) {
      x = (rnd() - 0.5) * L;
      y = (rnd() - 0.5) * 260;
      const u = x / (L * 0.36);
      const body = u > -1 && u < 1 && Math.abs(y) < 95 * Math.sqrt(Math.max(0, 1 - u * u)) * (u > 0 ? 1 : 0.75 + 0.25 * (1 + u));
      const tx = -(x + L * 0.33) / (L * 0.17);
      const tail = tx > 0 && tx < 1 && Math.abs(y) < 120 * tx && Math.abs(y) > 50 * tx - 10;
      const fin = Math.abs(x - 20) < 60 && y > 70 && y < 70 + (60 - Math.abs(x - 20)) * 0.9;
      if (body || tail || fin) break;
    }
    P2.x = x;
    P2.y = y;
    const patch = Math.sin(x * 0.03 + Math.sin(y * 0.05) * 2) * Math.sin(x * 0.012 + 1.3) > 0.15;
    if (patch) set(3, 0.6, 0.1);
    else set(2.4, 2.3, 2.2);
    if (Math.abs(x - L * 0.3) < 14 && Math.abs(y - 25) < 14) set(0.1, 0.1, 0.1);
    return P2;
  }
  if (shape === 'car') {
    if (vehicle === 'plane') {
      // top view of a jet: fuselage, swept wings, tail
      for (let k = 0; k < 60; k++) {
        const x = (rnd() - 0.5) * 560;
        const y = (rnd() - 0.5) * 520;
        const fus = Math.abs(x) < 28 && y > -240 && y < 250 - Math.abs(x) * 1.5;
        const wingY = 20 - Math.abs(x) * 0.55;
        const wing = Math.abs(x) < 270 && y < wingY + 60 && y > wingY - 20 * (1 - Math.abs(x) / 270) - 10;
        const tail = Math.abs(x) < 100 && y < -180 + 40 && y > -230 - Math.abs(x) * 0.1;
        if (fus || wing || tail) {
          P2.x = x;
          P2.y = y;
          break;
        }
      }
      set(0.6, 2.6, 3.2);
    } else if (vehicle === 'foot') {
      // a figure, arms up: head, body, arms, legs
      const segs = [[0, 150, 0, 20], [0, 20, -70, -200], [0, 20, 70, -200], [0, 110, -120, 230], [0, 110, 120, 230]];
      const s = segs[i % segs.length];
      const t = rnd();
      if (i % 9 === 0) {
        const a = rnd() * Math.PI * 2;
        P2.x = Math.cos(a) * 40 * Math.sqrt(rnd());
        P2.y = 200 + Math.sin(a) * 40;
      } else {
        P2.x = s[0] + (s[2] - s[0]) * t + (rnd() - 0.5) * 22;
        P2.y = s[1] + (s[3] - s[1]) * t + (rnd() - 0.5) * 22;
      }
      set(2.6, 1.6, 0.4);
    } else {
      // side view of a car: body, cabin, wheels (outline-heavy)
      for (let k = 0; k < 60; k++) {
        const x = (rnd() - 0.5) * 600;
        const y = (rnd() - 0.5) * 300;
        const body = Math.abs(x) < 280 && y > -60 && y < 30 && !(x > 230 && y > 30 - (x - 230));
        const cabin = y >= 30 && y < 110 && x > -150 + (y - 30) * 0.8 && x < 120 - (y - 30) * 0.9;
        const w1 = (x + 170) ** 2 + (y + 70) ** 2;
        const w2 = (x - 170) ** 2 + (y + 70) ** 2;
        const wheel = (w1 < 62 * 62 && w1 > 30 * 30) || (w2 < 62 * 62 && w2 > 30 * 30);
        if ((body && w1 > 66 * 66 && w2 > 66 * 66) || cabin || wheel) {
          P2.x = x;
          P2.y = y;
          if (wheel) set(2.4, 2.4, 2.4);
          else set(3, 0.4, 1.8);
          break;
        }
      }
    }
    return P2;
  }
  if (shape === 'burst') {
    const a = rnd() * Math.PI * 2;
    const r = 120 + rnd() * 320;
    P2.x = Math.cos(a) * r;
    P2.y = Math.sin(a) * r;
    const h = rnd();
    set(h < 0.33 ? 3 : 0.5, h > 0.66 ? 3 : 0.8, h > 0.33 && h < 0.66 ? 3 : 1.2);
    return P2;
  }
  if (shape === 'cloud') {
    P2.x = (rnd() - 0.5) * 700;
    P2.y = (rnd() - 0.5) * 300;
    set(0.8, 0.8, 1.2);
    return P2;
  }
  // ground: the launch grid (x, depth) — y unused
  const cols = Math.ceil(Math.sqrt(n * 2));
  P2.x = ((i % cols) / cols - 0.5) * 420;
  P2.y = (Math.floor(i / cols) / Math.ceil(n / cols) - 0.5) * 210;
  set(0.25, 0.25, 0.4);
  return P2;
}

export class Drones {
  mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private A = new Float32Array(MAX * 4);
  private B = new Float32Array(MAX * 4);
  private Ca = new Float32Array(MAX * 3);
  private Cb = new Float32Array(MAX * 4);
  private attrs: THREE.InstancedBufferAttribute[] = [];
  private readonly centre = new THREE.Vector3();
  /** Show centre ABSOLUTE + the plane basis (right, normal) in world axes. */
  private cx = 0;
  private cy = 0;
  private cz = 0;
  private rx = 1;
  private rz = 0;
  private n = 0;
  /** Show timeline: step index, time of the next step (uTime). */
  private step = -1;
  private nextT = 0;
  private queue: (ShapeId | 'cloud' | 'burst' | 'ground')[] = [];
  private fallen = new Uint8Array(MAX);
  private rng = 1;
  active = false;
  current = '';
  shows = 0;
  downed = 0;
  vehicle: 'car' | 'plane' | 'foot' = 'car';
  metro: Metro | null = null;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    const mk = (arr: Float32Array, size: number, name: string) => {
      const a = new THREE.InstancedBufferAttribute(arr, size);
      a.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute(name, a);
      this.attrs.push(a);
    };
    mk(this.A, 4, 'aA');
    mk(this.B, 4, 'aB');
    mk(this.Ca, 3, 'aCa');
    mk(this.Cb, 4, 'aCb');
    this.mat = new THREE.ShaderMaterial({
      name: 'neoncity.drones',
      uniforms: {
        uTime: GLOBAL_UNIFORMS.uTime,
        uT0: { value: 0 },
        uDur: { value: MORPH },
        uCentre: { value: this.centre },
        uPxAngle: NC_UNIFORMS.uPxAngle,
        uSize: { value: 1.6 },
        uTSquash: HORIZON_UNIFORMS.uTSquash,
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    const mesh = new THREE.InstancedMesh(geo, this.mat, MAX);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.renderOrder = 5;
    mesh.name = 'neoncity.drones';
    mesh.userData.perfOwner = 'neoncity';
    mesh.userData.noOriginShift = true;
    this.mesh = mesh;
    this.ctx.engine.scene.add(mesh);
  }

  material(): THREE.ShaderMaterial | null {
    return this.mat;
  }

  geometry(): THREE.BufferGeometry | null {
    return this.mesh?.geometry ?? null;
  }

  private rnd = (): number => {
    // xorshift (deterministic per show)
    let x = this.rng | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x;
    return ((x >>> 0) % 1000003) / 1000003;
  };

  /** Start a show over the plaza, the shape plane facing an ABSOLUTE viewer point. first = the shape to open with. */
  start(m: Metro, viewX: number, viewZ: number, first?: ShapeId): void {
    this.metro = m;
    this.n = Math.min(MAX, CAPS[this.ctx.quality.level] ?? 1500);
    this.cx = m.ax;
    this.cz = m.az;
    this.cy = m.y + 430;
    let nx = viewX - m.ax;
    let nz = viewZ - m.az;
    const l = Math.sqrt(nx * nx + nz * nz);
    if (l < 1) {
      nx = 0;
      nz = 1;
    } else {
      nx /= l;
      nz /= l;
    }
    // right = up × normal
    this.rx = nz;
    this.rz = -nx;
    this.rng = (Math.random() * 1e9) | 1;
    this.fallen.fill(0);
    const order: ShapeId[] = ['heart', 'skull', 'koi', 'car'];
    if (first) {
      order.splice(order.indexOf(first), 1);
      order.unshift(first);
    }
    this.queue = ['cloud', ...order, 'burst', 'ground'];
    // everything starts on the launch grid
    this.place('ground', this.A, this.Ca);
    for (let i = 0; i < this.n; i++) {
      this.A[i * 4 + 3] = 0;
    }
    this.B.set(this.A);
    for (let i = 0; i < this.n; i++) this.B[i * 4 + 3] = 0;
    for (let i = 0; i < this.n; i++) {
      this.Cb[i * 4] = this.Ca[i * 3];
      this.Cb[i * 4 + 1] = this.Ca[i * 3 + 1];
      this.Cb[i * 4 + 2] = this.Ca[i * 3 + 2];
      this.Cb[i * 4 + 3] = this.rnd();
    }
    this.upload();
    this.step = -1;
    this.nextT = GLOBAL_UNIFORMS.uTime.value + 1.5;
    this.active = true;
    this.shows++;
    this.current = 'takeoff';
    if (this.mesh) {
      this.mesh.count = this.n;
      this.mesh.visible = true;
    }
  }

  stop(): void {
    this.active = false;
    if (this.mesh) this.mesh.visible = false;
  }

  /** Fill positions (relative to the show centre, world axes) + colours for a shape. */
  private place(shape: ShapeId | 'cloud' | 'burst' | 'ground', P: Float32Array, C: Float32Array): void {
    const col = [0, 0, 0];
    const n = this.n;
    const y0 = (this.metro?.y ?? 0) + 1.5 - this.cy;
    for (let i = 0; i < n; i++) {
      const q = shapePoint(shape, i, n, this.rnd, col, this.vehicle);
      let x: number;
      let y: number;
      let z: number;
      if (shape === 'ground') {
        // the launch grid on the plaza floor: rows along the plane, depth along its normal (−rz, rx)
        x = this.rx * q.x - this.rz * q.y;
        z = this.rz * q.x + this.rx * q.y;
        y = y0;
      } else {
        const depth = (this.rnd() - 0.5) * (shape === 'cloud' ? 160 : 14);
        const nx = -this.rz;
        const nz = this.rx;
        x = this.rx * q.x + nx * depth;
        z = this.rz * q.x + nz * depth;
        y = q.y;
      }
      P[i * 4] = x;
      P[i * 4 + 1] = y;
      P[i * 4 + 2] = z;
      C[i * 3] = col[0];
      C[i * 3 + 1] = col[1];
      C[i * 3 + 2] = col[2];
    }
  }

  private upload(): void {
    for (const a of this.attrs) {
      addUpdateRange(a, 0, this.n * a.itemSize);
      a.needsUpdate = true;
    }
  }

  /** Next move: A = where they are now (B), B = the next shape. */
  private advance(): void {
    const shape = this.queue.shift();
    if (!shape) {
      this.stop();
      return;
    }
    this.current = shape === 'car' ? `your ${this.vehicle}` : shape;
    const n = this.n;
    // A ← B (except the fallen: they keep falling from where they were hit)
    for (let i = 0; i < n; i++) {
      if (this.fallen[i]) continue;
      this.A[i * 4] = this.B[i * 4];
      this.A[i * 4 + 1] = this.B[i * 4 + 1];
      this.A[i * 4 + 2] = this.B[i * 4 + 2];
      this.Ca[i * 3] = this.Cb[i * 4];
      this.Ca[i * 3 + 1] = this.Cb[i * 4 + 1];
      this.Ca[i * 3 + 2] = this.Cb[i * 4 + 2];
    }
    const tmpB = this.B;
    const tmpC = new Float32Array(n * 3);
    const tmpP = new Float32Array(n * 4);
    this.place(shape, tmpP, tmpC);
    for (let i = 0; i < n; i++) {
      if (this.fallen[i]) continue;
      tmpB[i * 4] = tmpP[i * 4];
      tmpB[i * 4 + 1] = tmpP[i * 4 + 1];
      tmpB[i * 4 + 2] = tmpP[i * 4 + 2];
      tmpB[i * 4 + 3] = 0;
      this.Cb[i * 4] = tmpC[i * 3];
      this.Cb[i * 4 + 1] = tmpC[i * 3 + 1];
      this.Cb[i * 4 + 2] = tmpC[i * 3 + 2];
      // a sweeping start: delay by position along the plane
      const u = (tmpP[i * 4] * this.rx + tmpP[i * 4 + 2] * this.rz) / 700 + 0.5;
      this.A[i * 4 + 3] = (shape === 'cloud' ? (this.rnd() * 2.5) : Math.max(0, Math.min(1, u)) * 1.2 + this.rnd() * 0.3);
    }
    const now = GLOBAL_UNIFORMS.uTime.value;
    const U = this.mat!.uniforms;
    U.uT0.value = now;
    U.uDur.value = shape === 'burst' ? 2.2 : shape === 'ground' ? 7 : MORPH;
    this.upload();
    const hold = shape === 'cloud' ? 2 : shape === 'burst' ? 1.5 : shape === 'ground' ? 9 : 7;
    this.nextT = now + U.uDur.value + 1.5 + hold;
  }

  /** Per frame (game time): the timeline + the centre uniform. */
  update(offX: number, offZ: number): void {
    if (!this.active) return;
    this.centre.set(this.cx - offX, this.cy, this.cz - offZ);
    if (GLOBAL_UNIFORMS.uTime.value >= this.nextT) this.advance();
  }

  /** Current position of drone i (relative to the centre), mirroring the shader's morph. */
  private posOf(i: number, out: THREE.Vector3): THREE.Vector3 {
    const U = this.mat!.uniforms;
    const t = GLOBAL_UNIFORMS.uTime.value;
    if (this.fallen[i]) return out.set(this.B[i * 4], this.B[i * 4 + 1], this.B[i * 4 + 2]);
    const k = Math.min(1, Math.max(0, (t - U.uT0.value - this.A[i * 4 + 3]) / U.uDur.value));
    const e = k * k * (3 - 2 * k);
    return out.set(
      this.A[i * 4] + (this.B[i * 4] - this.A[i * 4]) * e,
      this.A[i * 4 + 1] + (this.B[i * 4 + 1] - this.A[i * 4 + 1]) * e + Math.sin(Math.PI * e) * 25,
      this.A[i * 4 + 2] + (this.B[i * 4 + 2] - this.A[i * 4 + 2]) * e,
    );
  }

  /**
   * Knock drones out of the sky: those within `radius` of a LOCAL point (max `count`, nearest first). Returns how many
   * fell. They spark, tumble and fall to the plaza.
   */
  knock(x: number, y: number, z: number, radius: number, count: number, offX: number, offZ: number): number {
    if (!this.active || !this.mat) return 0;
    const lx = x + offX - this.cx;
    const ly = y - this.cy;
    const lz = z + offZ - this.cz;
    const r2 = radius * radius;
    const near: { i: number; d: number }[] = [];
    for (let i = 0; i < this.n; i++) {
      if (this.fallen[i]) continue;
      this.posOf(i, _v);
      const d = (_v.x - lx) ** 2 + (_v.y - ly) ** 2 + (_v.z - lz) ** 2;
      if (d < r2) near.push({ i, d });
    }
    if (!near.length) return 0;
    near.sort((a, b) => a.d - b.d);
    const t = GLOBAL_UNIFORMS.uTime.value;
    const k = Math.min(count, near.length);
    for (let q = 0; q < k; q++) {
      const i = near[q].i;
      this.posOf(i, _v);
      this.fallen[i] = 1;
      this.B[i * 4] = _v.x;
      this.B[i * 4 + 1] = _v.y;
      this.B[i * 4 + 2] = _v.z;
      this.B[i * 4 + 3] = t + Math.random() * 0.25;
    }
    const a = this.attrs[1];
    addUpdateRange(a, 0, this.n * 4);
    a.needsUpdate = true;
    this.downed += k;
    if (k > 0) this.ctx.events.emit('lightning.sfx', { kind: 'zap', position: new THREE.Vector3(x, y, z), radius: Math.min(30, 6 + k * 0.1) });
    return k;
  }

  /** A segment a → b (LOCAL) through the swarm: the 200 drones nearest its crossing fall. */
  flyThrough(ax: number, ay: number, az: number, bx: number, by: number, bz: number, offX: number, offZ: number): number {
    if (!this.active) return 0;
    const nx = -this.rz;
    const nz = this.rx;
    const px = this.cx - offX;
    const pz = this.cz - offZ;
    const da = (ax - px) * nx + (az - pz) * nz;
    const db = (bx - px) * nx + (bz - pz) * nz;
    if ((da > 0) === (db > 0)) return 0;
    const t = da / (da - db);
    const x = ax + (bx - ax) * t;
    const y = ay + (by - ay) * t;
    const z = az + (bz - az) * t;
    const u = (x - px) * this.rx + (z - pz) * this.rz;
    if (Math.abs(u) > 380 || Math.abs(y - this.cy) > 300) return 0;
    return this.knock(x, y, z, 70, 200, offX, offZ);
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.mesh?.geometry.dispose();
    this.mesh?.dispose();
    this.mat?.dispose();
  }
}

const _v = new THREE.Vector3();
