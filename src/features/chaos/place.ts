import * as THREE from 'three';
import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import type { RoadEdge, RoadGraph, RoadNode, Vec3 } from '../../world/types';
import { CC } from './config';
import type { ChaosWhere, PlaceKind, PlaceRequest, RoadHit } from './types';
import { len2 as nogcLen2 } from '../../core/math';

/**
 * F06 placement: 150–900 m from the player (300–2500 m flying), 70 % inside the camera's forward 100° cone, never
 * within 40 m of the player (except near-miss events), snapped to a street / highway for traffic events, dry land or
 * water as asked. "Chaos favours you" aims at the road ahead / what you fly toward. Road search scans the city graph
 * (world.data.roads) and the highway graph once per placement (a few per minute: no per-frame cost).
 */

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _hit: RoadHit = { graph: { nodes: [], edges: [] }, edge: null as unknown as RoadEdge, seg: 0, t: 0, highway: false };
const _rp = new THREE.Vector3();

export const rr = (a: number, b: number): number => a + Math.random() * (b - a);
export const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

export function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

/** Water surface (lakes, seas) at x,z, or null. */
export function waterAt(ctx: GameContext, x: number, z: number): number | null {
  try {
    const w = ctx.terrain?.waterAt(x, z);
    if (w !== null && w !== undefined && Number.isFinite(w) && w > groundAt(ctx, x, z) + 0.5) return w;
  } catch {
    /* terrain not ready */
  }
  return null;
}

export function newWhere(): ChaosWhere {
  return { position: new THREE.Vector3(), dir: new THREE.Vector3(0, 0, 1), road: null, water: false, dist: 0, near: false, flying: false, label: '' };
}

export function copyRoad(h: RoadHit): RoadHit {
  return { graph: h.graph, edge: h.edge, seg: h.seg, t: h.t, highway: h.highway };
}

// ─────────────────────────────── roads ───────────────────────────────

function graphs(ctx: GameContext, kind: PlaceKind): { g: RoadGraph; highway: boolean }[] {
  const out: { g: RoadGraph; highway: boolean }[] = [];
  const city = ctx.world?.data?.roads;
  if (city && kind !== 'highway') out.push({ g: city, highway: false });
  let hw: RoadGraph | null = null;
  try {
    hw = ctx.highways?.graph ?? null;
  } catch {
    hw = null;
  }
  if (hw && hw !== city && kind !== 'street') out.push({ g: hw, highway: true });
  return out;
}

/**
 * Nearest road point to (x, z) within maxDist (LOCAL). Fills `out` (+ `outP` = the point, y = road height).
 * Returns the distance, Infinity when none.
 */
export function nearestRoad(ctx: GameContext, x: number, z: number, maxDist: number, kind: PlaceKind, out: RoadHit, outP: THREE.Vector3): number {
  let best = maxDist * maxDist;
  let found = false;
  for (const { g, highway } of graphs(ctx, kind)) {
    const edges = g.edges;
    for (let k = 0; k < edges.length; k++) {
      const e = edges[k];
      if (!e || e.kind === 'lot' || !e.points || e.points.length < 2) continue;
      if (kind === 'street' && e.kind === 'highway') continue;
      const pts = e.points;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const abx = b.x - a.x, abz = b.z - a.z;
        // cheap reject: both ends far on the same side
        if ((a.x - x > maxDist && b.x - x > maxDist) || (x - a.x > maxDist && x - b.x > maxDist)) continue;
        if ((a.z - z > maxDist && b.z - z > maxDist) || (z - a.z > maxDist && z - b.z > maxDist)) continue;
        const len2 = abx * abx + abz * abz;
        const t = len2 > 1e-6 ? clamp(((x - a.x) * abx + (z - a.z) * abz) / len2, 0, 1) : 0;
        const px = a.x + abx * t, pz = a.z + abz * t;
        const d2 = (px - x) * (px - x) + (pz - z) * (pz - z);
        if (d2 < best) {
          best = d2;
          found = true;
          out.graph = g;
          out.edge = e;
          out.seg = i;
          out.t = t;
          out.highway = highway || e.kind === 'highway';
          outP.set(px, a.y + (b.y - a.y) * t, pz);
        }
      }
    }
  }
  return found ? Math.sqrt(best) : Infinity;
}

