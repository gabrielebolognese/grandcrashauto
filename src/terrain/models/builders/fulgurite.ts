import * as THREE from 'three';
import { defineModelBuilder } from '../parts';

/**
 * B25 · fulgurite sculpture (`builder: 'fulgurite'`, glass material): lightning frozen into sand-glass. A twisting main
 * tube rises from a fused root, forking 3–6 times into thinner branches that end in sharp glassy tips, all leaning the
 * same way (the bolt came from there). Colour = the recipe's first part colour (default fulgurite blue), tips paler;
 * the tallest point is `recipe.height`. Deterministic from `rand`; fewer branches / sides on the far LODs.
 */
export default defineModelBuilder('fulgurite', (recipe, lod, rand) => {
  const base = new THREE.Color(recipe.parts?.[0]?.color ?? 0x6ab0ff);
  const tip = base.clone().lerp(new THREE.Color(0xe8f4ff), 0.6);
  const root = base.clone().multiplyScalar(0.45);
  const H = recipe.height;
  const sides = lod === 2 ? 3 : lod === 1 ? 4 : 6;
  const pos: number[] = [];
  const col: number[] = [];
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const u = new THREE.Vector3();
  const v = new THREE.Vector3();
  const d = new THREE.Vector3();
  const k0 = new THREE.Color();
  const k1 = new THREE.Color();
  const ring0: THREE.Vector3[] = [];
  const ring1: THREE.Vector3[] = [];
  for (let i = 0; i < 8; i++) {
    ring0.push(new THREE.Vector3());
    ring1.push(new THREE.Vector3());
  }
  const push = (p: THREE.Vector3, c: THREE.Color) => {
    pos.push(p.x, p.y, p.z);
    col.push(c.r, c.g, c.b);
  };
  /** One tube piece p0 (r0) → p1 (r1); r1 = 0 = a pointed tip. Colours by height. */
  const tube = (p0: THREE.Vector3, r0: number, p1: THREE.Vector3, r1: number) => {
    d.subVectors(p1, p0);
    if (d.lengthSq() < 1e-6) return;
    d.normalize();
    u.set(0, 1, 0);
    if (Math.abs(d.y) > 0.9) u.set(1, 0, 0);
    u.cross(d).normalize();
    v.crossVectors(d, u).normalize();
    for (let i = 0; i < sides; i++) {
      const t = (i / sides) * Math.PI * 2;
      const c = Math.cos(t);
      const s = Math.sin(t);
      ring0[i].copy(p0).addScaledVector(u, c * r0).addScaledVector(v, s * r0);
      ring1[i].copy(p1).addScaledVector(u, c * r1).addScaledVector(v, s * r1);
    }
    k0.copy(root).lerp(base, Math.min(1, p0.y / (H * 0.35)));
    k1.copy(base).lerp(tip, Math.max(0, Math.min(1, (p1.y / H - 0.4) / 0.6)));
    if (r1 <= 0) k1.copy(tip);
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      const shade = 0.78 + 0.22 * Math.cos((i / sides) * Math.PI * 2 - 0.7);
      const c0 = k0.clone().multiplyScalar(shade);
      const c1 = k1.clone().multiplyScalar(shade);
      push(ring0[i], c0), push(ring1[i], c1), push(ring0[j], c0);
      if (r1 > 0) push(ring0[j], c0), push(ring1[i], c1), push(ring1[j], c1);
    }
  };
  const lean = 0.25 + 0.3 * rand();
  const leanYaw = rand() * Math.PI * 2;
  const lx = Math.cos(leanYaw) * lean;
  const lz = Math.sin(leanYaw) * lean;
  /** A wandering branch from p (radius r) rising h metres; forks `forks` times. */
  const branch = (p: THREE.Vector3, r: number, h: number, forks: number, depth: number) => {
    const steps = lod === 2 ? 2 : 4;
    const cur = p.clone();
    const nxt = new THREE.Vector3();
    let rr = r;
    for (let s = 0; s < steps; s++) {
      const last = s === steps - 1;
      const step = h / steps;
      nxt.set(cur.x + (lx + (rand() - 0.5) * 0.9) * step, cur.y + step, cur.z + (lz + (rand() - 0.5) * 0.9) * step);
      const r1 = last ? 0 : rr * 0.78;
      tube(cur, rr, nxt, r1);
      // knuckles: a fused glass bead at each kink (near LOD only)
      if (lod === 0 && !last && rand() < 0.5) {
        a.copy(nxt).setY(nxt.y - rr * 0.8);
        b.copy(nxt).setY(nxt.y + rr * 0.8);
        tube(a, rr * 1.35, b, rr * 0.4);
      }
      // forks
      if (!last && forks > 0 && depth < 2 && (lod < 2 || depth === 0) && rand() < 0.75) {
        branch(nxt.clone(), rr * 0.6, h * (0.35 + 0.25 * rand()), forks - 2, depth + 1);
        forks--;
      }
      cur.copy(nxt);
      rr = r1;
    }
  };
  // the fused root: a squat glassy lump half in the ground
  tube(new THREE.Vector3(0, -0.4, 0), H * 0.07, new THREE.Vector3(lx * 0.2, H * 0.08, lz * 0.2), H * 0.045);
  branch(new THREE.Vector3(lx * 0.2, H * 0.06, lz * 0.2), H * 0.045, H * 0.94, 3 + Math.floor(rand() * 4), 0);
  // a second, lower stem
  if (lod < 2) branch(new THREE.Vector3(H * 0.05, 0, -H * 0.04), H * 0.03, H * (0.4 + 0.25 * rand()), 2, 1);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  return g;
});
