import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';

/**
 * F04 smoke ribbons: the long trail a meteor drags across the sky. Same technique as MissileFx (copied approach, not
 * the class): a camera-facing triangle strip through the path the rock actually flew (a point every few tens of
 * metres, with its time), white-hot right behind the rock, cooling through orange into smoke that widens, drifts and
 * fades with age. Continuous at any speed. ALL ribbons share ONE mesh (one draw call): each ribbon is written back to
 * back into the same buffer with a collapsed vertex pair at both ends, so the joints between ribbons are zero-area.
 * Positions are LOCAL; shift() follows the floating origin (the mesh itself is flagged noOriginShift).
 */

/** Capacity of one Trail mesh (F04 defaults: 20 ribbons × 256 path points, ≤ 96 vertex pairs drawn per ribbon). */
export interface TrailCaps {
  /** Ribbons alive at once (a finished one keeps fading). */
  rib: number;
  /** Path points per ribbon. */
  maxp: number;
  /** Vertex pairs drawn per ribbon at most. */
  nper: number;
  /** Mesh / material name prefix (perf owner). */
  name: string;
}
const METEOR_TRAIL: TrailCaps = { rib: 20, maxp: 256, nper: 96, name: 'meteors' };

const VS = /* glsl */ `
attribute vec4 aCol;
attribute float aHot;
attribute float aSide;
uniform vec3 uFogColor;
uniform float uFogFar;
varying vec4 vCol;
varying float vHot;
varying float vSide;
varying vec3 vW;
varying float vFog;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vW = wp.xyz;
  float d = length(cameraPosition - wp.xyz);
  vFog = smoothstep(uFogFar * 0.8, uFogFar * 6.0, d) * 0.65;
  vCol = aCol;
  vHot = aHot;
  vSide = aSide;
  vec4 clip = projectionMatrix * viewMatrix * wp;
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const FS = /* glsl */ `
uniform vec3 uFogColor;
varying vec4 vCol;
varying float vHot;
varying float vSide;
varying vec3 vW;
varying float vFog;
void main() {
  float s = abs(vSide);
  float prof = 1.0 - smoothstep(0.3, 1.0, s);
  float lump = 0.72 + 0.28 * sin(vW.x * 0.045 + vW.y * 0.031) * sin(vW.z * 0.04 - vW.y * 0.027);
  float a = vCol.a * prof * mix(lump, 1.0, vHot);
  if (a < 0.002) discard;
  vec3 col = mix(vCol.rgb, uFogColor, vFog * (1.0 - vHot));
  // premultiplied: the hot part is additive (alpha → 0), the smoke occludes
  gl_FragColor = vec4(col, a * (1.0 - vHot));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= a; // premultiply LAST (FR-0021): encode(col * a) is too bright without bloom
}
`;

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _p3 = new THREE.Vector3();

export interface RibbonLook {
  /** Width at the rock (m), widening (m / √s), seconds a bit of smoke lasts, seconds the trail glows. */
  w0: number;
  grow: number;
  life: number;
  hot: number;
  /** Smoke darkness 0 (white) .. 1 (black-brown), m between path points. */
  dark: number;
  seg: number;
}

export class Trail {
  readonly mesh: THREE.Mesh;
  private geo: THREE.BufferGeometry;
  private mat: THREE.ShaderMaterial;
  private pos: Float32Array;
  private col: Float32Array;
  private hot: Float32Array;
  private readonly RIB: number;
  private readonly MAXP: number;
  private readonly NPER: number;
  private readonly PAIRS: number;
  // per ribbon
  private used: Uint8Array;
  private n: Int32Array;
  private endT: Float64Array;
  private bornT: Float64Array;
  private looks: RibbonLook[] = [];
  private headX: Float32Array;
  private headY: Float32Array;
  private headZ: Float32Array;
  private hasHead: Uint8Array;
  // path points (ribbon r, point i at r * this.MAXP + i)
  private px: Float32Array;
  private py: Float32Array;
  private pz: Float32Array;
  private pt: Float64Array;
  private dx: Float32Array;
  private dy: Float32Array;
  private dz: Float32Array;
  private v = 0; // vertex pairs written this frame
  private shade = 0.86;
  /** World size of one pixel at 1 m (ribbons never get thinner than ~3 px: a far meteor's trail still reads). */
  private pix = 0.0009;
  /** Ribbons off (low quality): alloc() returns -1. */
  enabled = true;

  constructor(caps: TrailCaps = METEOR_TRAIL) {
    const RIB = (this.RIB = Math.max(1, caps.rib | 0));
    const MAXP = (this.MAXP = Math.max(4, caps.maxp | 0));
    const NPER = (this.NPER = Math.max(4, caps.nper | 0));
    const PAIRS = (this.PAIRS = RIB * (NPER + 2));
    this.used = new Uint8Array(RIB);
    this.n = new Int32Array(RIB);
    this.endT = new Float64Array(RIB);
    this.bornT = new Float64Array(RIB);
    this.headX = new Float32Array(RIB);
    this.headY = new Float32Array(RIB);
    this.headZ = new Float32Array(RIB);
    this.hasHead = new Uint8Array(RIB);
    this.px = new Float32Array(RIB * MAXP);
    this.py = new Float32Array(RIB * MAXP);
    this.pz = new Float32Array(RIB * MAXP);
    this.pt = new Float64Array(RIB * MAXP);
    this.dx = new Float32Array(RIB * MAXP);
    this.dy = new Float32Array(RIB * MAXP);
    this.dz = new Float32Array(RIB * MAXP);
    this.pos = new Float32Array(PAIRS * 2 * 3);
    this.col = new Float32Array(PAIRS * 2 * 4);
    this.hot = new Float32Array(PAIRS * 2);
    const side = new Float32Array(PAIRS * 2);
    for (let i = 0; i < PAIRS; i++) {
      side[i * 2] = 1;
      side[i * 2 + 1] = -1;
    }
    const idx = new Uint32Array((PAIRS - 1) * 6);
    for (let i = 0; i < PAIRS - 1; i++) {
      const a = i * 2;
      idx.set([a, a + 1, a + 2, a + 1, a + 3, a + 2], i * 6);
    }
    const geo = (this.geo = new THREE.BufferGeometry());
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aCol', new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aHot', new THREE.BufferAttribute(this.hot, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.setDrawRange(0, 0);
    this.mat = new THREE.ShaderMaterial({
      name: `${caps.name}.ribbon`,
      uniforms: { uFogColor: GLOBAL_UNIFORMS.uFogColor, uFogFar: GLOBAL_UNIFORMS.uFogFar },
      vertexShader: VS,
      fragmentShader: FS,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      fog: false,
    });
    const mesh = (this.mesh = new THREE.Mesh(geo, this.mat));
    mesh.name = `${caps.name}.ribbons`;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 7;
    mesh.visible = false;
    mesh.userData.noOriginShift = true;
    mesh.userData.warmup = true;
    for (let r = 0; r < RIB; r++) this.looks.push({ w0: 1, grow: 1, life: 10, hot: 0.3, dark: 0, seg: 8 });
  }

  /** A new ribbon (steals the oldest finished one when full). Returns its slot or -1. */
  alloc(now: number, look: RibbonLook): number {
    if (!this.enabled) return -1;
    let slot = -1;
    let oldest = Infinity;
    for (let r = 0; r < this.RIB; r++) {
      if (!this.used[r]) {
        slot = r;
        break;
      }
      if (this.endT[r] < oldest) {
        oldest = this.endT[r];
        slot = r;
      }
    }
    if (slot < 0 || (this.used[slot] && this.endT[slot] === Infinity)) return -1; // all ribbons still on flying rocks
    this.used[slot] = 1;
    this.n[slot] = 0;
    this.endT[slot] = Infinity;
    this.bornT[slot] = now;
    this.hasHead[slot] = 0;
    Object.assign(this.looks[slot], look);
    return slot;
  }

  /** The rock reached (x, y, z) at time t: a new path point every `seg` metres. */
  record(slot: number, x: number, y: number, z: number, t: number): void {
    if (slot < 0 || !this.used[slot]) return;
    const n = this.n[slot];
    const L = this.looks[slot];
    const o = slot * this.MAXP;
    if (n > 0) {
      const i = o + n - 1;
      const dd = (x - this.px[i]) ** 2 + (y - this.py[i]) ** 2 + (z - this.pz[i]) ** 2;
      if (dd < L.seg * L.seg) return;
    }
    if (n >= this.MAXP) {
      // full: drop the oldest half (it has faded the most) and keep recording
      const h = this.MAXP >> 1;
      this.px.copyWithin(o, o + h, o + this.MAXP);
      this.py.copyWithin(o, o + h, o + this.MAXP);
      this.pz.copyWithin(o, o + h, o + this.MAXP);
      this.pt.copyWithin(o, o + h, o + this.MAXP);
      this.dx.copyWithin(o, o + h, o + this.MAXP);
      this.dy.copyWithin(o, o + h, o + this.MAXP);
      this.dz.copyWithin(o, o + h, o + this.MAXP);
      this.n[slot] = this.MAXP - h;
      this.record(slot, x, y, z, t);
      return;
    }
    const i = o + n;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.pt[i] = t;
    // each puff drifts its own way (no perfect tube), rising a little, more for wide smoke
    const k = Math.min(6, 0.6 + L.grow * 0.25);
    this.dx[i] = (Math.random() * 2 - 1) * k;
    this.dy[i] = (0.3 + Math.random() * 0.7) * k * 0.5;
    this.dz[i] = (Math.random() * 2 - 1) * k;
    this.n[slot] = n + 1;
  }

  /** Live rock position (drawn as the newest vertex, so the ribbon touches the rock between path points). */
  head(slot: number, x: number, y: number, z: number): void {
    if (slot < 0) return;
    this.headX[slot] = x;
    this.headY[slot] = y;
    this.headZ[slot] = z;
    this.hasHead[slot] = 1;
  }

  /** The rock landed / broke up: the ribbon stops growing and fades out. */
  end(slot: number, now: number): void {
    if (slot < 0 || !this.used[slot] || this.endT[slot] !== Infinity) return;
    this.endT[slot] = now;
    this.hasHead[slot] = 0;
  }

  get active(): number {
    let c = 0;
    for (let r = 0; r < this.RIB; r++) c += this.used[r];
    return c;
  }

  /** Build every ribbon for this camera at time t (pix = world size of a pixel at 1 m). */
  update(t: number, cam: THREE.Camera, night: number, pix: number): void {
    this.v = 0;
    this.pix = pix;
    this.shade = 0.88 - 0.6 * night;
    for (let r = 0; r < this.RIB; r++) {
      if (!this.used[r]) continue;
      const L = this.looks[r];
      if (t - this.endT[r] > L.life) {
        this.used[r] = 0;
        continue;
      }
      this.drawOne(r, t, cam);
    }
    const v = this.v;
    this.mesh.visible = v >= 2;
    if (v < 2) return;
    this.geo.setDrawRange(0, (v - 1) * 6);
    const pa = this.geo.attributes.position as THREE.BufferAttribute;
    const ca = this.geo.attributes.aCol as THREE.BufferAttribute;
    const ha = this.geo.attributes.aHot as THREE.BufferAttribute;
    setUpdateRange(pa, v * 6);
    pa.needsUpdate = true;
    setUpdateRange(ca, v * 8);
    ca.needsUpdate = true;
    setUpdateRange(ha, v * 2);
    ha.needsUpdate = true;
  }

  private drawOne(r: number, t: number, cam: THREE.Camera): void {
    const L = this.looks[r];
    const o = r * this.MAXP;
    const n = this.n[r];
    if (n < 1) return;
    const hi = o + n - 1;
    let lo = hi;
    while (lo > o && t - this.pt[lo - 1] < L.life) lo--;
    if (t - this.pt[hi] >= L.life) return;
    const head = this.hasHead[r] === 1;
    const avail = hi - lo + 1;
    const room = this.NPER - (head ? 1 : 0);
    const stride = Math.max(1, Math.ceil(avail / room));
    if (this.v + Math.min(avail, room) + 4 > this.PAIRS) return;
    // collapsed pair at the start (zero-area joint with the previous ribbon)
    const first = head ? _p1.set(this.headX[r], this.headY[r], this.headZ[r]) : this.at(hi, t, _p1);
    this.collapsed(first);
    if (head) {
      this.at(hi, t, _p2);
      this.put(cam, first.x, first.y, first.z, 0, first.x - _p2.x, first.y - _p2.y, first.z - _p2.z, L);
    }
    let lastX = first.x, lastY = first.y, lastZ = first.z;
    for (let i = hi; i >= lo; i -= stride) {
      this.at(i, t, _p1);
      if (head && i === hi) _p2.set(this.headX[r], this.headY[r], this.headZ[r]);
      else this.at(Math.min(hi, i + stride), t, _p2);
      this.at(Math.max(lo, i - stride), t, _p3);
      this.put(cam, _p1.x, _p1.y, _p1.z, t - this.pt[i], _p2.x - _p3.x, _p2.y - _p3.y, _p2.z - _p3.z, L);
      lastX = _p1.x;
      lastY = _p1.y;
      lastZ = _p1.z;
    }
    this.collapsed(_p1.set(lastX, lastY, lastZ));
  }

  /** A path point at time t, with its drift. */
  private at(i: number, t: number, out: THREE.Vector3): THREE.Vector3 {
    const age = Math.max(0, t - this.pt[i]);
    const s = Math.sqrt(age);
    return out.set(this.px[i] + this.dx[i] * s, this.py[i] + this.dy[i] * age, this.pz[i] + this.dz[i] * s);
  }

  private collapsed(p: THREE.Vector3): void {
    const v = this.v;
    const o = v * 6;
    this.pos[o] = this.pos[o + 3] = p.x;
    this.pos[o + 1] = this.pos[o + 4] = p.y;
    this.pos[o + 2] = this.pos[o + 5] = p.z;
    const c = v * 8;
    for (let k = 0; k < 8; k++) this.col[c + k] = 0;
    this.hot[v * 2] = this.hot[v * 2 + 1] = 0;
    this.v = v + 1;
  }

  /** One cross-section: two vertices, camera-facing across the strip direction (nx, ny, nz). */
  private put(cam: THREE.Camera, x: number, y: number, z: number, age: number, nx: number, ny: number, nz: number, L: RibbonLook): void {
    const cp = cam.position;
    _b.set(nx, ny, nz);
    _c.set(cp.x - x, cp.y - y, cp.z - z);
    _a.crossVectors(_b, _c);
    const l = _a.length();
    if (l < 1e-6) _a.set(0, 1, 0);
    else _a.multiplyScalar(1 / l);
    let w = (L.w0 + L.grow * Math.sqrt(Math.max(0, age))) * 0.5;
    // pixel floor: far away the trail stays a visible line (fainter, so it does not turn into a rope)
    const wMin = Math.sqrt(_c.x * _c.x + _c.y * _c.y + _c.z * _c.z) * this.pix * 1.6;
    let thin = 1;
    if (w < wMin) {
      thin = Math.max(0.35, Math.sqrt(w / wMin));
      w = wMin;
    }
    const v = this.v;
    const o = v * 6;
    this.pos[o] = x + _a.x * w;
    this.pos[o + 1] = y + _a.y * w;
    this.pos[o + 2] = z + _a.z * w;
    this.pos[o + 3] = x - _a.x * w;
    this.pos[o + 4] = y - _a.y * w;
    this.pos[o + 5] = z - _a.z * w;
    // colour: white-hot at the rock → orange → red ember → smoke (white by day, grey-blue at night, darker for big rocks)
    const h = Math.max(0, 1 - age / L.hot);
    const sh = this.shade * (1 - 0.55 * L.dark);
    let r = sh, g = sh * 0.98, b = sh * 0.95;
    if (h > 0) {
      const hr = 1.6 + 2.4 * h * h, hg = 0.45 + 1.9 * h * h * h, hb = 0.12 + 1.2 * h * h * h * h;
      r += (hr - r) * Math.min(1, h * 1.6);
      g += (hg - g) * Math.min(1, h * 1.6);
      b += (hb - b) * Math.min(1, h * 1.6);
    }
    const fade = Math.pow(Math.max(0, 1 - age / L.life), 1.5);
    const fadeIn = Math.min(1, age / 0.04 + 0.2);
    const a = (h > 0 ? 0.75 + 0.25 * h : 0.6) * fade * fadeIn * thin;
    const c = v * 8;
    this.col[c] = this.col[c + 4] = r;
    this.col[c + 1] = this.col[c + 5] = g;
    this.col[c + 2] = this.col[c + 6] = b;
    this.col[c + 3] = this.col[c + 7] = a;
    this.hot[v * 2] = this.hot[v * 2 + 1] = Math.min(1, h * 1.4);
    this.v = v + 1;
  }

  shift(dx: number, dz: number): void {
    for (let r = 0; r < this.RIB; r++) {
      if (!this.used[r]) continue;
      const o = r * this.MAXP;
      for (let i = 0; i < this.n[r]; i++) {
        this.px[o + i] -= dx;
        this.pz[o + i] -= dz;
      }
      this.headX[r] -= dx;
      this.headZ[r] -= dz;
    }
  }

  clear(): void {
    this.used.fill(0);
    this.n.fill(0);
    this.mesh.visible = false;
    this.geo.setDrawRange(0, 0);
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
