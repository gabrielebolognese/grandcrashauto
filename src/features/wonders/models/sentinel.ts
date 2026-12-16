import * as THREE from 'three';
import { GeoBuilder, type V3 } from '../geo';
import { SENTINEL, sentinelGroup } from '../gen';
import type { GroundFn, ModelJob, SectionRole, SectionSpec, WonderModel } from '../model';
import type { StructureSite } from '../../structures/types';
import { len2 } from '../../../core/math';

/**
 * S01 · The Sentinels: original hooded, robed stone colossi (1.2 km standing, ~0.9 km kneeling), 1–3 per site,
 * each 9 sections: plinth, lower robe, upper robe (sash), torso, two sleeved arms (hands clasped in front), neck,
 * the pointed hood with its shadowed face, and the eyes (amber glow; they flare when the Sentinel wakes).
 * Lathes and tubes, faceted, folds in the robe. Built in each statue's frame (front = +Z), standing on its own ground.
 */

const STONE = 0x9d978a;
const STONE2 = 0x8c8679;
const MOSS = 0x7d8a6a;
const SASH = 0xb39a6a;
const DARK = 0x26221e;
const EYE = 0xffa640;
const UPV = new THREE.Vector3(0, 1, 0);

/** Tube along a polyline (points in the section frame), radius per point, `sides` facets. */
function tube(gb: GeoBuilder, pts: V3[], radii: number[], sides: number, capA = true, capB = true): void {
  const rings: V3[][] = [];
  const d = new THREE.Vector3();
  const u = new THREE.Vector3();
  const w = new THREE.Vector3();
  for (let k = 0; k < pts.length; k++) {
    const a = pts[Math.max(0, k - 1)], b = pts[Math.min(pts.length - 1, k + 1)];
    d.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]).normalize();
    u.set(0, 1, 0);
    if (Math.abs(d.dot(u)) > 0.9) u.set(1, 0, 0);
    w.crossVectors(d, u).normalize();
    u.crossVectors(w, d).normalize();
    const ring: V3[] = [];
    for (let i = 0; i < sides; i++) {
      const ph = (i / sides) * Math.PI * 2;
      const c = Math.cos(ph) * radii[k], s = Math.sin(ph) * radii[k];
      ring.push([pts[k][0] + u.x * c + w.x * s, pts[k][1] + u.y * c + w.y * s, pts[k][2] + u.z * c + w.z * s]);
    }
    rings.push(ring);
  }
  gb.loft(rings, capA, capB);
}

/** Robe-like lathe with folds: radius per [r, y] profile point, ellipse sx/sz, fold depth. */
function robe(gb: GeoBuilder, prof: [number, number][], sides: number, sx: number, sz: number, fold: number, oy: number): void {
  const rings: V3[][] = [];
  for (const [r, y] of prof) {
    const ring: V3[] = [];
    for (let i = 0; i < sides; i++) {
      const a = -(i / sides) * Math.PI * 2;
      const rr = r * (1 + (i % 2 ? -fold : fold));
      ring.push([Math.cos(a) * rr * sx, y + oy, Math.sin(a) * rr * sz]);
    }
    rings.push(ring);
  }
  gb.loft(rings, prof[0][0] > 0, prof[prof.length - 1][0] > 0);
}

interface Part {
  role: SectionRole;
  /** Section centre in the statue frame. */
  c: [number, number, number];
  build(gb: GeoBuilder, far: boolean, L: (x: number, y: number, z: number) => V3): void;
  hp: number;
  rests: number[];
  noPart?: boolean;
  noCollider?: boolean;
  tint?: number;
}

