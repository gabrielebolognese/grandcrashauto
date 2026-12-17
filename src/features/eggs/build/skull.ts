import * as THREE from 'three';
import { Egg } from '../egg';
import { SKULL } from '../gen';
import { COL } from '../models';
import { Painter } from '../paint';
import { surfaceNets, type NetMesh } from '../surfaceNets';

const SLOPE = SKULL.slope;
const DY = -Math.sin(SLOPE);
const DZ = -Math.cos(SLOPE);

function ell(x: number, y: number, z: number, a: number, b: number, c: number): number {
  // cheap ellipsoid distance bound (scaled sphere)
  const k = Math.sqrt((x * x) / (a * a) + (y * y) / (b * b) + (z * z) / (c * c));
  return (k - 1) * Math.min(a, b, c);
}
function rbox(x: number, y: number, z: number, hx: number, hy: number, hz: number, r: number): number {
  const qx = Math.abs(x) - hx + r;
  const qy = Math.abs(y) - hy + r;
  const qz = Math.abs(z) - hz + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  const oz = Math.max(qz, 0);
  return Math.sqrt(ox * ox + oy * oy + oz * oz) + Math.min(Math.max(qx, qy, qz), 0) - r;
}
function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

/** Distance (m) from an egg-frame point to the eye tunnel axis of side s, and the distance t along it. */
function tunnel(x: number, y: number, z: number, s: number, out: { perp: number; t: number }): void {
  const rx = x - s * SKULL.eyeX;
  const ry = y - SKULL.eyeY;
  const rz = z - SKULL.eyeZ;
  const t = ry * DY + rz * DZ;
  const px = rx;
  const py = ry - t * DY;
  const pz = rz - t * DZ;
  out.perp = Math.sqrt(px * px + py * py + pz * pz);
  out.t = t;
}
const TU = { perp: 0, t: 0 };

/** The skull (egg frame, faces +z', ~300 m tall) minus two straight eye tunnels of radius `tr`. */
function skullSdf(x: number, y: number, z: number, tr: number): number {
  let d = ell(x, y - 175, z + 15, 122, 118, 138); // cranium
  d = smin(d, ell(x, y - 118, z - 40, 100, 72, 92), 30); // cheekbones / face
  d = smin(d, rbox(x, y - 52, z - 52, 74, 44, 66, 18), 25); // jaw
  d = smin(d, rbox(x, y - 8, z + 5, 118, 14, 122, 10), 34); // the rock it grows from
  // weathering: a few cheap ripples
  d += 2.6 * Math.sin(x * 0.083 + z * 0.021) * Math.sin(y * 0.071 + 1.3) + 1.4 * Math.sin(z * 0.13 - y * 0.05);
  // eye sockets (bowls at the face) and the tunnels through the head
  for (let s = -1; s <= 1; s += 2) {
    const ex = x - s * SKULL.eyeX;
    const ey = y - SKULL.eyeY;
    const ez = z - (SKULL.eyeZ + 10);
    d = Math.max(d, 46 - Math.sqrt(ex * ex + ey * ey * 1.2 + ez * ez));
    tunnel(x, y, z, s, TU);
    if (TU.t > -80) d = Math.max(d, tr - TU.perp);
  }
  // nose cavity, mouth slit, teeth grooves
  d = Math.max(d, -ell(x, y - 116, z - 128, 15, 26, 34));
  d = Math.max(d, -rbox(x, y - 66, z - 116, 62, 3.6, 34, 1.5));
  if (y > 46 && y < 86 && z > 90) {
    const g = Math.abs(((x + 300) % 14) - 7) - 1.3;
    if (Math.abs(x) < 60) d = Math.max(d, -Math.max(g, Math.abs(y - 66) - 16));
  }
  return d;
}

/**
 * O03 · Skull Island: a 300 m rock skull grown from a signed distance field (surface nets, ~25k triangles) on a cliff
 * plateau. Its eye sockets are real tunnels (Ø 60 m, dipping 10°: the `fly … target skull` glide) through the whole
 * head: a coarse trimesh collider (≤ 4k triangles, tunnels a little wider) lets planes thread them. The eyes glow
 * red, and flare when you fly through one.
 */
export class SkullEgg extends Egg {
  private flare = 0;
  private inside = false;
  private passCd = 0;
  private readonly _p = new THREE.Vector3();

