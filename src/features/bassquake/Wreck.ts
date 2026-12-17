import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle, DestructibleSpec } from '../damage/types';
import { BQ } from './config';
import {
  ARCH_X, ARCH_Z, ARCH_Z2, BARRIER_Z, BOOTH_Z, DECK_H, DECK_Z, SCREEN_H, SCREEN_W, SCREEN_Y, SCREEN_Z, TANK_X, TRUCK_POS,
  archY, type Piece, type Site,
} from './Site';
import type { Screen } from './Screen';
import type { Crowd } from './Crowd';

/**
 * T8-N11 · everything on the site breaks (D01 targets, the falls are ours, kinematic: no physics bodies):
 *  - speaker towers swing on their chains (hits, the drop) and when shot through, the chains snap: they swing, drop,
 *    tumble into the pit (crush, dust, the crowd scatters) and their channel of the PA goes silent;
 *  - the truss: a dead leg drops its half of the arch (the towers on it fall too): the scratched-record stop;
 *  - pyro tanks blow up (F01 medium, they chain), the DJ booth bursts (the DJ goes flying), food trucks tip and burn,
 *    barrier panels fall flat, LED tiles get knocked off the wall by hits and bodies.
 * Site frame everywhere; D01 centres are LOCAL (D01 refreshes them across origin shifts).
 */

/** T8-N11-b · a fallen tower's rest angle about x: lying face-up, the bottom toward the crowd (−z). */
const TOWER_LAND_RX = 1.45;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _h = new THREE.Vector3();

export interface WreckHost {
  readonly site: Site;
  readonly screen: Screen | null;
  readonly crowd: Crowd | null;
  /** A tower died (index 0..7). */
  towerDown(i: number): void;
  /** The truss lost a leg (side −1 / 1) — the scratched stop. */
  trussDown(side: number): void;
  boothDown(): void;
  tankDown(i: number): void;
  sound(kind: 'clang' | 'crash' | 'squeal' | 'thud', p: THREE.Vector3, k: number): void;
}

export class Wreck {
  /** Stage pieces (the drop's D01 pulse skips them): towers, truss, tanks, booth, wall. */
  readonly stageOwner = { bassquake: 'stage' };
  /** Field pieces (the pulse hits them): trucks, fences. */
  readonly fieldOwner = { bassquake: 'field' };
  private handles: DestructibleHandle[] = [];
  private towerH: (DestructibleHandle | null)[] = [];
  private legH: (DestructibleHandle | null)[] = [null, null];
  private tankH: (DestructibleHandle | null)[] = [];
  /** Tower pendulums: angle about x (toward the crowd) / z, angular velocities. */
  readonly swingX = new Float32Array(8);
  readonly swingZ = new Float32Array(8);
  private readonly swingVX = new Float32Array(8);
  private readonly swingVZ = new Float32Array(8);
  readonly towerAlive = new Uint8Array(8);
  legsAlive = 3;
  tanksAlive = 0xff;
  trucksDown = 0;
  fencesDown = 0;
  towersDown = 0;
  private trussMoving = false;

  constructor(private readonly ctx: GameContext, private readonly host: WreckHost) {}

