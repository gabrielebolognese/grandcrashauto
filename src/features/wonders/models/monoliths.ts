import * as THREE from 'three';
import { hash2 } from '../../../terrain/gen/noise';
import { GeoBuilder } from '../geo';
import { MONOLITHS } from '../gen';
import type { GroundFn, ModelJob, SectionSpec, WonderModel } from '../model';
import type { StructureSite } from '../../structures/types';
import { len2 } from '../../../core/math';

/**
 * S01 · Monolith field: 40 black slabs 300–800 m tall (the tallest in the middle), thin seams glowing cyan at night.
 * A third of them stand in rows (the domino lines), the rest scattered on rings. Tall slabs are 2–3 stacked blocks
 * (sections), so a hit low down topples everything above. ONE shared block geometry scaled per section.
 */

const BLACK = 0x1c1d24;
const SEAM = 0x5ff0ff;
const UPV = new THREE.Vector3(0, 1, 0);

export interface SlabInfo {
  /** Sections of this slab (bottom → top). */
  secs: number[];
  /** Base centre in the wonder frame, facing yaw (the broad face normal), size. */
  x: number;
  z: number;
  yaw: number;
  h: number;
  w: number;
  t: number;
}

export function* buildMonoliths(site: StructureSite, ground: GroundFn): ModelJob {
  const gb = new GeoBuilder();
  // unit block (1 × 1 × 1, centred): black faces + glowing seams (a band near the top, two vertical lines)
  gb.jitter = 0.03;
  gb.color(BLACK).box(0, 0, 0, 0.5, 0.5, 0.5);
  gb.color(SEAM).material(1, 0);
  gb.box(0, 0.44, 0, 0.505, 0.012, 0.505);
  gb.box(0.33, 0, 0, 0.012, 0.5, 0.505);
  gb.box(-0.33, 0, 0, 0.012, 0.5, 0.505);
  gb.material(0, 0);
  const mid = gb.build();
  gb.reset();
  gb.jitter = 0;
  gb.color(BLACK).box(0, 0, 0, 0.5, 0.5, 0.5);
  const far = gb.build();
  const geos = [mid, far];
  const sections: SectionSpec[] = [];
  const slabs: SlabInfo[] = [];
  const seed = site.seed;
  const R = MONOLITHS.fieldR;
  const N = MONOLITHS.count;
  const rnd = (k: number, s: number) => hash2(seed, k, s, 4711);
  // layout: centre (tallest), two domino rows, the rest on rings
  const spots: { x: number; z: number; yaw: number; h: number }[] = [];
  spots.push({ x: 0, z: 0, yaw: site.yaw, h: MONOLITHS.maxH });
  for (let row = 0; row < 2; row++) {
    const a = site.yaw + (row ? 2.1 : -0.9);
    const dx = Math.sin(a), dz = Math.cos(a);
    const start = 520 + row * 140;
    for (let k = 0; k < 7; k++) {
      const d = start + k * 230;
      spots.push({ x: dx * d, z: dz * d, yaw: a, h: 520 - k * 28 + rnd(row * 10 + k, 1) * 60 });
    }
  }
  for (let k = spots.length; k < N; k++) {
    const ring = k % 3;
    const a = rnd(k, 2) * Math.PI * 2;
    const d = (0.32 + ring * 0.3 + rnd(k, 3) * 0.12) * R;
    spots.push({ x: Math.sin(a) * d, z: Math.cos(a) * d, yaw: a + (rnd(k, 4) - 0.5) * 0.8, h: MONOLITHS.minH + rnd(k, 5) * (MONOLITHS.maxH - MONOLITHS.minH) * 0.8 });
  }
  let top = 0;
  for (let k = 0; k < spots.length; k++) {
    const sp = spots[k];
    // keep slabs apart (rings may crowd): skip if too close to an earlier one
    if (slabs.some((s) => len2(s.x - sp.x, s.z - sp.z) < 110)) continue;
    const gy = ground(site.ax + sp.x, site.az + sp.z) - site.ay - 14;
    const h = sp.h, w = h * (0.24 + rnd(k, 6) * 0.08), t = h * 0.065;
    const nSec = h > 620 ? 3 : h > 420 ? 2 : 1;
    const q = new THREE.Quaternion().setFromAxisAngle(UPV, sp.yaw);
    const slab: SlabInfo = { secs: [], x: sp.x, z: sp.z, yaw: sp.yaw, h, w, t };
    const hs = (h + 14) / nSec;
    for (let j = 0; j < nSec; j++) {
      const cy = gy + hs * (j + 0.5);
      slab.secs.push(sections.length);
      sections.push({
        pos: new THREE.Vector3(sp.x, cy, sp.z), quat: q.clone(), scale: new THREE.Vector3(w, hs * 0.995, t),
        boxOff: new THREE.Vector3(0, 0, 0), half: new THREE.Vector3(0.5, 0.5, 0.5),
        geo: [0, 1], hp: Math.round(1300 + 900 * (nSec - j)), mass: (w * hs * t * 2.7) / 1e6, material: 'stone',
        role: j === 0 ? 'base' : 'body', rests: j === 0 ? [-1] : [sections.length - 1], group: slabs.length,
      });
    }
    top = Math.max(top, gy + h);
    slabs.push(slab);
    if (k % 6 === 5) yield;
  }
  const model: WonderModel = {
    kind: 'monoliths', site, geos, sections,
    radius: R + 200, height: Math.max(top, MONOLITHS.maxH),
    aim: new THREE.Vector3(0, MONOLITHS.maxH * 0.6, 0),
    data: { slabs: slabs.length },
  };
  (model as WonderModel & { slabs?: SlabInfo[] }).slabs = slabs;
  return model;
}
