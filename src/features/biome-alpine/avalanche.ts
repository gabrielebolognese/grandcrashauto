import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { ALPINE_SITES, peekZones, zoneSteps, type AvalancheZone } from '../../terrain/gen/alpineSites';
import { CFG } from './config';

/**
 * B04 · avalanche zones: snow slopes 28–45° above the snow line with a fall line ≥ 300 m (gen/alpineSites.ts, 2 km
 * cells, scanned in the module's tasks job around you). A hard crash inside a zone releases it through E05
 * (`ctx.features.slides.start`, the zone's crown, width and fall line); explosions are E05's own trigger. Cooldown per
 * zone. Without E05: a white dust wall races down the fall line (fx.dust + D01 'crush' at the front).
 */

const _p = new THREE.Vector3();
const _vel = new THREE.Vector3();

interface Wall {
  z: AvalancheZone;
  t: number;
  puff: number;
  hit: number;
}

export class Avalanches {
  /** Zones near the focus (ABSOLUTE), refreshed by `scan`. */
  zones: AvalancheZone[] = [];
  private cool = new Map<string, number>();
  private clock = 0;
  private walls: Wall[] = [];
  private offs: (() => void)[] = [];
  private roadMemo = new Map<string, boolean>();
  stats = { released: 0, crashes: 0, fallback: 0 };

  constructor(private ctx: GameContext) {}

  init(): void {
    this.offs.push(
      this.ctx.events.on('impact', (e) => {
        if (e.strength < CFG.avalanche.crashStrength || !this.zones.length) return;
        const o = this.ctx.origin.offset;
        const z = this.zoneAt(e.position.x + o.x, e.position.z + o.z);
        if (!z) return;
        this.stats.crashes++;
        this.release(z, 'crash');
      }),
    );
  }

  /** Zone scan around an ABSOLUTE point (a step generator: one 2 km cell per slice when it has to sample). */
  *scan(fx: number, fz: number): Generator<void, void, void> {
    const C = ALPINE_SITES.zone.cell;
    const R = CFG.avalanche.scanR;
    const out: AvalancheZone[] = [];
    const seed = CONFIG.game.seed;
    for (let j = Math.floor((fz - R) / C); j <= Math.floor((fz + R) / C); j++) {
      for (let i = Math.floor((fx - R) / C); i <= Math.floor((fx + R) / C); i++) {
        let z = peekZones(i, j);
        if (!z) {
          z = yield* zoneSteps(i, j, seed);
          yield;
        }
        for (const q of z) out.push(q);
      }
    }
    out.sort((a, b) => (a.x - fx) ** 2 + (a.z - fz) ** 2 - (b.x - fx) ** 2 - (b.z - fz) ** 2);
    this.zones = out;
  }

  /** The zone whose slab / fall line contains ABSOLUTE (x, z), if any. */
  zoneAt(x: number, z: number): AvalancheZone | null {
    for (const q of this.zones) {
      const rx = x - q.x, rz = z - q.z;
      const t = rx * q.dx + rz * q.dz;
      if (t < -80 || t > q.len + 40) continue;
      if (Math.abs(-rx * q.dz + rz * q.dx) < q.width / 2 + 25) return q;
    }
    return null;
  }

  /** Is there a road within reach of the zone's toe (the pass road it buries)? Main thread, memoized. */
  overRoad(q: AvalancheZone): boolean {
    const have = this.roadMemo.get(q.key);
    if (have !== undefined) return have;
    let r = false;
    try {
      const o = this.ctx.origin.offset;
      _p.set(q.x + q.dx * q.len - o.x, 0, q.z + q.dz * q.len - o.z);
      r = !!this.ctx.highways?.findRespawn(_p, 0, CFG.avalanche.roadR);
    } catch {
      r = false;
    }
    if (this.roadMemo.size > 512) this.roadMemo.clear();
    this.roadMemo.set(q.key, r);
    return r;
  }

  /** Release a zone (E05, else the dust-wall fallback). Returns a report line. */
  release(q: AvalancheZone, source: string): string {
    const ready = this.cool.get(q.key) ?? -1;
    if (ready > this.clock) return `error: that slope let go ${Math.round(CFG.avalanche.cooldown - (ready - this.clock))} s ago (it needs ${CFG.avalanche.cooldown} s to load up again)`;
    this.cool.set(q.key, this.clock + CFG.avalanche.cooldown);
    this.stats.released++;
    const S = this.ctx.features.slides;
    if (S) {
      const r = S.start({ ax: q.x, az: q.z, kind: 'snow', width: q.width, snap: 60, source: `alpine.${source}` });
      if (typeof r === 'number') return `🏔️ the slope lets go: a ${Math.round(q.width)} m slab on ${Math.round(q.deg)}°, ${Math.round(q.len)} m fall line, ${Math.round(q.drop)} m drop (E05 slide #${r})`;
      // E05 refused (no snow / too gentle where it snapped): the fallback wall
    }
    this.walls.push({ z: q, t: 0, puff: 0, hit: 0 });
    this.stats.fallback++;
    return `🏔️ a white wall pours down the ${Math.round(q.deg)}° slope (${Math.round(q.len)} m fall line)`;
  }

  update(dt: number): void {
    this.clock += dt;
    if (!this.walls.length) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    for (let i = this.walls.length - 1; i >= 0; i--) {
      const w = this.walls[i];
      const q = w.z;
      w.t += dt;
      const d = Math.min(q.len + 120, w.t * (14 + 6 * w.t));
      w.puff -= dt;
      if (w.puff <= 0) {
        w.puff = 0.12;
        for (let k = -2; k <= 2; k++) {
          const x = q.x + q.dx * d - q.dz * k * q.width * 0.2 - o.x;
          const z = q.z + q.dz * d + q.dx * k * q.width * 0.2 - o.z;
          const g = ctx.world.groundHeightAt(x, z);
          _p.set(x, (Number.isFinite(g) ? g : 0) + 4, z);
          ctx.fx.dust(_p, 2.2, 0xf4f7fb);
        }
      }
      w.hit -= dt;
      if (w.hit <= 0) {
        w.hit = 0.4;
        const x = q.x + q.dx * d - o.x, z = q.z + q.dz * d - o.z;
        const g = ctx.world.groundHeightAt(x, z);
        _p.set(x, (Number.isFinite(g) ? g : 0) + 3, z);
        ctx.damage?.apply({ position: _p, radius: q.width / 2, impulse: 8e4, kind: 'crush', source: 'alpine.avalanche', velocity: _vel.set(q.dx * 30, 0, q.dz * 30) });
      }
      if (d >= q.len + 120) this.walls.splice(i, 1);
    }
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.walls.length = 0;
  }
}
