import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * Rocket / missile smoke ribbons (the MissileFx look: a camera-facing strip through the path the rocket actually
 * flew, widening, drifting and fading with age), POOLED: a fixed number of ribbons (quality cap) sharing ONE mesh,
 * one draw call for all of them, no allocation after init. Rockets beyond the cap puff fx smoke instead.
 */

const PTS = 80; // path points per ribbon (ring)
const VPR = PTS * 2; // vertices per ribbon
const SEG = 4; // m between path points
const LIFE = 2.6; // s a bit of smoke lasts

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();

let alphaTex: THREE.Texture | null = null;
function smokeAlpha(): THREE.Texture {
  if (alphaTex) return alphaTex;
  const cv = document.createElement('canvas');
  cv.width = 4;
  cv.height = 64;
  const g = cv.getContext('2d')!;
  const grd = g.createLinearGradient(0, 0, 0, 64);
  grd.addColorStop(0, 'rgba(0,0,0,1)');
  grd.addColorStop(0.3, 'rgba(150,150,150,1)');
  grd.addColorStop(0.5, 'rgba(255,255,255,1)');
  grd.addColorStop(0.7, 'rgba(150,150,150,1)');
  grd.addColorStop(1, 'rgba(0,0,0,1)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 4, 64);
  const t = new THREE.CanvasTexture(cv);
  t.wrapS = THREE.RepeatWrapping;
  return (alphaTex = t);
}

export class Trails {
  readonly mesh: THREE.Mesh;
  readonly cap: number;
  private geo: THREE.BufferGeometry;
  private pos: Float32Array;
  private col: Float32Array;
  // ring of path points per ribbon
  private px: Float32Array;
  private py: Float32Array;
  private pz: Float32Array;
  private pt: Float32Array;
  private dx: Float32Array;
  private dy: Float32Array;
  private dz: Float32Array;
  private head: Int32Array; // next write slot
  private count: Int32Array;
  private endT: Float64Array; // Infinity while the owner flies
  private used: Uint8Array;
  private written: Int32Array; // vertices written last frame (collapse the rest)
  private live: Float32Array; // live head position (x, y, z) per ribbon
  private hasLive: Uint8Array;
  private width0 = 0.35;
  private grow = 2.2;

  constructor(scene: THREE.Scene, cap: number) {
    this.cap = cap = Math.max(1, Math.min(16, cap | 0));
    const nV = cap * VPR;
    this.pos = new Float32Array(nV * 3);
    this.col = new Float32Array(nV * 4);
    const uv = new Float32Array(nV * 2);
    const idx: number[] = [];
    for (let r = 0; r < cap; r++) {
      for (let i = 0; i < PTS; i++) {
        const v = r * VPR + i * 2;
        uv[v * 2] = uv[v * 2 + 2] = i / 8;
        uv[v * 2 + 1] = 0;
        uv[v * 2 + 3] = 1;
        if (i < PTS - 1) idx.push(v, v + 1, v + 2, v + 1, v + 3, v + 2);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(idx);
    this.geo = geo;
    const n = cap * PTS;
    this.px = new Float32Array(n);
    this.py = new Float32Array(n);
    this.pz = new Float32Array(n);
    this.pt = new Float32Array(n);
    this.dx = new Float32Array(n);
    this.dy = new Float32Array(n);
    this.dz = new Float32Array(n);
    this.head = new Int32Array(cap);
    this.count = new Int32Array(cap);
    this.endT = new Float64Array(cap).fill(-1e9);
    this.used = new Uint8Array(cap);
    this.written = new Int32Array(cap);
    this.live = new Float32Array(cap * 3);
    this.hasLive = new Uint8Array(cap);
    this.mesh = new THREE.Mesh(
      geo,
      new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, alphaMap: smokeAlpha(), side: THREE.DoubleSide }),
    );
    this.mesh.name = 'weapons-trails';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 6;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.warmup = true;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  /** A free ribbon for a new rocket (limit = the quality cap, ≤ this.cap), or -1. */
  start(now: number, limit: number): number {
    const n = Math.min(this.cap, limit);
    for (let r = 0; r < n; r++) {
      if (this.used[r]) continue;
      if (now - this.endT[r] < LIFE) continue; // still fading
      this.used[r] = 1;
      this.endT[r] = Infinity;
      this.head[r] = 0;
      this.count[r] = 0;
      this.hasLive[r] = 0;
      return r;
    }
    return -1;
  }

  /** Record the nozzle position (LOCAL) of a flying rocket; also its live head for this frame. */
  push(r: number, x: number, y: number, z: number, now: number): void {
    if (r < 0 || !this.used[r]) return;
    const o = r * 3;
    this.live[o] = x;
    this.live[o + 1] = y;
    this.live[o + 2] = z;
    this.hasLive[r] = 1;
    const c = this.count[r];
    if (c > 0) {
      const last = r * PTS + ((this.head[r] + PTS - 1) % PTS);
      const dd = (x - this.px[last]) ** 2 + (y - this.py[last]) ** 2 + (z - this.pz[last]) ** 2;
      if (dd < SEG * SEG && now - this.pt[last] < 0.06) return;
    }
    const i = r * PTS + this.head[r];
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.pt[i] = now;
    this.dx[i] = (Math.random() * 2 - 1) * 1.2;
    this.dy[i] = 0.3 + Math.random() * 0.7;
    this.dz[i] = (Math.random() * 2 - 1) * 1.2;
    this.head[r] = (this.head[r] + 1) % PTS;
    if (c < PTS) this.count[r] = c + 1;
  }

  /** The rocket went off / burnt out: the smoke stays and fades. */
  stop(r: number, now: number): void {
    if (r < 0 || !this.used[r]) return;
    this.used[r] = 0;
    this.endT[r] = now;
    this.hasLive[r] = 0;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.px.length; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
    for (let r = 0; r < this.cap; r++) {
      this.live[r * 3] -= dx;
      this.live[r * 3 + 2] -= dz;
    }
  }

  clear(): void {
    this.used.fill(0);
    this.endT.fill(-1e9);
    this.count.fill(0);
    this.hasLive.fill(0);
  }

  /** Rebuild every visible ribbon for the camera. */
  draw(now: number, cam: THREE.Camera): void {
    const shade = 0.9 - 0.55 * GLOBAL_UNIFORMS.uNight.value;
    let any = false;
    for (let r = 0; r < this.cap; r++) {
      let v = 0;
      const flying = this.used[r] === 1;
      if (flying || now - this.endT[r] < LIFE) v = this.build(r, now, cam, shade);
      // collapse what was written last frame beyond v
      const base = r * VPR;
      const prev = this.written[r];
      if (prev > v) {
        const lx = v > 0 ? this.pos[(base + v - 1) * 3] : 0;
        const ly = v > 0 ? this.pos[(base + v - 1) * 3 + 1] : 0;
        const lz = v > 0 ? this.pos[(base + v - 1) * 3 + 2] : 0;
        for (let k = v; k < prev; k++) {
          const o = (base + k) * 3;
          this.pos[o] = lx;
          this.pos[o + 1] = ly;
          this.pos[o + 2] = lz;
          this.col[(base + k) * 4 + 3] = 0;
        }
      }
      this.written[r] = v;
      if (v > 0) any = true;
    }
    this.mesh.visible = any;
    if (any) {
      (this.geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      (this.geo.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    }
  }

  // build state (no closures per frame)
  private bv = 0;
  private bBase = 0;
  private bShade = 0.9;
  private bCam: THREE.Camera | null = null;
  private lastX = 0;
  private lastY = 0;
  private lastZ = 0;

  private build(r: number, now: number, cam: THREE.Camera, shade: number): number {
    const c = this.count[r];
    if (c === 0) return 0;
    this.bv = 0;
    this.bBase = r * VPR;
    this.bShade = shade;
    this.bCam = cam;
    const newest = (this.head[r] + PTS - 1) % PTS;
    const P = r * PTS;
    // live head (continuous to the nozzle)
    if (this.hasLive[r]) {
      const i = P + newest;
      const lx = this.live[r * 3], ly = this.live[r * 3 + 1], lz = this.live[r * 3 + 2];
      this.emit(lx, ly, lz, 0, lx - this.px[i], ly - this.py[i], lz - this.pz[i]);
    }
    for (let k = 0; k < c; k++) {
      const s = (newest - k + PTS) % PTS;
      const i = P + s;
      const age = now - this.pt[i];
      if (age > LIFE) break;
      const x = this.px[i] + this.dx[i] * age;
      const y = this.py[i] + this.dy[i] * age;
      const z = this.pz[i] + this.dz[i] * age;
      // strip direction: toward the newer neighbour
      const has = this.bv > 0;
      this.emit(x, y, z, age, has ? this.lastX - x : 0, has ? this.lastY - y : 0, has ? this.lastZ - z : 1);
    }
    return this.bv >= 4 ? this.bv : 0;
  }

  /** One cross-section: two vertices, camera-facing across the strip direction (nx, ny, nz). */
  private emit(x: number, y: number, z: number, age: number, nx: number, ny: number, nz: number): void {
    const v = this.bv;
    if (v >= VPR - 1) return;
    const cp = this.bCam!.position;
    _b.set(nx, ny, nz);
    _c.set(cp.x - x, cp.y - y, cp.z - z);
    _a.crossVectors(_b, _c);
    const l = _a.length();
    if (l < 1e-6) _a.set(0, 1, 0);
    else _a.multiplyScalar(1 / l);
    const w = (this.width0 + this.grow * Math.sqrt(Math.max(0, age))) * 0.5;
    const o = (this.bBase + v) * 3;
    this.pos[o] = x + _a.x * w;
    this.pos[o + 1] = y + _a.y * w;
    this.pos[o + 2] = z + _a.z * w;
    this.pos[o + 3] = x - _a.x * w;
    this.pos[o + 4] = y - _a.y * w;
    this.pos[o + 5] = z - _a.z * w;
    const sh = this.bShade;
    const hot = Math.max(0, 1 - age / 0.08);
    const fade = Math.pow(Math.max(0, 1 - age / LIFE), 1.5);
    const fadeIn = Math.min(1, age / 0.03 + 0.2);
    const q = (this.bBase + v) * 4;
    this.col[q] = this.col[q + 4] = sh + (1 - sh) * hot;
    this.col[q + 1] = this.col[q + 5] = sh + (0.72 - sh) * hot;
    this.col[q + 2] = this.col[q + 6] = sh + (0.42 - sh) * hot;
    this.col[q + 3] = this.col[q + 7] = 0.55 * fade * fadeIn;
    this.bv = v + 2;
    this.lastX = x;
    this.lastY = y;
    this.lastZ = z;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}
