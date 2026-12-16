import * as THREE from 'three';
import type { SurfaceMaterial } from '../../core/Physics';
import type { LinkDef, StructureKind } from '../collapse/types';
import type { DamageMaterial } from '../damage/types';
import type { Chalet, ResortSite } from '../../terrain/gen/alpineSites';
import { CFG } from './config';
import { COL, gable, ridgeOf, type Plan } from './plan';

/** A collider of a segment (LOCAL centre, half extents, rotation). */
export interface ColPlan {
  hx: number;
  hy: number;
  hz: number;
  p: THREE.Vector3;
  q: THREE.Quaternion;
  kind: 'building' | 'road';
  mat: SurfaceMaterial;
}
/** One D03 segment: LOCAL box + the batch instances riding it + its colliders. */
export interface SegPlan {
  center: THREE.Vector3;
  half: THREE.Vector3;
  quat: THREE.Quaternion;
  ids: number[];
  mass: number;
  hp: number;
  material: DamageMaterial;
  cols: ColPlan[];
}
export interface StructPlan {
  name: string;
  kind: StructureKind;
  segs: SegPlan[];
  links: LinkDef[];
  /** What it is (moments, commands). */
  tag: 'chalet' | 'hotel' | 'jump' | 'pylon' | 'station';
  /** Pylon index (cable car) or −1. */
  idx: number;
  stageDelay?: [number, number];
}

const UP = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion();

/** The ground under a point (relative to the anchor in, relative height out). */
export type GroundFn = (rx: number, rz: number) => number;

export function seg(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw: number, anchor: THREE.Vector3, ids: number[], mass: number, hp: number, material: DamageMaterial, colKind: 'building' | 'road' = 'building', colMat: SurfaceMaterial = 'wood'): SegPlan {
  const q = new THREE.Quaternion().setFromAxisAngle(UP, yaw);
  const p = new THREE.Vector3(cx + anchor.x, cy + anchor.y, cz + anchor.z);
  return { center: p, half: new THREE.Vector3(hx, hy, hz), quat: q, ids, mass, hp, material, cols: [{ hx, hy, hz, p: p.clone(), q: q.clone(), kind: colKind, mat: colMat }] };
}

/** Chalet storey heights: the stone ground floor, then timber storeys. */
const GROUND_H = 2.6;

/**
 * The village of a resort into the plan: chalets (2 segments: walls + roof), hotels (a segment per floor + the roof),
 * street lamps (static). `rel(ax, az)` → anchor-relative x/z; `ground` → anchor-relative ground y. Skips buildings
 * standing on a road or in water (`skip`).
 */
export function planVillage(P: Plan, site: ResortSite, anchorAbs: { x: number; y: number; z: number }, anchor: THREE.Vector3, ground: GroundFn, skip: (rx: number, rz: number) => boolean, low: boolean, out: StructPlan[]): number {
  const snowy = site.y > 1650;
  let n = 0;
  for (let ci = 0; ci < site.chalets.length; ci++) {
    const c = site.chalets[ci];
    const rx = c.x - anchorAbs.x;
    const rz = c.z - anchorAbs.z;
    if (skip(rx, rz)) continue;
    // ground under the corners: the floor sits on the middle, the stone plinth reaches below the lowest corner
    const sn = Math.sin(c.yaw), cs = Math.cos(c.yaw);
    let lo = 1e9, hi = -1e9;
    for (let k = 0; k < 4; k++) {
      const a = (k & 1 ? 1 : -1) * c.w * 0.5;
      const b = (k & 2 ? 1 : -1) * c.d * 0.5;
      const g = ground(rx + a * cs + b * sn, rz - a * sn + b * cs);
      lo = Math.min(lo, g);
      hi = Math.max(hi, g);
    }
    if (!(hi - lo < 14)) continue;
    const fy = (lo + hi) / 2 + 0.25;
    const drop = fy - lo + 1.2;
    if (c.hotel) hotel(P, c, rx, fy, rz, drop, anchor, snowy, low, out, ci);
    else chalet(P, c, rx, fy, rz, drop, anchor, snowy, low, out, ci);
    n++;
  }
  if (!low) lamps(P, site, anchorAbs, ground, skip);
  return n;
}

