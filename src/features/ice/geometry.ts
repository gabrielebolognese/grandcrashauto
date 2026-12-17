import * as THREE from 'three';
import { len2 } from '../../core/math';
import { Rng } from '../../core/rng';

/**
 * E06 · ice geometry: flat-shaded, vertex-coloured, non-indexed (every geometry of the front's BatchedMesh carries
 * position / normal / color). Pieces are built around their own centre (= the physics body origin).
 */

const SNOW = new THREE.Color(0.93, 0.96, 1.0);
const DEEP = new THREE.Color(0.2, 0.5, 0.78);
const PALE = new THREE.Color(0.72, 0.88, 0.98);
const DIRT = new THREE.Color(0.55, 0.62, 0.7);
const _c = new THREE.Color();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _n = new THREE.Vector3();

export class Geo {
  pos: number[] = [];
  col: number[] = [];

  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, ca: THREE.Color, cb = ca, cc = ca): void {
    this.pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    this.col.push(ca.r, ca.g, ca.b, cb.r, cb.g, cb.b, cc.r, cc.g, cc.b);
  }

  /** quad a b c d (CCW from outside) */
  quad(a: number[], b: number[], c: number[], d: number[], ca: THREE.Color, cb = ca, cc = ca, cd = ca): void {
    this.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], ca, cb, cc);
    this.tri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2], ca, cc, cd);
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    const p = new Float32Array(this.pos);
    const n = new Float32Array(p.length);
    for (let i = 0; i < p.length; i += 9) {
      _a.set(p[i + 3] - p[i], p[i + 4] - p[i + 1], p[i + 5] - p[i + 2]);
      _b.set(p[i + 6] - p[i], p[i + 7] - p[i + 1], p[i + 8] - p[i + 2]);
      _n.crossVectors(_a, _b).normalize();
      for (let k = 0; k < 3; k++) {
        n[i + k * 3] = _n.x;
        n[i + k * 3 + 1] = _n.y;
        n[i + k * 3 + 2] = _n.z;
      }
    }
    g.setAttribute('position', new THREE.BufferAttribute(p, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(n, 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(this.col), 3));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}

/** Side colour: deep blue low, pale high, darker bands (old dirt layers), a seeded tint. */
function sideColor(t: number, band: number, tint: number, out: THREE.Color): THREE.Color {
  out.copy(DEEP).lerp(PALE, Math.min(1, Math.max(0, t * 1.15)));
  const b = Math.sin(t * 22 + band) * 0.5 + 0.5;
  if (b > 0.86) out.lerp(DIRT, (b - 0.86) * 2.2);
  out.r *= 0.96 + tint * 0.08;
  out.b *= 1.0 - tint * 0.04;
  return out;
}

/**
 * A serac column / tongue: footprint w (x) × d (z, +z = seaward), height h, centred. Jagged top (jag × h), the
 * seaward edge spikier, vertical grooves (the mid ring is jittered), optional slope: top at the landward face =
 * `backDrop` m lower than at the sea face.
 */
