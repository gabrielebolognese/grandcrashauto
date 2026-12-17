import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import { copyLook, type Appearance } from '../../npc/appearance';
import { Agents, MODE, ST } from './Agents';
import type { TideRender } from './Render';
import { TIDE } from './config';

/**
 * T8-N07-b · the ~40 people of the pile nearest the camera become real C01 bodies (pool handles: skinned, shadows,
 * blink, live IK) while their box person hides (`TideRender.skip`). Every handle stands exactly where the GPU draws
 * that person (same extrapolation: `TideRender.posOf`) and wears its tide colours, so the swap never pops. Poses:
 *  - piled on top (surf): half of them scramble over the shoulders ahead (knees up, lean, hands down on the shoulders),
 *    the other half ride the hands, arms up, swaying;
 *  - pushing: leaning into the back ahead, both arms forward;
 *  - climbing a facade: knees up, hands reaching alternately up the wall;
 *  - cheering (roofs, the drain): the cheer clip.
 * Picked at 5 Hz from the render's near list (nearest first), placed every frame. LOCAL coordinates (the render's
 * buffer is re-anchored on an origin shift; handle matrices are shifted by the pool).
 */

/** The tide's colour palettes (Render.ts SHIRTS / PANTS / SKIN / HAIR, same order). */
const SHIRTS = [0xff7a6b, 0xffb38a, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0xfff4e0, 0x3f6e9e, 0xb8302a, 0x4f9a5a];
const PANTS = [0x2e3a55, 0x3f5f8a, 0xc8b48a, 0x1f2226, 0x6b6f78, 0x8a5a44];
const SKIN = [0xf1c9a5, 0xd9a47c, 0xa8704c, 0x6e4630];
const HAIR = [0x1b1612, 0x5a3a22, 0xd6b46a, 0x9a9a9a];

/** CPU twin of the shader's tHash (float64 here: an odd person may differ by one palette entry). */
function tHash(n: number): number {
  const s = Math.sin(n * 12.9898 + 4.1414) * 43758.5453;
  return s - Math.floor(s);
}

const K_NONE = 0, K_SHOULDER = 1, K_HANDSUP = 2, K_PUSH = 3, K_CLIMB = 4, K_CHEER = 5;

interface Slot {
  h: CharacterHandle;
  agent: number;
  kind: number;
  /** kindOf() the pose was chosen for (surf → shoulder-climb OR hands-up by seed). */
  raw: number;
  look: Appearance;
  ph: number;
}

const _p = { x: 0, y: 0, z: 0, yaw: 0 };
const _t = new THREE.Vector3();

export class TideHands {
  private slots: Slot[] = [];
  private readonly cap: number;
  /** agent → slot (-1). */
  private readonly of: Int16Array;
  private readonly want: Uint8Array;
  private keys = new Float64Array(512);
  private pickT = 0;
  private time = 0;

  constructor(private ctx: GameContext, agentCap: number) {
    const q = ctx.quality;
    this.cap = q.isMobile ? TIDE.handsPhone : q.level === 'low' ? Math.min(TIDE.hands, 20) : TIDE.hands;
    this.of = new Int16Array(agentCap).fill(-1);
    this.want = new Uint8Array(agentCap);
  }

  get count(): number {
    let n = 0;
    for (const s of this.slots) if (s.agent >= 0) n++;
    return n;
  }

  /** Before the render update: (5 Hz) the nearest piled people of the last near list get a handle. */
  pick(A: Agents, R: TideRender, camX: number, camZ: number, dt: number): void {
    this.pickT -= dt;
    if (this.pickT > 0) return;
    this.pickT = 0.2;
    const chars = this.ctx.characters;
    if (!chars || this.cap <= 0 || TIDE.handsDist <= 0) {
      this.releaseAll(R);
      return;
    }
    const D2 = TIDE.handsDist * TIDE.handsDist;
    const nn = R.nearN;
    if (this.keys.length < nn) this.keys = new Float64Array(nn);
    let k = 0;
    for (let s = 0; s < nn; s++) {
      const i = R.nearIdx[s];
      if (kindOf(A, i) === K_NONE) continue;
      const dx = A.x[i] - camX, dz = A.z[i] - camZ;
      const d2 = dx * dx + dz * dz;
      if (d2 > D2) continue;
      // nearest first; a person who already has a body gets a 15 % head start (no flicker at the edge)
      const key = Math.floor((this.of[i] >= 0 ? d2 * 0.72 : d2) * 16);
      this.keys[k++] = key * 32768 + i;
    }
    const sub = this.keys;
    sub.fill(Infinity, k);
    sub.sort();
    const take = Math.min(k, this.cap);
    for (let q = 0; q < take; q++) this.want[sub[q] % 32768] = 1;
    // release the ones no longer wanted
    for (const s of this.slots) {
      if (s.agent < 0) continue;
      if (this.want[s.agent]) this.want[s.agent] = 0;
      else this.release(s, R);
    }
    // assign the newcomers
    for (let q = 0; q < take; q++) {
      const i = sub[q] % 32768;
      if (!this.want[i]) continue;
      this.want[i] = 0;
      const s = this.freeSlot(chars);
      if (!s) break;
      this.assign(s, A, R, i);
    }
  }

