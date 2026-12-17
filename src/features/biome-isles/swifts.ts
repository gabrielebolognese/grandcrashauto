import * as THREE from 'three';

/**
 * B15-b · swifts darting between the isles: flocks of small dark crescent birds (ONE instanced draw) that race from
 * isle to isle in long swooping arcs, dipping below the rims and through the gaps under the bridges, each bird
 * zig-zagging around the flock centre. A blast nearby scatters every flock within 400 m (wide, fast, screaming
 * away to a far isle). Paths are ABSOLUTE (origin-shift free); matrices are written LOCAL each frame. Wings "beat"
 * through the instance scale (span squeezes with the flap phase): no custom shader.
 */
export interface SwiftHost {
  /** Fill out with ABSOLUTE (x, top, z, R) of a random live isle near (ax, az) within r, other than `not` (key). */
  pickIsle(ax: number, az: number, r: number, not: number, out: Float64Array): number;
}

const BIRDS = 14;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Euler();
const _isle = new Float64Array(4);

interface Flock {
  on: boolean;
  /** Current isle key (−1 = none). */
  at: number;
  x0: number;
  y0: number;
  z0: number;
  x1: number;
  y1: number;
  z1: number;
  u: number;
  dur: number;
  dip: number;
  side: number;
  spread: number;
  panic: number;
  /** ABSOLUTE previous centre (heading) + bank. */
  px: number;
  py: number;
  pz: number;
  bank: number;
  seed: number;
}

