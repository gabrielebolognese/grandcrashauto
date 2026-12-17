import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { EX } from './config';

/**
 * T8-N06-b · papers blowing through the emptied city: newspaper sheets and flyers (ONE InstancedMesh, 4 tris each)
 * in a ring round the camera. Most lie on the asphalt and skitter along it; a gust lifts some into a fluttering,
 * tumbling flight; they settle again. A sheet that leaves the ring re-enters upwind. Anything fast that passes (you)
 * kicks up a wake of them, and blasts throw them up and out. Root space (the exodus root is moved by the origin shift).
 */

const TAU = Math.PI * 2;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

/** A folded sheet (two panels at a soft crease), centred, lying in XZ. */
function sheetGeometry(): THREE.BufferGeometry {
  const w = 0.42, d = 0.3, crease = 0.05;
  // x: −w/2 … 0 … +w/2 ; the crease lifts the middle
  const P = [
    -w / 2, 0, -d / 2, 0, crease, -d / 2, 0, crease, d / 2, -w / 2, 0, d / 2,
    0, crease, -d / 2, w / 2, 0, -d / 2, w / 2, 0, d / 2, 0, crease, d / 2,
  ];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setIndex([0, 2, 1, 0, 3, 2, 4, 6, 5, 4, 7, 6]);
  g.computeVertexNormals();
  return g;
}

export class Papers {
  readonly mesh: THREE.InstancedMesh;
  readonly cap: number;
  private px: Float32Array;
  private py: Float32Array;
  private pz: Float32Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private gy: Float32Array;
  private rx: Float32Array;
  private ry: Float32Array;
  private rz: Float32Array;
  private sx: Float32Array;
  private sy: Float32Array;
  private sc: Float32Array;
  private ph: Float32Array;
  private lift: Float32Array;
  private rest: Uint8Array;
  private placed: Uint8Array;
  private dens = 0;
  private T = 0;
  private gyCursor = 0;
  private geo: THREE.BufferGeometry;
  private mat: THREE.MeshLambertMaterial;
  airborne = 0;

  constructor(private ctx: GameContext, private root: THREE.Object3D) {
    const cap = ctx.quality.isMobile ? EX.papersPhone : ctx.quality.level === 'low' ? Math.round(EX.papers / 2) : EX.papers;
    this.cap = Math.max(1, cap);
    const n = this.cap;
    this.px = new Float32Array(n);
    this.py = new Float32Array(n);
    this.pz = new Float32Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.vz = new Float32Array(n);
    this.gy = new Float32Array(n);
    this.rx = new Float32Array(n);
    this.ry = new Float32Array(n);
    this.rz = new Float32Array(n);
    this.sx = new Float32Array(n);
    this.sy = new Float32Array(n);
    this.sc = new Float32Array(n);
    this.ph = new Float32Array(n);
    this.lift = new Float32Array(n);
    this.rest = new Uint8Array(n);
    this.placed = new Uint8Array(n);
    this.geo = sheetGeometry();
    this.mat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    this.mat.name = 'exodus-papers';
    const mesh = new THREE.InstancedMesh(this.geo, this.mat, n);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.name = 'exodus.papers';
    mesh.userData.owner = 'exodus';
    // newsprint mostly, some white sheets, a few coloured flyers
    const flyers = [0xff7a6b, 0xffe39a, 0x5cc8d6, 0x9ee0c8, 0xb8a6e8];
    for (let i = 0; i < n; i++) {
      const r = (i * 0.6180339887) % 1;
      _c.setHex(r < 0.68 ? 0xe6e0cf : r < 0.9 ? 0xfbfaf6 : flyers[i % flyers.length]);
      mesh.setColorAt(i, _c);
      this.ph[i] = (i * 2.399963) % TAU;
      this.sc[i] = 0.75 + ((i * 0.7548776) % 1) * 0.7;
      this.lift[i] = 0.55 + ((i * 0.5698403) % 1) * 0.4;
      this.sx[i] = (((i * 0.31) % 1) - 0.5) * 9;
      this.sy[i] = (((i * 0.83) % 1) - 0.5) * 5;
    }
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    root.add(mesh);
    this.mesh = mesh;
    try {
      warmMaterials(ctx, [{ material: this.mat, instanced: 'color' }]);
    } catch {
      /* best effort */
    }
  }