/**
 * One pass over the road graphs: a random road point whose distance to `me` lies in [r0, r1], inside the cone around
 * `fwdAngle` (null = any direction), weighted by road length (weighted reservoir sampling, no allocation).
 */
export function sampleRoad(
  ctx: GameContext, me: THREE.Vector3, r0: number, r1: number, kind: PlaceKind, fwdAngle: number | null, coneHalf: number, out: RoadHit, outP: THREE.Vector3,
): boolean {
  let total = 0;
  let found = false;
  const r0s = r0 * r0, r1s = r1 * r1;
  for (const { g, highway } of graphs(ctx, kind)) {
    const edges = g.edges;
    for (let k = 0; k < edges.length; k++) {
      const e = edges[k];
      if (!e || e.kind === 'lot' || !e.points || e.points.length < 2) continue;
      if (kind === 'street' && e.kind === 'highway') continue;
      const pts = e.points;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const mx = (a.x + b.x) * 0.5 - me.x, mz = (a.z + b.z) * 0.5 - me.z;
        const d2 = mx * mx + mz * mz;
        if (d2 < r0s || d2 > r1s) continue;
        if (fwdAngle !== null) {
          let da = Math.atan2(mx, mz) - fwdAngle;
          da = Math.atan2(Math.sin(da), Math.cos(da));
          if (da > coneHalf || da < -coneHalf) continue;
        }
        const len = nogcLen2(b.x - a.x, b.z - a.z);
        if (len < 0.5) continue;
        total += len;
        if (Math.random() * total < len) {
          found = true;
          out.graph = g;
          out.edge = e;
          out.seg = i;
          out.t = Math.random();
          out.highway = highway || e.kind === 'highway';
        }
      }
    }
  }
  if (!found) return false;
  const a = out.edge.points[out.seg], b = out.edge.points[out.seg + 1];
  outP.set(a.x + (b.x - a.x) * out.t, a.y + (b.y - a.y) * out.t, a.z + (b.z - a.z) * out.t);
  return true;
}

function nodeOf(g: RoadGraph, id: number): RoadNode | null {
  const n = g.nodes[id];
  if (n && n.id === id) return n;
  return g.nodes.find((m) => m.id === id) ?? null;
}

function edgeOf(g: RoadGraph, id: number): RoadEdge | null {
  const e = g.edges[id];
  if (e && e.id === id) return e;
  return g.edges.find((m) => m.id === id) ?? null;
}

function segLen(a: Vec3, b: Vec3): number {
  return nogcLen2(b.x - a.x, b.z - a.z);
}

/** Unit XZ direction of the road at a hit (toward points[seg + 1]). */
export function roadDir(h: RoadHit, out: THREE.Vector3): THREE.Vector3 {
  const a = h.edge.points[h.seg], b = h.edge.points[h.seg + 1] ?? a;
  out.set(b.x - a.x, 0, b.z - a.z);
  if (out.lengthSq() < 1e-8) out.set(0, 0, 1);
  return out.normalize();
}

/**
 * Walk along the road from a hit: `count` points `spacing` m apart, the first one `start` m away, in direction
 * `sign` (+1 toward the edge's end). Crosses junctions onto the straightest next road. Returns the points (LOCAL,
 * y = road height) written into `out` (grown as needed).
 */
