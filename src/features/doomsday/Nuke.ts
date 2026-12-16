import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { MissileSystem } from '../../missiles/MissileSystem';
import { CONFIG } from '../../config';
import { groundAt, playerAt, type WhiteFlash } from '../airstrikes/util';
import { DCFG } from './config';
import type { Emp } from './Emp';
import type { Mushrooms } from './Mushroom';
import type { NukeLogEntry, NukeOpts } from './types';
import { len2 } from '../../core/math';

/**
 * X06 · the staged nuke on GAME time (slow-mo and replays stay in sync; no setTimeout anywhere):
 *  t 0     white-out + W07 sky flash (day and night) + F01 `fx.blast` tier nuke (fireball, D01 apply, boom d/343 s)
 *          + a second full-destruction apply inside `fullRadius` + the slow-mo beat when you are close
 *  t 0     F02 shock ring (420 → 340 m/s, its own D01 annuli) — fallback: our annuli (`damage.schedule`, every 85 m)
 *  t 0.05  EMP (event `emp`, streetlights, your engine / avionics, HUD static)
 *  t 0.35  the mushroom starts its 40 s climb to 6 km (stays 5 min)
 *  front   trees flattened in three rings as the front passes; D05 fires lit around `fireRing`; sky planes break
 *          (MissileSystem.nukeSky queue, d / 340 s)
 * The Sunbreaker is the same with its own (smaller) numbers.
 */

type Size = 'nuke' | 'sunbreaker';

interface Run {
  id: number;
  size: Size;
  /** LOCAL centre (shifted on originShift) and ground height under it. */
  p: THREE.Vector3;
  gy: number;
  air: boolean;
  t: number;
  /** ring stages already done */
  trees: number;
  fires: number;
  firesTotal: number;
  fireR: number;
  fireRing: number;
  fireAng: number;
  groundR: number;
  ringSpeed: number;
  shockId: number;
  mushroom: boolean;
  emp: boolean;
  done: boolean;
  log: NukeLogEntry;
}

const _v = new THREE.Vector3();
const _me = new THREE.Vector3();

export class Nukes {
  private runs: Run[] = [];
  private nextId = 1;
  /** Last nuke (agent log), and the slow-mo hold (real seconds left). */
  last: NukeLogEntry | null = null;
  private slowLeft = 0;
  fired = 0;

  constructor(
    private ctx: GameContext,
    private emp: Emp,
    private mushrooms: Mushrooms,
    private white: WhiteFlash,
  ) {}

  get active(): number {
    return this.runs.length;
  }

