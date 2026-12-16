import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { focusPose } from '../damage/agent';
import type { CityDamage } from './CityDamage';
import type { LotRec } from './lots';
import { len2 } from '../../core/math';

export const CITY_DOC =
  'city blast tallest|nearest|ahead|<lotId> [floor N] [power P] [r R] · an explosion at that floor\'s facade (power 40 at floor 3 brings a tower down; ahead = the building in the middle of the view) · ' +
  'city collapse tallest|nearest|ahead|<lotId> [floor N] · that slab fails at once (pancake, dust wall, lights dying floor by floor) · ' +
  'city activate <target> · city list (tallest near you) · city stats → live, chunks, collapsed, ruins · city restore';

type BlastFn = (o: Record<string, unknown>) => unknown;

/** `city …` agent command. args = words after "city" (lowercased). */
export function runCityCommand(ctx: GameContext, sys: CityDamage, args: string[]): string {
  const w = args;
  const sub = w[0] ?? 'stats';
  const num = (key: string, d: number): number => {
    const i = w.indexOf(key);
    if (i < 0) return d;
    const n = parseFloat(w[i + 1] ?? '');
    return Number.isFinite(n) ? n : d;
  };
  const pos = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  focusPose(ctx, pos, fwd);
  const o = ctx.origin.offset;
  const fx = pos.x + o.x, fz = pos.z + o.z;
  const distOf = (l: LotRec) => len2(l.ax - fx, l.az - fz);
  const lots = sys.lots();
  const pick = (q: string | undefined): LotRec | null => {
    if (!q || q === 'tallest' || q === 'tall' || q === 'tower') {
      // tallest within 1.5 km of you, else the tallest anywhere
      let best: LotRec | null = null, g: LotRec | null = null;
      for (const l of lots) {
        if (l.ruined) continue;
        if (!g || l.top > g.top) g = l;
        if (distOf(l) < 1500 && (!best || l.top > best.top)) best = l;
      }
      return best ?? g;
    }
    if (q === 'ahead' || q === 'view' || q === 'look' || q === 'front') {
      // the building in the middle of the camera's view, 25–450 m away (smallest angle off the view axis, nearer first)
      const cam = ctx.engine.camera;
      const dir = cam.getWorldDirection(new THREE.Vector3());
      const hl = len2(dir.x, dir.z) || 1;
      const vx = dir.x / hl, vz = dir.z / hl;
      const camX = cam.position.x + o.x, camZ = cam.position.z + o.z;
      let best: LotRec | null = null, bs = Infinity;
      for (const l of lots) {
        if (l.ruined || l.top < 8) continue;
        const dx = l.ax - camX, dz = l.az - camZ;
        const d = len2(dx, dz);
        if (d < 25 || d > 450) continue;
        const c = (dx * vx + dz * vz) / d;
        if (c < 0.82) continue;
        const s = Math.acos(Math.min(1, c)) + d / 600;
        if (s < bs) {
          bs = s;
          best = l;
        }
      }
      return best ?? pick('nearest');
    }
    if (q === 'nearest' || q === 'near' || q === 'closest') {
      let best: LotRec | null = null, bd = Infinity;
      for (const l of lots) {
        if (l.ruined || l.top < 5) continue;
        const d = distOf(l);
        if (d < bd) {
          bd = d;
          best = l;
        }
      }
      return best;
    }
    const id = parseInt(q, 10);
    if (!Number.isFinite(id)) return null;
    const si = w.indexOf('set');
    return sys.lotOf(si >= 0 ? w[si + 1] ?? 'city' : 'city', id);
  };
  const label = (l: LotRec) => `${l.set.name} #${l.id} (${Math.round(l.top)} m, ${l.nSlabs} slabs, ${Math.round(distOf(l))} m away)`;
  switch (sub) {
    case 'stats':
    case 'state': {
      const s = sys.stats;
      const piles = ctx.damage?.stats.piles ?? 0;
      return `live ${s.live}, chunks ${s.chunks}, collapsed ${s.collapsed}, ruins ${s.ruins} · piles ${piles} · registered ${s.registered}, activations ${s.activations}, dust ${sys.dust.active}`;
    }
    case 'restore':
    case 'repair':
    case 'reset': {
      if (ctx.damage) ctx.damage.restoreAll();
      return 'city restored (every building back, rubble and debris cleared)';
    }
    case 'list': {
      const all = lots.filter((l) => !l.ruined && distOf(l) < 1500);
      all.sort((a, b) => b.top - a.top);
      if (!all.length) return 'no buildings within 1.5 km';
      return 'tallest near you: ' + all.slice(0, 8).map(label).join(' · ');
    }
    case 'activate': {
      const l = pick(w[1]);
      if (!l) return 'error: city activate tallest|nearest|<lotId>';
      return sys.activateLot(l) ? `live: ${label(l)}` : `error: ${label(l)} could not go live (ruined or over budget)`;
    }
    case 'collapse':
    case 'drop':
    case 'fell': {
      const l = pick(w[1]);
      if (!l) return 'error: city collapse tallest|nearest|<lotId> [floor N]';
      const fi = w.indexOf('floor');
      const slab = fi >= 0 ? l.slabAt(l.floorMid(num('floor', 1))) : undefined;
      sys.collapse(l.set.name, l.id, slab);
      return `collapsing ${label(l)}${slab !== undefined ? ` from slab ${slab}` : ''}`;
    }
    case 'blast':
    case 'boom':
    case 'hit': {
      const l = pick(w[1]);
      if (!l) return 'error: city blast tallest|nearest|<lotId> [floor N] [power P] [r R]';
      const power = Math.max(1, Math.min(500, num('power', 30)));
      const r = Math.max(2, Math.min(400, num('r', Math.min(80, Math.max(6, power * 0.6)))));
      const floor = num('floor', 3);
      const yRel = Math.max(1, Math.min(l.top - 1, l.floorMid(floor)));
      // the facade facing the camera, at that floor: damage 2.5 m inside, the fireball 0.5 m outside
      const cam = ctx.engine.camera.position;
      const cx = l.ax - o.x, cz = l.az - o.z;
      const dx = cam.x - cx, dz = cam.z - cz;
      const lx = l.cos * dx - l.sin * dz, lz = l.sin * dx + l.cos * dz;
      const hw = l.w / 2, hd = l.d / 2;
      let nx = 0, nz = 0;
      if (Math.abs(lx) / hw > Math.abs(lz) / hd) nx = Math.sign(lx) || 1;
      else nz = Math.sign(lz) || 1;
      const fxl = nx * hw, fzl = nz * hd;
      const wnx = l.cos * nx + l.sin * nz, wnz = -l.sin * nx + l.cos * nz;
      const faceX = cx + l.cos * fxl + l.sin * fzl, faceZ = cz - l.sin * fxl + l.cos * fzl;
      const y = l.y + yRel;
      const inside = new THREE.Vector3(faceX - wnx * 2.5, y, faceZ - wnz * 2.5);
      const outside = new THREE.Vector3(faceX + wnx * 0.5, y, faceZ + wnz * 0.5);
      const dmg = ctx.damage;
      if (!dmg) return 'error: damage core not ready';
      const blast = (ctx.fx as unknown as { blast?: BlastFn }).blast;
      let reached = 0;
      if (typeof blast === 'function') {
        reached = dmg.apply({ position: inside, radius: r, impulse: power, kind: 'explosion', source: 'agent.city', dir: new THREE.Vector3(-wnx, 0, -wnz) });
        // a method of the fx system (F01 reads this.kit): call it bound
        blast.call(ctx.fx, { position: outside, radius: r, impulse: power, damage: false, source: 'agent.city' });
      } else {
        const bn = (dmg as unknown as { blastNow?: (i: Record<string, unknown>) => number }).blastNow;
        reached = bn
          ? bn.call(dmg, { position: inside, radius: r, impulse: power, kind: 'explosion', source: 'agent.city', legacyEvent: true })
          : dmg.apply({ position: inside, radius: r, impulse: power, kind: 'explosion', source: 'agent.city', legacyEvent: true });
      }
      return `blast at ${label(l)} floor ${Math.round(floor)} (slab ${l.slabAt(yRel)}) power ${power} r ${Math.round(r)} → reached ${reached}`;
    }
    default:
      return `error: unknown "city ${sub}". ${CITY_DOC}`;
  }
}