export function blockGeo(w: number, d: number, h: number, seed: number, jag: number, backDrop = 0, snowTop = true): THREE.BufferGeometry {
  const rng = new Rng(seed);
  const NX = 4;
  const NZ = 3;
  const hw = w / 2;
  const hd = d / 2;
  const hh = h / 2;
  const tint = rng.next();
  const band = rng.next() * 6;
  // top grid heights
  const top: number[][] = [];
  const gx: number[][] = [];
  const gz: number[][] = [];
  for (let j = 0; j <= NZ; j++) {
    top.push([]);
    gx.push([]);
    gz.push([]);
    const fz = j / NZ; // 0 = landward, 1 = sea face
    for (let i = 0; i <= NX; i++) {
      const fx = i / NX;
      const edge = i === 0 || i === NX || j === 0 || j === NZ;
      const spike = j === NZ ? 1.4 : 1;
      let y = hh - backDrop * (1 - fz) - rng.next() * jag * h * spike;
      if (!edge) y += rng.next() * jag * h * 0.4;
      top[j].push(y);
      const jit = edge ? 0 : 1;
      gx[j].push(-hw + fx * w + (rng.next() - 0.5) * jit * (w / NX) * 0.5);
      gz[j].push(-hd + fz * d + (rng.next() - 0.5) * jit * (d / NZ) * 0.5);
    }
  }
  const G = new Geo();
  const ct = snowTop ? SNOW : PALE;
  for (let j = 0; j < NZ; j++) {
    for (let i = 0; i < NX; i++) {
      const a = [gx[j][i], top[j][i], gz[j][i]];
      const b = [gx[j][i + 1], top[j][i + 1], gz[j][i + 1]];
      const c = [gx[j + 1][i + 1], top[j + 1][i + 1], gz[j + 1][i + 1]];
      const e = [gx[j + 1][i], top[j + 1][i], gz[j + 1][i]];
      // top faces up: a(−x,−z) → e(−x,+z) → c → b
      G.quad(a, e, c, b, ct);
    }
  }
  // perimeter (CCW seen from above, outward faces): −z edge (landward) left→right, +x edge, +z edge right→left, −x edge
  const per: { x: number; z: number; y: number; ox: number; oz: number }[] = [];
  for (let i = 0; i <= NX; i++) per.push({ x: gx[0][i], z: gz[0][i], y: top[0][i], ox: 0, oz: -1 });
  for (let j = 1; j <= NZ; j++) per.push({ x: gx[j][NX], z: gz[j][NX], y: top[j][NX], ox: 1, oz: 0 });
  for (let i = NX - 1; i >= 0; i--) per.push({ x: gx[NZ][i], z: gz[NZ][i], y: top[NZ][i], ox: 0, oz: 1 });
  for (let j = NZ - 1; j >= 1; j--) per.push({ x: gx[j][0], z: gz[j][0], y: top[j][0], ox: -1, oz: 0 });
  const n = per.length;
  const midT = 0.55;
  const mids = per.map((p) => {
    const g = (rng.next() - 0.35) * Math.min(2.2, 0.05 * Math.min(w, d));
    return { x: p.x + p.ox * g, z: p.z + p.oz * g };
  });
  const cA = new THREE.Color();
  const cB = new THREE.Color();
  const cC = new THREE.Color();
  for (let k = 0; k < n; k++) {
    const p = per[k];
    const q = per[(k + 1) % n];
    const mp = mids[k];
    const mq = mids[(k + 1) % n];
    const ym = -hh + (Math.min(p.y, q.y) + hh) * midT;
    // lower band: bottom → mid ring (outward = CCW from above means (p → q) along, outward normal right-hand)
    sideColor(0, band, tint, cA);
    sideColor(midT, band, tint, cB);
    G.quad([p.x, -hh, p.z], [mp.x, ym, mp.z], [mq.x, ym, mq.z], [q.x, -hh, q.z], cA, cB, cB, cA);
    sideColor(1, band, tint, cC);
    G.quad([mp.x, ym, mp.z], [p.x, p.y, p.z], [q.x, q.y, q.z], [mq.x, ym, mq.z], cB, cC, cC, cB);
  }
  // bottom (rarely seen, keeps bergs closed when they roll)
  G.quad([-hw, -hh, -hd], [hw, -hh, -hd], [hw, -hh, hd], [-hw, -hh, hd], DEEP);
  return G.build();
}

/**
 * A shelf cell: the Voronoi polygon (u, v pairs RELATIVE to the cell centre) extruded from −h/2 to h/2, with a
 * rounded rim (inset top + bevel) and snow on top.
 */
