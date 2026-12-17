import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { Rng } from '../../core/rng';
import { lookAppearance } from '../../npc/appearance';
import type { CharacterHandle } from '../characters/types';
import { reportError } from '../../core/debugOverlay';

/**
 * T8-N05-b · the festival front row: 60 real C01 pool characters (20 on phones) in white, dancing in the 14 rows
 * between the crowd area and the stage. Unlike the C04 crowd behind them they can be hit one by one: a blast or a car
 * throws them as C03 ragdolls in a puff of their paint colour (the people paint list tints them), they get back up
 * and dance on. The drop: everyone cheers, arms up. Positions are kept in the site frame (u across, v toward the
 * stage), so the festival's own origin-shift is all they need.
 */

type St = 'dance' | 'cheer' | 'rag' | 'getup';

interface Dancer {
  h: CharacterHandle;
  u: number;
  v: number;
  yaw: number;
  clip: string;
  rate: number;
  st: St;
  t: number;
  ragId: number;
  front: boolean;
  /** World return point (after a ragdoll). */
  x: number;
  y: number;
  z: number;
}

/** The festival API the dancers use (Festival implements it). */
export interface DanceFloor {
  readonly yaw: number;
  readonly seq: number;
  toWorld(u: number, y: number, v: number, out: THREE.Vector3): THREE.Vector3;
  palette(): readonly number[];
}

const BASE_CLIPS = ['dance', 'dance', 'dance', 'jump', 'cheer', 'dance', 'clap', 'dance'];
const _p = new THREE.Vector3();

export class FestivalDancers {
  private list: Dancer[] = [];
  private lastUpdate = 0;
  /** Bodies thrown (stats). */
  thrown = 0;

  constructor(private ctx: GameContext, private floor: DanceFloor, n: number, frontV: number) {
    const C = ctx.characters;
    if (!C || n <= 0) return;
    const rng = Rng.from(0x7e57, floor.seq, n);
    const perRow = 12;
    const rows = Math.ceil(n / perRow);
    for (let k = 0; k < n; k++) {
      const row = Math.floor(k / perRow);
      const col = k % perRow;
      const u = (col - (perRow - 1) / 2) * 3.4 + (row % 2) * 1.7 + rng.range(-0.6, 0.6);
      const v = frontV - row * (14 / Math.max(1, rows)) + rng.range(-0.5, 0.5);
      const app = lookAppearance('random', rng);
      // dancers in white: the paint shows
      app.top = rng.next() < 0.75 ? 0xffffff : 0xfff4e0;
      app.bottom = rng.next() < 0.6 ? 0xf4f2ee : 0xd9d2c5;
      try {
        const clip = BASE_CLIPS[Math.floor(rng.next() * BASE_CLIPS.length)];
        const h = C.create({ look: app, shadow: k < 24, rubberneck: true, clip });
        const yaw = floor.yaw + rng.range(-0.35, 0.35);
        const d: Dancer = { h, u, v, yaw, clip, rate: rng.range(0.92, 1.1), st: 'dance', t: rng.range(0, 2), ragId: -1, front: false, x: 0, y: 0, z: 0 };
        this.place(d);
        h.play(clip, 0, d.rate, true);
        this.list.push(d);
      } catch (err) {
        reportError('[festival] dancer failed', err);
        break;
      }
    }
  }

  get count(): number {
    return this.list.length;
  }

  private place(d: Dancer): void {
    this.floor.toWorld(d.u, 0, d.v, _p);
    let gy = _p.y;
    try {
      gy = this.ctx.world.groundHeightAt(_p.x, _p.z);
    } catch {
      /* keep the site height */
    }
    d.h.setPose(_p.x, Number.isFinite(gy) ? gy : _p.y, _p.z, d.yaw);
  }

  /** The drop: everyone cheers with arms up for ~2.5 s. */
  drop(): void {
    for (const d of this.list) {
      if (d.st !== 'dance' && d.st !== 'cheer') continue;
      d.st = 'cheer';
      d.t = 2 + Math.random() * 1.2;
      d.h.play(Math.random() < 0.7 ? 'cheer' : 'jump', 0.15, 1, true);
    }
  }

  /** A small blast nearby (they think it's the show): the ones not thrown cheer. */
  cheer(p: THREE.Vector3, r: number): void {
    const r2 = r * r;
    for (const d of this.list) {
      if (d.st !== 'dance') continue;
      const m = d.h.matrix.elements;
      if ((m[12] - p.x) ** 2 + (m[14] - p.z) ** 2 > r2) continue;
      d.st = 'cheer';
      d.t = 1.5 + Math.random() * 2;
      d.h.play('cheer', 0.2, 1, true);
    }
  }

