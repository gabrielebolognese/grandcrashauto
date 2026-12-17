import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import { copyLook, type Appearance } from '../../npc/appearance';
import { Army, MODE, ST, UNIT } from './Army';
import type { ClashRender } from './Render';

/**
 * T8-N12 · the soldiers nearest the camera become real C01 bodies (pool handles: skinned, shadows, blink) while their
 * box soldier hides (`ClashRender.skip`): fighters trade jabs, hooks, kicks and uppercuts on the exchange rhythm,
 * cheering ones cheer, standing ones hold their guard. They wear their army's colours and a helmet (the side's C03
 * looks), stand exactly where the GPU draws them (`ClashRender.posOf`), and let go when they fall / fly / leave.
 * Picked at 5 Hz from the render's near list (nearest first), placed every frame. Foot soldiers only (no horses).
 */

const K_NONE = 0, K_FIGHT = 1, K_CHEER = 2, K_GUARD = 3;
const MOVES = ['jabR', 'hook', 'jabL', 'kick', 'uppercut', 'jabR', 'roundhouse'];

interface Slot {
  h: CharacterHandle;
  agent: number;
  kind: number;
  look: Appearance;
  next: number;
  move: number;
}

const _p = { x: 0, y: 0, z: 0, yaw: 0 };

export class ClashHands {
  private slots: Slot[] = [];
  private readonly cap: number;
  private readonly of: Int16Array;
  private readonly want: Uint8Array;
  private keys = new Float64Array(256);
  private pickT = 0;
  private time = 0;

  constructor(private ctx: GameContext, agentCap: number) {
    const q = ctx.quality;
    this.cap = q.isMobile ? 6 : q.level === 'low' ? 8 : 16;
    this.of = new Int16Array(agentCap).fill(-1);
    this.want = new Uint8Array(agentCap);
  }

  get count(): number {
    let n = 0;
    for (const s of this.slots) if (s.agent >= 0) n++;
    return n;
  }

  /** Before the render update (5 Hz): the nearest foot soldiers of the last near list get a body. */
  pick(A: Army, R: ClashRender, looks: readonly Appearance[][], camX: number, camZ: number, dt: number): void {
    this.pickT -= dt;
    if (this.pickT > 0) return;
    this.pickT = 0.2;
    const chars = this.ctx.characters;
    if (!chars || this.cap <= 0) {
      this.releaseAll(R);
      return;
    }
    const D2 = 26 * 26;
    const nn = R.nearN;
    if (this.keys.length < nn) this.keys = new Float64Array(nn);
    let k = 0;
    for (let s = 0; s < nn; s++) {
      const i = R.nearIdx[s];
      if (kindOf(A, i) === K_NONE) continue;
      const dx = A.x[i] - camX, dz = A.z[i] - camZ;
      const d2 = dx * dx + dz * dz;
      if (d2 > D2) continue;
      const key = Math.floor((this.of[i] >= 0 ? d2 * 0.72 : d2) * 16);
      this.keys[k++] = key * 65536 + i;
    }
    const sub = this.keys;
    sub.fill(Infinity, k);
    sub.sort();
    const take = Math.min(k, this.cap);
    for (let q = 0; q < take; q++) this.want[sub[q] % 65536] = 1;
    for (const s of this.slots) {
      if (s.agent < 0) continue;
      if (this.want[s.agent]) this.want[s.agent] = 0;
      else this.release(s, R);
    }
    for (let q = 0; q < take; q++) {
      const i = sub[q] % 65536;
      if (!this.want[i]) continue;
      this.want[i] = 0;
      const s = this.freeSlot(chars);
      if (!s) break;
      this.assign(s, A, R, looks, i);
    }
  }

  /** After the render update: every body follows its soldier. */
  place(A: Army, R: ClashRender, t: number, dt: number, camX: number, camZ: number): void {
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
      if (kind !== s.kind) this.pose(s, A, i, kind);
      // fighters: the next move on the exchange rhythm
      if (s.kind === K_FIGHT && this.time >= s.next) {
        s.move = (s.move + 1 + ((A.seed[i] * 7) | 0)) % MOVES.length;
        s.h.play(MOVES[s.move], 0.08, 0.9 + A.seed[i] * 0.3, true);
        s.next = this.time + 0.45 + Math.random() * 0.5;
      }
      s.h.setPose(_p.x, _p.y, _p.z, _p.yaw);
    }
  }

  private freeSlot(chars: NonNullable<GameContext['characters']>): Slot | null {
    for (const s of this.slots) if (s.agent < 0) return s;
    if (this.slots.length >= this.cap) return null;
    const n = this.slots.length;
    const h = chars.create({ look: 'random', seed: 0xc1a500 + n * 7919, clip: 'guard', shadow: true });
    h.visible = false;
    const s: Slot = { h, agent: -1, kind: K_NONE, look: copyLook({} as Appearance, h.appearance), next: 0, move: n };
    this.slots.push(s);
    return s;
  }

  private assign(s: Slot, A: Army, R: ClashRender, looks: readonly Appearance[][], i: number): void {
    s.agent = i;
    this.of[i] = this.slots.indexOf(s);
    R.skip[i] = 1;
    const L = looks[A.side[i]];
    if (L.length) {
      copyLook(s.look, L[(A.seed[i] * L.length) | 0]);
      s.h.setLook?.(s.look);
    }
    s.h.setSoot(A.soot[i]);
    s.kind = K_NONE;
    this.pose(s, A, i, kindOf(A, i));
    if (R.posOf(i, 0, _p)) s.h.setPose(_p.x, _p.y, _p.z, _p.yaw);
    s.h.visible = true;
  }

  private pose(s: Slot, A: Army, i: number, kind: number): void {
    s.kind = kind;
    const r = 0.9 + 0.2 * A.seed[i];
    if (kind === K_FIGHT) {
      s.h.play('guard', 0.12, r);
      s.next = this.time + Math.random() * 0.3;
    } else if (kind === K_CHEER) s.h.play('cheer', 0.25, r);
    else s.h.play('guard', 0.25, r);
  }

  private release(s: Slot, R: ClashRender): void {
    if (s.agent >= 0) {
      R.skip[s.agent] = 0;
      this.of[s.agent] = -1;
    }
    s.agent = -1;
    s.kind = K_NONE;
    s.h.visible = false;
  }

  releaseAll(R: ClashRender | null): void {
    for (const s of this.slots) {
      if (s.agent >= 0) {
        if (R) R.skip[s.agent] = 0;
        this.of[s.agent] = -1;
      }
      s.agent = -1;
      s.kind = K_NONE;
      s.h.visible = false;
    }
  }

  dispose(R: ClashRender | null): void {
    this.releaseAll(R);
    for (const s of this.slots) s.h.dispose();
    this.slots.length = 0;
  }
}

/** Which body pose soldier i wants (K_NONE = stays a box soldier). */
function kindOf(A: Army, i: number): number {
  const st = A.st[i];
  if (st === ST.none || st === ST.fly || st === ST.fallen || st === ST.down || A.unit[i] === UNIT.cavalry) return K_NONE;
  const m = A.mode[i];
  if (m === MODE.fight) return K_FIGHT;
  if (m === MODE.cheer) return K_CHEER;
  if (m === MODE.stand && A.unit[i] !== UNIT.archer) return K_GUARD;
  return K_NONE;
}