export function cellGeo(poly: number[], h: number, seed: number): THREE.BufferGeometry {
  const rng = new Rng(seed);
  const n = poly.length / 2;
  const hh = h / 2;
  const G = new Geo();
  const tint = rng.next();
  // orientation: shoelace area > 0 (then the top fan faces up and the side quads face out)
  let A = 0;
  for (let k = 0; k < n; k++) {
    const k1 = (k + 1) % n;
    A += poly[k * 2] * poly[k1 * 2 + 1] - poly[k1 * 2] * poly[k * 2 + 1];
  }
  const idx: number[] = [];
  for (let k = 0; k < n; k++) idx.push(A < 0 ? n - 1 - k : k);
  const px = idx.map((k) => poly[k * 2]);
  const pz = idx.map((k) => poly[k * 2 + 1]);
  const bev = 1.2;
  const ix = px.map((x, k) => {
    const l = len2(x, pz[k]) || 1;
    return x * (1 - bev / l);
  });
  const iz = pz.map((z, k) => {
    const l = len2(px[k], z) || 1;
    return z * (1 - bev / l);
  });
  const bump = (k: number): number => (rng.next() - 0.5) * 0.5 + (k & 1 ? 0.2 : 0);
  const ty = px.map((_, k) => hh + bump(k));
  // top fan (from the centre, slightly domed)
  const cy = hh + 0.4;
  for (let k = 0; k < n; k++) {
    const k1 = (k + 1) % n;
    G.tri(0, cy, 0, ix[k1], ty[k1], iz[k1], ix[k], ty[k], iz[k], SNOW);
  }
  // bevel + sides
  const cS = new THREE.Color();
  const cL = new THREE.Color();
  const cR = new THREE.Color().copy(PALE).lerp(SNOW, 0.5);
  sideColor(0.95, tint * 6, tint, cS);
  sideColor(0.05, tint * 6, tint, cL);
  for (let k = 0; k < n; k++) {
    const k1 = (k + 1) % n;
    const yr = hh - 1.0;
    G.quad([ix[k], ty[k], iz[k]], [ix[k1], ty[k1], iz[k1]], [px[k1], yr, pz[k1]], [px[k], yr, pz[k]], SNOW, SNOW, cR, cR);
    G.quad([px[k], yr, pz[k]], [px[k1], yr, pz[k1]], [px[k1], -hh, pz[k1]], [px[k], -hh, pz[k]], cS, cS, cL, cL);
  }
  for (let k = 1; k < n - 1; k++) G.tri(px[0], -hh, pz[0], px[k + 1], -hh, pz[k + 1], px[k], -hh, pz[k], DEEP);
  return G.build();
}

// ─────────────────────────────── the frozen secrets ───────────────────────────────

function addMesh(G: Geo, g: THREE.BufferGeometry, m: THREE.Matrix4, color: THREE.Color): void {
  const ng = g.index ? g.toNonIndexed() : g;
  const p = ng.getAttribute('position') as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  const tmp: number[] = [];
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).applyMatrix4(m);
    tmp.push(v.x, v.y, v.z);
    if (tmp.length === 9) {
      G.tri(tmp[0], tmp[1], tmp[2], tmp[3], tmp[4], tmp[5], tmp[6], tmp[7], tmp[8], color);
      tmp.length = 0;
    }
  }
  if (ng !== g) ng.dispose();
  g.dispose();
}

const M = new THREE.Matrix4();
const Q = new THREE.Quaternion();
const E = new THREE.Euler();
const S = new THREE.Vector3();
const T = new THREE.Vector3();
const mat = (x: number, y: number, z: number, rx = 0, ry = 0, rz = 0, s = 1, sy = s, sz = s): THREE.Matrix4 =>
  M.compose(T.set(x, y, z), Q.setFromEuler(E.set(rx, ry, rz)), S.set(s, sy, sz));