  /**
   * Throw the dancers within r of p (LOCAL): speed at the centre (m/s, falls off), plus `carry` (a car's velocity × k).
   * Each goes up in a puff of a palette colour. Returns how many flew.
   */
  hit(p: THREE.Vector3, r: number, speed: number, carry: THREE.Vector3 | null = null, max = 16): number {
    const rd = this.ctx.ragdolls;
    if (!rd || !this.list.length) return 0;
    const pal = this.floor.palette();
    let n = 0;
    for (const d of this.list) {
      if (n >= max) break;
      if (d.st === 'rag' || !d.h.alive) continue;
      const m = d.h.matrix.elements;
      const dx = m[12] - p.x, dz = m[14] - p.z;
      const dist = Math.sqrt(dx * dx + dz * dz);
      if (dist > r) continue;
      const f = Math.pow(Math.max(0, 1 - dist / r), 0.7);
      const sp = speed * f + 2.5;
      const ux = dist > 0.01 ? dx / dist : Math.random() - 0.5, uz = dist > 0.01 ? dz / dist : Math.random() - 0.5;
      const vx = ux * sp + (carry ? carry.x : 0), vz = uz * sp + (carry ? carry.z : 0);
      const vy = sp * (0.45 + Math.random() * 0.25) + 2 + (carry ? Math.abs(carry.y) : 0);
      if (this.launch(d, vx, vy, vz)) {
        n++;
        const c = pal[Math.floor(Math.random() * pal.length)];
        _p.set(m[12], m[13] + 1.1, m[14]);
        this.ctx.fx.powder?.(_p, 2.2, c, 6, 2.6);
        this.ctx.fx.paint?.people(_p.x, _p.y, _p.z, 1.6, c);
      }
    }
    this.thrown += n;
    return n;
  }

  private launch(d: Dancer, vx: number, vy: number, vz: number): boolean {
    const rd = this.ctx.ragdolls;
    const h = d.h;
    if (!rd) return false;
    const ref = { id: -1 };
    const id = rd.launch({
      look: h.appearance,
      scale: h.appearance.scale,
      from: { matrix: h.matrix, clip: h.clip, t: 0 },
      velocity: { x: vx, y: vy, z: vz },
      spin: { x: (Math.random() - 0.5) * 7, y: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 7 },
      source: 'blast',
      soot: h.soot,
      owner: {
        kind: 'char',
        id: h.id,
        onReturn: (r) => {
          if (d.ragId !== ref.id || !h.alive) return;
          d.ragId = -1;
          h.visible = true;
          h.setPose(r.x, r.y, r.z, r.yaw);
          if (r.standing) {
            this.backToDance(d);
            return;
          }
          d.st = 'getup';
          d.front = r.front;
          d.x = r.x;
          d.y = r.y;
          d.z = r.z;
          d.yaw = r.yaw;
          h.play(r.front ? 'getUpFront' : 'getUpBack', 0, 1, true);
        },
        onLost: () => {
          if (d.ragId !== ref.id || !h.alive) return;
          d.ragId = -1;
          h.visible = true;
          this.place(d);
          this.backToDance(d);
        },
      },
    });
    if (id < 0) return false;
    ref.id = id;
    d.ragId = id;
    d.st = 'rag';
    h.visible = false;
    return true;
  }

  private backToDance(d: Dancer): void {
    d.st = 'dance';
    d.h.play(d.clip, 0.3, d.rate, true);
  }

  update(dt: number): void {
    this.lastUpdate += dt;
    for (const d of this.list) {
      switch (d.st) {
        case 'cheer':
          d.t -= dt;
          if (d.t <= 0) this.backToDance(d);
          break;
        case 'getup':
          if (d.h.clipDone) {
            // the get-up clips end a little away from the origin: move there, then face the stage again
            const dz = (d.front ? -0.3 : 0.42) * d.h.appearance.scale;
            d.x += Math.sin(d.yaw) * dz;
            d.z += Math.cos(d.yaw) * dz;
            d.yaw = this.floor.yaw + (Math.random() - 0.5) * 0.6;
            d.h.setPose(d.x, d.y, d.z, d.yaw);
            this.backToDance(d);
          }
          break;
        default:
          break;
      }
    }
  }

  /** Origin shift: the pending get-up points (the pool shifts the matrices itself). */
  shift(dx: number, dz: number): void {
    for (const d of this.list) {
      d.x -= dx;
      d.z -= dz;
    }
  }

  dispose(): void {
    const rd = this.ctx.ragdolls;
    for (const d of this.list) {
      if (d.ragId >= 0) {
        const id = d.ragId;
        d.ragId = -1;
        try {
          rd?.release(id);
        } catch {
          /* gone */
        }
      }
      d.h.dispose();
    }
    this.list.length = 0;
  }
}