function chalet(P: Plan, c: Chalet, rx: number, fy: number, rz: number, drop: number, anchor: THREE.Vector3, snowy: boolean, low: boolean, out: StructPlan[], ci: number): void {
  const k = P.kit;
  const S = CFG.chalet.storey;
  const hw = c.w / 2, hd = c.d / 2;
  const top = GROUND_H + (c.floors - 1) * S;
  const t = c.tone & 3;
  // ── walls (segment 0)
  k.at(rx, fy, rz, c.yaw);
  k.box(0, (GROUND_H - drop) / 2, 0, hw, (GROUND_H + drop) / 2, hd, COL.stone);
  k.box(0, GROUND_H + (top - GROUND_H) / 2, 0, hw - 0.12, (top - GROUND_H) / 2, hd - 0.12, COL.wood[t]);
  // corner posts (dark)
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) k.box(sx * (hw - 0.1), GROUND_H + (top - GROUND_H) / 2, sz * (hd - 0.1), 0.16, (top - GROUND_H) / 2, 0.16, COL.woodDark);
  const nWin = c.w > 11.5 ? 3 : 2;
  for (let f = 0; f < c.floors; f++) {
    const y = f === 0 ? 1.45 : GROUND_H + (f - 1) * S + 1.4;
    for (let w = 0; w < nWin; w++) {
      const x = (w - (nWin - 1) / 2) * (c.w / (nWin + 0.4));
      if (f === 0 && w === 0) {
        k.box(x, 1.05, hd + 0.05, 0.6, 1.05, 0.06, COL.woodDark); // the door
        continue;
      }
      k.box(x, y, hd + 0.05, 0.55, 0.6, 0.05, COL.window, 0.5);
      if (!low) {
        k.box(x - 0.86, y, hd + 0.07, 0.26, 0.62, 0.04, COL.shutter[t]);
        k.box(x + 0.86, y, hd + 0.07, 0.26, 0.62, 0.04, COL.shutter[t]);
      }
      // back windows
      k.box(x, y, -hd - 0.05, 0.5, 0.55, 0.05, COL.window, 0.4);
    }
    for (const sx of [-1, 1]) for (const z of [-hd * 0.45, hd * 0.45]) k.box(sx * (hw + 0.05), y, z, 0.05, 0.55, 0.5, COL.window, 0.4);
    // a balcony across the front of every timber storey
    if (f > 0 && !low) {
      const by = GROUND_H + (f - 1) * S;
      k.box(0, by - 0.05, hd + 0.75, hw + 0.25, 0.1, 0.75, COL.woodDark);
      k.box(0, by + 0.5, hd + 1.45, hw + 0.25, 0.42, 0.05, COL.woodDark);
      k.box(0, by + 1.0, hd + 1.5, hw, 0.13, 0.1, COL.flower);
    }
  }
  k.pop();
  const idWalls = P.piece();
  // ── roof (segment 1)
  k.at(rx, fy, rz, c.yaw);
  gable(k, hw, hd, top, 24, 1.15, 0.28, COL.roof[t], COL.woodDark, COL.wood[t], snowy);
  const ridge = ridgeOf(hw, top, 24);
  k.box(-hw * 0.45, ridge - 0.6, -hd * 0.35, 0.45, 1.6, 0.45, COL.stone);
  k.pop();
  const idRoof = P.piece();
  const yaw = c.yaw;
  const wallH = (top + drop) / 2;
  const s0 = seg(rx, fy - drop + wallH, rz, hw, wallH, hd, yaw, anchor, [idWalls], c.w * c.d * top * 180, CFG.chalet.hp, 'wood');
  const rh = (ridge - top) / 2 + 0.3;
  const s1 = seg(rx, fy + top + rh, rz, hw + 0.6, rh, hd + 0.6, yaw, anchor, [idRoof], c.w * c.d * 260, CFG.chalet.hp * 0.6, 'wood');
  out.push({ name: `chalet ${ci}`, kind: 'building', tag: 'chalet', idx: -1, segs: [s0, s1], links: [{ a: -1, b: 0, strength: 1 }, { a: 0, b: 1, strength: 1 }] });
}

