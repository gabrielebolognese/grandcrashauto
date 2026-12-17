import type * as THREE from 'three';
import type { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { skyPlanes } from '../hero/planeHit';
import { RIVAL } from './config';

/** H09 AI states (a FighterInput: they write the same intents / autopilot the player's hero uses). */
export type RivalState =
  | 'idle' | 'landing' | 'approach' | 'rush' | 'zone' | 'beam' | 'throw' | 'dodge' | 'retreat' | 'ascend' | 'knocked' | 'defeated';

/** What a decision reads (filled by the rival every 0.4 s; plain numbers). */
export interface AiInput {
  dist: number;
  hpFrac: number;
  eclipse: boolean;
  beamCd: number;
  throwCd: number;
  retreated: boolean;
  current: RivalState;
  heroActive: boolean;
  /** Something throwable around (car ≤ 60 m / sky plane ≤ 600 m). */
  canThrow: boolean;
}

const CHOICES: RivalState[] = ['approach', 'rush', 'zone', 'beam', 'throw', 'retreat'];
const W = new Float32Array(CHOICES.length);

/**
 * One decision: weights by distance, HP and cooldowns, a little seeded noise, a bonus for staying (no dithering).
 * ≈ 0.01 ms.
 */
export function decide(inp: AiInput, rng: Rng): RivalState {
  if (!inp.heroActive) return 'idle';
  const A = RIVAL.ai;
  const d = inp.dist;
  W[0] = d > 40 ? 1.2 + Math.min(1, (d - 40) / 400) : 0.15; // approach
  W[1] = d < A.rushRange * 6 ? 2.2 : d < 80 ? 0.55 : 0.08; // rush
  W[2] = d > 30 && d < 500 ? 1.0 : 0.3; // zone
  W[3] = inp.beamCd <= 0 && d > 90 ? (inp.eclipse ? 1.5 : 0.75) : 0; // beam
  W[4] = inp.throwCd <= 0 && inp.canThrow ? 0.7 : 0; // throw
  W[5] = inp.hpFrac < A.retreatHp && !inp.retreated ? 2.4 : 0; // retreat
  let best = 0;
  let bw = -1;
  for (let i = 0; i < CHOICES.length; i++) {
    if (W[i] <= 0) continue;
    let w = W[i] + rng.range(0, 0.45);
    if (CHOICES[i] === inp.current) w += 0.35;
    if (w > bw) {
      bw = w;
      best = i;
    }
  }
  return CHOICES[best];
}

const BEARINGS = 10;

/**
 * Spectacle positioning: the bearing (rad, from the hero toward where the rival should stand) whose firing line —
 * from there through the hero — has a sky plane, a tall building or a crowded block within `lineCone` behind the hero.
 * cur = the bearing now (staying near it scores a little). ≈ 0.05 ms (10 bearings × planes + nearby lots).
 */
export function firingLine(ctx: GameContext, hero: THREE.Vector3, cur: number, stats: { plane: number; tower: number }): number {
  const cosC = Math.cos(RIVAL.ai.lineCone * (Math.PI / 180));
  const planes = skyPlanes(ctx);
  const lots = ctx.world.data?.buildings ?? [];
  let best = cur;
  let bs = -Infinity;
  stats.plane = 0;
  stats.tower = 0;
  for (let i = 0; i < BEARINGS; i++) {
    const b = cur + (i / BEARINGS) * Math.PI * 2;
    // the shot travels from the rival (at bearing b) through the hero: along −(sin b, cos b)
    const fx = -Math.sin(b), fz = -Math.cos(b);
    let s = 0;
    let pl = 0;
    let tw = 0;
    for (let k = 0; k < planes.length; k++) {
      const p = planes[k];
      if (p.gone || p.down) continue;
      const dx = p.pos.x - hero.x, dz = p.pos.z - hero.z, dy = p.pos.y - hero.y;
      const h = Math.sqrt(dx * dx + dz * dz);
      if (h < 30 || h > 3000) continue;
      const along = (dx * fx + dz * fz) / h;
      if (along < cosC) continue;
      // a plane well above / below the line still reads (the beam sweeps): mild height penalty
      s += 3 / (1 + h / 1200) / (1 + Math.abs(dy) / 600);
      pl++;
    }
    for (let k = 0; k < lots.length; k++) {
      const L = lots[k];
      const dx = L.x - hero.x, dz = L.z - hero.z;
      if (dx > 420 || dx < -420 || dz > 420 || dz < -420) continue;
      const h = Math.sqrt(dx * dx + dz * dz);
      if (h < 20 || h > 420) continue;
      if ((dx * fx + dz * fz) / h < cosC) continue;
      s += Math.min(2, L.h / 60) * 0.35;
      if (L.h > 50) tw++;
    }
    // stay close to where he is (no teleport-dancing): −0.4 per half turn
    s -= 0.4 * Math.min(i, BEARINGS - i) / (BEARINGS / 2);
    if (s > bs) {
      bs = s;
      best = b;
      stats.plane = pl;
      stats.tower = tw;
    }
  }
  return best;
}