  /** Register every piece with D01 (call once the site is built). */
  register(): void {
    const D = this.ctx.damage;
    const S = this.host.site;
    this.towerAlive.fill(1);
    this.swingX.fill(0);
    this.swingZ.fill(0);
    this.swingVX.fill(0);
    this.swingVZ.fill(0);
    this.legsAlive = 3;
    this.tanksAlive = 0xff;
    this.trucksDown = 0;
    this.fencesDown = 0;
    this.towersDown = 0;
    if (!D) return;
    const reg = (spec: DestructibleSpec): DestructibleHandle | null => {
      try {
        const h = D.register(spec);
        this.handles.push(h);
        return h;
      } catch {
        return null;
      }
    };
    const center = (x: number, y: number, z: number) => S.toWorld(x, y, z, new THREE.Vector3());
    // towers
    this.towerH.length = 0;
    for (let i = 0; i < S.towerP.length; i++) {
      const p = S.towerP[i];
      const sc = i >= 6 ? 0.75 : 1;
      const k = i;
      this.towerH.push(reg({
        kind: 'structure', material: 'metal', center: center(p.x, p.y - 8 * sc, p.z), half: new THREE.Vector3(1, 7 * sc, 0.8), yaw: S.yaw,
        hp: BQ.towerHp * sc, owner: this.stageOwner, height: 14 * sc,
        onHit: (_h2, hit) => this.towerHit(k, hit),
        onDestroyed: () => this.towerFall(k),
      }));
    }
    // truss legs (left / right) + the top (Infinity: hits shake the towers)
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1;
      this.legH[s] = reg({
        kind: 'structure', material: 'metal', center: center(side * ARCH_X, 12, (ARCH_Z + ARCH_Z2) / 2), half: new THREE.Vector3(1, 13, 3.5), yaw: S.yaw,
        hp: BQ.trussHp, owner: this.stageOwner, height: 26,
        onHit: () => {
          /* the leg rings (audio on hit is D01's) */
        },
        onDestroyed: () => this.legDown(side),
      });
    }
    // pyro tanks
    for (let i = 0; i < TANK_X.length; i++) {
      const k = i;
      this.tankH[i] = reg({
        kind: 'misc', material: 'metal', center: center(TANK_X[i], DECK_H + 0.6, DECK_Z + 0.8), radius: 0.8,
        hp: BQ.tankHp, owner: this.stageOwner,
        // D01 cooks it off (F01 medium) a beat later: neighbours chain one by one
        explodes: { radius: 12, impulse: 16, delay: [0.12, 0.4] },
        onHit: () => {},
        onDestroyed: () => this.tankBlow(k),
      });
    }
    // DJ booth
    reg({
      kind: 'prop', material: 'metal', center: center(0, DECK_H + 1.2, BOOTH_Z), half: new THREE.Vector3(3, 0.8, 0.9), yaw: S.yaw,
      hp: BQ.boothHp, owner: this.stageOwner,
      onHit: () => {},
      onDestroyed: () => this.boothBurst(),
    });
    // the LED wall (never dies: hits knock tiles off)
    reg({
      kind: 'structure', material: 'glass', center: center(0, SCREEN_Y + SCREEN_H / 2, SCREEN_Z), half: new THREE.Vector3(SCREEN_W / 2, SCREEN_H / 2, 0.5), yaw: S.yaw,
      hp: Infinity, owner: this.stageOwner, noTarget: false,
      onHit: (_h2, hit) => this.wallHit(hit),
    });
    // food trucks
    for (let i = 0; i < TRUCK_POS.length; i++) {
      const [x, z] = TRUCK_POS[i];
      const k = i;
      reg({
        kind: 'vehicle', material: 'metal', center: center(x, S.ground(x, z) + 1.8, z), half: new THREE.Vector3(1.3, 1.8, 3.6), yaw: S.yaw,
        hp: BQ.truckHp, owner: this.fieldOwner,
        onHit: () => {},
        onDestroyed: (_h2, hit) => this.tipTruck(k, hit ? hit.dir.x : 0, hit ? hit.dir.z : 0, true),
      });
    }
    // barrier panels
    for (let i = 0; i < S.fenceP.length; i++) {
      const p = S.fenceP[i];
      const k = i;
      reg({
        kind: 'prop', material: 'metal', center: center(p.x, p.y + 0.6, BARRIER_Z), half: new THREE.Vector3(2, 0.6, 0.4), yaw: S.yaw,
        hp: BQ.fenceHp, owner: this.fieldOwner,
        onHit: () => {},
        onDestroyed: (_h2, hit) => this.fenceFall(k, hit ? this.siteDirZ(hit.dir) : -1),
      });
    }
  }

  private siteDirZ(d: THREE.Vector3): number {
    const S = this.host.site;
    return d.x * S.sin + d.z * S.cos;
  }
  private siteDirX(d: THREE.Vector3): number {
    const S = this.host.site;
    return d.x * S.cos - d.z * S.sin;
  }

  // ─────────────────────────────── towers ───────────────────────────────

  private towerHit(i: number, hit: DamageHit): void {
    const k = Math.min(1.2, hit.amount / 60);
    this.swing(i, this.siteDirZ(hit.dir) * k, this.siteDirX(hit.dir) * k);
  }

  /** A shove of the pendulum (site directions: along z toward the stage / along x). */
  swing(i: number, kz: number, kx: number): void {
    if (!this.towerAlive[i]) return;
    // a swing toward +z tilts the bottom toward +z: rotation about x is negative
    this.swingVX[i] += -kz * 0.9;
    this.swingVZ[i] += kx * 0.9;
  }

  /** The drop: every live tower swings (k by volume). */
  pulse(k: number): void {
    for (let i = 0; i < 8; i++) if (this.towerAlive[i]) this.swing(i, -k * (0.3 + 0.2 * Math.random()), (Math.random() - 0.5) * k * 0.3);
  }

  private towerFall(i: number): void {
    const S = this.host.site;
    const p = S.towerP[i];
    if (!this.towerAlive[i]) return;
    this.towerAlive[i] = 0;
    this.towersDown++;
    p.state = 1;
    p.t = 0;
    // the chains snap: a swing outward, then the fall (into the pit for the main ones)
    p.vx = (Math.random() - 0.5) * 2;
    p.vy = 1;
    p.vz = i < 6 ? -4 - Math.random() * 3 : (Math.random() - 0.5) * 3;
    // T8-N11-b: the bottom kicks out toward the crowd and the array pivots forward so it reaches its landing pose
    // (lying face-up, bottom toward the crowd, rx ≈ +1.45) exactly as the hang point lands: no tumble-then-pop, and it
    // never lies back into the deck (the old −1.45 pose put 15 m of cabinets inside the stage front)
    const drop = Math.max(2, p.y - S.ground(p.x, p.z) - 1);
    const T = (p.vy + Math.sqrt(p.vy * p.vy + 19.6 * drop)) / 9.8;
    p.ax = (TOWER_LAND_RX / T) * (0.92 + Math.random() * 0.16);
    p.az = (Math.random() - 0.5) * 0.25;
    this.host.sound('squeal', S.toWorld(p.x, p.y - 6, p.z, _v), 1);
    this.host.towerDown(i);
  }

  // ─────────────────────────────── truss ───────────────────────────────

  private legDown(side: number): void {
    const bit = side < 0 ? 1 : 2;
    if (!(this.legsAlive & bit)) return;
    this.legsAlive &= ~bit;
    const S = this.host.site;
    const both = this.legsAlive === 0;
    for (const p of S.trussP) {
      if (p.state !== 0) continue;
      const half = p.x * side > 4 || p.side === side;
      if (!both && !half) continue;
      p.state = 1;
      p.t = 0;
      p.vx = side * (1 + Math.random() * 2) - p.x * 0.02;
      p.vy = Math.random() * 2;
      p.vz = -2 - Math.random() * 3;
      p.ax = (Math.random() - 0.5) * 2;
      p.az = side * (0.5 + Math.random());
    }
    this.trussMoving = true;
    // the towers on that half lose their hang
    for (let i = 0; i < 6; i++) {
      if (!this.towerAlive[i]) continue;
      if (both || Math.sign(S.towerP[i].x) === side) {
        const h = this.towerH[i];
        if (h && !h.dead) h.kill();
        else this.towerFall(i);
      }
    }
    this.host.sound('crash', S.toWorld(side * ARCH_X * 0.6, 20, ARCH_Z, _v), 1.4);
    this.host.trussDown(side);
  }

  // ─────────────────────────────── tanks / booth / wall ───────────────────────────────

  private tankBlow(i: number): void {
    const bit = 1 << i;
    if (!(this.tanksAlive & bit)) return;
    this.tanksAlive &= ~bit;
    const S = this.host.site;
    S.hide(S.tanks!, i);
    S.commit(S.tanks);
    this.host.tankDown(i);
  }

  private boothBurst(): void {
    const S = this.host.site;
    if (S.boothDown) return;
    S.boothDown = true;
    if (S.booth) S.booth.visible = false;
    S.toWorld(0, DECK_H + 1, BOOTH_Z, _v);
    try {
      this.ctx.damage?.debris.burst(_v, { count: 14, size: 0.5, look: 'metal', speed: 9 });
    } catch {
      /* optional */
    }
    this.ctx.fx.sparks(_v, _w.set(0, 1, 0), 1.5);
    this.host.sound('crash', _v, 0.9);
    this.host.boothDown();
  }

  private wallHit(hit: DamageHit): void {
    const sc = this.host.screen;
    if (!sc) return;
    const S = this.host.site;
    const p = hit.point;
    const sx = S.sx(p.x, p.z), sz = S.sz(p.x, p.z), sy = p.y - S.y0;
    const r = Math.max(3, Math.min(14, hit.input.radius * 0.6 + hit.amount * 0.02));
    const n = sc.hitAt(sx, sy, Math.max(sz, SCREEN_Z), r, 6 + Math.min(20, hit.amount * 0.08), this.siteDirX(hit.dir) * 0.5, Math.max(0.3, this.siteDirZ(hit.dir)));
    if (n > 0) {
      S.toWorld(sx, sy, SCREEN_Z, _v);
      this.ctx.fx.sparks(_v, _w.set(0, 0.3, -1), 1.2);
      this.host.sound('crash', _v, Math.min(1.2, 0.3 + n * 0.1));
    }
  }

  // ─────────────────────────────── trucks / fences ───────────────────────────────

  /** Tip food truck i over (site direction of the push), optional fire. */
  tipTruck(i: number, dx: number, dz: number, fire: boolean): void {
    const S = this.host.site;
    const p = S.truckP[i];
    if (!p || p.state !== 0) return;
    p.state = 1;
    p.t = 0;
    // they tip away from the push across their long axis (their local x = site ±x)
    const away = Math.sign(dx || (p.x > 0 ? 1 : -1));
    p.az = away * -1;
    p.ax = 0;
    p.vx = 0;
    p.vy = 0;
    p.vz = dz * 0;
    p.side = fire ? 1 : 0;
    this.trucksDown++;
    this.host.sound('crash', S.toWorld(p.x, p.y + 1.5, p.z, _v), 0.9);
  }

  fenceFall(i: number, dirZ: number): void {
    const S = this.host.site;
    const p = S.fenceP[i];
    if (!p || p.state !== 0) return;
    p.state = 1;
    p.t = 0;
    // falling toward where the push goes (a car from the crowd side lays it toward the stage)
    p.ax = dirZ >= 0 ? 1 : -1;
    this.fencesDown++;
    this.host.sound('clang', S.toWorld(p.x, p.y + 0.6, p.z, _v), 0.8);
  }

  // ─────────────────────────────── the pulse (volume 10–11) ───────────────────────────────

  /** Within reach of the stage front: fences fall flat, trucks tip (the stage itself is spared). */
  weaponPulse(reach: number): void {
    const S = this.host.site;
    for (let i = 0; i < S.fenceP.length; i++) {
      const p = S.fenceP[i];
      if (p.state === 0 && Math.random() < 0.85) this.fenceFall(i, -1);
    }
    for (let i = 0; i < S.truckP.length; i++) {
      const p = S.truckP[i];
      if (p.state !== 0) continue;
      const d = Math.sqrt(p.x * p.x + (p.z - DECK_Z) * (p.z - DECK_Z));
      if (d < reach * 1.3 || Math.random() < 0.35) this.tipTruck(i, p.x > 0 ? 1 : -1, -1, Math.random() < 0.4);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const S = this.host.site;
    if (!S.built || dt <= 0) return;
    // pendulums + falling towers
    let towersDirty = false;
    for (let i = 0; i < S.towerP.length; i++) {
      const p = S.towerP[i];
      if (p.state === 0) {
        const k = 4.2, damp = 0.55;
        this.swingVX[i] += (-k * this.swingX[i] - damp * this.swingVX[i]) * dt;
        this.swingVZ[i] += (-k * this.swingZ[i] - damp * this.swingVZ[i]) * dt;
        this.swingX[i] += this.swingVX[i] * dt;
        this.swingZ[i] += this.swingVZ[i] * dt;
        if (Math.abs(this.swingX[i]) + Math.abs(this.swingZ[i]) + Math.abs(this.swingVX[i]) + Math.abs(this.swingVZ[i]) > 1e-4) {
          p.rx = this.swingX[i];
          p.rz = this.swingZ[i];
          S.writePiece(S.towers!, i, p, 0, 0, 0);
          towersDirty = true;
        }
      } else if (p.state === 1) {
        p.t += dt;
        p.rx += p.ax * dt;
        p.rz += p.az * dt;
        const dx = p.vx * p.t, dz = p.vz * p.t, dy = p.vy * p.t - 4.9 * p.t * p.t;
        // the tower's bottom is ~14 m under the pivot: it lands when the pivot is ~2 m over the ground
        const floor = S.ground(p.x + dx, p.z + dz) + 1;
        if (p.y + dy <= floor) {
          p.state = 2;
          p.rx = TOWER_LAND_RX + (Math.random() - 0.5) * 0.2;
          // the crush lands along the lying array (its middle is ~7 m toward the crowd from the hang point)
          this.landTower(i, p.x + dx - Math.sin(p.rz) * 7, floor, p.z + dz - 7 * Math.cos(p.rz));
          S.writePiece(S.towers!, i, p, dx, floor - p.y, dz);
        } else S.writePiece(S.towers!, i, p, dx, dy, dz);
        towersDirty = true;
      }
    }
    if (towersDirty) S.commit(S.towers);
    // the truss
    if (this.trussMoving) {
      let moving = false;
      for (let i = 0; i < S.trussP.length; i++) {
        const p = S.trussP[i];
        if (p.state !== 1) continue;
        moving = true;
        p.t += dt;
        const dx = p.vx * p.t, dz = p.vz * p.t, dy = p.vy * p.t - 4.9 * p.t * p.t;
        p.rx += p.ax * dt;
        p.rz += p.az * dt;
        const onDeck = Math.abs(p.x + dx) < 36 && p.z + dz > DECK_Z && p.z + dz < 138;
        const floor = (onDeck ? DECK_H : S.ground(p.x + dx, p.z + dz)) + 0.5;
        if (p.y + dy <= floor) {
          p.state = 2;
          S.writePiece(S.truss!, i, p, dx, floor - p.y, dz);
          if ((i & 7) === 0) {
            S.toWorld(p.x + dx, floor, p.z + dz, _v);
            this.ctx.fx.dust(_v, 1.2, 0xcdb898);
          }
        } else S.writePiece(S.truss!, i, p, dx, dy, dz);
      }
      S.commit(S.truss);
      this.trussMoving = moving;
    }
    // trucks tipping (0.9 s), fences falling (0.5 s)
    let td = false;
    for (let i = 0; i < S.truckP.length; i++) {
      const p = S.truckP[i];
      if (p.state !== 1) continue;
      p.t += dt;
      const k = Math.min(1, p.t / 0.9);
      p.rz = p.az * (Math.PI / 2) * k * k;
      S.writePiece(S.trucks!, i, p, 0, 0, 0);
      td = true;
      if (k >= 1) {
        p.state = 2;
        S.toWorld(p.x, p.y + 0.6, p.z, _v);
        this.ctx.fx.dust(_v, 1.6, 0xcdb898);
        this.host.crowd?.radial(p.x, p.z, 8, 4, 1, true);
        if (p.side) {
          try {
            this.ctx.fx.blast?.({ position: _h.copy(_v), tier: 'small', radius: 7, fireball: 3, impulse: 8, source: 'bassquake.truck' });
            this.ctx.fx.fuelFire?.({ position: _v, size: 3, duration: 25, onWater: false });
          } catch {
            /* optional */
          }
        }
      }
    }
    if (td) S.commit(S.trucks);
    let fd = false;
    for (let i = 0; i < S.fenceP.length; i++) {
      const p = S.fenceP[i];
      if (p.state !== 1) continue;
      p.t += dt;
      const k = Math.min(1, p.t / 0.5);
      p.rx = p.ax * (Math.PI / 2) * k * k;
      S.writePiece(S.fences!, i, p, 0, 0.05 * k, 0);
      fd = true;
      if (k >= 1) p.state = 2;
    }
    if (fd) S.commit(S.fences);
  }

  private landTower(i: number, x: number, y: number, z: number): void {
    const S = this.host.site;
    S.toWorld(x, y, z, _v);
    this.ctx.fx.dust(_v, 3, 0xcdb898);
    this.host.sound('thud', _v, 1.3);
    try {
      this.ctx.damage?.apply({ position: _v, radius: 7, impulse: 18, kind: 'crush', source: 'bassquake.tower', skip: (h) => h.spec.owner === this.stageOwner });
    } catch {
      /* optional */
    }
    this.ctx.cameraRig.blastShake?.(0.35, 0.6, 2);
    this.host.crowd?.radial(x, z, 7, 9, 3);
    this.host.crowd?.radial(x, z, 30, 0, 0, true);
  }

  /** A fence panel a body passed through at site (x, z) with site velocity (vx, vz). */
  bodyThroughFences(x: number, z: number, vz: number): void {
    if (Math.abs(z - BARRIER_Z) > 2.5) return;
    const S = this.host.site;
    for (let i = 0; i < S.fenceP.length; i++) {
      const p = S.fenceP[i];
      if (p.state === 0 && Math.abs(p.x - x) < 3.4) this.fenceFall(i, vz);
    }
  }

  /** Is a site point inside a standing truck (for a car ploughing into it)? Tips it. */
  bodyIntoTrucks(x: number, z: number, vx: number, speed: number): void {
    if (speed < 10) return;
    const S = this.host.site;
    for (let i = 0; i < S.truckP.length; i++) {
      const p = S.truckP[i];
      if (p.state === 0 && Math.abs(p.x - x) < 3 && Math.abs(p.z - z) < 4.5) this.tipTruck(i, vx, 0, speed > 18);
    }
  }

  /** Booth hit by a body (site point). */
  bodyIntoBooth(x: number, y: number, z: number): void {
    const S = this.host.site;
    if (S.boothDown || Math.abs(x) > 3.6 || Math.abs(z - BOOTH_Z) > 1.6 || y < DECK_H - 1 || y > DECK_H + 3) return;
    const h = this.handles.find((q) => q.spec.kind === 'prop' && q.spec.owner === this.stageOwner && !q.dead);
    if (h) h.kill();
    else this.boothBurst();
  }

  /** Kill a target by name (commands / god items). */
  kill(what: 'tower' | 'truss' | 'tanks' | 'booth', i = -1): string {
    if (what === 'tower') {
      for (let k = 0; k < 6; k++) {
        const idx = i >= 0 ? i : k;
        const h = this.towerH[idx];
        if (this.towerAlive[idx]) {
          if (h && !h.dead) h.kill();
          else this.towerFall(idx);
          return `bassquake: speaker tower ${idx + 1} is down`;
        }
        if (i >= 0) break;
      }
      return 'error: no tower left';
    }
    if (what === 'truss') {
      for (let s = 0; s < 2; s++) {
        const h = this.legH[s];
        const side = s === 0 ? -1 : 1;
        if (this.legsAlive & (s === 0 ? 1 : 2)) {
          if (h && !h.dead) h.kill();
          else this.legDown(side);
          return `bassquake: the ${side < 0 ? 'left' : 'right'} truss leg is down`;
        }
      }
      return 'error: the truss is already down';
    }
    if (what === 'booth') {
      this.bodyIntoBooth(0, DECK_H + 1, BOOTH_Z);
      return 'bassquake: the DJ booth is gone';
    }
    for (let k = 0; k < TANK_X.length; k++) if (this.tanksAlive & (1 << k)) {
      const h = this.tankH[k];
      if (h && !h.dead) h.kill();
      else this.tankBlow(k);
      return 'bassquake: a pyro tank cooks off (they chain)';
    }
    return 'error: no tanks left';
  }

  unregister(): void {
    for (const h of this.handles) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    this.handles.length = 0;
    this.towerH.length = 0;
    this.tankH.length = 0;
    this.legH[0] = this.legH[1] = null;
  }

  /** A piece is the stage (the drop's damage skips it). */
  isStage(h: DestructibleHandle): boolean {
    return h.spec.owner === this.stageOwner;
  }
}

export type { Piece };
export const ARCH_TOP = archY(0);
