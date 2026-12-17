import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { Rng } from '../../core/rng';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo } from '../../terrain/gen/water';
import { MC } from './config';
import { blowholeBoom } from './sound';

/**
 * T4-N02 · the Blowhole: where the Maw spits out what it swallowed. Placed once per Maw 2–6 km away on water
 * (seeded from the Maw's ABSOLUTE centre, downstream of the wind), a calm white boil until something arrives.
 * Swallowed bodies queue (≤ 24, the oldest is spat out at once when full) and come out 2–5 s later in bursts: an F09
 * cataclysm column (300 m), each body re-enabled at the top of the boil with 60–90 m/s up + a random tumble. While
 * the Maw spins it also erupts on its own every 20 s (spectacle). Position LOCAL (shifted by the owner).
 */

export const K_BODY = 0;
export const K_SHIP = 1;
export const K_PERSON = 2;

const WI = newWaterInfo();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _lv = { x: 0, y: 0, z: 0 };
const _av = { x: 0, y: 0, z: 0 };
const _tp = { x: 0, y: 0, z: 0 };

export class Blowhole {
  /** LOCAL position on the water + still level there */
  x = 0;
  z = 0;
  y = 0;
  placed = false;
  on = true;
  /** distance from the Maw (m) and compass bearing (deg) for the status line */
  dist = 0;
  bearing = 0;
  private readonly qH = new Float64Array(MC.blowhole.queue);
  private readonly qK = new Uint8Array(MC.blowhole.queue);
  private readonly qT = new Float64Array(MC.blowhole.queue);
  private readonly qShip: string[] = [];
  private qN = 0;
  private lastBig = -1e9;
  private nextAuto = 0;
  bursts = 0;
  /** the last update() burst carried a ship */
  lastShip = false;
  ejected = 0;

  constructor(private ctx: GameContext) {
    for (let i = 0; i < MC.blowhole.queue; i++) this.qShip.push('');
  }

  get queued(): number {
    return this.qN;
  }

  /**
   * Find the spot: ABSOLUTE Maw centre (seed), rim radius R. Water (sea or lake) ≥ 12 m deep, 2–6 km downwind; tries
   * bearings ±20…±110° and nearer distances; falls back to the Maw's own centre (it spits from its throat).
   */
  place(ax: number, az: number, R: number, now: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const rng = Rng.from(CONFIG.game.seed, Math.round(ax / 10), Math.round(az / 10), 2202);
    const w = GLOBAL_UNIFORMS.uWind.value;
    const wl = Math.sqrt(w.x * w.x + w.z * w.z);
    const base = wl > 0.3 ? Math.atan2(w.z, w.x) : rng.next() * Math.PI * 2;
    const B = MC.blowhole;
    const d0 = Math.max(B.min, R * 2.2) + rng.next() * Math.max(0, B.max - Math.max(B.min, R * 2.2));
    const offs = [0, 0.35, -0.35, 0.7, -0.7, 1.2, -1.2, 1.9, -1.9, Math.PI];
    const dists = [d0, d0 * 0.75, Math.max(B.min, R * 2.2), B.max];
    this.placed = true;
    this.nextAuto = now + B.every * 0.6;
    for (const d of dists) {
      for (const a of offs) {
        const ang = base + a + (rng.next() - 0.5) * 0.15;
        const bx = ax + Math.cos(ang) * d;
        const bz = az + Math.sin(ang) * d;
        const I = ctx.terrain?.waterInfo?.(bx - o.x, bz - o.z, WI);
        if (!I || I.kind === 'none' || I.kind === 'river' || I.depth < 12) continue;
        this.x = bx - o.x;
        this.z = bz - o.z;
        this.y = I.level;
        this.dist = d;
        // compass bearing from the Maw (north = −Z)
        this.bearing = (((Math.atan2(bx - ax, -(bz - az)) * 180) / Math.PI) + 360) % 360;
        return;
      }
    }
    this.x = ax - o.x;
    this.z = az - o.z;
    this.y = CONFIG.world.waterLevel;
    this.dist = 0;
    this.bearing = 0;
  }

  shift(dx: number, dz: number): void {
    this.x -= dx;
    this.z -= dz;
  }