function partsOf(kneel: boolean): Part[] {
  const H = SENTINEL.height;
  const drop = kneel ? 240 : 0; // the kneeling body sits lower
  const yW = 430 - drop; // waist base
  const parts: Part[] = [];
  // 0 plinth
  parts.push({
    role: 'base', c: [0, -20, 0], hp: 7000, rests: [-1],
    build(gb, far, L) {
      gb.color(STONE2, 0.9);
      const steps: [number, number, number][] = far ? [[-130, 50, 190]] : [[-130, 0, 190], [0, 26, 176], [26, 50, 158]];
      for (const [y0, y1, r] of steps) {
        const ring = (y: number): V3[] => Array.from({ length: 8 }, (_, i) => {
          const a = -(i / 8) * Math.PI * 2 + Math.PI / 8;
          return L(Math.cos(a) * r, y, Math.sin(a) * r);
        });
        gb.loft([ring(y0), ring(y1)], false, true);
      }
    },
  });
  // 1 lower robe (standing: a long flared skirt; kneeling: the knees, a wide low mound)
  parts.push({
    role: 'body', c: kneel ? [0, 170, 30] : [0, 240, 0], hp: 4500, rests: [0],
    build(gb, far, L) {
      gb.color(STONE);
      const sides = far ? 8 : 16;
      const prof: [number, number][] = kneel ? [[175, 50], [182, 105], [150, 160], [118, yW]] : [[145, 50], [138, 160], [115, 320], [98, yW]];
      robe(gb, prof.map(([r, y]) => [r, y]), sides, 1, kneel ? 1.35 : 1, far ? 0 : 0.06, 0);
      // re-centre (robe() writes statue-frame coords)
      const p = gb.pos;
      const c = this.c;
      for (let k = 0; k < p.length; k += 3) {
        p[k] -= c[0];
        p[k + 1] -= c[1];
        p[k + 2] -= c[2];
      }
      void L;
    },
  });
  // 2 upper robe with a sash
  parts.push({
    role: 'body', c: [0, yW + 105, 0], hp: 3500, rests: [1],
    build(gb, far, L) {
      const c = this.c;
      const start = gb.pos.length;
      gb.color(STONE);
      robe(gb, [[98, yW], [90, yW + 140], [92, yW + 210]], far ? 8 : 14, 1.12, 0.92, far ? 0 : 0.045, 0);
      if (!far) {
        gb.color(SASH);
        robe(gb, [[96, yW + 150], [97, yW + 185]], 14, 1.15, 0.95, 0, 0);
      }
      const p = gb.pos;
      for (let k = start; k < p.length; k += 3) {
        p[k] -= c[0];
        p[k + 1] -= c[1];
        p[k + 2] -= c[2];
      }
      void L;
    },
  });
  // 3 torso: broad shoulders, elliptical
  const yT = yW + 210;
  parts.push({
    role: 'body', c: [0, yT + 120, 0], hp: 3000, rests: [2],
    build(gb, far, L) {
      const c = this.c;
      const start = gb.pos.length;
      gb.color(STONE);
      robe(gb, [[92, yT], [100, yT + 120], [112, yT + 200], [70, yT + 245], [38, yT + 250]], far ? 8 : 14, 1.32, 0.78, far ? 0 : 0.03, 0);
      const p = gb.pos;
      for (let k = start; k < p.length; k += 3) {
        p[k] -= c[0];
        p[k + 1] -= c[1];
        p[k + 2] -= c[2];
      }
      void L;
    },
  });
  // 4 / 5 arms: shoulder → elbow → clasped hands in front of the waist
  for (const side of [1, -1]) {
    const sh: [number, number, number] = [side * 140, yT + 205, 0];
    const el: [number, number, number] = [side * 150, yT + 20, 40];
    const hd: [number, number, number] = [side * 26, yW + 120, 118];
    const c: [number, number, number] = [(sh[0] + el[0] + hd[0]) / 3, (sh[1] + el[1] + hd[1]) / 3, (sh[2] + el[2] + hd[2]) / 3];
    parts.push({
      role: 'arm', c, hp: 1600, rests: [3],
      build(gb, far, L) {
        gb.color(STONE2);
        const pts = [L(...sh), L(...el), L(hd[0] * 1.6, hd[1] + 10, hd[2] - 20), L(...hd)];
        tube(gb, pts, [52, 46, 60, 64], far ? 5 : 9); // the sleeve widens at the cuff
        if (!far && side === 1) {
          gb.color(STONE, 1.05);
          gb.box(...L(0, yW + 118, 128), 46, 40, 34); // the clasped hands
        }
      },
    });
  }
  // 6 neck (the weak point)
  const yN = yT + 245;
  parts.push({
    role: 'neck', c: [0, yN + 30, 6], hp: 380, rests: [3],
    build(gb, far, L) {
      gb.color(STONE2);
      tube(gb, [L(0, yN - 10, 0), L(0, yN + 70, 12)], [44, 40], far ? 5 : 8);
    },
  });
  // 7 hood (the head)
  const yH = yN + 40;
  const top = H - drop;
  parts.push({
    role: 'head', c: [0, (yH + top) / 2, 10], hp: 900, rests: [6],
    build(gb, far, L) {
      const c = this.c;
      const start = gb.pos.length;
      gb.color(MOSS);
      robe(gb, [[112, yH], [118, yH + 70], [104, yH + 150], [70, yH + 215], [30, top - 12], [0, top]], far ? 7 : 13, 1, 1.08, far ? 0 : 0.035, 0);
      const p = gb.pos;
      for (let k = start; k < p.length; k += 3) {
        p[k] -= c[0];
        p[k + 1] -= c[1];
        p[k + 2] -= c[2];
      }
      if (!far) {
        // the shadowed face inside the hood opening
        gb.color(DARK);
        gb.box(...L(0, yH + 95, 96), 58, 62, 18);
      }
    },
  });
  // 8 eyes (glow; visual only, ride the head)
  parts.push({
    role: 'eyes', c: [0, yH + 105, 118], hp: 1, rests: [7], noPart: true, noCollider: true, tint: 0x4a3a2a,
    build(gb, _far, L) {
      gb.color(EYE).material(1, 0);
      gb.box(...L(-22, yH + 105, 116), 11, 7, 4);
      gb.box(...L(22, yH + 105, 116), 11, 7, 4);
      gb.material(0, 0);
    },
  });
  return parts;
}