  /** A nuke at a LOCAL point. Ground burst at the surface under it unless `air`. Returns its id. */
  nuke(pos: THREE.Vector3, o: NukeOpts = {}): number {
    const { ctx } = this;
    const size: Size = o.size ?? 'nuke';
    const big = size === 'nuke';
    const N = DCFG.nuke, S = DCFG.sunbreaker, M = CONFIG.missiles.nuke;
    const gy = groundAt(ctx, pos.x, pos.z);
    const air = !!o.air && pos.y - gy > 30;
    const p = pos.clone();
    if (!air) p.y = Math.max(gy, pos.y);
    const fireball = big ? M.fireball : S.fireball;
    const groundR = big ? M.groundRadius : S.groundRadius;
    const source = o.source ?? (big ? 'doomsday.nuke' : 'doomsday.sunbreaker');
    const off = ctx.origin.offset;
    const log: NukeLogEntry = {
      ax: Math.round(p.x + off.x), az: Math.round(p.z + off.z), size, age: 0, stages: [], ringSpeed: 0, annuli: 0, fires: 0, emp: 0, skyHit: 0,
    };
    const run: Run = {
      id: this.nextId++, size, p, gy, air, t: 0, trees: 0, fires: 0,
      firesTotal: big ? N.fires : S.fires, fireR: big ? N.fireR : S.fireR, fireRing: big ? N.fireRing : S.fireRing,
      fireAng: Math.random() * Math.PI * 2, groundR, ringSpeed: N.ringSpeed, shockId: 0, mushroom: false, emp: false, done: false, log,
    };
    this.runs.push(run);
    if (this.runs.length > 6) this.runs.shift();
    this.last = log;
    this.fired++;

    // ── t 0: the light ──
    const camD = ctx.engine.camera.position.distanceTo(p);
    const env = ctx.env as unknown as { addFlash?(peak: number, decayS?: number, color?: THREE.ColorRepresentation): void };
    env.addFlash?.(big ? N.skyFlash : N.skyFlash * 0.6, N.skyFlashDecay, 0xfff4e0);
    if (!ctx.fx.blast) this.white.flash(THREE.MathUtils.clamp(1.2 - camD / (big ? 9000 : 4000), 0.3, 1));
    this.stage(run, 'flash');

    // ── the fireball + D01 (F01 does the white-out, the boom on d/343 s and the glass) ──
    const impulse = big ? N.impulse : S.impulse;
    if (ctx.fx.blast) {
      ctx.fx.blast({ position: p.clone(), tier: 'nuke', radius: groundR, fireball, impulse, source, shock: false, fires: true });
    } else {
      ctx.fx.explosionEx?.({ position: p.clone(), velocity: new THREE.Vector3(), radius: fireball, kind: 'plane', light: true });
      ctx.fx.flash?.(p.x, p.y, p.z, 900, 0.6, groundR * 2.5);
      ctx.damage?.apply({ kind: 'explosion', position: p.clone(), radius: groundR, impulse, source, legacyEvent: true });
    }
    ctx.events.emit('planeExplosion', { position: p.clone(), velocity: new THREE.Vector3(), radius: fireball, kind: 'nuke' });
    // buildings in the core: full destruction (D01's falloff does the 400–1,200 m band)
    const fullR = big ? N.fullRadius : S.fullRadius;
    if (!air && ctx.damage) ctx.damage.apply({ kind: 'explosion', position: p.clone(), radius: fullR, impulse: impulse * 0.25, damage: 1e6, falloff: 'none', source: `${source}.core`, push: false, noDedupe: true });
    this.stage(run, 'fireball');

    // ── the shock ring ──
    const reach = big ? Math.max(groundR * 5, 3500) : S.ringReach;
    const SW = ctx.features.shockwave;
    if (SW) {
      run.shockId = SW.spawn({ position: p.clone(), tier: 'nuke', reach, inner: fireball, source, airOnly: air && p.y - gy > groundR, damage: true, strength: big ? 1 : 0.6 });
    }
    if (!run.shockId && ctx.damage) {
      // fallback: our own annuli, one every `annulus` m racing at ringSpeed (D01 schedule = game time)
      const step = Math.max(20, N.annulus);
      const n = Math.max(1, Math.round(Math.min(N.annuli, groundR * 1.6 / step)));
      for (let i = 0; i < n; i++) {
        const r0 = fireball + i * step;
        ctx.damage.schedule({ kind: 'explosion', position: p.clone(), radius: r0 + step, innerRadius: r0, impulse: impulse * Math.max(0.15, 1 - r0 / (groundR * 1.6)) * 0.5, source: `${source}.ring`, falloff: 'none' }, r0 / run.ringSpeed);
      }
      log.annuli = n;
    }
    log.ringSpeed = run.ringSpeed;
    this.stage(run, 'ring');

    // ── the sky: every plane in reach breaks as the front gets there (game time) ──
    const skyR = big ? (N.skyRadius > 0 ? N.skyRadius : M.skyRadius) : S.skyRadius;
    const ms = ctx.missiles as unknown as MissileSystem | undefined;
    log.skyHit = ms?.nukeSky?.(p, skyR) ?? 0;

    // ── slow-mo beat when you are close (real time) ──
    if (camD < N.slowNear * (big ? 1 : 0.5) && N.slowS > 0) {
      ctx.game.holdTimeScale('doomsday.nuke', N.slowScale);
      this.slowLeft = N.slowS;
    }
    ctx.events.emit('vibrate', { pattern: [120, 60, 300, 80, 500] });
    ctx.events.emit('doomsday.started', { kind: big ? 'nuke' : 'sunbreaker', position: p.clone(), radius: groundR });
    return run.id;
  }

  private stage(r: Run, name: string): void {
    r.log.stages.push({ name, t: Math.round(r.t * 100) / 100 });
  }

