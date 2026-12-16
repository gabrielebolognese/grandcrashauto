import * as THREE from 'three';
import type { PlanePartInfo, PlaneVisual } from '../../plane/types';

/**
 * H05 · plane part geometry in ROOT space (the plane's own frame: origin = centre of mass, +Z nose, +X left wing,
 * +Y up). The parts' collision boxes are axis-aligned in root space (PlanePartInfo.boxCenter / halfExtents), so the
 * hero can grab the nearest point of a box, walk on the tops of wing / fuselage boxes (fuselages are rounded: their
 * top follows a cylinder), and punch the first box along his look. Only parts still attached to `attachedTo` count
 * (torn parts live in wreck pieces). Allocation-free.
 */

/** Parts you can stand on (fins and gear are not decks). */
export function walkable(p: PlanePartInfo): boolean {
  if (p.kind === 'fuselage' || p.kind === 'cockpit' || p.kind === 'wing') return true;
  // tailplanes are flat; the fin is a wall
  return p.kind === 'tail' && p.name !== 'fin';
}

/** The part is on this frame (the root of an intact plane, or a wreck piece's group). */
export function onFrame(p: PlanePartInfo, frame: THREE.Object3D | null): boolean {
  return !frame || p.object.parent === frame;
}

/** Top of a part's box at root (x, z) (fuselages: the cylinder crown), NaN when outside its footprint. */
export function topAt(p: PlanePartInfo, x: number, z: number, margin = 0): number {
  const c = p.boxCenter, h = p.halfExtents;
  const dx = x - c.x, dz = z - c.z;
  if (Math.abs(dz) > h.z + margin || Math.abs(dx) > h.x + margin) return NaN;
  if (p.kind === 'fuselage' || p.kind === 'cockpit') {
    // a round fuselage: the top falls off toward the sides (keep 35 % of the height at the very edge)
    const u = Math.min(1, Math.abs(dx) / Math.max(0.05, h.x));
    return c.y + h.y * Math.max(0.35, Math.sqrt(Math.max(0, 1 - u * u)));
  }
  return c.y + h.y;
}

export interface Deck {
  /** Root-space feet height (NaN = no deck under the point). */
  y: number;
  part: string;
}

/**
 * The deck under root (x, z) for feet at nearY: the walkable top closest to nearY among those at most `stepUp` above
 * it (a fuselage crown 3 m up is a wall from the wing, a wing 4 m down is a drop). parts = only these names (a wreck
 * piece), null = every part attached to frame.
 */
export function deckAt(vis: PlaneVisual, frame: THREE.Object3D | null, x: number, z: number, nearY: number, out: Deck, stepUp = 1.2, margin = 0, parts: readonly string[] | null = null): Deck {
  out.y = NaN;
  out.part = '';
  let best = Infinity;
  const list = vis.parts;
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!walkable(p) || !onFrame(p, frame)) continue;
    if (parts && parts.indexOf(p.name) < 0) continue;
    const y = topAt(p, x, z, margin);
    if (y !== y || y > nearY + stepUp) continue;
    const d = Math.abs(y - nearY);
    if (d < best) {
      best = d;
      out.y = y;
      out.part = p.name;
    }
  }
  return out;
}

/** The highest walkable top under root (x, z) (landing on the plane from above), NaN = none. */
export function highestDeck(vis: PlaneVisual, frame: THREE.Object3D | null, x: number, z: number, out: Deck, margin = 0): Deck {
  out.y = NaN;
  out.part = '';
  for (const p of vis.parts) {
    if (!walkable(p) || !onFrame(p, frame)) continue;
    const y = topAt(p, x, z, margin);
    if (y === y && !(y <= out.y)) {
      out.y = y;
      out.part = p.name;
    }
  }
  return out;
}

const _c = new THREE.Vector3();

/** The nearest point (root space → out) of any attached part box to root point q; returns its distance, part in res. */
export function nearestOnBoxes(vis: PlaneVisual, frame: THREE.Object3D | null, q: THREE.Vector3, out: THREE.Vector3, res: { part: string }): number {
  let best = Infinity;
  res.part = '';
  for (const p of vis.parts) {
    if (p.kind === 'gear' || !onFrame(p, frame)) continue;
    const c = p.boxCenter, h = p.halfExtents;
    _c.set(
      Math.max(c.x - h.x, Math.min(c.x + h.x, q.x)),
      Math.max(c.y - h.y, Math.min(c.y + h.y, q.y)),
      Math.max(c.z - h.z, Math.min(c.z + h.z, q.z)),
    );
    const d = _c.distanceTo(q);
    if (d < best) {
      best = d;
      out.copy(_c);
      res.part = p.name;
    }
  }
  return best;
}