export function* buildSentinels(site: StructureSite, ground: GroundFn): ModelJob {
  const geos: THREE.BufferGeometry[] = [];
  const sections: SectionSpec[] = [];
  const gb = new GeoBuilder();
  const group = sentinelGroup(site.seed);
  const yaw0 = site.yaw;
  const rx = Math.cos(yaw0), rz = -Math.sin(yaw0);
  const fx = Math.sin(yaw0), fz = Math.cos(yaw0);
  let top = 0;
  let maxR = 0;
  for (let gi = 0; gi < group.length; gi++) {
    const st = group[gi];
    const ox = rx * st.u + fx * st.v, oz = rz * st.u + fz * st.v;
    const gy = ground(site.ax + ox, site.az + oz) - site.ay - 6;
    const q = new THREE.Quaternion().setFromAxisAngle(UPV, yaw0 + st.turn);
    const parts = partsOf(st.kneel);
    const base = sections.length;
    for (const part of parts) {
      const c = part.c;
      const L = (x: number, y: number, z: number): V3 => [x - c[0], y - c[1], z - c[2]];
      gb.reset();
      gb.jitter = 0.06;
      part.build.call(part, gb, false, L);
      const mid = gb.build();
      gb.reset();
      gb.jitter = 0;
      part.build.call(part, gb, true, L);
      const far = gb.build();
      geos.push(mid, far);
      const bb = mid.boundingBox!;
      const boxOff = new THREE.Vector3().addVectors(bb.min, bb.max).multiplyScalar(0.5);
      const half = new THREE.Vector3().subVectors(bb.max, bb.min).multiplyScalar(0.5);
      // body boxes hug the lathe (a box around a cone overshoots at the corners)
      if (part.role === 'body' || part.role === 'head') half.multiply(new THREE.Vector3(0.82, 1, 0.82));
      const pos = new THREE.Vector3(c[0], c[1], c[2]).applyQuaternion(q).add(new THREE.Vector3(ox, gy, oz));
      top = Math.max(top, gy + bb.max.y + c[1]);
      sections.push({
        pos, quat: q.clone(), boxOff, half,
        geo: [geos.length - 2, geos.length - 1],
        hp: part.hp, mass: (half.x * half.y * half.z * 8 * 0.6 * 2.4) / 1e6, material: 'stone', role: part.role,
        noPart: part.noPart, noCollider: part.noCollider, tint: part.tint,
        rests: part.rests.map((r) => (r < 0 ? -1 : base + r)),
        group: gi,
      });
      yield;
    }
    maxR = Math.max(maxR, len2(ox, oz) + SENTINEL.plinthR);
  }
  const mid = group[Math.floor(group.length / 2)];
  const chest = sections.find((s) => s.group === Math.floor(group.length / 2) && s.role === 'neck');
  const model: WonderModel = {
    kind: 'sentinel', site, geos, sections,
    radius: maxR + 60, height: top,
    aim: chest ? chest.pos.clone().setY(chest.pos.y - (mid.kneel ? 120 : 160)) : new THREE.Vector3(0, top * 0.6, 0),
    data: { statues: group.length },
  };
  return model;
}