  private ground(i: number): number {
    const R = this.root.position;
    try {
      const y = this.ctx.world.groundHeightAt(this.px[i] + R.x, this.pz[i] + R.z);
      return Number.isFinite(y) ? y - R.y : this.gy[i];
    } catch {
      return this.gy[i];
    }
  }

  /** A fresh sheet: anywhere in the ring (first fill) or on its upwind edge. */
  private place(i: number, cx: number, cz: number, wx: number, wz: number, anywhere: boolean): void {
    const ring = EX.paperRing;
    let ang: number, rad: number;
    if (anywhere) {
      ang = Math.random() * TAU;
      rad = Math.sqrt(Math.random()) * ring;
    } else {
      ang = Math.atan2(-wz, -wx) + (Math.random() - 0.5) * 2.4;
      rad = ring * (0.78 + Math.random() * 0.2);
    }
    this.px[i] = cx + Math.cos(ang) * rad;
    this.pz[i] = cz + Math.sin(ang) * rad;
    const g = this.ground(i);
    this.gy[i] = g;
    const air = Math.random() < (anywhere ? 0.2 : 0.45);
    this.py[i] = air ? g + 1 + Math.random() * 7 : g + 0.03;
    this.rest[i] = air ? 0 : 1;
    this.vx[i] = wx * 0.5;
    this.vz[i] = wz * 0.5;
    this.vy[i] = 0;
    this.rx[i] = air ? Math.random() * TAU : (Math.random() - 0.5) * 0.15;
    this.ry[i] = Math.random() * TAU;
    this.rz[i] = air ? Math.random() * TAU : (Math.random() - 0.5) * 0.15;
    this.placed[i] = 1;
  }

  /** Blasts / D01 hits (root space): sheets thrown up and out. */
  blast(x: number, z: number, r: number): void {
    if (this.mesh.count === 0) return;
    const reach = Math.max(12, r * 3);
    for (let i = 0; i < this.mesh.count; i++) {
      const dx = this.px[i] - x, dz = this.pz[i] - z;
      const d2 = dx * dx + dz * dz;
      if (d2 > reach * reach) continue;
      const d = Math.max(0.5, Math.sqrt(d2));
      const k = 1 - d / reach;
      this.vx[i] += (dx / d) * 16 * k;
      this.vz[i] += (dz / d) * 16 * k;
      this.vy[i] = Math.max(this.vy[i], 4 + 10 * k);
      this.rest[i] = 0;
    }
  }

