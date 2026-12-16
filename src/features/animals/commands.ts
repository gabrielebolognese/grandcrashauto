import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import type { AnimalsSystem } from './AnimalsSystem';
import { BIRD_KIND } from './Birds';
import { ANIMALS } from './config';
import type { BirdKindName } from './types';
import { len2 } from '../../core/math';

/** `animals …` (C05 birds slice): spawn / list / knock / scatter / clear flocks. */
export const ANIMALS_DOC =
  'animals [list] · animals flock|murmuration [n] [here|ahead D|at <place|X Z>] (starlings) · animals gulls [n] [ground] [...] · ' +
  'animals geese [n] [...] · animals pigeons [n] [...] (on the ground, take off when you come) · animals scatter · ' +
  'animals knock [radius] [...] (birds there fall out of the sky) · animals ambient on|off · animals clear';

const _pos = new THREE.Vector3();

const KIND_WORDS: Record<string, BirdKindName> = {
  flock: 'starling', murmuration: 'starling', starlings: 'starling', starling: 'starling', birds: 'starling',
  gulls: 'gull', gull: 'gull', seagulls: 'gull', geese: 'goose', goose: 'goose', pigeons: 'pigeon', pigeon: 'pigeon',
};

/**
 * Where: `here`, `ahead D` (default per kind), `at <place | X Z>` (ABSOLUTE). Airborne players get flocks at their
 * own altitude ahead of them (fly straight into it). Returns LOCAL x/z + the player's altitude above that ground.
 */
function where(args: string[], ctx: GameContext, defAhead: number): { x: number; z: number; airY: number | null; yaw: number; name: string } | string {
  const me = playerPose(ctx);
  const ai = args.indexOf('at');
  if (ai >= 0) {
    const tg = ctx.commands.findTarget(args.slice(ai + 1));
    if (!tg) return `error: unknown target "${args.slice(ai + 1).join(' ')}" (places lists them, or at X Z)`;
    return { x: tg.x - ctx.origin.offset.x, z: tg.z - ctx.origin.offset.z, airY: null, yaw: me.yaw, name: tg.name };
  }
  let d = defAhead;
  if (args.includes('here')) d = 0;
  const hi = args.indexOf('ahead');
  if (hi >= 0) {
    const v = parseFloat(args[hi + 1] ?? '');
    if (Number.isFinite(v)) d = Math.max(0, Math.min(5000, v));
  }
  const x = me.position.x + me.forward.x * d, z = me.position.z + me.forward.z * d;
  let airY: number | null = null;
  if (ctx.game.state === 'driving') {
    const g = ctx.world.groundHeightAt(me.position.x, me.position.z);
    if (Number.isFinite(g) && me.position.y - g > 25) airY = me.position.y;
  }
  return { x, z, airY, yaw: me.yaw, name: d > 0 ? `${Math.round(d)} m ahead` : 'here' };
}

const num = (args: string[]): number | undefined => {
  for (let i = 0; i < args.length; i++) {
    if (args[i - 1] === 'ahead' || args[i - 1] === 'at' || (i >= 2 && args[i - 2] === 'at')) continue;
    const v = parseFloat(args[i]);
    if (Number.isFinite(v) && /^\d/.test(args[i])) return v;
  }
  return undefined;
};

