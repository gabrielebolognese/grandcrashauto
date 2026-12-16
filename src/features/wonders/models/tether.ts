import * as THREE from 'three';
import { GeoBuilder, type V3 } from '../geo';
import { TETHER } from '../gen';
import type { ModelJob, SectionSpec, WonderModel } from '../model';
import type { StructureSite } from '../../structures/types';

/**
 * S01 · The space-elevator tether: an anchor station (ring building, buttresses, a ring of lights, the spire the
 * ribbon leaves from) and a 6 m metal ribbon rising 30 km in 60 segments of 500 m, beacons every kilometre; the
 * ribbon flag (aMat.y ≥ 1.5) gives it a ~1.5 px floor in the shader so it reads as a thin bright line from the city.
 * 4 climber pods (visual sections) crawl up and down it at 40 m/s. Segments below 12 km have colliders.
 */

const STEEL = 0xb8c2cc;
const DARK = 0x3a4250;
const RIB = 0xd8e2ec;
const LIGHT = 0x7fe6ff;
const BEACON = 0xff5a4a;
const POD = 0xf2efe6;
const UPV = new THREE.Vector3(0, 1, 0);

/** Height (m above the base) where the ribbon leaves the station. */
export const RIBBON_FOOT = 420;

export function* buildTether(site: StructureSite): ModelJob {
  const geos: THREE.BufferGeometry[] = [];
  const sections: SectionSpec[] = [];
  const q = new THREE.Quaternion().setFromAxisAngle(UPV, site.yaw);
  const gb = new GeoBuilder();
  const R = TETHER.stationR;
  // ── 0 · the anchor station ──
  {
    const C = new THREE.Vector3(0, 90, 0);
    const L = (x: number, y: number, z: number): V3 => [x - C.x, y - C.y, z - C.z];
    const ring = (r: number, y: number, n: number, ph = 0): V3[] => Array.from({ length: n }, (_, i) => {
      const a = ph - (i / n) * Math.PI * 2;
      return L(Math.cos(a) * r, y, Math.sin(a) * r);
    });
    const build = (far: boolean) => {
      gb.reset();
      gb.jitter = far ? 0 : 0.04;
      const n = far ? 8 : 20;
      gb.color(DARK).loft([ring(R, -80, n), ring(R, 30, n), ring(R * 0.92, 110, n), ring(R * 0.62, 180, n)], false, true);
      if (!far) {
        // ring of lights around the roof edge
        gb.color(LIGHT).material(1, 0);
        gb.loft([ring(R * 0.935, 104, n), ring(R * 0.935, 112, n)], false, false);
        gb.material(0, 0);
        // buttress fins
        gb.color(STEEL).material(0, 0.6);
        for (let k = 0; k < 6; k++) {
          const a = (k / 6) * Math.PI * 2 + 0.3;
          gb.box(...L(Math.cos(a) * (R + 40), 60, Math.sin(a) * (R + 40)), 60, 70, 14, -a);
        }
        gb.material(0, 0);
      }
      // the spire the ribbon leaves from
      gb.color(STEEL).material(0, 0.7);
      gb.loft([ring(60, 180, far ? 6 : 10), ring(34, 330, far ? 6 : 10), ring(12, RIBBON_FOOT, far ? 6 : 10)], false, true);
      gb.material(0, 0);
      return gb.build();
    };
    const mid = build(false);
    const far = build(true);
    geos.push(mid, far);
    sections.push({
      pos: C.clone(), quat: q.clone(), boxOff: new THREE.Vector3(0, 0, 0), half: new THREE.Vector3(R * 0.9, 95, R * 0.9),
      geo: [0, 1], hp: 6000, mass: 4, material: 'metal', role: 'station', rests: [-1],
    });
    yield;
  }
  // ── 1..60 · ribbon segments (one geometry with a beacon, one without) ──
  const L2 = TETHER.segLen / 2;
  const W2 = TETHER.width / 2;
  const T2 = 0.6;
  const seg = (beacon: boolean, far: boolean) => {
    gb.reset();
    gb.jitter = 0;
    // ribbon flag: metal 0.8 + 2 → aMat.y = 2.8
    gb.color(RIB).material(0.22, 2.8);
    gb.box(0, 0, 0, W2, L2, T2);
    if (!far) {
      gb.color(STEEL).material(0.05, 2.9);
      gb.box(W2 - 0.3, 0, 0, 0.35, L2, T2 + 0.4);
      gb.box(-W2 + 0.3, 0, 0, 0.35, L2, T2 + 0.4);
    }
    if (beacon) {
      gb.color(BEACON).material(1, 2.0);
      gb.box(0, L2 - 6, 0, W2 + 1.5, 4, T2 + 1.5);
    }
    gb.material(0, 0);
    return gb.build();
  };
  geos.push(seg(false, false), seg(false, true), seg(true, false), seg(true, true));
  const n = TETHER.segments;
  for (let k = 1; k <= n; k++) {
    const yc = RIBBON_FOOT + (k - 0.5) * TETHER.segLen;
    const beacon = k % 2 === 0;
    sections.push({
      // generous collider (16 × 13 m): a jet at 300 m/s must not slip through between two physics steps
      pos: new THREE.Vector3(0, yc, 0), quat: q.clone(), boxOff: new THREE.Vector3(0, 0, 0), half: new THREE.Vector3(W2 + 5, L2, T2 + 6),
      geo: beacon ? [4, 5] : [2, 3], hp: 220, mass: 0.002, material: 'metal', role: 'body',
      rests: [k - 1], noCollider: yc > TETHER.colliderTop,
    });
  }
  yield;
  // ── pods: 4 climbers (visual, they ride the ribbon) ──
  {
    const build = (far: boolean) => {
      gb.reset();
      gb.jitter = 0.02;
      gb.color(POD).material(0, 0.4);
      gb.box(0, 0, 0, 9, 16, 9);
      if (!far) {
        gb.color(STEEL).material(0, 0.8).box(0, 17.5, 0, 6, 2, 6).box(0, -17.5, 0, 6, 2, 6);
        gb.color(LIGHT).material(1, 0);
        for (const sd of [-1, 1]) gb.box(0, 4, sd * 9.2, 6.5, 3, 0.4).box(sd * 9.2, 4, 0, 0.4, 3, 6.5);
      }
      gb.material(0, 0);
      return gb.build();
    };
    geos.push(build(false), build(true));
    const gi = geos.length - 2;
    for (let k = 0; k < 4; k++) {
      const side = k % 2 ? 1 : -1;
      sections.push({
        pos: new THREE.Vector3(0, RIBBON_FOOT + 200 + k * 7000, 0).add(new THREE.Vector3(0, 0, side * (T2 + 10)).applyQuaternion(q)),
        quat: q.clone(), boxOff: new THREE.Vector3(0, 0, 0), half: new THREE.Vector3(9, 16, 9),
        geo: [gi, gi + 1], hp: 1, mass: 0.0005, material: 'metal', role: 'pod', noPart: true, noCollider: true, rests: [],
        group: side,
      });
    }
  }
  const model: WonderModel = {
    kind: 'tether', site, geos, sections,
    radius: R + 120, height: RIBBON_FOOT + n * TETHER.segLen,
    aim: new THREE.Vector3(0, 1500, 0),
    data: { segments: n },
  };
  return model;
}
