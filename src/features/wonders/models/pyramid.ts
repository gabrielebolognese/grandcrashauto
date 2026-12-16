import * as THREE from 'three';
import { GeoBuilder, type V3 } from '../geo';
import { PYRAMID } from '../gen';
import type { ModelJob, SectionSpec, WonderModel } from '../model';
import type { StructureSite } from '../../structures/types';

/**
 * S01 · The pyramid: 3 km tall on a 4.2 km base, five stepped tiers, each tier cut into four wedges (one per face,
 * split along the diagonals) = 20 sections, + a gold capstone that glows at dusk. Every face carries a central
 * staircase. A broken wedge drops the column of wedges above it on that face (they peel away outward); the core
 * shows darker where a wedge is gone. Mid LOD: stepped courses + stairs; far LOD: the plain wedge.
 */

const SAND = 0xd9c39a;
const SAND2 = 0xcbb287;
const STAIR = 0xe8d6b0;
const CORE = 0x8a7860;
const GOLD = 0xffcf5a;
const DOOR = 0x2a2018;

const UPV = new THREE.Vector3(0, 1, 0);

/** Half-size of the pyramid at height y (m): straight 45°-ish sides with a terrace at each tier top. */
function halfAt(y: number): number {
  const H = PYRAMID.height;
  return (PYRAMID.side / 2) * (1 - y / H);
}

