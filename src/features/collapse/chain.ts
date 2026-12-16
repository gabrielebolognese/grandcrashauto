import * as THREE from 'three';
import { defaultHp } from './column';
import type { ChainOpts, LinkDef, SegmentDef, StructureSpec } from './types';

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _qy = new THREE.Quaternion();
const _qx = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const RIGHT = new THREE.Vector3(1, 0, 0);

/**
 * `chain()` builder (bridges, viaducts, walls on piers, pipelines): `points` = the deck's centre line (LOCAL, mid
 * thickness), cut into pieces ≤ maxSeg m. Piers stand under the `piers` point indices (from the ground up to the deck
 * bottom); both chain ends rest on invisible abutments (the land). Every piece of a span (between two supports) is
 * held 0.4 by each end support: lose one pier and both spans on it swing down about their other support; lose both
 * and the span drops flat. Pieces are joined (weakly) to their neighbours inside a span only: spans fall separately.
 * Segment indices: 0 … D−1 deck pieces in order, D … D+P−1 piers (in `piers` order), then 2 abutments (never move:
 * ignore indices you don't draw in `write`).
 */
export function buildChain(o: ChainOpts, ground: (x: number, z: number) => number): StructureSpec {
  const pts = o.points;
  const segments: SegmentDef[] = [];
  const links: LinkDef[] = [];
  if (!pts || pts.length < 2) return { name: o.name ?? 'chain', kind: 'bridge', segments, links };
  const maxSeg = Math.max(2, o.maxSeg ?? 24);
  const width = Math.max(0.5, o.width), th = Math.max(0.2, o.thickness);
  const write = o.write;
  const hp = o.hp ?? defaultHp(o.material, width * 0.5, th * 4);
  /** first piece index after point k (pieceAt[k] … pieceAt[k+1]-1 = the pieces between point k and k+1) */
  const pieceAt: number[] = [];
  for (let k = 0; k < pts.length - 1; k++) {
    pieceAt.push(segments.length);
    _a.copy(pts[k]);
    _b.copy(pts[k + 1]);
    const len = _a.distanceTo(_b);
    if (len < 0.05) continue;
    const m = Math.max(1, Math.ceil(len / maxSeg));
    _d.subVectors(_b, _a).normalize();
    const yaw = Math.atan2(_d.x, _d.z);
    const pitch = -Math.asin(Math.max(-1, Math.min(1, _d.y)));
    _qy.setFromAxisAngle(UP, yaw);
    _qx.setFromAxisAngle(RIGHT, pitch);
    const q = _qy.clone().multiply(_qx);
    for (let j = 0; j < m; j++) {
      const c = new THREE.Vector3().lerpVectors(_a, _b, (j + 0.5) / m);
      segments.push({
        center: c, half: new THREE.Vector3(width / 2, th / 2, len / m / 2), quat: q.clone(),
        mass: Math.max(1, o.massPerM * (len / m)), hp, material: o.material, write,
      });
    }
  }
  pieceAt.push(segments.length);
  const nDeck = segments.length;
  // supports: piers (segments) at their points, abutments at both ends
  const supportAt = new Map<number, number>(); // point index → support segment
  const pierSet = [...new Set(o.piers.filter((k) => k > 0 && k < pts.length - 1))].sort((a, b) => a - b);
  for (const k of pierSet) {
    const p = pts[k];
    const g = ground(p.x, p.z);
    const top = p.y - th / 2;
    const h = top - g;
    if (h < 0.5) {
      // the deck sits on the ground here: an abutment-like support
      supportAt.set(k, addAbutment(segments, links, p, width, th, o, write));
      continue;
    }
    const s = segments.length;
    const pw = Math.max(0.6, width * 0.3);
    segments.push({
      center: new THREE.Vector3(p.x, g + h / 2, p.z), half: new THREE.Vector3(pw, h / 2, pw),
      mass: Math.max(1, o.massPerM * h * 0.8), hp: hp * 1.5, material: o.material, write,
    });
    links.push({ a: -1, b: s, strength: 1 });
    supportAt.set(k, s);
  }
  supportAt.set(0, addAbutment(segments, links, pts[0], width, th, o, write));
  supportAt.set(pts.length - 1, addAbutment(segments, links, pts[pts.length - 1], width, th, o, write));
  // spans: between consecutive supported points, every piece is held by both ends
  const sup = [...supportAt.keys()].sort((a, b) => a - b);
  for (let s = 0; s < sup.length - 1; s++) {
    const k0 = sup[s], k1 = sup[s + 1];
    const p0 = pieceAt[k0], p1 = pieceAt[k1];
    const sa = supportAt.get(k0)!, sb = supportAt.get(k1)!;
    for (let i = p0; i < p1 && i < nDeck; i++) {
      links.push({ a: sa, b: i, strength: 0.4 });
      links.push({ a: sb, b: i, strength: 0.4 });
      if (i + 1 < p1 && i + 1 < nDeck) {
        links.push({ a: i, b: i + 1, strength: 0.02 });
        links.push({ a: i + 1, b: i, strength: 0.02 });
      }
    }
  }
  return {
    name: o.name ?? 'chain', kind: 'bridge', segments, links, mode: 'auto', onLand: o.onLand, onRestore: o.onRestore, onFall: o.onFall,
    riders: o.riders, group: o.group,
  };
}

/** An invisible, unbreakable ground support (a bridge end resting on land). */
function addAbutment(segments: SegmentDef[], links: LinkDef[], p: THREE.Vector3, width: number, th: number, o: ChainOpts, write: ChainOpts['write']): number {
  const s = segments.length;
  segments.push({
    center: new THREE.Vector3(p.x, p.y - th, p.z), half: new THREE.Vector3(width / 2, th / 2, 0.5),
    mass: 1, hp: Infinity, material: o.material, write,
  });
  links.push({ a: -1, b: s, strength: 1 });
  return s;
}
