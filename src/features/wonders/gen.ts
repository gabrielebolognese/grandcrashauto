import { nameOf, registerStructureType } from '../structures/lattice';
import type { StructureProbe } from '../structures/types';
import { len2 } from '../../core/math';

/**
 * S01 · Wonder types (PURE: dimensions + lattice rules, no three.js). The models (models/*.ts) read the same
 * dimensions, the lattice (structures/lattice.ts) places them. ABSOLUTE metres. Facing `yaw` (rad, about +Y,
 * THREE convention): local +X → (cos yaw, −sin yaw), local +Z (the "front") → (sin yaw, cos yaw).
 */

export type WonderKind = 'arch' | 'pyramid' | 'sentinel' | 'tether' | 'ringwall' | 'monoliths';
export const WONDER_KINDS: readonly WonderKind[] = ['arch', 'pyramid', 'sentinel', 'tether', 'ringwall', 'monoliths'];

export const ARCH = { span: 5000, apex: 1800, sections: 36, shape: 1.55, baseW: 430, apexW: 250, baseT: 440, apexT: 175 };
export const PYRAMID = { side: 4200, height: 3000, tiers: 5 };
export const SENTINEL = { height: 1200, plinthR: 190, spacing: 760 };
export const TETHER = { segments: 60, segLen: 500, width: 6, stationR: 260, colliderTop: 12000 };
export const RINGWALL = { radius: 6000, height: 600, thick: 95, arcs: 64 };
export const MONOLITHS = { count: 40, fieldR: 2300, minH: 300, maxH: 800 };

export const KIND_ICON: Record<WonderKind, string> = { arch: '🌉', pyramid: '🔺', sentinel: '🗿', tether: '🛰️', ringwall: '⭕', monoliths: '⬛' };
export const KIND_LABEL: Record<WonderKind, string> = {
  arch: 'Stone arch', pyramid: 'Pyramid', sentinel: 'Sentinels', tether: 'Space-elevator tether', ringwall: 'Ring wall', monoliths: 'Monolith field',
};

const right = (yaw: number) => [Math.cos(yaw), -Math.sin(yaw)] as const;
const front = (yaw: number) => [Math.sin(yaw), Math.cos(yaw)] as const;

/** Heights at points (ax + u·R + v·F) for (u, v) pairs; NaN when one of them is not dry (unless wetOk). */
function sampleSet(p: StructureProbe, ax: number, az: number, yaw: number, pts: readonly (readonly [number, number])[], margin: number, out: number[]): boolean {
  const [rx, rz] = right(yaw);
  const [fx, fz] = front(yaw);
  out.length = 0;
  for (const [u, v] of pts) {
    const x = ax + rx * u + fx * v;
    const z = az + rz * u + fz * v;
    if (!p.dry(x, z, margin)) return false;
    out.push(p.height(x, z));
  }
  return true;
}
const H: number[] = [];
const range = (a: number[]) => Math.max(...a) - Math.min(...a);

/** Sentinel group size (1–3) and statue pose from the site seed (pure: models + lattice agree). */
export function sentinelGroup(seed: number): { u: number; v: number; kneel: boolean; turn: number }[] {
  const n = 1 + (seed % 3);
  const out: { u: number; v: number; kneel: boolean; turn: number }[] = [];
  for (let k = 0; k < n; k++) {
    const u = n === 1 ? 0 : (k - (n - 1) / 2) * SENTINEL.spacing;
    const v = n === 3 && k === 1 ? 260 : 0;
    out.push({ u, v, kneel: ((seed >>> (k + 3)) & 3) === 0, turn: (((seed >>> (k * 2 + 8)) & 7) - 3.5) * 0.04 });
  }
  return out;
}

registerStructureType({
  id: 'wonder.arch', family: 'wonder', rings: [1, 2], weight: 0.85, spacing: 24000, radius: 2900, priority: 50,
  gate: { dist: 6800 }, guarantee: { minR: 7000, maxR: 10500 },
  accept(ax, az, yaw, p) {
    const half = ARCH.span / 2;
    if (!sampleSet(p, ax, az, yaw, [[-half, 0], [half, 0]], 300, H)) return NaN;
    const hA = H[0], hB = H[1];
    if (Math.abs(hA - hB) > 520) return NaN;
    const ay = Math.min(hA, hB) - 12;
    // nothing pokes through the opening (a river or a lake under it is fine)
    const [rx, rz] = right(yaw);
    for (const u of [0, -0.3, 0.3]) {
      const h = p.height(ax + rx * u * ARCH.span, az + rz * u * ARCH.span);
      if (h - ay > (u === 0 ? 700 : 520)) return NaN;
    }
    return ay;
  },
  name: (s) => `Arch of ${nameOf(s)}`,
});

registerStructureType({
  id: 'wonder.pyramid', family: 'wonder', rings: [2, 3], weight: 0.75, spacing: 26000, radius: 3100, priority: 45,
  gate: { dist: 7600 }, guarantee: { minR: 21000, maxR: 26500 },
  pad: { radius: 2300, blend: 400, level: 'min' },
  accept(ax, az, yaw, p) {
    const h = PYRAMID.side / 2;
    if (!sampleSet(p, ax, az, yaw, [[0, 0], [-h, -h], [h, -h], [h, h], [-h, h], [0, h], [0, -h], [h, 0], [-h, 0]], 200, H)) return NaN;
    if (range(H) > 320) return NaN;
    return Math.min(...H) - 6;
  },
  name: (s) => `Pyramid of ${nameOf(s)}`,
});

