import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { skyGround } from '../../missiles/ground';
import { len2, len3 } from '../../npc/nogc';
import { markSkyHit, skyPlanes } from '../hero/planeHit';
import { ORB } from './config';

const _cp = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _bt = { x: 0, y: 0, z: 0 };
const _bv = { x: 0, y: 0, z: 0 };
const _bw = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _pc = new THREE.Vector3();

/**
 * H07 · the gravity well: what the Sky Orb drags along on its way down. ≤ 15 ball queries per second around the orb
 * (reach × its radius): dynamic cars (kinematic traffic wakes up first, a few per query), light props, debris and wrecks
 * drift into an orbit round it (a swirl about the vertical axis through the orb + a pull toward a shell, Δv ≤ dv per
 * query: cars lift off and circle the sun). People: the standing ones are torn off their feet toward it (NpcSystem
 * `ragdollPull`), flying C03 bodies swirl (`ragdolls.swirl`). Sky planes within planeR lose control and fall into it.
 * Allocation-free per query (one ball shape, callbacks bound once). LOCAL coordinates.
 */
export class OrbWell {
  private ball: RAPIER_T.Ball | null = null;
  private readonly seen = new Float64Array(64); // body handles are bit-cast f64s (never an Int32Array)
  private n = 0;
  private max = 24;
  private wakes = 0;
  private cx = 0;
  private cy = 0;
  private cz = 0;
  private shell = 1;
  private swirlV = 0;
  private dv = 0;
  private props = true;
  private t = 0;
  private q = 0;
  /** Bodies pulled by the last query, people torn loose in total (status). */
  bodies = 0;
  people = 0;
  planes = 0;
  private readonly filter = groups(G.ALL, G.PARKED | G.PROP | G.DEBRIS | G.PLANE);

  private readonly fn = (col: RAPIER_T.Collider): boolean => {
    if (this.n >= this.max) return false;
    const ctx = this.ctx;
    const tag = ctx.physics.tagOf(col.handle);
    const kind = tag?.kind;
    if (!this.props && (kind === 'prop' || kind === 'debris')) return true;
    let body = col.parent();
    if (!body) return true;
    if (!body.isDynamic()) {
      // kinematic traffic becomes physical first (a few per query); static props stay
      if (kind !== 'parkedCar' || this.wakes <= 0 || !ctx.features.traffic?.wake(col.handle)) return true;
      this.wakes--;
      body = col.parent();
      if (!body || !body.isDynamic()) return true;
    }
    const h = body.handle;
    for (let i = 0; i < this.n; i++) if (this.seen[i] === h) return true;
    this.seen[this.n++] = h;
    const p = body.translation(_bt);
    const v = body.linvel(_bv);
    const rx = p.x - this.cx, ry = p.y - this.cy, rz = p.z - this.cz;
    const d = len3(rx, ry, rz);
    if (d < 1) return true;
    // the orbit: swirl round the vertical axis through the orb, pulled toward the shell (inward > 0), a lift
    const hl = len2(rx, rz) || 1;
    const tx = -rz / hl, tz = rx / hl;
    const inward = Math.max(-20, Math.min(45, (d - this.shell) * 0.6));
    let ex = tx * this.swirlV - (rx / d) * inward - v.x;
    let ey = -(ry / d) * inward + 3 - v.y;
    let ez = tz * this.swirlV - (rz / d) * inward - v.z;
    const el = len3(ex, ey, ez);
    const cap = this.dv;
    if (el > cap) {
      ex *= cap / el;
      ey *= cap / el;
      ez *= cap / el;
    }
    const m = body.mass();
    body.wakeUp();
    _imp.x = ex * m;
    _imp.y = ey * m;
    _imp.z = ez * m;
    body.applyImpulse(_imp, true);
    // they tumble on the way up
    const w = body.angvel(_bw);
    const s = kind === 'parkedCar' ? 0.6 : 1.2;
    w.x += (Math.random() - 0.5) * s;
    w.y += (Math.random() - 0.5) * s;
    w.z += (Math.random() - 0.5) * s;
    body.setAngvel(w, true);
    return true;
  };

  constructor(private readonly ctx: GameContext) {}

  reset(): void {
    this.t = 0;
    this.q = 0;
    this.bodies = 0;
  }

  /**
   * Per fixed step while the orb flies (orb centre LOCAL, radius R m): the ball query at ORB.well.rate Hz, people every
   * third query, sky planes once a second.
   */
  step(dt: number, c: THREE.Vector3, R: number): void {
    const W = ORB.well;
    this.t -= dt;
    if (this.t > 0) return;
    this.t = 1 / Math.max(1, W.rate);
    this.q++;
    const ctx = this.ctx;
    const reach = W.reach * R;
    const low = ctx.quality.level === 'low';
    this.cx = c.x;
    this.cy = c.y;
    this.cz = c.z;
    this.shell = W.shell * R;
    this.swirlV = W.swirl;
    this.dv = W.dv;
    this.props = !low;
    this.max = Math.min(64, W.max);
    this.wakes = W.wakes;
    this.n = 0;
    const world = ctx.physics.world;
    if (world) {
      if (!this.ball) this.ball = new RAPIER.Ball(reach);
      else this.ball.radius = reach;
      _cp.x = c.x;
      _cp.y = c.y;
      _cp.z = c.z;
      try {
        world.intersectionsWithShape(_cp, _rot, this.ball, this.fn, undefined, this.filter);
      } catch (err) {
        reportError('[heroOrb] well query failed', err);
      }
      this.bodies = this.n;
    }
    // people: the standing ones under it are torn loose (where the reach meets the ground), the flying ones swirl
    if (this.q % 3 === 0) {
      try {
        const g = skyGround(ctx, c.x, c.z);
        const above = c.y - g;
        if (above < reach) {
          const rg = Math.sqrt(Math.max(0, reach * reach - above * above));
          _pc.set(c.x, g, c.z);
          this.people += ctx.npcs.ragdollPull?.(_pc, Math.min(rg, 260), W.personIn, W.personUp, low ? 3 : 6) ?? 0;
        }
        ctx.ragdolls?.swirl?.(c, reach, this.shell, W.swirl, W.dv * 1.5);
      } catch (err) {
        reportError('[heroOrb] well people failed', err);
      }
    }
    // sky planes close to it lose control and fall into it (the ball query then drags their wrecks)
    if (this.q % 15 === 0) {
      try {
        const r2 = W.planeR * W.planeR;
        for (const p of skyPlanes(ctx)) {
          if (p.gone || p.hit || p.down) continue;
          if (p.pos.distanceToSquared(c) > r2) continue;
          markSkyHit(ctx, p);
          this.planes++;
        }
      } catch (err) {
        reportError('[heroOrb] well planes failed', err);
      }
    }
  }
}