  /**
   * Per frame. active = the city is emptied and the camera is down in it (the sheets fade in / out over ~4 s).
   * cam = camera, mover = the player (both ROOT space; mover speed for the wake).
   */
  update(dt: number, active: boolean, cam: THREE.Vector3, mvx: number, mvz: number, mx: number, my: number, mz: number): void {
    const want = active ? 1 : 0;
    this.dens += (want - this.dens) * Math.min(1, dt * 0.25 + (want ? 0 : dt * 0.5));
    if (this.dens < 0.01 && !active) {
      if (this.mesh.visible) {
        this.mesh.visible = false;
        this.mesh.count = 0;
        this.placed.fill(0);
      }
      return;
    }
    if (dt <= 0) return;
    this.T += dt;
    const T = this.T;
    const n = Math.min(this.cap, Math.ceil(this.cap * this.dens));
    // the wind: the world's (env), never below a breeze, gusting
    const wv = this.ctx.env.wind;
    let wx = wv ? wv.x : 2.6, wz = wv ? wv.z : 1.8;
    const ws = Math.sqrt(wx * wx + wz * wz);
    if (ws < 3.5) {
      const k = ws > 0.1 ? 3.5 / ws : 0;
      wx = ws > 0.1 ? wx * k : 2.8;
      wz = ws > 0.1 ? wz * k : 2.1;
    }
    const gust = 0.55 + 0.45 * Math.sin(T * 0.53) * Math.sin(T * 0.21 + 1.3);
    const ring = EX.paperRing;
    const cx = cam.x, cz = cam.z;
    const msp = Math.sqrt(mvx * mvx + mvz * mvz);
    // ground under a few sheets per frame (round robin)
    for (let k = 0; k < 6 && n > 0; k++) {
      const i = this.gyCursor++ % n;
      if (this.placed[i]) this.gy[i] = this.ground(i);
    }
    let air = 0;
    const relax = 1 - Math.exp(-dt * 1.6);
    for (let i = 0; i < n; i++) {
      if (!this.placed[i]) this.place(i, cx, cz, wx, wz, this.dens < 0.98 || T < 1);
      let dx = this.px[i] - cx, dz = this.pz[i] - cz;
      if (dx * dx + dz * dz > ring * ring) {
        this.place(i, cx, cz, wx, wz, false);
        dx = this.px[i] - cx;
        dz = this.pz[i] - cz;
      }
      const ph = this.ph[i];
      const g = gust * (0.75 + 0.25 * Math.sin(T * 1.7 + ph));
      // the wake of something fast passing close
      if (msp > 8) {
        const ox = this.px[i] - mx, oz = this.pz[i] - mz;
        const o2 = ox * ox + oz * oz;
        if (o2 < 36 && Math.abs(this.py[i] - my) < 4) {
          const od = Math.max(0.3, Math.sqrt(o2));
          this.vx[i] += mvx * 0.06 + (ox / od) * 3;
          this.vz[i] += mvz * 0.06 + (oz / od) * 3;
          this.vy[i] = Math.max(this.vy[i], 2 + msp * 0.12);
          this.rest[i] = 0;
        }
      }
      const gy = this.gy[i] + 0.03;
      if (this.rest[i]) {
        // skitter along the asphalt; a strong enough gust lifts it
        if (g > this.lift[i] && Math.sin(T * 2.3 + ph * 3) > 0.96) {
          this.rest[i] = 0;
          this.vy[i] = 1.4 + g * 2.5;
        } else {
          const sk = g > this.lift[i] * 0.8 ? 0.22 : 0.03;
          this.vx[i] += (wx * sk - this.vx[i]) * relax;
          this.vz[i] += (wz * sk - this.vz[i]) * relax;
          this.ry[i] += this.sy[i] * sk * dt * 0.4;
          this.rx[i] *= 1 - relax;
          this.rz[i] *= 1 - relax;
        }
        this.py[i] = gy;
      }
      if (!this.rest[i]) {
        air++;
        this.vx[i] += (wx * g * 1.15 - this.vx[i]) * relax;
        this.vz[i] += (wz * g * 1.15 - this.vz[i]) * relax;
        // flutter-fall: a sheet sinks slowly, gusts and its own flutter lift it again
        const tvy = -0.85 + Math.sin(T * 3.1 + ph) * 1.3 * g + (g > 0.85 ? 0.9 : 0);
        this.vy[i] += (tvy - this.vy[i]) * Math.min(1, dt * 1.8);
        this.py[i] += this.vy[i] * dt;
        this.rx[i] += this.sx[i] * dt * (0.4 + g);
        this.ry[i] += this.sy[i] * dt * 0.5;
        this.rz[i] += this.sx[i] * dt * 0.35 * Math.sin(T + ph);
        if (this.py[i] <= gy) {
          this.py[i] = gy;
          if (this.vy[i] < 0) {
            this.rest[i] = 1;
            this.vy[i] = 0;
            this.rx[i] = (this.rx[i] % 0.3) * 0.5;
            this.rz[i] = (this.rz[i] % 0.3) * 0.5;
          }
        }
      }
      this.px[i] += this.vx[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      _p.set(this.px[i], this.py[i], this.pz[i]);
      _q.setFromEuler(_e.set(this.rx[i], this.ry[i], this.rz[i]));
      const s = this.sc[i];
      _s.set(s, s, s);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(i, _m);
    }
    this.airborne = air;
    this.mesh.count = n;
    this.mesh.visible = n > 0;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  clear(): void {
    this.dens = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.placed.fill(0);
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geo.dispose();
    this.mat.dispose();
  }
}