export function walkRoad(h: RoadHit, start: number, spacing: number, count: number, sign: 1 | -1, out: THREE.Vector3[]): number {
  let edge = h.edge;
  const g = h.graph;
  let pts = edge.points;
  // arc length of the hit along the edge
  let s = 0;
  for (let i = 0; i < h.seg; i++) s += segLen(pts[i], pts[i + 1]);
  s += segLen(pts[h.seg], pts[h.seg + 1] ?? pts[h.seg]) * h.t;
  let dir = sign;
  let L = 0;
  for (let i = 0; i < pts.length - 1; i++) L += segLen(pts[i], pts[i + 1]);
  let n = 0;
  let want = start;
  let walked = 0;
  for (let guard = 0; n < count && guard < 64; guard++) {
    const left = dir > 0 ? L - s : s; // metres to this edge's end in the walking direction
    if (want - walked <= left) {
      s += dir * (want - walked);
      walked = want;
      if (!out[n]) out[n] = new THREE.Vector3();
      pointAt(pts, s, out[n]);
      n++;
      want += spacing;
      continue;
    }
    // cross the node at the end onto the straightest continuing edge
    walked += left;
    const endNode = nodeOf(g, dir > 0 ? edge.b : edge.a);
    const endP = dir > 0 ? pts[pts.length - 1] : pts[0];
    const prevP = dir > 0 ? pts[Math.max(0, pts.length - 2)] : pts[Math.min(1, pts.length - 1)];
    const hx = endP.x - prevP.x, hz = endP.z - prevP.z;
    const hl = nogcLen2(hx, hz) || 1;
    let next: RoadEdge | null = null;
    let nextDir: 1 | -1 = 1;
    let bestDot = -2;
    for (const id of endNode?.edges ?? []) {
      const e = edgeOf(g, id);
      if (!e || e === edge || e.kind === 'lot' || e.points.length < 2) continue;
      const fromA = e.a === endNode!.id;
      const p0 = fromA ? e.points[0] : e.points[e.points.length - 1];
      const p1 = fromA ? e.points[1] : e.points[e.points.length - 2];
      const ex = p1.x - p0.x, ez = p1.z - p0.z;
      const dot = (ex * hx + ez * hz) / ((nogcLen2(ex, ez) || 1) * hl);
      if (dot > bestDot) {
        bestDot = dot;
        next = e;
        nextDir = fromA ? 1 : -1;
      }
    }
    if (!next) break; // dead end
    edge = next;
    pts = edge.points;
    L = 0;
    for (let i = 0; i < pts.length - 1; i++) L += segLen(pts[i], pts[i + 1]);
    dir = nextDir;
    s = dir > 0 ? 0 : L;
  }
  return n;
}

function pointAt(pts: Vec3[], s: number, out: THREE.Vector3): THREE.Vector3 {
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const l = segLen(a, b);
    if (acc + l >= s || i === pts.length - 2) {
      const t = l > 1e-6 ? clamp((s - acc) / l, 0, 1) : 0;
      return out.set(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t);
    }
    acc += l;
  }
  return out.set(pts[0].x, pts[0].y, pts[0].z);
}

// ─────────────────────────────── names ───────────────────────────────

const STREET_NAMES = [
  'Coral', 'Peach', 'Mint', 'Lilac', 'Aqua', 'Butter', 'Sandpiper', 'Palm', 'Harbor', 'Sunset', 'Ocean', 'Marina', 'Deco',
  'Flamingo', 'Seabreeze', 'Pelican', 'Lighthouse', 'Orchid', 'Hibiscus', 'Bayview', 'Magnolia', 'Lagoon', 'Starfish', 'Driftwood',
];
const ORD = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th', '10th', '11th', '12th'];

/** A stable made-up street name for a road edge ("5th Avenue", "Coral Boulevard", "Highway 7"). */
export function roadName(h: RoadHit): string {
  const e = h.edge;
  const k = hash32(e.id * 7919 + (h.highway ? 104729 : 0));
  if (h.highway || e.kind === 'highway') return `Highway ${1 + (k % 9)}`;
  if (e.kind === 'ramp') return 'the highway ramp';
  const name = STREET_NAMES[k % STREET_NAMES.length];
  if (e.kind === 'boulevard') return `${name} Boulevard`;
  if (e.kind === 'street4') return (k >> 8) % 3 === 0 ? `${ORD[(k >> 4) % ORD.length]} Avenue` : `${name} Avenue`;
  return `${name} Street`;
}

const DISTRICT: Record<string, string> = {
  downtown: 'downtown',
  residential: 'in the suburbs',
  beach: 'on the beach',
  park: 'in the park',
  hub: 'by the transit hub',
};