function hotel(P: Plan, c: Chalet, rx: number, fy: number, rz: number, drop: number, anchor: THREE.Vector3, snowy: boolean, low: boolean, out: StructPlan[], ci: number): void {
  const k = P.kit;
  const FH = 3.2;
  const hw = c.w / 2, hd = c.d / 2;
  const segs = [];
  const links: LinkDef[] = [];
  for (let f = 0; f < c.floors; f++) {
    const y0 = f * FH;
    k.at(rx, fy, rz, c.yaw);
    if (f === 0) {
      k.box(0, (FH - drop) / 2, 0, hw, (FH + drop) / 2, hd, COL.stone);
      // lobby glass across the front + the entrance canopy
      k.box(0, 1.6, hd + 0.06, hw * 0.7, 1.15, 0.06, COL.window, 0.7);
      if (!low) k.box(0, 2.95, hd + 1.6, 4.5, 0.14, 1.6, COL.woodDark);
    } else {
      k.box(0, y0 + FH / 2, 0, hw - 0.1, FH / 2, hd - 0.1, COL.stucco);
      const nw = 9;
      for (let w = 0; w < nw; w++) {
        const x = (w - (nw - 1) / 2) * (c.w / nw);
        k.box(x, y0 + 1.55, hd + 0.05, 0.7, 0.75, 0.05, COL.window, 0.45);
        k.box(x, y0 + 1.55, -hd - 0.05, 0.7, 0.75, 0.05, COL.window, 0.35);
      }
      if (!low) {
        k.box(0, y0 + 0.05, hd + 0.8, hw - 0.6, 0.1, 0.8, COL.woodDark);
        k.box(0, y0 + 0.55, hd + 1.55, hw - 0.6, 0.45, 0.05, COL.woodDark);
      }
      for (const sx of [-1, 1]) k.box(sx * (hw + 0.05), y0 + 1.55, 0, 0.05, 0.75, 0.9, COL.window, 0.4);
    }
    k.pop();
    const id = P.piece();
    const cy = f === 0 ? (FH - drop) / 2 : y0 + FH / 2;
    const hy = f === 0 ? (FH + drop) / 2 : FH / 2;
    segs.push(seg(rx, fy + cy, rz, hw, hy, hd, c.yaw, anchor, [id], c.w * c.d * FH * 220, CFG.chalet.hotelHp, f === 0 ? 'stone' : 'brick', 'building', 'concrete'));
    links.push({ a: f - 1, b: f, strength: 1 });
  }
  // the roof: ridge along the long side (rotate the gable's frame), a glowing name board on the front
  const top = c.floors * FH;
  k.at(rx, fy, rz, c.yaw + Math.PI / 2);
  gable(k, hd, hw, top, 26, 1.2, 0.32, COL.roof[c.tone & 3], COL.woodDark, COL.stucco, snowy);
  k.pop();
  k.at(rx, fy, rz, c.yaw);
  if (!low) k.box(0, top + 1.6, hd + 0.9, 5.5, 0.75, 0.12, COL.lamp, 0.85);
  k.pop();
  const idR = P.piece();
  const ridge = ridgeOf(hd, top, 26);
  const rh = (ridge - top) / 2 + 0.3;
  segs.push(seg(rx, fy + top + rh, rz, hw + 0.8, rh, hd + 0.8, c.yaw, anchor, [idR], c.w * c.d * 300, CFG.chalet.hotelHp * 0.7, 'wood'));
  links.push({ a: c.floors - 1, b: c.floors, strength: 1 });
  out.push({ name: `hotel ${ci}`, kind: 'building', tag: 'hotel', idx: -1, segs, links, stageDelay: [0.15, 0.9] });
}

/** Street lamps every 36 m on both sides (static, glowing at night). */
function lamps(P: Plan, site: ResortSite, a: { x: number; z: number }, ground: GroundFn, skip: (rx: number, rz: number) => boolean): void {
  const k = P.kit;
  const vx = -site.uz, vz = site.ux;
  for (let t = -site.half + 20; t <= site.half - 20; t += 36) {
    for (const s of [-1, 1]) {
      const x = site.x + site.ux * t + vx * s * 13 - a.x;
      const z = site.z + site.uz * t + vz * s * 13 - a.z;
      if (skip(x, z)) continue;
      const y = ground(x, z);
      k.box(x, y + 2.1, z, 0.09, 2.1, 0.09, COL.steelDark);
      k.box(x, y + 4.35, z, 0.28, 0.2, 0.28, COL.lamp, 1);
    }
  }
  P.piece();
}

/** Quaternion for a collider / segment with yaw + pitch about the local X (deck pieces). */
export function yawPitch(out: THREE.Quaternion, yaw: number, pitch: number): THREE.Quaternion {
  out.setFromAxisAngle(UP, yaw);
  _q.setFromAxisAngle(_x.set(1, 0, 0), -pitch);
  return out.multiply(_q);
}
const _x = new THREE.Vector3();