export function* buildPyramid(site: StructureSite): ModelJob {
  const H = PYRAMID.height;
  const T = PYRAMID.tiers;
  const cap = 160; // capstone height
  const geos: THREE.BufferGeometry[] = [];
  const sections: SectionSpec[] = [];
  const qYaw = new THREE.Quaternion().setFromAxisAngle(UPV, site.yaw);
  const gb = new GeoBuilder();
  const tierH = (H - cap) / T;
  const terrace = 55;
  // face f: outward normal direction in the local (unrotated) frame: 0 = +Z (front), 1 = +X, 2 = −Z, 3 = −X
  const N = [[0, 1], [1, 0], [0, -1], [-1, 0]] as const;
  for (let t = 0; t < T; t++) {
    const y0 = t * tierH - (t === 0 ? 140 : 0); // the first tier is buried a little (uneven ground)
    const y1 = (t + 1) * tierH;
    const h0 = halfAt(Math.max(0, y0)) + (t === 0 ? 60 : 0);
    const h1 = halfAt(y1) + terrace * 0.5;
    const hTop = halfAt(y1) - terrace * 0.5; // the next tier starts inset (the terrace)
    for (let f = 0; f < 4; f++) {
      const [nx, nz] = N[f];
      // tangent along the face (counter-clockwise seen from above)
      const tx = -nz, tz = nx;
      // section frame: origin at the wedge centroid (mid height, 1/2 out from the axis), yaw so +Z = outward
      const cy = (y0 + y1) / 2;
      const cr = (h0 + h1) / 2 * 0.5;
      const C = new THREE.Vector3(nx * cr, cy, nz * cr);
      const toL = (x: number, y: number, z: number): V3 => [x - C.x, y - C.y, z - C.z];
      const P = (u: number, y: number, s: number): V3 => toL(nx * u + tx * s, y, nz * u + tz * s); // u = out, s = along
      // ── mid LOD ──
      gb.reset();
      gb.jitter = 0.05;
      // stepped outer face: K courses (riser + tread), the outer edge follows the slope
      const K = 10;
      const stairW = Math.min(160, h1 * 0.18);
      for (let k = 0; k < K; k++) {
        const ya = y0 + ((y1 - y0) * k) / K;
        const yb = y0 + ((y1 - y0) * (k + 1)) / K;
        const ha = h0 + ((h1 - h0) * k) / K;
        const hb = h0 + ((h1 - h0) * (k + 1)) / K;
        gb.color(k % 2 ? SAND : SAND2);
        // riser at ha from ya to yb, spanning the face between the diagonals (s from -ha to ha)
        gb.quad(P(ha, ya, ha), P(ha, ya, -ha), P(ha, yb, -ha), P(ha, yb, ha));
        // tread at yb from ha inward to hb (a trapezoid between the diagonals)
        gb.quad(P(ha, yb, ha), P(ha, yb, -ha), P(hb, yb, -hb), P(hb, yb, hb));
      }
      // terrace on top of the tier: from h1 inward to hTop (top tier: up to the capstone)
      gb.color(SAND2, 1.05);
      const hIn = t === T - 1 ? 1 : hTop;
      gb.quad(P(h1, y1, h1), P(h1, y1, -h1), P(hIn, y1, -hIn), P(hIn, y1, hIn));
      // central staircase: a raised ramp of fine steps up the middle of the face
      gb.color(STAIR);
      const steps = 18;
      for (let k = 0; k < steps; k++) {
        const ya = y0 + ((y1 - y0) * k) / steps;
        const yb = y0 + ((y1 - y0) * (k + 1)) / steps;
        const ua = h0 + ((h1 - h0) * k) / steps + 14;
        const ub = h0 + ((h1 - h0) * (k + 1)) / steps + 14;
        gb.quad(P(ua, ya, -stairW), P(ua, yb, -stairW), P(ua, yb, stairW), P(ua, ya, stairW)); // riser (facing out)
        gb.quad(P(ua, yb, stairW), P(ua, yb, -stairW), P(ub, yb, -stairW), P(ub, yb, stairW)); // tread
      }
      // stair side walls
      gb.color(SAND2, 0.9);
      for (const sd of [-1, 1]) {
        const s0 = sd * stairW;
        const a0 = P(h0 - 4, y0, s0), a1 = P(h1 - 4, y1, s0), b0 = P(h0 + 16, y0, s0), b1 = P(h1 + 16, y1, s0);
        if (sd > 0) gb.quad(a0, b0, b1, a1);
        else gb.quad(b0, a0, a1, b1);
      }
      // the doorway on the ground tier of the front face (glows at night)
      if (t === 0 && f === 0) {
        gb.color(DOOR).material(0.15, 0);
        gb.box(...P(h0 + 18, Math.max(0, y0) + 60, 0), 70, 60, 22, 0);
        gb.color(GOLD).material(1, 0.6);
        gb.box(...P(h0 + 41.5, Math.max(0, y0) + 58, 0), 44, 46, 1.5, 0);
        gb.material(0, 0);
      }
      // the core faces (the diagonal planes) + bottom: seen only when a wedge is gone
      gb.color(CORE);
      const cA0 = P(0, y0, 0), cA1 = P(0, y1, 0);
      gb.quad(cA0, P(h0, y0, h0), P(h1, y1, h1), cA1);
      gb.quad(cA0, cA1, P(h1, y1, -h1), P(h0, y0, -h0));
      gb.tri(cA0, P(h0, y0, -h0), P(h0, y0, h0));
      const mid = gb.build();
      // ── far LOD: the plain wedge (sloped face + top + core) ──
      gb.reset();
      gb.jitter = 0;
      gb.color(SAND);
      gb.quad(P(h0, y0, h0), P(h0, y0, -h0), P(h1, y1, -h1), P(h1, y1, h1));
      gb.quad(P(h1, y1, h1), P(h1, y1, -h1), P(hIn, y1, -hIn), P(hIn, y1, hIn));
      gb.color(CORE);
      gb.quad(cA0, P(h0, y0, h0), P(h1, y1, h1), cA1);
      gb.quad(cA0, cA1, P(h1, y1, -h1), P(h0, y0, -h0));
      const far = gb.build();
      geos.push(mid, far);
      const bb = mid.boundingBox!;
      const boxOff = new THREE.Vector3().addVectors(bb.min, bb.max).multiplyScalar(0.5);
      const half = new THREE.Vector3().subVectors(bb.max, bb.min).multiplyScalar(0.5);
      // the wedge is a triangle in plan: an exact convex hull for the collider + D01 part
      const hp = [P(0, y0, 0), P(h0, y0, h0), P(h0, y0, -h0), P(0, y1, 0), P(h1, y1, h1), P(h1, y1, -h1)];
      const hull = new Float32Array(hp.flat());
      const vol = (y1 - y0) * (h0 * h0 + h1 * h1) * 0.5;
      sections.push({
        pos: C.clone().applyQuaternion(qYaw),
        quat: qYaw.clone(),
        boxOff, half, hull,
        geo: [geos.length - 2, geos.length - 1],
        hp: Math.round(2600 + 1500 * (T - 1 - t)),
        mass: (vol * 2.2) / 1e6,
        material: 'stone',
        role: 'body',
        rests: t === 0 ? [-1] : [(t - 1) * 4 + f],
        group: f,
      });
      yield;
    }
  }
  // capstone: gold, glowing at dusk
  {
    const y0 = H - cap;
    const C = new THREE.Vector3(0, y0 + cap * 0.35, 0);
    gb.reset();
    gb.jitter = 0.02;
    gb.color(GOLD).material(0.55, 0.85);
    const h = halfAt(y0) + 6;
    const ring0: V3[] = [[-h, y0 - C.y, -h], [-h, y0 - C.y, h], [h, y0 - C.y, h], [h, y0 - C.y, -h]];
    const ring1: V3[] = [[-0.5, H - C.y, -0.5], [-0.5, H - C.y, 0.5], [0.5, H - C.y, 0.5], [0.5, H - C.y, -0.5]];
    gb.loft([ring0, ring1], true, false);
    const mid = gb.build();
    gb.reset();
    gb.color(GOLD).material(0.55, 0.85);
    gb.loft([ring0, ring1], false, false);
    const far = gb.build();
    gb.material(0, 0);
    geos.push(mid, far);
    sections.push({
      pos: C.clone().applyQuaternion(qYaw), quat: qYaw.clone(),
      boxOff: new THREE.Vector3(0, cap * 0.15, 0), half: new THREE.Vector3(h * 0.7, cap * 0.5, h * 0.7),
      geo: [geos.length - 2, geos.length - 1], hp: 500, mass: 0.05, material: 'metal', role: 'keystone',
      rests: [(T - 1) * 4, (T - 1) * 4 + 1, (T - 1) * 4 + 2, (T - 1) * 4 + 3],
    });
  }
  const model: WonderModel = {
    kind: 'pyramid', site, geos, sections,
    radius: PYRAMID.side * 0.72, height: H,
    aim: new THREE.Vector3(0, H * 0.6, 0),
    data: {},
  };
  return model;
}
