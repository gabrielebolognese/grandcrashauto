import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { PlaneVisual } from '../../plane/types';

/**
 * P07 · the water planes' big moments:
 *  - SPLASHDOWN (`planes.splashdown` from the float gear): a toast with the touchdown numbers; the Leviathan coming in
 *    fast gets a 1.4 s slow-motion beat, a camera shake and a rumble while its spray walls rise.
 *  - LEVIATHAN CRASH CHAIN: when the flying boat crashes (ground, water, a building, shot down), its eight engines go
 *    off one after another as separate fireballs along the wreck (F01 blasts through D01; under water: steam + a
 *    splash instead).
 */

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

export class WaterFx {
  /** Acceptance telemetry: landings on water, the last one's numbers, water crashes seen. */
  readonly stats = { splashdowns: 0, lastKmh: 0, lastVs: 0, chains: 0, engineBlasts: 0 };
  private offs: (() => void)[] = [];
  private wasCrashed = false;
  private chain: number[] = [];
  private chainAt: number[] = [];
  private chainT = 0;
  private visual: PlaneVisual | null = null;
  private slowT = 0;

  constructor(private ctx: GameContext) {
    this.offs.push(ctx.events.on('planes.splashdown', (e) => this.splash(e.type, e.speed, e.verticalSpeed)));
  }

  private splash(type: string, speed: number, vs: number): void {
    const { ctx } = this;
    this.stats.splashdowns++;
    this.stats.lastKmh = Math.round(speed * 3.6);
    this.stats.lastVs = Math.round(vs * 10) / 10;
    ctx.events.emit('toast', { text: `🌊 Splashdown · ${this.stats.lastKmh} km/h · sink ${this.stats.lastVs} m/s`, ms: 1800 });
    if (type === 'flyingboat' && speed > 30) {
      ctx.game.holdTimeScale('aircraft.splash', 0.45);
      this.slowT = 1.4;
      try {
        ctx.cameraRig.shake(0.35, 0.9);
      } catch {
        /* camera */
      }
      ctx.events.emit('vibrate', { pattern: [60, 40, 90] });
    } else if (speed > 20) {
      try {
        ctx.cameraRig.shake(0.12, 0.4);
      } catch {
        /* camera */
      }
    }
  }

  update(_dt: number): void {
    const { ctx } = this;
    const P = ctx.planes;
    const crashed = P.active && P.crashed;
    if (crashed && !this.wasCrashed && P.currentType === 'flyingboat' && P.visual) this.startChain(P.visual);
    if (!crashed && this.chain.length) this.chain.length = this.chainAt.length = 0;
    this.wasCrashed = crashed;
    if (this.chain.length) {
      this.chainT += ctx.engine.realDt * Math.max(0.35, ctx.engine.timeScale);
      while (this.chain.length && this.chainAt[0] <= this.chainT) {
        this.chainAt.shift();
        this.boom(this.chain.shift()!);
      }
    }
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('aircraft.splash', null);
    }
  }

  /** The eight engines, outboard-left to outboard-right in a random-ish walk, 0.3–0.6 s apart after a 0.6 s fuse. */
  private startChain(v: PlaneVisual): void {
    this.visual = v;
    this.chain.length = this.chainAt.length = 0;
    const order = v.engines.map((e) => e.index).sort((a, b) => (Math.random() < 0.5 ? a - b : b - a));
    let t = 0.6;
    for (const k of order) {
      t += 0.3 + Math.random() * 0.3;
      this.chain.push(k);
      this.chainAt.push(t);
    }
    this.chainT = 0;
    this.stats.chains++;
  }

  private boom(k: number): void {
    const { ctx } = this;
    const v = this.visual;
    const part = v?.partByName[`engine${k}`];
    if (!part) return;
    part.object.getWorldPosition(_p);
    let w: number | null = null;
    try {
      w = ctx.terrain?.waterAt?.(_p.x, _p.z) ?? null;
    } catch {
      w = null;
    }
    _v.set(0, 2, 0);
    if (w !== null && _p.y < w + 0.4) {
      ctx.fx.steam?.(_p.setY(w + 0.3), 8);
      ctx.fx.splash?.({ position: _p, velocity: _v, size: 4 });
      return;
    }
    this.stats.engineBlasts++;
    if (ctx.fx.blast) ctx.fx.blast({ position: _p, velocity: _v, radius: 24, fireball: 10, impulse: 14, source: 'aircraft.engines' });
    else ctx.fx.explosionEx?.({ position: _p, velocity: _v, radius: 20, kind: 'engine' });
    ctx.fx.debrisBurst?.({ position: _p, velocity: _v, count: 10, size: 0.5, kind: 'metal' });
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    if (this.slowT > 0) this.ctx.game.holdTimeScale('aircraft.splash', null);
  }
}
