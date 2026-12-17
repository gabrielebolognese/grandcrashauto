import * as THREE from 'three';

/**
 * B13 · hexagonal crystal prisms as flat-shaded triangle soup (LEAF: three only, like parts.ts): the scatter builders
 * (crystalCluster, crystalArch) and the live module's shard rain share it. Colours are linear (THREE.Color from sRGB
 * hex), a gradient deep foot → bright body → pale pointed tip, a little per-face shade so the facets read.
 */

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _u = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _p3 = new THREE.Vector3();
const _k0 = new THREE.Color();
const _k1 = new THREE.Color();
const _k2 = new THREE.Color();
const _kt = new THREE.Color();

export interface PrismSoup {
  pos: number[];
  col: number[];
}

function put(o: PrismSoup, p: THREE.Vector3, c: THREE.Color, k: number): void {
  o.pos.push(p.x, p.y, p.z);
  o.col.push(c.r * k, c.g * k, c.b * k);
}

/**
 * One prism: base point (x, y, z), unit axis (ax, ay, az), body length L (the tip adds `tip` × r), radius r (top
 * r × taper), `seg` sides (6 = hex), colours (sRGB hex) foot / body / tip. Both ends are capped by the tip / the ground.
 */
export function pushPrism(o: PrismSoup, x: number, y: number, z: number, ax: number, ay: number, az: number, L: number, r: number, seg: number, foot: number, body: number, tipCol: number, tip = 2.2, taper = 0.9, spin = 0): void {
  _w.set(ax, ay, az).normalize();
  // a frame around the axis
  if (Math.abs(_w.y) < 0.95) _u.set(0, 1, 0).cross(_w).normalize();
  else _u.set(1, 0, 0).cross(_w).normalize();
  _v.crossVectors(_w, _u);
  _k0.set(foot);
  _k1.set(body);
  _k2.set(tipCol);
  const rt = r * taper;
  const mid = 0.45;
  for (let i = 0; i < seg; i++) {
    const a0 = spin + (i / seg) * Math.PI * 2;
    const a1 = spin + ((i + 1) / seg) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    const shade = 0.8 + 0.2 * Math.cos(a0 + 0.9);
    // ring points: foot (t = 0), mid (t = mid L), top (t = L)
    const ring = (c: number, s: number, t: number, rr: number, out: THREE.Vector3) =>
      out.set(x + _w.x * t + (_u.x * c + _v.x * s) * rr, y + _w.y * t + (_u.y * c + _v.y * s) * rr, z + _w.z * t + (_u.z * c + _v.z * s) * rr);
    const rm = r + (rt - r) * mid;
    // foot band: deep → body colour
    _kt.copy(_k0).lerp(_k1, 0.55);
    ring(c0, s0, 0, r, _a);
    ring(c1, s1, 0, r, _b);
    const p2 = _p2;
    const p3 = _p3;
    ring(c1, s1, L * mid, rm, p2);
    ring(c0, s0, L * mid, rm, p3);
    put(o, _a, _k0, shade), put(o, _b, _k0, shade), put(o, p2, _kt, shade);
    put(o, _a, _k0, shade), put(o, p2, _kt, shade), put(o, p3, _kt, shade);
    // body band: → bright
    ring(c1, s1, L, rt, _a);
    ring(c0, s0, L, rt, _b);
    put(o, p3, _kt, shade), put(o, p2, _kt, shade), put(o, _a, _k1, shade);
    put(o, p3, _kt, shade), put(o, _a, _k1, shade), put(o, _b, _k1, shade);
    // the pointed tip
    p2.set(x + _w.x * (L + r * tip), y + _w.y * (L + r * tip), z + _w.z * (L + r * tip));
    put(o, _b, _k1, shade * 1.05), put(o, _a, _k1, shade * 1.05), put(o, p2, _k2, 1.1);
  }
}

/** Soup → non-indexed geometry with flat normals (position + color). */
export function soupGeometry(o: PrismSoup): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(o.pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(o.col, 3));
  g.computeVertexNormals();
  return g;
}