  *build(): Generator<void, void, void> {
    // the visual mesh (fine grid)
    const fine: NetMesh = yield* surfaceNets((x, y, z) => skullSdf(x, y, z, SKULL.tunnelR), [-150, -4, -170], [150, 312, 165], 6);
    yield;
    const geo = this.toGeometry(fine);
    yield;
    // glowing eye rims (glow part)
    const glow = new Painter();
    for (let s = -1; s <= 1; s += 2) {
      glow.torus(s * SKULL.eyeX, SKULL.eyeY + 6 * Math.tan(SLOPE), SKULL.eyeZ - 6, SKULL.tunnelR + 3, 1.8, 6, 28, 0xff5040, -SLOPE, 0, 0);
      glow.torus(s * SKULL.eyeX, SKULL.eyeY + 120 * Math.tan(SLOPE), SKULL.eyeZ - 120, SKULL.tunnelR + 1, 1.2, 5, 24, 0xff2a20, -SLOPE, 0, 0);
    }
    this.makeBatch([{ matte: geo }, { glow: glow.build() }]);
    this.batch!.setGlow(1, 0.35, 0.05, 0.04);
    yield;
    // the collider (coarse grid, wider tunnels)
    const coarse: NetMesh = yield* surfaceNets((x, y, z) => skullSdf(x, y, z, SKULL.colliderR), [-150, -4, -170], [150, 312, 165], 11);
    yield;
    this.fixedMesh(coarse.positions, coarse.indices, 'rock');
  }

  /** Non-indexed, flat-shaded, coloured: bone, darker rock at the base, black sockets and tunnels. */
  private toGeometry(m: NetMesh): THREE.BufferGeometry {
    const P = m.positions;
    const I = m.indices;
    const tri = new Float32Array(I.length * 3);
    for (let k = 0; k < I.length; k++) {
      const v = I[k] * 3;
      tri[k * 3] = P[v];
      tri[k * 3 + 1] = P[v + 1];
      tri[k * 3 + 2] = P[v + 2];
    }
    const p = new Painter();
    p.tris(tri, (x, y, z) => {
      for (let s = -1; s <= 1; s += 2) {
        tunnel(x, y, z, s, TU);
        if (TU.t > -30 && TU.perp < SKULL.tunnelR + 7) return COL.socket;
        const ex = x - s * SKULL.eyeX;
        const ey = y - SKULL.eyeY;
        const ez = z - (SKULL.eyeZ + 10);
        if (ex * ex + ey * ey * 1.2 + ez * ez < 52 * 52) return 0x3a3036;
      }
      if (Math.abs(x) < 20 && y > 88 && y < 146 && z > 100) return COL.socket; // nose
      if (y > 60 && y < 72 && z > 100 && Math.abs(x) < 64) return 0x2c262a; // mouth
      if (y < 26) return 0xa99c86;
      const n = Math.sin(x * 0.11 + y * 0.07) * Math.sin(z * 0.09 - y * 0.05);
      return n > 0.45 ? COL.bone2 : COL.bone;
    });
    return p.build()!;
  }

  override update(dt: number): void {
    if (!this.batch) return;
    this.passCd -= dt;
    // fly-through: the focus (your plane) inside an eye tunnel
    const f = this.ctx.control?.active?.focus;
    let inside = false;
    if (f && this.host.focusDist(this) < 600) {
      this.toEgg(f, this._p);
      for (let s = -1; s <= 1; s += 2) {
        tunnel(this._p.x, this._p.y, this._p.z, s, TU);
        if (TU.t > 0 && TU.t < 300 && TU.perp < SKULL.tunnelR) inside = true;
      }
    }
    if (inside && !this.inside) {
      this.flare = 1;
      if (this.passCd <= 0) {
        this.passCd = 6;
        this.host.toast('💀 Threaded the eye!');
        this.ctx.game.slowMo(0.45, 1.1);
      }
    }
    this.inside = inside;
    // eye glow: a slow pulse, a flare on a pass
    this.flare = Math.max(0, this.flare - dt * 0.6);
    const t = performance.now() * 0.001;
    const k = 0.35 + 0.12 * Math.sin(t * 1.7) + this.flare * 5;
    this.batch.setGlow(1, k, k * 0.15, k * 0.1);
  }

  hit(): string {
    this.flare = 1;
    return 'the skull stares back (fly viper target skull in 10 threads its left eye)';
  }

  reset(): void {
    this.flare = 0;
    this.wrecked = false;
  }

  override detail(): string {
    return this.inside ? 'something is inside its eye' : 'watching';
  }

  aim(out: THREE.Vector3): THREE.Vector3 {
    return out.set(-SKULL.eyeX, SKULL.eyeY + 20 * Math.tan(SLOPE), SKULL.eyeZ + 20);
  }
}