  /** After the render update: every body follows its person (or lets go of it). */
  place(A: Agents, R: TideRender, t: number, dt: number, camX: number, camZ: number): void {
    this.time += dt;
    const nr2 = R.nearR * R.nearR;
    for (const s of this.slots) {
      const i = s.agent;
      if (i < 0) continue;
      const kind = kindOf(A, i);
      if (kind === K_NONE || !R.posOf(i, t, _p) || (_p.x - camX) ** 2 + (_p.z - camZ) ** 2 >= nr2) {
        this.release(s, R);
        continue;
      }
      if (kind !== s.raw) this.pose(s, A, i, kind);
      const h = s.h;
      h.setPose(_p.x, _p.y, _p.z, _p.yaw);
      // live layers for the closest ones (the C01 live budget is shared: ≤ 18 m only)
      if (h.distance > 18) continue;
      const an = h.live();
      if (!an) continue;
      const w = this.time * 4.2 + s.ph;
      const a = Math.sin(w), b = Math.sin(w + Math.PI);
      if (s.kind === K_SHOULDER) {
        // hands planted on the shoulders ahead, pulling up one side then the other
        an.lean(26 + 6 * a, 7 * a).aimArm('L', _t.set(0.3, 1.25 + 0.18 * a, 0.62)).aimArm('R', _t.set(-0.3, 1.25 + 0.18 * b, 0.62));
      } else if (s.kind === K_HANDSUP) {
        an.lean(-6, 9 * Math.sin(w * 0.35)).aimArm('L', _t.set(0.34 + 0.08 * a, 2.28, 0.12)).aimArm('R', _t.set(-0.34 + 0.08 * b, 2.28, 0.12)).headLook(0, -25);
      } else if (s.kind === K_PUSH) {
        an.lean(20, 0).aimArm('L', _t.set(0.24, 1.38 + 0.05 * a, 0.58)).aimArm('R', _t.set(-0.24, 1.38 + 0.05 * b, 0.58));
      } else if (s.kind === K_CLIMB) {
        an.lean(-10, 0).aimArm('L', _t.set(0.3, 2.05 + 0.25 * a, 0.36)).aimArm('R', _t.set(-0.3, 2.05 + 0.25 * b, 0.36)).headLook(0, -35);
      } else an.aimArm('L', null).aimArm('R', null);
    }
  }

  private freeSlot(chars: NonNullable<GameContext['characters']>): Slot | null {
    for (const s of this.slots) if (s.agent < 0) return s;
    if (this.slots.length >= this.cap) return null;
    const n = this.slots.length;
    const h = chars.create({ look: 'random', seed: 0x71de00 + n * 7919, clip: 'idle', shadow: true, rubberneck: true });
    h.visible = false;
    const s: Slot = { h, agent: -1, kind: K_NONE, raw: K_NONE, look: copyLook({} as Appearance, h.appearance), ph: n * 1.7 };
    this.slots.push(s);
    return s;
  }

  private assign(s: Slot, A: Agents, R: TideRender, i: number): void {
    s.agent = i;
    this.of[i] = this.slots.indexOf(s);
    R.skip[i] = 1;
    const sd = A.seed[i];
    // wear the person's tide colours (the box / quad it replaces)
    const L = s.look;
    L.skin = SKIN[Math.floor(tHash(sd * 31 + 1) * 3.99)];
    L.top = SHIRTS[Math.floor(tHash(sd * 31 + 2) * 9.99)];
    L.bottom = PANTS[Math.floor(tHash(sd * 31 + 5) * 5.99)];
    L.hair = HAIR[Math.floor(tHash(sd * 31 + 7) * 3.99)];
    s.h.setLook?.(L);
    s.h.setSoot(A.soot[i]);
    s.ph = sd * 40;
    s.kind = K_NONE;
    this.pose(s, A, i, kindOf(A, i));
    if (R.posOf(i, 0, _p)) s.h.setPose(_p.x, _p.y, _p.z, _p.yaw);
    s.h.visible = true;
  }

  private pose(s: Slot, A: Agents, i: number, kind: number): void {
    s.raw = kind;
    if (kind === K_SHOULDER || kind === K_HANDSUP) kind = A.seed[i] < 0.5 ? K_SHOULDER : K_HANDSUP;
    s.kind = kind;
    const h = s.h;
    const r = 0.85 + 0.3 * A.seed[i];
    if (kind === K_SHOULDER) h.play('march', 0.25, 1.25 * r);
    else if (kind === K_HANDSUP) h.play('sway', 0.25, r);
    else if (kind === K_PUSH) h.play('walk', 0.25, 0.55 * r);
    else if (kind === K_CLIMB) h.play('march', 0.25, 0.9 * r);
    else h.play('cheer', 0.25, r);
  }

  private release(s: Slot, R: TideRender): void {
    if (s.agent >= 0) {
      R.skip[s.agent] = 0;
      this.of[s.agent] = -1;
    }
    s.agent = -1;
    s.kind = K_NONE;
    s.h.visible = false;
  }

  releaseAll(R: TideRender | null): void {
    for (const s of this.slots) {
      if (s.agent >= 0 && R) R.skip[s.agent] = 0;
      if (s.agent >= 0) this.of[s.agent] = -1;
      s.agent = -1;
      s.kind = K_NONE;
      s.h.visible = false;
    }
  }

  /** The tide is gone: give the pool its slots back. */
  dispose(R: TideRender | null): void {
    this.releaseAll(R);
    for (const s of this.slots) s.h.dispose();
    this.slots.length = 0;
  }
}

/** Which body pose person i wants (K_NONE = stays a box person). */
function kindOf(A: Agents, i: number): number {
  const st = A.st[i];
  if (st === ST.none || st === ST.fly || st === ST.fallen) return K_NONE;
  const m = A.mode[i];
  if (m === MODE.surf) return K_SHOULDER;
  if (m === MODE.push) return K_PUSH;
  if (m === MODE.climb) return K_CLIMB;
  if (m === MODE.cheer) return K_CHEER;
  return K_NONE;
}