/** A swift: two swept wings + a tiny body, ~0.9 m span at scale 1 (scaled ×2.2 so they read from a car). */
export function swiftGeometry(): THREE.BufferGeometry {
  const pos = [
    // body (thin diamond)
    0, 0, 0.35, 0.06, 0, -0.05, 0, 0.05, -0.3,
    0, 0, 0.35, 0, 0.05, -0.3, -0.06, 0, -0.05,
    // left wing (+x), swept back (scythe)
    0.04, 0, 0.12, 0.5, 0, -0.05, 0.04, 0, -0.08,
    0.5, 0, -0.05, 0.95, 0, -0.32, 0.3, 0, -0.08,
    // right wing
    -0.04, 0, 0.12, -0.04, 0, -0.08, -0.5, 0, -0.05,
    -0.5, 0, -0.05, -0.3, 0, -0.08, -0.95, 0, -0.32,
    // forked tail
    0, 0, -0.25, 0.12, 0, -0.55, 0, 0, -0.35,
    0, 0, -0.25, 0, 0, -0.35, -0.12, 0, -0.55,
  ];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

export class Swifts {
  readonly mesh: THREE.InstancedMesh;
  private flocks: Flock[] = [];
  private t = 0;
  /** Per-bird offsets (flock frame) and phases. */
  private off: Float32Array;

  constructor(material: THREE.Material, readonly maxFlocks: number) {
    this.mesh = new THREE.InstancedMesh(swiftGeometry(), material, maxFlocks * BIRDS);
    this.mesh.name = 'isles.swifts';
    this.mesh.userData.owner = 'isles';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < maxFlocks; i++) {
      this.flocks.push({ on: false, at: -1, x0: 0, y0: 0, z0: 0, x1: 0, y1: 0, z1: 0, u: 1, dur: 1, dip: 0, side: 1, spread: 1, panic: 0, px: 0, py: 0, pz: 0, bank: 0, seed: i * 7.31 });
    }
    this.off = new Float32Array(maxFlocks * BIRDS * 4);
    for (let i = 0; i < maxFlocks * BIRDS; i++) {
      this.off[i * 4] = (Math.random() - 0.5) * 2;
      this.off[i * 4 + 1] = (Math.random() - 0.5) * 0.8;
      this.off[i * 4 + 2] = (Math.random() - 0.5) * 2;
      this.off[i * 4 + 3] = Math.random() * 100;
    }
  }

  /** A new leg for flock F from where it is (px, py, pz) to an isle within `range` of (pickX, pickZ). */
  private leg(F: Flock, host: SwiftHost, pickX: number, pickZ: number, range: number, speed: number): boolean {
    const key = host.pickIsle(pickX, pickZ, range, F.at, _isle);
    if (key < 0) return false;
    F.at = key;
    const R = _isle[3];
    const a = Math.random() * Math.PI * 2;
    const rr = R * (0.2 + 0.6 * Math.random());
    F.x0 = F.px;
    F.y0 = F.py;
    F.z0 = F.pz;
    F.x1 = _isle[0] + Math.cos(a) * rr;
    F.y1 = _isle[1] + 12 + Math.random() * 40;
    F.z1 = _isle[2] + Math.sin(a) * rr;
    const L = Math.sqrt((F.x1 - F.x0) ** 2 + (F.y1 - F.y0) ** 2 + (F.z1 - F.z0) ** 2);
    F.dur = Math.max(2.5, L / speed);
    F.u = 0;
    // most legs dive under the rims (through the gaps, under the bridges); some skim the meadows
    F.dip = Math.random() < 0.7 ? Math.min(140, 30 + L * 0.18) : -10;
    F.side = (Math.random() - 0.5) * Math.min(160, L * 0.3);
    return true;
  }

  /** Scatter flocks within r of an ABSOLUTE point. */
  scatter(host: SwiftHost, ax: number, ay: number, az: number, r: number): void {
    for (const F of this.flocks) {
      if (!F.on) continue;
      if ((F.px - ax) ** 2 + (F.py - ay) ** 2 + (F.pz - az) ** 2 > r * r) continue;
      F.panic = 1;
      F.spread = 4;
      this.leg(F, host, F.px, F.pz, 1600, 60);
    }
  }

  update(dt: number, host: SwiftHost, active: number, cx: number, cz: number, ox: number, oz: number, camAbs: THREE.Vector3): void {
    this.t += dt;
    let n = 0;
    for (let f = 0; f < this.flocks.length; f++) {
      const F = this.flocks[f];
      if (f >= active) {
        F.on = false;
        continue;
      }
      if (!F.on) {
        // start somewhere near the focus: above an isle
        if (host.pickIsle(cx, cz, 1400, -1, _isle) < 0) continue;
        F.at = -1;
        F.px = _isle[0];
        F.py = _isle[1] + 30;
        F.pz = _isle[2];
        if (!this.leg(F, host, F.px, F.pz, 1000, 30)) continue;
        F.on = true;
      }
      F.u += dt / F.dur;
      if (F.u >= 1) {
        // wandered too far from the focus? come back toward it
        const far = (F.x1 - cx) ** 2 + (F.z1 - cz) ** 2 > 2200 * 2200;
        if (!this.leg(F, host, far ? cx : F.x1, far ? cz : F.z1, far ? 1400 : 900, 26 + Math.random() * 14)) {
          F.on = false;
          continue;
        }
      }
      F.panic = Math.max(0, F.panic - dt * 0.25);
      F.spread += (1 - F.spread) * Math.min(1, dt * 0.4);
      const u = F.u;
      const e = u * u * (3 - 2 * u);
      const dx = F.x1 - F.x0;
      const dz = F.z1 - F.z0;
      const hl = Math.sqrt(dx * dx + dz * dz) || 1;
      const sx = -dz / hl;
      const sz = dx / hl;
      const lat = F.side * Math.sin(Math.PI * 2 * u) * 0.5 + F.side * Math.sin(Math.PI * u) * 0.5;
      const cxA = F.x0 + dx * e + sx * lat;
      const cyA = F.y0 + (F.y1 - F.y0) * e - F.dip * Math.sin(Math.PI * u) + Math.sin(this.t * 1.3 + F.seed) * 3;
      const czA = F.z0 + dz * e + sz * lat;
      // heading + bank from the centre's motion
      _d.set(cxA - F.px, cyA - F.py, czA - F.pz);
      const sp = _d.length();
      F.px = cxA;
      F.py = cyA;
      F.pz = czA;
      if (sp < 1e-4) _d.set(dx, 0, dz);
      _d.normalize();
      // flock frame
      const yaw = Math.atan2(_d.x, _d.z);
      const pitch = -Math.asin(Math.max(-1, Math.min(1, _d.y)));
      const turn = Math.cos(Math.PI * 2 * u) * Math.sign(F.side) * 0.9;
      F.bank += (turn - F.bank) * Math.min(1, dt * 3);
      const cs = Math.cos(yaw);
      const sn = Math.sin(yaw);
      const dist2 = (cxA - camAbs.x) ** 2 + (cyA - camAbs.y) ** 2 + (czA - camAbs.z) ** 2;
      if (dist2 > 1800 * 1800) continue;
      const big = 2.2;
      for (let b = 0; b < BIRDS; b++) {
        const k = (f * BIRDS + b) * 4;
        const ph = this.off[k + 3];
        // darting: each bird jinks around the centre on its own rhythm
        const jx = (this.off[k] * 9 + Math.sin(this.t * (2.1 + (ph % 1.7)) + ph) * 3.5) * F.spread;
        const jy = (this.off[k + 1] * 9 + Math.sin(this.t * (1.7 + (ph % 1.3)) + ph * 1.3) * 2.5) * F.spread;
        const jz = (this.off[k + 2] * 14 + Math.sin(this.t * (1.3 + (ph % 0.9)) + ph * 0.7) * 4) * F.spread;
        _p.set(cxA + jx * cs + jz * sn - ox, cyA + jy, czA - jx * sn + jz * cs - oz);
        _e.set(pitch + Math.sin(this.t * 3 + ph) * 0.15, yaw + Math.sin(this.t * 2.3 + ph) * 0.25, -F.bank + Math.sin(this.t * 4.1 + ph) * 0.35, 'YXZ');
        _q.setFromEuler(_e);
        // wing beats: rapid flicker bursts, then a glide (swifts)
        const flap = Math.sin(this.t * (F.panic > 0.2 ? 26 : 17) + ph * 5);
        const burst = Math.sin(this.t * 0.9 + ph) > -0.2 ? 1 : 0;
        _s.set(big * (burst ? 0.62 + 0.38 * Math.abs(flap) : 1), big, big);
        _m.compose(_p, _q, _s);
        this.mesh.setMatrixAt(n++, _m);
      }
    }
    this.mesh.count = n;
    if (n) this.mesh.instanceMatrix.needsUpdate = true;
  }

  clear(): void {
    for (const F of this.flocks) F.on = false;
    this.mesh.count = 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}