/** "on Coral Avenue" / "in the farmland" / "on the lake" / "downtown". */
export function placeLabel(ctx: GameContext, w: ChaosWhere): string {
  if (w.road) return `${w.road.highway ? 'on' : 'on'} ${roadName(w.road)}`;
  const x = w.position.x, z = w.position.z;
  if (w.water) return 'on the water';
  try {
    const b = CONFIG.world.cityBounds;
    const ax = x + ctx.origin.offset.x, az = z + ctx.origin.offset.z;
    if (b && ax > b.minX && ax < b.maxX && az > b.minZ && az < b.maxZ) {
      const d = DISTRICT[ctx.world.districtAt(x, z)];
      if (d) return d;
    }
  } catch {
    /* no districts */
  }
  try {
    const name = ctx.terrain?.regionAt?.(x, z)?.name;
    if (name) return /City|Sea|Lake/.test(name) ? `in ${name}` : `in the ${name.toLowerCase()}`;
  } catch {
    /* terrain not ready */
  }
  return 'nearby';
}

const ARROWS = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'];

/** Arrow from the camera's view direction toward a LOCAL point (↑ = straight ahead). */
export function arrowTo(ctx: GameContext, p: THREE.Vector3): string {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_w);
  const fa = Math.atan2(_w.x, _w.z);
  const ta = Math.atan2(p.x - cam.position.x, p.z - cam.position.z);
  let d = fa - ta; // positive = the point is to the right (yaw grows to the left)
  d = Math.atan2(Math.sin(d), Math.cos(d));
  const i = Math.round(d / (Math.PI / 4));
  return ARROWS[((i % 8) + 8) % 8];
}

// ─────────────────────────────── the placer ───────────────────────────────

export class Placer {
  readonly h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  /** Player position / velocity (LOCAL), camera forward (flat, unit). */
  readonly me = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  readonly fwd = new THREE.Vector3(0, 0, 1);
  flying = false;

  constructor(private ctx: GameContext) {}

  /** Refresh the player state (call before placing). */
  sample(): void {
    const { ctx } = this;
    let ok = false;
    try {
      ctx.control.handoff(this.h);
      ok = Number.isFinite(this.h.position.x);
    } catch {
      ok = false;
    }
    if (ok) {
      this.me.copy(this.h.position);
      this.vel.copy(this.h.velocity);
      this.flying = !this.h.grounded && this.h.agl > 50;
    } else {
      this.me.copy(ctx.engine.camera.position);
      this.vel.set(0, 0, 0);
      this.flying = false;
    }
    ctx.engine.camera.getWorldDirection(this.fwd);
    this.fwd.y = 0;
    if (this.fwd.lengthSq() < 1e-6) this.fwd.set(Math.sin(this.h.yaw), 0, Math.cos(this.h.yaw));
    this.fwd.normalize();
  }

  /** Fill `out` for a request. False when nothing fits (no road / no water in range). */
  place(req: PlaceRequest, out: ChaosWhere): boolean {
    this.sample();
    out.flying = this.flying;
    out.near = false;
    out.road = null;
    out.water = false;
    if (req.at) return this.placeAt(req, req.at, out);
    if (req.near && this.placeNear(req, out)) return true;
    const band = req.range ?? (this.flying ? CC.distanceFlying : CC.distance);
    const r0 = Math.max(band[0], 1), r1 = Math.max(band[1], r0 + 1);
    const minD = req.nearMiss ? 0 : CC.minPlayerDist;
    const roadKind = req.kind === 'road' || req.kind === 'street' || req.kind === 'highway';
    const half = ((CC.coneDeg * Math.PI) / 180) * 0.5;
    const fa = Math.atan2(this.fwd.x, this.fwd.z);
    if (roadKind) {
      // one scan of the road graphs: a random road point in the band (in the cone 70 % of the time)
      const cone = Math.random() < CC.coneShare;
      const lo = Math.max(r0, minD);
      if (sampleRoad(this.ctx, this.me, lo, r1, req.kind, cone ? fa : null, half, _hit, _rp) || (cone && sampleRoad(this.ctx, this.me, lo, r1, req.kind, null, half, _hit, _rp))) {
        this.fillRoad(out, _hit, _rp);
        return true;
      }
      return false;
    }
    const tries = req.kind === 'water' ? 14 : 8;
    for (let i = 0; i < tries; i++) {
      const a = Math.random() < CC.coneShare ? fa + rr(-half, half) : rr(-Math.PI, Math.PI);
      const d = r0 + (r1 - r0) * Math.pow(Math.random(), 1.25);
      const x = this.me.x + Math.sin(a) * d, z = this.me.z + Math.cos(a) * d;
      const w = waterAt(this.ctx, x, z);
      if (req.kind === 'water' && w === null) continue;
      if (req.kind === 'land' && w !== null) continue;
      out.position.set(x, w ?? groundAt(this.ctx, x, z), z);
      out.water = w !== null;
      this.finish(out);
      return true;
    }
    return false;
  }

