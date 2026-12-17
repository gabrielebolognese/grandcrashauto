import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { RAPIER, G, groups } from '../../core/Physics';
import { len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { LCFG } from './config';
import type { Craft } from './Leviathan';

/**
 * T7-N07 · the wake and the wingtip walls (10 Hz per Leviathan) + the engine blast.
 *  - Walls: skimming low (< 12 m) and fast, each wingtip pushes a wall of white water outward: one ball query per tip
 *    (40 m) throws light floating / loose bodies outward + up (Δv ∝ (v / 450 km/h)²); ships in reach (SH01 list) are
 *    rolled away from the hull: rail ships are taken off their rails (`ships.grab` → `release` with the roll rate:
 *    SH03's own righting maths decides: small boats and jet skis capsize, a ferry heels and comes back), free hulls get
 *    the roll added to their spin. One kick per ship per 4 s.
 *  - Engine blast: JetBlast's cone logic (thrust-weighted nozzle of the 8 fans, one ball query): behind the rows while
 *    near the ground it throws loose bodies, wakes traffic cars into physics and panics the traffic (sunbeds, palms and
 *    cars blown down the beach on the run-up).
 */

const IDENT = { x: 0, y: 0, z: 0, w: 1 };
const SIDES = [1, -1] as const;
const FILTER = groups(G.ALL, G.PROP | G.PARKED | G.DEBRIS | G.NPC | G.PLANE);
const BLAST_FILTER = groups(G.ALL, G.PROP | G.PARKED | G.DEBRIS | G.NPC | G.PLAYER | G.PLANE);
const DEG = Math.PI / 180;
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _a = new THREE.Vector3();
const _v = new THREE.Vector3();
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };

export class Wake {
  private ball: RAPIER_T.Ball | null = null;
  private readonly cool = new Map<string, number>();
  private readonly seen = new Set<number>();
  // per-query state (no closure allocation)
  private own = -1;
  private cx = 0;
  private cy = 0;
  private cz = 0;
  private nx = 0;
  private nz = 0;
  private dv = 0;
  private r = 0;
  private len = 0;
  private ax = 0;
  private ay = 0;
  private az = 0;
  private bk = 0;
  /** bodies / ships thrown in the last tick */
  thrown = 0;
  rolled = 0;

  constructor(private ctx: GameContext) {}

  /** 10 Hz: the walls of the craft `c` (velocity / pose from its sim). */
  walls(c: Craft): void {
    const s = c.sim;
    const C = LCFG;
    this.thrown = 0;
    if (!s.wet || s.h > C.wakeMaxH || s.state === 'slide' || s.state === 'beached' || s.state === 'wreck') return;
    const V = s.speed;
    if (V < 25) return;
    const k = Math.min(1.6, (V / (C.cruiseKmh / 3.6)) ** 2) * (1 - s.h / C.wakeMaxH);
    if (k < 0.05) return;
    const world = this.ctx.physics.world;
    this.own = c.body ? c.body.handle : -1;
    // right vector of the heading (−cos yaw, 0, sin yaw)
    const rx = -Math.cos(s.yaw), rz = Math.sin(s.yaw);
    for (const side of SIDES) {
      // side 1 = left wing (+X in root space = −right)
      s.point(side === 1 ? c.tipL : c.tipR, _p);
      _p.y = s.surfY + 2;
      this.cx = _p.x;
      this.cy = _p.y;
      this.cz = _p.z;
      this.nx = -rx * side;
      this.nz = -rz * side;
      this.dv = C.wakeDv * k;
      this.r = C.wakeR;
      try {
        const ball = this.ball ?? (this.ball = new RAPIER.Ball(1));
        ball.radius = C.wakeR;
        this.seen.clear();
        world.intersectionsWithShape(_p, IDENT, ball, this.onWall, undefined, FILTER);
      } catch {
        /* physics busy */
      }
    }
    this.ships(c, k, rx, rz);
  }

  private readonly onWall = (col: RAPIER_T.Collider): boolean => {
    const b = col.parent();
    if (!b || b.handle === this.own || this.seen.has(b.handle)) return true;
    this.seen.add(b.handle);
    if (b.isKinematic()) {
      try {
        this.ctx.features.traffic?.wake(col.handle);
      } catch {
        /* traffic off */
      }
      return true;
    }
    if (!b.isDynamic()) return true;
    const t = b.translation(_rt);
    const d = len3(t.x - this.cx, t.y - this.cy, t.z - this.cz);
    if (d > this.r) return true;
    const f = 1 - d / this.r;
    const m = b.mass();
    if (!(m > 0)) return true;
    const light = Math.sqrt(Math.min(3, Math.max(0.15, 2000 / m)));
    const J = m * this.dv * f * light;
    b.applyImpulse({ x: this.nx * J, y: J * 0.8, z: this.nz * J }, true);
    b.applyTorqueImpulse({ x: (Math.random() - 0.5) * J * 0.3, y: (Math.random() - 0.5) * J * 0.1, z: (Math.random() - 0.5) * J * 0.3 }, true);
    this.thrown++;
    return true;
  };

