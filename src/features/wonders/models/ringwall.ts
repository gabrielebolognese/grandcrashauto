import * as THREE from 'three';
import { GeoBuilder, type V3 } from '../geo';
import { RINGWALL } from '../gen';
import type { GroundFn, ModelJob, SectionSpec, WonderModel } from '../model';
import type { StructureSite } from '../../structures/types';

/**
 * S01 · The ring wall: 600 m of brutal grey stone enclosing 12 km of land, 64 arcs (one shared geometry, each arc
 * on its own ground), crenellated top, a buttress per arc on the outside, a walkway ledge inside, and one gate arc
 * (a 260 m tall opening for the road) facing the site's gate. Arc frame: X = along the wall, Z = outward, Y = up.
 */

const STONE = 0x8f96a6;
const STONE2 = 0x7c8394;
const CAP = 0xa9b0be;
const GATE = 0x3a3530;
const FIRE = 0xffa040;
const UPV = new THREE.Vector3(0, 1, 0);

export function* buildRingWall(site: StructureSite, ground: GroundFn): ModelJob {
  const R = RINGWALL.radius;
  const H = RINGWALL.height;
  const T = RINGWALL.thick;
  const N = RINGWALL.arcs;
  const dA = (Math.PI * 2) / N;
  const SUB = 4;
  const skirt = 240;
  const gb = new GeoBuilder();
  /** Point of the arc frame: s = arc-length offset along the wall, r = radial offset (out +), y. */
  const P = (s: number, r: number, y: number): V3 => {
    const a = s / R;
    return [(R + r) * Math.sin(a), y, (R + r) * Math.cos(a) - R];
  };
  const half = (R * dA) / 2;
  const buildArc = (gate: boolean, far: boolean) => {
    gb.reset();
    gb.jitter = far ? 0 : 0.05;
    const sub = far ? 1 : SUB;
    const t0 = -T / 2, t1 = T / 2;
    // body: outer face, inner face, ends; the gate arc leaves an opening in the middle
    const spans: [number, number, number][] = gate ? [[-half, -130, 0], [130, half, 0], [-130, 130, 270]] : [[-half, half, 0]];
    for (const [sa, sb, yb] of spans) {
      const k = Math.max(1, Math.round((sub * (sb - sa)) / (2 * half)));
      for (let i = 0; i < k; i++) {
        const s0 = sa + ((sb - sa) * i) / k, s1 = sa + ((sb - sa) * (i + 1)) / k;
        const y0 = yb > 0 ? yb : -skirt;
        gb.color(i % 2 ? STONE : STONE2);
        gb.quad(P(s0, t1, y0), P(s1, t1, y0), P(s1, t1, H), P(s0, t1, H)); // outer (+Z)
        gb.quad(P(s1, t0, y0), P(s0, t0, y0), P(s0, t0, H), P(s1, t0, H)); // inner (−Z)
        gb.color(CAP).quad(P(s0, t0, H), P(s0, t1, H), P(s1, t1, H), P(s1, t0, H)); // top
        if (yb > 0) gb.color(GATE).quad(P(s0, t0, yb), P(s1, t0, yb), P(s1, t1, yb), P(s0, t1, yb)); // gate lintel underside
      }
      // end caps of each span (the gate's jambs too)
      gb.color(STONE2);
      const y0 = yb > 0 ? yb : -skirt;
      gb.quad(P(sa, t0, y0), P(sa, t1, y0), P(sa, t1, H), P(sa, t0, H)); // −X end
      gb.quad(P(sb, t1, y0), P(sb, t0, y0), P(sb, t0, H), P(sb, t1, H)); // +X end
    }
    if (!far) {
      // crenellations
      gb.color(CAP);
      const merl = gate ? 9 : 12;
      for (let i = 0; i < merl; i++) {
        const sc = -half + (2 * half * (i + 0.5)) / merl;
        const c = P(sc, T * 0.35, H + 14);
        gb.box(c[0], c[1], c[2], (half / merl) * 0.55, 14, T * 0.12, sc / R);
        const c2 = P(sc, -T * 0.35, H + 10);
        gb.box(c2[0], c2[1], c2[2], (half / merl) * 0.55, 10, T * 0.1, sc / R);
      }
      // the outer buttress (stepped)
      gb.color(STONE);
      if (!gate) {
        for (const [r0, w, h] of [[T / 2 + 30, 40, H * 0.85], [T / 2 + 70, 34, H * 0.55], [T / 2 + 105, 28, H * 0.28]] as const) {
          const c = P(0, r0 - 20, (h - skirt) / 2);
          gb.box(c[0], c[1], c[2], w, (h + skirt) / 2, 22);
        }
      } else {
        // gate towers + braziers
        for (const sd of [-1, 1]) {
          const c = P(sd * 175, 0, (H + 80 - skirt) / 2);
          gb.color(STONE2).box(c[0], c[1], c[2], 45, (H + 80 + skirt) / 2, T * 0.75, (sd * 175) / R);
          const f = P(sd * 175, T * 0.75 + 4, H * 0.55);
          gb.color(FIRE).material(1, 0).box(f[0], f[1], f[2], 14, 10, 3, (sd * 175) / R);
          gb.material(0, 0);
        }
      }
      // inner walkway ledge
      gb.color(CAP);
      gb.quad(P(-half, -T / 2 - 18, H * 0.62), P(-half, -T / 2, H * 0.62), P(half, -T / 2, H * 0.62), P(half, -T / 2 - 18, H * 0.62));
    }
    return gb.build();
  };
  const geos = [buildArc(false, false), buildArc(false, true), buildArc(true, false), buildArc(true, true)];
  yield;
  const sections: SectionSpec[] = [];
  // the gate arc faces the site's gate (viewpoint)
  let gateA = site.yaw;
  if (site.gate) gateA = Math.atan2(site.gate.ax - site.ax, site.gate.az - site.az);
  const gateK = ((Math.round(gateA / dA) % N) + N) % N;
  for (let k = 0; k < N; k++) {
    const a = k * dA;
    const sx = Math.sin(a), sz = Math.cos(a);
    // the arc's foot: the lowest ground under its middle and its ends (no floating ends on slopes)
    let gy = Infinity;
    for (const o of [-0.45, 0, 0.45]) {
      const b = a + o * dA;
      gy = Math.min(gy, ground(site.ax + Math.sin(b) * R, site.az + Math.cos(b) * R));
    }
    const isGate = k === gateK;
    sections.push({
      pos: new THREE.Vector3(sx * R, gy - site.ay - 8, sz * R),
      quat: new THREE.Quaternion().setFromAxisAngle(UPV, a),
      boxOff: new THREE.Vector3(0, (H - skirt) / 2 + 60, 0), half: new THREE.Vector3(half, (H + skirt) / 2 - 60, T / 2 + 10),
      geo: isGate ? [2, 3] : [0, 1], hp: isGate ? 2500 : 4000, mass: (2 * half * H * T * 2.4) / 1e6, material: 'stone',
      role: isGate ? 'gate' : 'body', rests: [-1], group: k,
    });
    if (k % 4 === 3) yield; // 3 terrain heights per arc: keep a slice well under a millisecond
  }
  const ga = gateK * dA;
  const model: WonderModel = {
    kind: 'ringwall', site, geos, sections,
    radius: R + T + 150, height: H,
    aim: new THREE.Vector3(Math.sin(ga) * R, H * 0.6, Math.cos(ga) * R),
    data: { arcs: N, gate: gateK },
  };
  return model;
}