  /** A fixed point (commands): snapped to its kind, no distance rules. */
  private placeAt(req: PlaceRequest, at: THREE.Vector3, out: ChaosWhere): boolean {
    const roadKind = req.kind === 'road' || req.kind === 'street' || req.kind === 'highway';
    if (roadKind) {
      let rd = nearestRoad(this.ctx, at.x, at.z, 400, req.kind, _hit, _rp);
      if (!Number.isFinite(rd) && req.kind !== 'road') rd = nearestRoad(this.ctx, at.x, at.z, 400, 'road', _hit, _rp);
      if (Number.isFinite(rd)) {
        this.fillRoad(out, _hit, _rp);
        return true;
      }
    }
    const w = waterAt(this.ctx, at.x, at.z);
    out.position.set(at.x, w ?? groundAt(this.ctx, at.x, at.z), at.z);
    out.water = w !== null;
    this.finish(out);
    return true;
  }

  /** Chaos favours you: the road ahead of your car (80–260 m), the ground ahead of your flight path. */
  private placeNear(req: PlaceRequest, out: ChaosWhere): boolean {
    const v = _v.set(this.vel.x, 0, this.vel.z);
    const speed = v.length();
    if (speed > 4) v.divideScalar(speed);
    else v.copy(this.fwd);
    const ahead = this.flying ? clamp(speed * 7, 300, 1400) : clamp(speed * 5.5, 90, 240);
    const x = this.me.x + v.x * ahead, z = this.me.z + v.z * ahead;
    const roadKind = req.kind === 'road' || req.kind === 'street' || req.kind === 'highway';
    if (roadKind) {
      const rd = nearestRoad(this.ctx, x, z, 160, req.kind === 'street' ? 'street' : 'road', _hit, _rp);
      if (!Number.isFinite(rd)) return false;
      const pd = nogcLen2(_rp.x - this.me.x, _rp.z - this.me.z);
      if (pd < (req.nearMiss ? 25 : CC.minPlayerDist + 20)) return false;
      this.fillRoad(out, _hit, _rp);
      out.near = true;
      return true;
    }
    const w = waterAt(this.ctx, x, z);
    if (req.kind === 'water' && w === null) return false;
    if (req.kind === 'land' && w !== null) return false;
    out.position.set(x, w ?? groundAt(this.ctx, x, z), z);
    out.water = w !== null;
    this.finish(out);
    out.near = true;
    return true;
  }

  private fillRoad(out: ChaosWhere, h: RoadHit, p: THREE.Vector3): void {
    out.road = copyRoad(h);
    out.position.copy(p);
    out.water = false;
    this.finish(out);
    // along the road, pointing away from the player (a chain walks away from you, a pileup faces your way)
    roadDir(h, out.dir);
    if (out.dir.x * (p.x - this.me.x) + out.dir.z * (p.z - this.me.z) < 0) out.dir.negate();
  }

  private finish(out: ChaosWhere): void {
    const dx = out.position.x - this.me.x, dz = out.position.z - this.me.z;
    out.dist = nogcLen2(dx, dz);
    if (!out.road) {
      if (out.dist > 0.5) out.dir.set(dx / out.dist, 0, dz / out.dist);
      else out.dir.copy(this.fwd);
    }
    out.label = placeLabel(this.ctx, out);
  }
}