/** The frozen thing (≈ 40–60 m, centred), vertex-coloured. Returns its half extents in `half`. */
export function eggGeo(kind: string, half: THREE.Vector3): THREE.BufferGeometry {
  const G = new Geo();
  if (kind === 'ufo') {
    const hull = new THREE.Color(0.62, 0.66, 0.72);
    const dark = new THREE.Color(0.25, 0.27, 0.32);
    const glow = new THREE.Color(0.55, 1.0, 0.75);
    const prof = [new THREE.Vector2(0.01, -3.2), new THREE.Vector2(9, -2.6), new THREE.Vector2(22, 0), new THREE.Vector2(10, 2.8), new THREE.Vector2(0.01, 3.4)];
    addMesh(G, new THREE.LatheGeometry(prof, 20), mat(0, 0, 0, 0.32, 0, 0.12), hull);
    addMesh(G, new THREE.SphereGeometry(6.5, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2), mat(0, 2.6, 0, 0.32, 0, 0.12), dark);
    addMesh(G, new THREE.TorusGeometry(18, 0.9, 6, 28), mat(0, -0.4, 0, Math.PI / 2 + 0.32, 0, 0.12), glow);
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * Math.PI * 2;
      addMesh(G, new THREE.CylinderGeometry(0.5, 0.9, 7, 6), mat(Math.cos(a) * 10, -5, Math.sin(a) * 10, 0.32 + 0.4 * Math.cos(a), 0, 0.12), dark);
    }
    half.set(23, 11, 23);
  } else if (kind === 'skeleton') {
    const bone = new THREE.Color(0.92, 0.88, 0.76);
    addMesh(G, new THREE.SphereGeometry(6, 10, 8), mat(-24, 6, 0, 0, 0, 0, 1, 0.85, 0.8), bone);
    addMesh(G, new THREE.BoxGeometry(7, 2.2, 7), mat(-28, 1.5, 0, 0, 0, 0.3), bone);
    for (let k = 0; k < 14; k++) addMesh(G, new THREE.BoxGeometry(2.8, 2.6, 2.6), mat(-17 + k * 3.1, 4 + Math.sin(k * 0.5) * 1.5, 0, 0, 0, 0.1), bone);
    for (let k = 0; k < 8; k++) {
      const r = 8 - Math.abs(k - 3) * 0.7;
      addMesh(G, new THREE.TorusGeometry(r, 0.7, 5, 14, Math.PI * 1.1), mat(-12 + k * 3.2, 4 - r * 0.1, 0, 0, Math.PI / 2, Math.PI * 0.95), bone);
    }
    for (const s of [-1, 1]) {
      addMesh(G, new THREE.CylinderGeometry(1.1, 0.9, 14, 6), mat(-10, -2, s * 6, s * 0.6, 0, 0.4), bone);
      addMesh(G, new THREE.CylinderGeometry(1.1, 0.9, 16, 6), mat(18, -3, s * 6, s * 0.7, 0, -0.3), bone);
    }
    half.set(32, 12, 14);
  } else {
    const olive = new THREE.Color(0.42, 0.47, 0.33);
    const metal = new THREE.Color(0.55, 0.57, 0.58);
    const star = new THREE.Color(0.95, 0.95, 0.9);
    const tilt = 0.22;
    addMesh(G, new THREE.CylinderGeometry(2.4, 1.6, 30, 10), mat(0, 0, 0, 0, 0, Math.PI / 2 + tilt), olive);
    addMesh(G, new THREE.SphereGeometry(2.4, 10, 8), mat(-15 * Math.cos(tilt), -15 * Math.sin(tilt), 0, 0, 0, 0, 1, 1, 1), metal);
    addMesh(G, new THREE.BoxGeometry(7, 0.7, 42), mat(-2, -0.4, 0, 0.08, 0, tilt), olive);
    addMesh(G, new THREE.BoxGeometry(4, 0.5, 13), mat(13, 2.6, 0, 0, 0, tilt), olive);
    addMesh(G, new THREE.BoxGeometry(4, 6, 0.5), mat(13.5, 5.5, 0, 0, 0, tilt), olive);
    for (const z of [-14, -7, 7, 14]) addMesh(G, new THREE.CylinderGeometry(1.2, 1.2, 4.5, 8), mat(-4, -1.6, z, 0, 0, Math.PI / 2 + tilt), metal);
    for (const z of [-12, 12]) addMesh(G, new THREE.CylinderGeometry(2.2, 2.2, 0.2, 10), mat(-1, 0.05, z, 0, 0, 0), star);
    half.set(18, 8, 22);
  }
  return G.build();
}

/** The clear-ice block around the secret (slightly irregular box). */
export function shellGeo(half: THREE.Vector3, seed: number): THREE.BufferGeometry {
  const w = half.x * 2.5;
  const h = half.y * 2.6;
  const d = half.z * 2.5;
  const g = blockGeo(w, d, h, seed, 0.06, 0, false);
  g.deleteAttribute('color');
  return g;
}
