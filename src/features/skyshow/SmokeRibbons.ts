import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import { SCFG } from './config';

/**
 * Y14 · display smoke: ONE mesh for every trail of every team (one draw call). Each ribbon is a ring of ABSOLUTE
 * points (one every `dt` s while its smoke is on; a cut marker when it goes off), rebuilt each frame as a camera-facing
 * strip that widens from w0 to w1 m over `life` s, drifts with the wind and fades. Colours per point. Points are
 * converted to LOCAL at draw time: no origin-shift handler needed. No allocation after construction.
 */

let alphaTex: THREE.Texture | null = null;
function smokeAlpha(): THREE.Texture {
  if (alphaTex) return alphaTex;
  const cv = document.createElement('canvas');
  cv.width = 4;
  cv.height = 64;
  const g = cv.getContext('2d')!;
  const grd = g.createLinearGradient(0, 0, 0, 64);
  grd.addColorStop(0, 'rgba(0,0,0,1)');
  grd.addColorStop(0.25, 'rgba(120,120,120,1)');
  grd.addColorStop(0.5, 'rgba(255,255,255,1)');
  grd.addColorStop(0.75, 'rgba(120,120,120,1)');
  grd.addColorStop(1, 'rgba(0,0,0,1)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 4, 64);
  const t = new THREE.CanvasTexture(cv);
  return (alphaTex = t);
}

const _c = new THREE.Color();

export class SmokeRibbons {
  readonly mesh: THREE.Mesh;
  readonly cap: number;
  readonly P: number;
  private pos: Float32Array;
  private col: Float32Array;
  private geo: THREE.BufferGeometry;
  private mat: THREE.MeshBasicMaterial;
  // per point (ribbon-major): ABSOLUTE x / z, y, birth time, colour rgb, on (1) / cut (0)
  private px: Float64Array;
  private py: Float32Array;
  private pz: Float64Array;
  private pt: Float64Array;
  private pr: Float32Array;
  private pg: Float32Array;
  private pb: Float32Array;
  private pa: Uint8Array;
  private head: Int32Array;
  private count: Int32Array;
  private lastT: Float64Array;
  private on: Uint8Array;
  private written: Int32Array;
  /** Limit of points used per ribbon (quality), ≤ P. */
  limit: number;
  private wasAny = false;
  /** Ribbons drawn last frame / points alive (agent state). */
  points = 0;

  constructor(private ctx: GameContext, cap: number, P: number) {
    this.cap = cap;
    this.P = P;
    this.limit = P;
    const nV = cap * P * 2;
    this.pos = new Float32Array(nV * 3);
    this.col = new Float32Array(nV * 4);
    const uv = new Float32Array(nV * 2);
    const idx = new Uint32Array(cap * (P - 1) * 6);
    let o = 0;
    for (let r = 0; r < cap; r++) {
      for (let i = 0; i < P; i++) {
        const v = (r * P + i) * 2;
        uv[v * 2] = uv[v * 2 + 2] = i / 6;
        uv[v * 2 + 1] = 0;
        uv[v * 2 + 3] = 1;
        if (i < P - 1) {
          idx[o++] = v;
          idx[o++] = v + 1;
          idx[o++] = v + 2;
          idx[o++] = v + 1;
          idx[o++] = v + 3;
          idx[o++] = v + 2;
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.geo = geo;
    const n = cap * P;
    this.px = new Float64Array(n);
    this.py = new Float32Array(n);
    this.pz = new Float64Array(n);
    this.pt = new Float64Array(n);
    this.pr = new Float32Array(n);
    this.pg = new Float32Array(n);
    this.pb = new Float32Array(n);
    this.pa = new Uint8Array(n);
    this.head = new Int32Array(cap);
    this.count = new Int32Array(cap);
    this.lastT = new Float64Array(cap).fill(-1e9);
    this.on = new Uint8Array(cap);
    this.written = new Int32Array(cap);
    this.mat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, alphaMap: smokeAlpha(), side: THREE.DoubleSide, fog: true });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.name = 'skyshow-smoke';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 6;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'skyshow';
    this.mesh.visible = false;
    ctx.engine.scene.add(this.mesh);
    warmMaterials(ctx, [{ material: this.mat, geometry: geo }]);
  }

  /** Feed ribbon r this frame: ABSOLUTE position, smoke colour (hex) or −1 = off. */
  feed(r: number, ax: number, y: number, az: number, color: number, now: number): void {
    if (r < 0 || r >= this.cap) return;
    const on = color >= 0;
    const was = this.on[r] === 1;
    if (!on) {
      if (was) {
        this.push(r, ax, y, az, now, 0, 0);
        this.on[r] = 0;
      }
      return;
    }
    if (!was) {
      // a cut point first: no strip joins the old trail to the new one
      this.push(r, ax, y, az, now, color, 0);
      this.on[r] = 1;
      this.lastT[r] = now;
      return;
    }
    if (now - this.lastT[r] < SCFG.smoke.dt) return;
    this.lastT[r] = now;
    this.push(r, ax, y, az, now, color, 1);
  }

  private push(r: number, ax: number, y: number, az: number, now: number, color: number, a: number): void {
    const L = Math.min(this.P, this.limit);
    const i = r * this.P + this.head[r];
    this.px[i] = ax;
    this.py[i] = y;
    this.pz[i] = az;
    this.pt[i] = now;
    _c.setHex(color > 0 ? color : 0xffffff);
    this.pr[i] = _c.r;
    this.pg[i] = _c.g;
    this.pb[i] = _c.b;
    this.pa[i] = a;
    this.head[r] = (this.head[r] + 1) % L;
    if (this.count[r] < L) this.count[r]++;
  }

  /** The plane stopped feeding (gone): its smoke stays and fades. */
  cut(r: number, now: number): void {
    if (r < 0 || r >= this.cap) return;
    if (this.on[r]) {
      const L = Math.min(this.P, this.limit);
      const last = r * this.P + ((this.head[r] + L - 1) % L);
      this.push(r, this.px[last], this.py[last], this.pz[last], now, 0, 0);
    }
    this.on[r] = 0;
  }

  clear(): void {
    this.count.fill(0);
    this.head.fill(0);
    this.on.fill(0);
  }

  draw(now: number): void {
    const S = SCFG.smoke;
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    const wind = GLOBAL_UNIFORMS.uWind.value;
    const shade = 0.95 - 0.6 * GLOBAL_UNIFORMS.uNight.value;
    const L = Math.min(this.P, this.limit);
    let any = false;
    let pts = 0;
    for (let r = 0; r < this.cap; r++) {
      const n = this.count[r];
      const base = r * this.P;
      let v = 0;
      if (n >= 2) {
        // oldest → newest
        const start = (this.head[r] - n + L) % L;
        let prevX = 0, prevY = 0, prevZ = 0;
        for (let k = 0; k < n; k++) {
          const i = base + ((start + k) % L);
          const age = now - this.pt[i];
          if (age > S.life) continue;
          const f = age / S.life;
          // drift with the wind, sink a little, widen
          const dr = age * S.drift;
          const x = this.px[i] - off.x + wind.x * dr, y = this.py[i] - age * 0.25 + wind.y * dr, z = this.pz[i] - off.z + wind.z * dr;
          // tangent: toward the next point (or from the previous)
          let tx: number, ty: number, tz: number;
          const j = base + ((start + Math.min(n - 1, k + 1)) % L);
          if (k < n - 1) {
            const ag2 = now - this.pt[j];
            tx = this.px[j] - off.x + wind.x * ag2 * S.drift - x;
            ty = this.py[j] - ag2 * 0.25 - y;
            tz = this.pz[j] - off.z + wind.z * ag2 * S.drift - z;
          } else {
            tx = x - prevX;
            ty = y - prevY;
            tz = z - prevZ;
          }
          prevX = x;
          prevY = y;
          prevZ = z;
          // side = tangent × (camera − point)
          const cx = cam.x - x, cy = cam.y - y, cz = cam.z - z;
          let sx = ty * cz - tz * cy, sy = tz * cx - tx * cz, sz = tx * cy - ty * cx;
          const sl = Math.sqrt(sx * sx + sy * sy + sz * sz) || 1;
          const w = (S.w0 + (S.w1 - S.w0) * Math.sqrt(f)) * 0.5;
          sx = (sx / sl) * w;
          sy = (sy / sl) * w;
          sz = (sz / sl) * w;
          const vi = base * 2 + v * 2;
          const o3 = vi * 3;
          this.pos[o3] = x - sx;
          this.pos[o3 + 1] = y - sy;
          this.pos[o3 + 2] = z - sz;
          this.pos[o3 + 3] = x + sx;
          this.pos[o3 + 4] = y + sy;
          this.pos[o3 + 5] = z + sz;
          // stable grain per point (birth time hash), fade in at the nozzle, out with age
          const grain = 0.8 + 0.2 * Math.sin(this.pt[i] * 91.7);
          const a = this.pa[i] ? Math.min(1, age * 3) * (1 - f) * (1 - f) * 0.85 * grain : 0;
          const o4 = vi * 4;
          const cr = this.pr[i] * shade, cg = this.pg[i] * shade, cb = this.pb[i] * shade;
          this.col[o4] = cr;
          this.col[o4 + 1] = cg;
          this.col[o4 + 2] = cb;
          this.col[o4 + 3] = a;
          this.col[o4 + 4] = cr;
          this.col[o4 + 5] = cg;
          this.col[o4 + 6] = cb;
          this.col[o4 + 7] = a;
          v++;
        }
        pts += v;
      }
      // collapse what was written last frame beyond v (zero-area, transparent)
      const prev = this.written[r];
      if (prev > v) {
        const lv = v > 0 ? (base * 2 + (v - 1) * 2) * 3 : -1;
        const lx = lv >= 0 ? this.pos[lv] : 0, ly = lv >= 0 ? this.pos[lv + 1] : -1e5, lz = lv >= 0 ? this.pos[lv + 2] : 0;
        for (let k = v * 2; k < prev * 2; k++) {
          const o3 = (base * 2 + k) * 3;
          this.pos[o3] = lx;
          this.pos[o3 + 1] = ly;
          this.pos[o3 + 2] = lz;
          this.col[(base * 2 + k) * 4 + 3] = 0;
        }
      }
      this.written[r] = v;
      if (v > 1) any = true;
    }
    this.points = pts;
    this.mesh.visible = any;
    const was = this.wasAny;
    this.wasAny = any;
    if (!any && !was) return;
    {
      (this.geo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
      (this.geo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