  /** Queue a swallowed body (handle), kind, ship id. When full the oldest comes out now. */
  push(kind: number, h: number, ship: string, now: number): void {
    if (this.qN >= this.qH.length) this.ejectAt(0);
    const i = this.qN++;
    const D = MC.blowhole.delay;
    this.qH[i] = h;
    this.qK[i] = kind;
    this.qShip[i] = ship;
    this.qT[i] = now + D[0] + Math.random() * (D[1] - D[0]);
  }

  /** Per frame: due bodies burst out; the boil erupts on its own every 20 s while the Maw spins. */
  update(now: number, spinning: boolean): number {
    let n = 0;
    this.lastShip = false;
    // one burst carries everything due within the next 0.6 s
    let due = false;
    for (let i = 0; i < this.qN; i++) if (this.qT[i] <= now) due = true;
    if (due) {
      for (let i = this.qN - 1; i >= 0; i--) {
        if (this.qT[i] <= now + 0.6) {
          if (this.qK[i] === K_SHIP) this.lastShip = true;
          this.ejectAt(i);
          n++;
        }
      }
      this.column(now, true);
    } else if (spinning && this.on && now >= this.nextAuto) this.column(now, false);
    return n;
  }

  /** Everything out now (the Maw closes / bites back). */
  flush(now: number): number {
    const n = this.qN;
    while (this.qN > 0) this.ejectAt(this.qN - 1);
    if (n) this.column(now, true);
    return n;
  }

  /** Remove queue entry i and throw its body out of the boil (or, Blowhole off, back up in the Maw: owner's job). */
  private ejectAt(i: number): void {
    const h = this.qH[i];
    const last = --this.qN;
    if (i !== last) {
      this.qH[i] = this.qH[last];
      this.qK[i] = this.qK[last];
      this.qT[i] = this.qT[last];
      this.qShip[i] = this.qShip[last];
    }
    const b = this.ctx.physics.world.getRigidBody(h);
    if (!b) return;
    const U = MC.blowhole.up;
    const a = Math.random() * Math.PI * 2;
    const r = Math.random() * 14;
    _tp.x = this.x + Math.cos(a) * r;
    _tp.y = this.y + 4 + Math.random() * 10;
    _tp.z = this.z + Math.sin(a) * r;
    _lv.x = Math.cos(a) * (3 + Math.random() * 9);
    _lv.y = U[0] + Math.random() * (U[1] - U[0]);
    _lv.z = Math.sin(a) * (3 + Math.random() * 9);
    _av.x = (Math.random() - 0.5) * 5;
    _av.y = (Math.random() - 0.5) * 3;
    _av.z = (Math.random() - 0.5) * 5;
    try {
      b.setTranslation(_tp, false);
      b.setEnabled(true);
      b.setLinvel(_lv, false);
      b.setAngvel(_av, true);
      this.ejected++;
    } catch {
      /* the owner removed it meanwhile */
    }
  }

  /** The 300 m column (big = cataclysm, rate-limited to one per 4 s; else a huge curtain). */
  column(now: number, burst: boolean): void {
    const ctx = this.ctx;
    this.nextAuto = now + MC.blowhole.every;
    const cam = ctx.engine.camera.position;
    const dx = cam.x - this.x, dz = cam.z - this.z;
    if (dx * dx + dz * dz > 9000 * 9000) return; // nobody to see it
    const big = now - this.lastBig > (burst ? 4 : 18);
    if (big) this.lastBig = now;
    _p.set(this.x, this.y, this.z);
    _v.set(0, -90, 0);
    try {
      ctx.fx.waterImpact?.({ position: _p, velocity: _v, size: big ? 40 : 18, cls: big ? 'cataclysm' : 'huge', waterY: this.y, events: false, moment: false, source: 'maw.blowhole' });
    } catch {
      /* fx down */
    }
    this.bursts++;
    blowholeBoom(ctx, _p, big);
  }

  /** The boil marker's mist + bubbles (called ~5 Hz by the owner while near). */
  boil(): void {
    const fx = this.ctx.fx;
    const a = Math.random() * Math.PI * 2;
    const r = Math.random() * 22;
    _p.set(this.x + Math.cos(a) * r, this.y, this.z + Math.sin(a) * r);
    try {
      fx.bubbles?.(_p, 4 + Math.random() * 4);
      if (Math.random() < 0.3) {
        _v.set(0, 3, 0);
        fx.mist?.(_p, _v, 10);
      }
    } catch {
      /* fx down */
    }
  }

  clear(): void {
    this.qN = 0;
    this.placed = false;
  }
}
