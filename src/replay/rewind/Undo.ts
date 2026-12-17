import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

/**
 * T2-N05 · Rewind: the creation log of destruction (game time + where), undone when the cursor crosses back over it.
 * Owners are duck-typed (every one is optional): D01 `damage.restoreAll({ near, radius })` is the universal partial
 * restore (D03 collapses, D06 glass, W-bridges… hook into it), W06 craters `remove?(id)` when it exists, wildfire
 * `clearNear` for fires started after the cursor. Preallocated ring of 64 entries.
 */

export const U_DESTROYED = 1;
export const U_COLLAPSE = 2;
export const U_EXPLOSION = 3;
export const U_CRATER = 4;

interface Entry {
  t: number;
  kind: number;
  readonly pos: THREE.Vector3;
  radius: number;
  id: number;
  /** Undone during this rewind (it stays undone even if the cursor scrubs forward again). */
  undone: boolean;
  live: boolean;
}

interface DamageLike {
  restoreAll?(o?: { near?: THREE.Vector3; radius?: number }): void;
}
interface CratersLike {
  remove?(id: number): void;
}
interface WildfireLike {
  clearNear?(p: THREE.Vector3, r: number): void;
}

const CAP = 64;

export class UndoLog {
  private readonly e: Entry[] = [];
  private head = 0;
  /** Undos queued this rewind (spread over frames). */
  private readonly queue: Entry[] = [];
  /** Explosions crossed this frame (the reversed boom). */
  crossedBlast = 0;
  undoneCount = 0;
  /** Called for every destruction undone (the inhale effect). */
  onUndo: ((pos: THREE.Vector3, radius: number) => void) | null = null;
  private readonly offs: (() => void)[] = [];

  constructor(
    private readonly ctx: GameContext,
    private readonly now: () => number,
    private readonly recording: () => boolean,
  ) {
    for (let i = 0; i < CAP; i++) this.e.push({ t: 0, kind: 0, pos: new THREE.Vector3(), radius: 0, id: -1, undone: false, live: false });
  }

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('damage.destroyed', (d) => this.add(U_DESTROYED, d.position, d.size, -1)),
      ev.on('collapse.fall', (d) => this.add(U_COLLAPSE, d.position, Math.max(12, d.height * 0.7), -1)),
      ev.on('explosion', (d) => this.add(U_EXPLOSION, d.position, d.radius, -1)),
      ev.on('craters.added', (d) => this.add(U_CRATER, d.position, d.radius, d.id)),
    );
  }

  private add(kind: number, p: THREE.Vector3 | undefined, r: number, id: number): void {
    if (!this.recording() || !p || !Number.isFinite(p.x + p.y + p.z)) return;
    const t = this.now();
    // the same collapse / building dies in many pieces: merge entries close in time and space
    const prev = this.e[(this.head + CAP - 1) % CAP];
    if (prev.live && prev.kind === kind && t - prev.t < 0.5 && prev.pos.distanceToSquared(p) < 100) {
      prev.radius = Math.max(prev.radius, r);
      return;
    }
    const e = this.e[this.head];
    this.head = (this.head + 1) % CAP;
    e.t = t;
    e.kind = kind;
    e.pos.copy(p);
    e.radius = Number.isFinite(r) ? Math.max(0.5, r) : 4;
    e.id = id;
    e.undone = false;
    e.live = true;
  }

  /** Rewinding: every live entry younger than `cursor` is queued for its undo (once). */
  cross(cursor: number): void {
    for (let i = 0; i < CAP; i++) {
      const e = this.e[i];
      if (!e.live || e.undone || e.t <= cursor) continue;
      e.undone = true;
      if (e.kind === U_EXPLOSION) this.crossedBlast = Math.max(this.crossedBlast, e.radius);
      this.queue.push(e);
    }
  }

  /** Run up to `n` queued undos (call every frame while rewinding). */
  step(n: number, margin: number): void {
    const { ctx } = this;
    const dmg = (ctx.damage ?? (ctx.features as Record<string, unknown>).damage) as DamageLike | undefined;
    for (let k = 0; k < n && this.queue.length; k++) {
      const e = this.queue.shift()!;
      this.undoneCount++;
      try {
        if (e.kind === U_CRATER) {
          (ctx.features as Record<string, unknown> as { craters?: CratersLike }).craters?.remove?.(e.id); // TODO(T2-N05): W06 remove(id)
          continue;
        }
        const r = e.kind === U_EXPLOSION ? e.radius * 1.4 + margin : e.radius + margin;
        dmg?.restoreAll?.({ near: e.pos, radius: r });
        this.onUndo?.(e.pos, e.kind === U_EXPLOSION ? e.radius : r);
        if (e.kind === U_EXPLOSION) (ctx.features as Record<string, unknown> as { wildfire?: WildfireLike }).wildfire?.clearNear?.(e.pos, e.radius * 1.2);
      } catch {
        /* an owner threw: the rest still undoes */
      }
    }
  }

  /** Flush what's left (release). */
  flush(margin: number): void {
    this.step(this.queue.length, margin);
  }

  /** Branch at `cursor`: entries of the undone future go. */
  truncate(cursor: number): void {
    for (const e of this.e) if (e.live && e.t > cursor) e.live = false;
    for (const e of this.e) e.undone = false;
    this.queue.length = 0;
  }

  /** Cancelled rewind (back to the present): nothing is forgotten. */
  reset(): void {
    for (const e of this.e) e.undone = false;
    this.queue.length = 0;
  }

  shift(dx: number, dz: number): void {
    for (const e of this.e) {
      e.pos.x -= dx;
      e.pos.z -= dz;
    }
  }

  clear(): void {
    for (const e of this.e) e.live = false;
    this.queue.length = 0;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
  }
}