  /** Ships in reach of either wingtip: rolled away from the hull. */
  private ships(c: Craft, k: number, rx: number, rz: number): void {
    const S = this.ctx.ships;
    if (!S) return;
    const s = c.sim;
    const o = this.ctx.origin.offset;
    const now = this.ctx.engine.time;
    this.rolled = 0;
    let list: readonly import('../ships/types').ShipInfo[];
    try {
      list = S.list();
    } catch {
      return;
    }
    for (const sh of list) {
      if (sh.state === 'far' || sh.state === 'held' || sh.state === 'sinking' || sh.state === 'beached' || sh.state === 'ramming') continue;
      const lx = sh.ax - o.x - s.pos.x, lz = sh.az - o.z - s.pos.z;
      const spec = S.specs[sh.type];
      const reach = LCFG.wakeR + LCFG.span * 0.5 + (spec?.L ?? 20) * 0.5;
      if (lx * lx + lz * lz > reach * reach) continue;
      const cd = this.cool.get(sh.id);
      if (cd !== undefined && now - cd < 4) continue;
      this.cool.set(sh.id, now);
      // outward = the side of the hull it is on
      const side = lx * rx + lz * rz >= 0 ? 1 : -1;
      _n.set(rx * side, 0, rz * side);
      const L = spec?.L ?? 20;
      const sizeK = Math.max(0.12, Math.min(1.5, 60 / L));
      const w = LCFG.wakeRoll * k * sizeK;
      // ω = w · (up × n): the deck rolls away from the hull
      _a.set(_n.z * w, 0, -_n.x * w);
      const hdg = sh.heading * DEG;
      const v = sh.speedKn * 0.5144;
      const dv = LCFG.wakeDv * 0.35 * k * sizeK;
      if ((sh.state === 'near' || sh.state === 'spawned' || sh.state === 'anchored') && S.grab && sh.visual) {
        try {
          const hold = S.grab(sh.id);
          if (hold) {
            hold.release({ x: Math.sin(hdg) * v + _n.x * dv, y: dv * 0.6, z: -Math.cos(hdg) * v + _n.z * dv }, { x: _a.x, y: 0, z: _a.z });
            this.rolled++;
          }
        } catch {
          /* ship gone */
        }
      } else if (sh.body && sh.body.isDynamic()) {
        try {
          const av = sh.body.angvel(_rt);
          sh.body.setAngvel({ x: av.x + _a.x, y: av.y, z: av.z + _a.z }, true);
          const lv = sh.body.linvel(_rt);
          sh.body.setLinvel({ x: lv.x + _n.x * dv, y: lv.y + dv * 0.4, z: lv.z + _n.z * dv }, true);
          this.rolled++;
        } catch {
          /* ship gone */
        }
      }
    }
    if (this.cool.size > 64) for (const [id, t] of this.cool) if (now - t > 10) this.cool.delete(id);
  }

  /** 10 Hz: the jet blast cone behind the eight fans (near the ground / water only). */
  blast(c: Craft): void {
    const s = c.sim;
    const C = LCFG;
    const pw = s.spool;
    if (pw < 0.35 || s.state === 'wreck' || s.h > 25) return;
    // the thrust-weighted nozzle (both rows) and the exhaust axis (rows tilted by the PAR blow)
    c.nozzle(_p, _a);
    const len = C.blastLen * Math.sqrt(pw);
    this.len = len;
    this.cx = _p.x;
    this.cy = _p.y;
    this.cz = _p.z;
    this.ax = _a.x;
    this.ay = _a.y;
    this.az = _a.z;
    this.bk = C.blastAccel * pw;
    this.own = c.body ? c.body.handle : -1;
    try {
      const ball = this.ball ?? (this.ball = new RAPIER.Ball(1));
      ball.radius = len * 0.5 + 14;
      _v.copy(_p).addScaledVector(_a, len * 0.5);
      this.seen.clear();
      this.ctx.physics.world.intersectionsWithShape(_v, IDENT, ball, this.onBlast, undefined, BLAST_FILTER);
    } catch {
      /* physics busy */
    }
    if (pw > 0.6 && s.h < 12) {
      try {
        _v.copy(_p).addScaledVector(_a, len * 0.6);
        this.ctx.features.traffic?.panic(_v, len * 0.7);
      } catch {
        /* traffic off */
      }
    }
  }

  private readonly onBlast = (col: RAPIER_T.Collider): boolean => {
    const b = col.parent();
    if (!b || b.handle === this.own || this.seen.has(b.handle)) return true;
    this.seen.add(b.handle);
    const t = b.translation(_rt);
    const rx = t.x - this.cx, ry = t.y - this.cy, rz = t.z - this.cz;
    const along = rx * this.ax + ry * this.ay + rz * this.az;
    if (along < -2 || along > this.len) return true;
    const px = rx - this.ax * along, py = ry - this.ay * along, pz = rz - this.az * along;
    const perp = len3(px, py, pz);
    const w = 14 + 0.18 * Math.max(0, along);
    if (perp > w) return true;
    const fall = Math.pow(1 - Math.max(0, along) / this.len, 1.1) * (1 - 0.5 * (perp / w));
    const a0 = this.bk * fall;
    if (b.isKinematic()) {
      if (a0 > 6) {
        try {
          this.ctx.features.traffic?.wake(col.handle);
        } catch {
          /* traffic off */
        }
      }
      return true;
    }
    if (!b.isDynamic() || !b.isEnabled()) return true;
    const m = b.mass();
    if (!(m > 0)) return true;
    const light = Math.sqrt(Math.min(3, Math.max(0.2, 1500 / m)));
    const J = m * a0 * light * 0.1;
    // along the exhaust, lifted off the ground
    b.applyImpulse({ x: this.ax * J, y: (Math.max(0, this.ay) + 0.35) * J, z: this.az * J }, true);
    const sJ = J * 0.04;
    b.applyTorqueImpulse({ x: (Math.random() - 0.5) * sJ, y: (Math.random() - 0.5) * sJ, z: (Math.random() - 0.5) * sJ }, true);
    return true;
  };

  dispose(): void {
    this.ball = null;
    this.cool.clear();
    this.seen.clear();
  }
}
