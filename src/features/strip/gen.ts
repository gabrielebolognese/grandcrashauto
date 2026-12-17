import type { CorridorSegment } from '../../core/genTypes';
import { CONFIG } from '../../config';
import { hash2 } from '../../terrain/gen/noise';
import { nameOf, registerStructureType, sitesInRect } from '../structures/lattice';
import type { StructureSite } from '../structures/types';
import { registerSpurSource } from '../../highway/net/spurs';
import { dryLand } from '../../highway/net/terrainSample';
import { GATES, GRADE } from './layout';
import { STRIP_BIOMES, STRIP_RADIUS, STRIP_SITE, STRIP_TYPE, stripAccept, stripFrameYaw, stripGuarantee } from './site';

/**
 * T5-N04 · Jackpot Strip: S01 registration, terrain pad and the two R01 spur gates (PURE, worker-safe; imported by
 * highway/net/siteGates.ts so every thread registers the same type). The pad is a 1.5 % graded plane (corridor strips
 * with ya ≠ yb, cut / fill, no trees); the gates `g:strip.<key>.n|s` join both ends of the boulevard to the network.
 */

export { STRIP_TYPE } from './site';

const SUFFIX = ['Strip', 'Boulevard', 'Strip', 'Mile', 'Row'];
const FIRST = ['Jackpot', 'Lucky', 'Golden', 'Neon', 'High Roller', 'Diamond', 'Silver Dollar'];
export const stripName = (s: number): string => {
  const a = FIRST[Math.floor(hash2(s, 3, 1, 4417) * FIRST.length)];
  return a === 'Jackpot' || hash2(s, 5, 2, 4418) < 0.5 ? `${a} ${SUFFIX[Math.floor(hash2(s, 9, 1, 4419) * SUFFIX.length)]}` : `${nameOf(s, 31)} ${a} Strip`;
};

registerStructureType({
  // priority 18: above every other guaranteed place (its guarantee is placed first), below the wonders
  id: STRIP_TYPE, family: 'place', rings: [STRIP_SITE.rings[0], STRIP_SITE.rings[1]], biomes: [...STRIP_BIOMES], weight: STRIP_SITE.weight,
  spacing: STRIP_SITE.spacing, radius: STRIP_RADIUS, priority: 18, guarantee: { minR: 12000, maxR: 28000 },
  accept: (ax, az, yaw) => stripAccept(ax, az, yaw),
  guaranteePlace: (seed) => stripGuarantee(seed),
  name: stripName,
});

// ─────────────────────────────── frames ───────────────────────────────
/** A settled strip in its own frame: local +Z runs downhill toward the lake. */
export interface StripFrame {
  key: string;
  name: string;
  seed: number;
  ax: number;
  az: number;
  /** deck height at the frame origin (m) */
  ay: number;
  yaw: number;
  cs: number;
  sn: number;
}

const FRAMES = new Map<string, StripFrame>();

export function frameOf(s: StructureSite): StripFrame {
  let f = FRAMES.get(s.key);
  if (f && f.ax === s.ax && f.az === s.az) return f;
  const yaw = stripFrameYaw(s.ax, s.az, s.yaw);
  f = { key: s.key, name: s.name, seed: s.seed, ax: s.ax, az: s.az, ay: s.ay, yaw, cs: Math.cos(yaw), sn: Math.sin(yaw) };
  if (FRAMES.size > 200) FRAMES.clear();
  FRAMES.set(s.key, f);
  return f;
}

/** Strip frame → ABSOLUTE (x, z). */
export function toAbs(f: StripFrame, x: number, z: number, out: { x: number; z: number }): { x: number; z: number } {
  out.x = f.ax + x * f.cs + z * f.sn;
  out.z = f.az - x * f.sn + z * f.cs;
  return out;
}

/** ABSOLUTE → strip frame. */
export function toFrame(f: StripFrame, ax: number, az: number, out: { x: number; z: number }): { x: number; z: number } {
  const dx = ax - f.ax, dz = az - f.az;
  out.x = dx * f.cs - dz * f.sn;
  out.z = dx * f.sn + dz * f.cs;
  return out;
}

/** Deck height (m) at strip-frame z. */
export const deckY = (f: StripFrame, z: number): number => f.ay - GRADE * z;

/** Strips in an ABSOLUTE rect (cachedOnly: never places a cell). */
export function stripSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: StructureSite[] = [], cachedOnly = false): StructureSite[] {
  return sitesInRect(minX, minZ, maxX, maxZ, CONFIG.game.seed, out, [STRIP_TYPE], cachedOnly);
}

// ─────────────────────────────── terrain pad ───────────────────────────────
const SCRATCH: StructureSite[] = [];
const PAD_MARGIN = 30;
let busy = false;

/** The strip as graded formation strips (corridorsInRect, terrain workers): cut / fill to the deck plane, no trees. */
export function stripPadSegments(minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[], cachedOnly = false): void {
  if (busy) return;
  busy = true;
  try {
    const reach = STRIP_RADIUS + 100;
    const list = sitesInRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, CONFIG.game.seed, SCRATCH, [STRIP_TYPE], cachedOnly);
    for (const s of list) {
      const hx = STRIP_SITE.hx + PAD_MARGIN, hz = STRIP_SITE.hz + PAD_MARGIN;
      const r = Math.sqrt(hx * hx + hz * hz);
      if (s.ax + r < minX || s.ax - r > maxX || s.az + r < minZ || s.az - r > maxZ) continue;
      const f = frameOf(s);
      const N = Math.max(1, Math.ceil(hx / 45));
      const hs = hx / N;
      const v = hz - hs;
      const ya = deckY(f, -v) - 0.1, yb = deckY(f, v) - 0.1;
      for (let q = 0; q < N; q++) {
        const u = -hx + hs * (2 * q + 1);
        out.push({
          ax: f.ax + u * f.cs - v * f.sn, az: f.az - u * f.sn - v * f.cs,
          bx: f.ax + u * f.cs + v * f.sn, bz: f.az - u * f.sn + v * f.cs,
          ya, yb, halfWidth: hs, kind: 'road',
        });
      }
    }
  } catch {
    /* never break terrain generation */
  } finally {
    busy = false;
  }
}

// ─────────────────────────────── spur gates ───────────────────────────────
const clean = (s: string) => s.replace(/[>,]/g, '_');
const GATE_LIST: StructureSite[] = [];
const _g = { x: 0, z: 0 };
let gateBusy = false;

registerSpurSource((minX, minZ, maxX, maxZ, out, known) => {
  if (gateBusy || CONFIG.highway.spur?.sites === false) return;
  gateBusy = true;
  try {
    const reach = STRIP_SITE.hz + 120;
    sitesInRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, CONFIG.game.seed, GATE_LIST, [STRIP_TYPE], known);
    for (const s of GATE_LIST) {
      const f = frameOf(s);
      for (const end of ['n', 's'] as const) {
        const G = GATES[end];
        toAbs(f, G.x, G.z, _g);
        if (_g.x < minX || _g.x > maxX || _g.z < minZ || _g.z > maxZ) continue;
        const dx = G.dx * f.cs + G.dz * f.sn, dz = -G.dx * f.sn + G.dz * f.cs;
        if (!dryLand(_g.x + dx * 60, _g.z + dz * 60, 60)) continue;
        out.push({ key: `g:strip.${clean(s.key)}.${end}`, x: _g.x, z: _g.z, y: deckY(f, G.z), dirX: dx, dirZ: dz, name: s.name, lin: 40, front: 0.2 });
      }
    }
  } catch {
    /* never break the network */
  } finally {
    gateBusy = false;
  }
});