/** First attached part box hit by the root-space ray o + d·t, t ∈ [0, maxT] (slab test); t → res.t, part → res.part. */
export function rayBoxes(vis: PlaneVisual, frame: THREE.Object3D | null, o: THREE.Vector3, d: THREE.Vector3, maxT: number, res: { part: string; t: number }): boolean {
  res.part = '';
  res.t = maxT;
  for (const p of vis.parts) {
    if (p.kind === 'gear' || !onFrame(p, frame)) continue;
    const c = p.boxCenter, h = p.halfExtents;
    let t0 = 0, t1 = res.t;
    let ok = true;
    for (let a = 0; a < 3 && ok; a++) {
      const oa = a === 0 ? o.x : a === 1 ? o.y : o.z;
      const da = a === 0 ? d.x : a === 1 ? d.y : d.z;
      const lo = (a === 0 ? c.x - h.x : a === 1 ? c.y - h.y : c.z - h.z);
      const hi = (a === 0 ? c.x + h.x : a === 1 ? c.y + h.y : c.z + h.z);
      if (Math.abs(da) < 1e-8) {
        if (oa < lo || oa > hi) ok = false;
        continue;
      }
      let ta = (lo - oa) / da, tb = (hi - oa) / da;
      if (ta > tb) {
        const s = ta;
        ta = tb;
        tb = s;
      }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 > t1) ok = false;
    }
    if (ok && t0 < res.t) {
      res.t = t0;
      res.part = p.name;
    }
  }
  return res.part !== '';
}

/** Lowest world y of the plane's overall box (dims) at root position r, rotation q. */
export function lowestY(vis: PlaneVisual, r: THREE.Vector3, q: THREE.Quaternion): number {
  const hx = vis.dims.span * 0.5, hy = vis.dims.height * 0.5, hz = vis.dims.length * 0.5;
  // world y of the rotated basis vectors = the second row of the rotation matrix
  const x = q.x, y = q.y, z = q.z, w = q.w;
  const r10 = 2 * (x * y + w * z);
  const r11 = 1 - 2 * (x * x + z * z);
  const r12 = 2 * (y * z - w * x);
  return r.y - (Math.abs(r10) * hx + Math.abs(r11) * hy + Math.abs(r12) * hz);
}

/** Root-space inboard neighbour joints of a wing / tail part: the joints that hold it to the fuselage side. */
export function inboardJoints(vis: PlaneVisual, part: string, broken: ReadonlySet<string>, out: string[]): string[] {
  out.length = 0;
  const me = vis.partByName[part];
  if (!me) return out;
  const ax = Math.abs(me.boxCenter.x);
  for (const j of vis.joints) {
    if (broken.has(j.id)) continue;
    const other = j.a === part ? j.b : j.b === part ? j.a : null;
    if (!other) continue;
    const o = vis.partByName[other];
    if (!o || o.kind === 'engine' || o.kind === 'gear' || o.kind === 'misc') continue;
    // the neighbour nearer the centreline (the fuselage, or the inner wing segment)
    if (o.kind === 'fuselage' || o.kind === 'cockpit' || Math.abs(o.boxCenter.x) < ax - 0.5) out.push(j.id);
  }
  return out;
}

/** Joints within r (root space) of root point q, nearest first; the nearest one within 12 m if none. */
export function jointsNear(vis: PlaneVisual, q: THREE.Vector3, r: number, broken: ReadonlySet<string>, out: string[]): string[] {
  out.length = 0;
  let nearest = '';
  let nd = 12;
  for (const j of vis.joints) {
    if (broken.has(j.id)) continue;
    const d = j.position.distanceTo(q);
    if (d <= r) out.push(j.id);
    else if (d < nd) {
      nd = d;
      nearest = j.id;
    }
  }
  if (!out.length && nearest) out.push(nearest);
  return out;
}