  /** Game dt (+ real dt for the slow-mo beat). */
  update(dt: number, realDt: number): void {
    if (this.slowLeft > 0) {
      this.slowLeft -= realDt;
      if (this.slowLeft <= 0) this.ctx.game.holdTimeScale('doomsday.nuke', null);
    }
    if (!this.runs.length) return;
    const { ctx } = this;
    const N = DCFG.nuke, S = DCFG.sunbreaker;
    for (let i = this.runs.length - 1; i >= 0; i--) {
      const r = this.runs[i];
      r.t += dt;
      r.log.age = Math.round(r.t * 10) / 10;
      const big = r.size === 'nuke';
      if (!r.emp && r.t >= 0.05) {
        r.emp = true;
        const er = big ? N.empRadius : S.empRadius;
        const es = big ? N.empS : S.empS;
        this.emp.pulse(r.p, er, es);
        r.log.emp = er;
        this.stage(r, 'emp');
      }
      if (!r.mushroom && r.t >= 0.35) {
        r.mushroom = true;
        if (!r.air || r.p.y - r.gy < r.groundR) {
          _v.set(r.p.x, r.gy, r.p.z);
          this.mushrooms.add(_v, big ? N.mushroomTop : S.mushroomTop, big ? N.mushroomRiseS : S.mushroomRiseS, big ? CONFIG.missiles.nuke.fireball : S.fireball, big ? N.mushroomLife : S.mushroomLife);
          this.stage(r, 'mushroom');
        }
      }
      // the front radius now (F02's when it has the wave, else ours)
      const front = this.front(r);
      // forests flattened in three rings as the front passes (ground bursts only)
      const hAgl = r.p.y - r.gy;
      if (r.trees < 3 && hAgl < r.groundR) {
        const want = (r.trees + 1) / 3 * r.groundR * (1 - hAgl / r.groundR);
        if (front >= want) {
          r.trees++;
          _v.set(r.p.x, r.gy, r.p.z);
          try {
            ctx.terrain.blastTrees?.(_v, want);
          } catch {
            /* terrain not ready */
          }
          if (r.trees === 3) this.stage(r, 'trees');
        }
      }
      // the ring of fires, lit as the front passes
      if (r.fires < r.firesTotal && front >= r.fireRing * 0.92 && ctx.fire) {
        const k = r.fires++;
        const a = r.fireAng + (k / r.firesTotal) * Math.PI * 2 + (Math.random() - 0.5) * 0.3;
        const rr = r.fireRing * (0.85 + Math.random() * 0.3);
        _v.set(r.p.x + Math.cos(a) * rr, 0, r.p.z + Math.sin(a) * rr);
        _v.y = groundAt(ctx, _v.x, _v.z);
        ctx.fire.ignite(_v, r.fireR, 0.9);
        r.log.fires = r.fires;
        if (r.fires === r.firesTotal) this.stage(r, 'fires');
      } else if (!ctx.fire) r.fires = r.firesTotal;
      // done: every stage ran and the front is past the sky reach
      if (r.mushroom && r.emp && r.trees >= 3 && r.fires >= r.firesTotal && r.t > 6) {
        r.done = true;
        this.stage(r, 'done');
        this.runs.splice(i, 1);
      } else if (r.t > 30) this.runs.splice(i, 1);
    }
  }

  /** Front radius (m) of a run: F02's live wave when it has one, else ringSpeed × t (our annuli). */
  private front(r: Run): number {
    const SW = this.ctx.features.shockwave;
    if (r.shockId && SW) {
      const ws = SW.waves;
      for (let i = 0; i < ws.length; i++) if (ws[i].id === r.shockId) {
        const w = ws[i];
        if (w.age > 0.5) r.log.ringSpeed = Math.round(w.r / w.age);
        return w.r;
      }
      return r.t * r.ringSpeed; // F02 retired it
    }
    return r.t * r.ringSpeed;
  }

  /** Distance (m) from you to the nearest live run (danger cues). */
  nearestToPlayer(): number {
    if (!this.runs.length || !playerAt(this.ctx, _me)) return Infinity;
    let best = Infinity;
    for (const r of this.runs) best = Math.min(best, len2(_me.x - r.p.x, _me.z - r.p.z));
    return best;
  }

  shift(delta: THREE.Vector3): void {
    for (const r of this.runs) r.p.sub(delta);
  }

  clear(): void {
    if (this.slowLeft > 0) this.ctx.game.holdTimeScale('doomsday.nuke', null);
    this.slowLeft = 0;
  }

  dispose(): void {
    this.clear();
    this.runs.length = 0;
  }
}