export function runAnimals(sys: AnimalsSystem | null, args: string[], ctx: GameContext): string {
  const b = sys?.birdsSys;
  if (!sys || !b) return 'error: animals not running';
  const w0 = (args[0] ?? 'list').toLowerCase();
  if (w0 === 'list' || w0 === 'stats') {
    const lines = [`birds: ${b.alive} alive / ${b.used} (budget ${b.budget()}) · ${b.flocks.length} flock(s) · knocked ${b.stats.knocked} · hits ${b.stats.hits} · strikes ${b.stats.strikes} (engines on fire ${b.stats.engineFires}) · ambient ${ANIMALS.ambient ? 'on' : 'off'}`];
    const me = playerPose(ctx);
    for (const f of b.flocks) {
      const i = b.info(f);
      const d = len2(f.p.cx - me.position.x, f.p.cz - me.position.z);
      lines.push(`  #${i.id} ${i.kind} ${i.alive}/${i.count} · ${Math.round(d)} m away · at ${i.ax} ${i.az} · ${f.state === 'air' ? `${Math.round(f.p.cy)} m up` : f.state}${i.ambient ? ' · ambient' : ''}${f.leaving ? ' · leaving' : ''}`);
    }
    return lines.join('\n');
  }
  if (w0 === 'clear') {
    const n = b.flocks.length;
    b.clear();
    return `cleared ${n} flock(s)`;
  }
  if (w0 === 'ambient') {
    const v = (args[1] ?? '').toLowerCase();
    ANIMALS.ambient = v === 'off' ? false : v === 'on' ? true : !ANIMALS.ambient;
    if (!ANIMALS.ambient) for (let i = b.flocks.length - 1; i >= 0; i--) if (b.flocks[i].ambient) b.remove(b.flocks[i]);
    return `ambient bird life ${ANIMALS.ambient ? 'on' : 'off'}`;
  }
  if (w0 === 'scatter') {
    const me = playerPose(ctx);
    let n = 0;
    for (const f of b.flocks) if (b.burst(f, f.p.cx + (me.position.x - f.p.cx) * 0.2, f.p.cy - 10, f.p.cz + (me.position.z - f.p.cz) * 0.2, 1)) n++;
    return `${n} flock(s) scattered`;
  }
  if (w0 === 'knock') {
    const at = where(args.slice(1), ctx, 0);
    if (typeof at === 'string') return at;
    const r = num(args.slice(1)) ?? 80;
    let cx = at.x, cy = 0, cz = at.z;
    if (!args.includes('at') && !args.includes('ahead') && !args.includes('here')) {
      // nearest flock
      let best = Infinity;
      for (const f of b.flocks) {
        const d = len2(f.p.cx - at.x, f.p.cz - at.z);
        if (f.alive > 0 && d < best) {
          best = d;
          cx = f.p.cx;
          cz = f.p.cz;
          cy = f.state === 'air' ? f.p.cy : f.p.groundY;
        }
      }
      if (!Number.isFinite(best)) return 'error: no flock to knock (animals flock first)';
    } else cy = (at.airY ?? b.groundAt(cx, cz)) + 40;
    _pos.set(cx, cy, cz);
    const n = b.knock(_pos, r, 0.6, 'command');
    return `${n} bird(s) knocked out of the sky (radius ${Math.round(r)} m)`;
  }
  if (w0 === 'herd' || w0 === 'herds' || w0 === 'stampede') return 'error: herds come with the rest of C05 (cows, horses, sheep…); birds work now: animals flock / gulls / geese / pigeons';
  const kind = KIND_WORDS[w0];
  if (!kind) return `error: ${ANIMALS_DOC}`;
  const K = BIRD_KIND[kind];
  const rest = args.slice(1);
  const n = Math.max(1, Math.round(num(rest) ?? K.count));
  const at = where(rest, ctx, kind === 'pigeon' ? 35 : kind === 'gull' ? 120 : kind === 'goose' ? 450 : 260);
  if (typeof at === 'string') return at;
  const ground = kind === 'pigeon' ? !rest.includes('air') : rest.includes('ground') || rest.includes('beach');
  const gy = b.groundAt(at.x, at.z);
  let x = at.x, z = at.z, heading = at.yaw;
  let y = gy + K.alt;
  if (at.airY !== null && !ground) y = Math.max(gy + 30, at.airY);
  if (kind === 'goose') {
    // the V crosses in front of you from one side
    const rx = -Math.cos(at.yaw), rz = Math.sin(at.yaw);
    const sgn = Math.random() < 0.5 ? 1 : -1;
    x += rx * 600 * sgn;
    z += rz * 600 * sgn;
    heading = Math.atan2(-rx * sgn, -rz * sgn);
    if (at.airY === null) y = b.groundAt(x, z) + K.alt;
  }
  _pos.set(x, y, z);
  const f = b.add({ kind, position: _pos, count: n, ground, heading });
  if (!f) return `error: no room for more birds (budget ${b.budget()}, ${b.used} used: animals clear)`;
  const i = b.info(f);
  return `${kind === 'starling' ? 'murmuration' : kind} #${i.id}: ${f.count} bird(s) ${ground ? 'on the ground' : `${Math.round(y - gy)} m up`} ${at.name} (at ${i.ax} ${i.az})${f.count < n ? ` · capped by the budget ${b.budget()}` : ''}`;
}