registerStructureType({
  id: 'wonder.sentinel', family: 'wonder', rings: [2, 4], weight: 0.7, spacing: 20000, radius: 1700, priority: 30,
  gate: { dist: 3300 }, guarantee: { minR: 12500, maxR: 16500 },
  accept(ax, az, yaw, p) {
    const r = SENTINEL.plinthR;
    if (!sampleSet(p, ax, az, yaw, [[0, 0], [-SENTINEL.spacing, 0], [SENTINEL.spacing, 0], [0, r], [0, -r], [r, 0], [-r, 0]], 150, H)) return NaN;
    if (range(H) > 260) return NaN;
    return H[0];
  },
  name: (s) => `The ${nameOf(s)} Sentinel${1 + (s % 3) > 1 ? 's' : ''}`,
});

registerStructureType({
  id: 'wonder.tether', family: 'wonder', rings: [3, 4], weight: 0.8, spacing: 35000, radius: 1400, priority: 40,
  gate: { dist: 3400 }, guarantee: { minR: 14000, maxR: 20000 },
  accept(ax, az, yaw, p) {
    const r = TETHER.stationR;
    if (!sampleSet(p, ax, az, yaw, [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]], 150, H)) return NaN;
    if (range(H) > 90) return NaN;
    return Math.min(...H) - 4;
  },
  name: (s) => `${nameOf(s)} Skyhook`,
});

registerStructureType({
  id: 'wonder.ringwall', family: 'wonder', rings: [3, 3], weight: 0.7, spacing: 46000, radius: 6600, priority: 60,
  gate: { dist: 8300 },
  accept(ax, az, _yaw, p) {
    const R = RINGWALL.radius;
    let wet = 0;
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      if (!p.dry(ax + Math.sin(a) * R, az + Math.cos(a) * R, 120)) wet++;
    }
    if (wet > 1) return NaN;
    return p.height(ax, az);
  },
  name: (s) => `The ${nameOf(s)} Ring`,
});

registerStructureType({
  id: 'wonder.monoliths', family: 'wonder', rings: [2, 3], weight: 0.65, spacing: 18000, radius: 2700, priority: 20,
  gate: { dist: 4800 },
  accept(ax, az, yaw, p) {
    const r = MONOLITHS.fieldR * 0.8;
    let dry = 0;
    const pts: [number, number][] = [[0, 0]];
    for (let k = 0; k < 6; k++) pts.push([Math.cos((k / 6) * Math.PI * 2) * r, Math.sin((k / 6) * Math.PI * 2) * r]);
    const [rx, rz] = right(yaw);
    const [fx, fz] = front(yaw);
    for (const [u, v] of pts) if (p.dry(ax + rx * u + fx * v, az + rz * u + fz * v, 100)) dry++;
    if (dry < 6) return NaN;
    return p.height(ax, az);
  },
  name: (s) => `${nameOf(s)} Monoliths`,
});

/** 'wonder.arch' → 'arch'. */
export function kindOf(typeId: string): WonderKind {
  return typeId.slice(typeId.indexOf('.') + 1) as WonderKind;
}

/**
 * Aim point of a site (offset from its base, world axes, m): the agent's `target`, lock-on missiles and the director
 * aim here (arch keystone, pyramid 60 %, a Sentinel's chest, the tether at 1.5 km, the ring wall by its gate, the
 * tallest monolith). Pure: the models build their sections around the same numbers.
 */
export function aimOf(kind: WonderKind, seed: number, yaw: number, gate?: { ax: number; az: number }, ax = 0, az = 0): { x: number; y: number; z: number } {
  const [rx, rz] = right(yaw);
  switch (kind) {
    case 'arch':
      return { x: 0, y: ARCH.apex - ARCH.apexT * 0.2, z: 0 };
    case 'pyramid':
      return { x: 0, y: PYRAMID.height * 0.6, z: 0 };
    case 'sentinel': {
      const g = sentinelGroup(seed);
      const s = g[Math.floor(g.length / 2)];
      const [fx, fz] = front(yaw);
      return { x: rx * s.u + fx * s.v, y: SENTINEL.height * (s.kneel ? 0.5 : 0.66), z: rz * s.u + fz * s.v };
    }
    case 'tether':
      return { x: 0, y: 1500, z: 0 };
    case 'ringwall': {
      let dx = 0, dz = 1;
      if (gate) {
        const l = len2(gate.ax - ax, gate.az - az) || 1;
        dx = (gate.ax - ax) / l;
        dz = (gate.az - az) / l;
      }
      return { x: dx * RINGWALL.radius, y: RINGWALL.height * 0.6, z: dz * RINGWALL.radius };
    }
    case 'monoliths':
      return { x: 0, y: MONOLITHS.maxH * 0.6, z: 0 };
  }
}
