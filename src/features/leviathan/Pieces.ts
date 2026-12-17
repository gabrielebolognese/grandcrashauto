import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { DIMS, type LevModel } from './model';
import type { WigSampler } from './Wig';

/**
 * T7-N07 · the cartwheel breakup: the airframe splits into wing L / wing R / tail / hull fwd / hull aft (+ the eight
 * turbofans torn off their pylons), every piece keeping the craft's momentum (v + ω × r) plus the tumble that broke
 * it. Pieces are visual objects integrated here (no Rapier bodies: a 150 t hull section jams on static buildings):
 * gravity, skips off the water with a spray burst per bounce (decaying), then they float, list and sink; on land they
 * bounce, slide with friction and settle, then go to the Z05 graveyard (instanced static rubble). Fires + smoke trails
 * on the burning pieces, a fuel fire on the water. All positions LOCAL (shifted by the owner's originShift handler).
 */

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _ax = new THREE.Vector3();

interface Piece {
  obj: THREE.Group;
  vel: THREE.Vector3;
  ang: THREE.Vector3;
  /** bounding half-size (m) for contact */
  r: number;
  bounces: number;
  /** floating / sinking / resting */
  mode: 'fly' | 'float' | 'rest';
  t: number;
  restT: number;
  big: boolean;
  trail: { stop(): void; setIntensity(f: number, s: number, size?: number): void } | null;
}

export class Pieces {
  readonly list: Piece[] = [];
  private sets = 0;

  constructor(private ctx: GameContext, private S: WigSampler, private owner: string) {}

  get count(): number {
    return this.list.length;
  }

  /**
   * Break `m` (its root at its current pose) into pieces moving with `vel` (m/s) + `ang` (rad/s, LOCAL axes);
   * `snapped` = a wing already gone ('wingL' / 'wingR' gets an extra outward kick), `tumble` 0..1 adds a cartwheel spin.
   */
  breakUp(m: LevModel, vel: THREE.Vector3, ang: THREE.Vector3, tumble: number, snapped: 'wingL' | 'wingR' | null): void {
    const ctx = this.ctx;
    // keep ≤ 2 wrecks: the oldest set goes
    if (++this.sets > 2) this.clear();
    m.root.updateMatrixWorld(true);
    const rootQ = m.root.quaternion;
    const scene = ctx.engine.scene;
    const add = (geo: THREE.BufferGeometry, center: THREE.Vector3, world: THREE.Matrix4, r: number, big: boolean, extra: THREE.Vector3 | null) => {
      const g = new THREE.Group();
      g.userData.owner = this.owner;
      const mesh = new THREE.Mesh(geo, m.material);
      mesh.position.copy(center).multiplyScalar(-1);
      mesh.castShadow = big;
      g.add(mesh);
      _v.copy(center).applyMatrix4(world);
      g.position.copy(_v);
      g.quaternion.setFromRotationMatrix(_m4.extractRotation(world));
      scene.add(g);
      // v + ω × r, plus a random tumble
      _w.copy(_v).sub(m.root.position);
      const pv = new THREE.Vector3().crossVectors(ang, _w).add(vel);
      if (extra) pv.add(extra);
      const pa = new THREE.Vector3(ang.x + (Math.random() - 0.5) * 2.2 * tumble, ang.y + (Math.random() - 0.5) * 1.2 * tumble, ang.z + (Math.random() - 0.5) * 2.6 * tumble);
      if (!big) pa.multiplyScalar(2.2);
      const p: Piece = { obj: g, vel: pv, ang: pa, r, bounces: 0, mode: 'fly', t: 0, restT: 0, big, trail: null };
      this.list.push(p);
      return p;
    };
    for (const part of m.parts) {
      const side = part.name === 'wingL' ? 1 : part.name === 'wingR' ? -1 : 0;
      _ax.set(0, 0, 0);
      if (side) _ax.set(side * (6 + Math.random() * 6), 6 + Math.random() * 8, 0).applyQuaternion(rootQ);
      if (side && snapped === part.name) _ax.multiplyScalar(1.8);
      if (part.name === 'tail') _ax.set(0, 8, -6).applyQuaternion(rootQ);
      const p = add(part.geo, part.center, m.root.matrixWorld, part.name.startsWith('hull') ? 7 : part.name === 'tail' ? 6 : 5, part.name.startsWith('hull'), _ax.lengthSq() ? _ax.clone() : null);
      if (part.name.startsWith('hull') || side) {
        try {
          p.trail = ctx.fx.attachTrail?.(p.obj, _w.set(0, 2, 0), { fire: part.name === 'hullFwd' ? 1.4 : 0.9, smoke: 1.6, size: part.name.startsWith('hull') ? 5 : 3.5, cap: 40 }) ?? null;
        } catch {
          /* fx off */
        }
      }
    }
    // the eight turbofans tear off their pylons
    for (const nac of [m.nacL, m.nacR]) {
      nac.updateMatrixWorld(true);
      const left = nac === m.nacL;
      for (let i = 0; i < 4; i++) {
        _c.set(DIMS.engX[i] * (left ? 1 : -1), DIMS.engY, DIMS.engZ);
        _m4.copy(nac.matrixWorld).multiply(_m5.makeTranslation(_c.x, _c.y, _c.z));
        _ax.set((left ? 1 : -1) * (4 + Math.random() * 10), 5 + Math.random() * 12, -4 + Math.random() * 8).applyQuaternion(rootQ);
        const p = add(m.engine, _zero, _m4, 2.2, false, _ax.clone());
        if (i % 2 === 0) {
          try {
            p.trail = ctx.fx.attachTrail?.(p.obj, _w.set(0, 0, -3), { fire: 1, smoke: 1, size: 2, cap: 24 }) ?? null;
          } catch {
            /* fx off */
          }
        }
      }
    }
  }

  /** Every frame (GAME dt). */
  update(dt: number): void {
    if (!this.list.length || dt <= 0) return;
    const ctx = this.ctx;
    const S = this.S;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const p = this.list[i];
      p.t += dt;
      const o = p.obj;
      if (p.mode === 'rest') {
        p.restT += dt;
        if (p.restT > 6) this.bury(i);
        continue;
      }
      const sY = S.surface(o.position.x, o.position.z);
      const wet = S.wet;
      if (p.mode === 'float') {
        // list, drift, sink: gone 22 m under
        p.vel.multiplyScalar(Math.max(0, 1 - dt * 0.6));
        p.vel.y = -0.35 - p.t * 0.01;
        o.position.addScaledVector(p.vel, dt);
        _q.setFromAxisAngle(_w.set(1, 0, 0.4).normalize(), dt * 0.05);
        o.quaternion.multiply(_q);
        if (o.position.y < sY - 22 || p.t > 120) this.remove(i);
        continue;
      }
      p.vel.y -= 9.81 * dt;
      o.position.addScaledVector(p.vel, dt);
      const al = p.ang.length();
      if (al > 1e-4) {
        _q.setFromAxisAngle(_w.copy(p.ang).multiplyScalar(1 / al), al * dt);
        o.quaternion.premultiply(_q);
      }
      if (o.position.y - p.r * 0.5 > sY) continue;
      // contact
      const vy = p.vel.y;
      const vh = Math.sqrt(p.vel.x * p.vel.x + p.vel.z * p.vel.z);
      p.bounces++;
      _v.set(o.position.x, sY, o.position.z);
      if (wet) {
        try {
          if (Math.abs(vy) > 4 || vh > 25) ctx.fx.waterImpact?.({ position: _v, velocity: _w.copy(p.vel), size: p.big ? 22 : 9, cls: p.big && p.bounces < 3 ? 'huge' : 'big', source: 'leviathan.piece', events: p.bounces === 1 });
          else ctx.fx.splash?.({ position: _v, velocity: _w.copy(p.vel), size: p.r });
        } catch {
          /* fx off */
        }
        if (p.bounces < 4 && vh > 20) {
          p.vel.y = Math.abs(vy) * 0.35;
          p.vel.x *= 0.62;
          p.vel.z *= 0.62;
          p.ang.multiplyScalar(0.7);
          o.position.y = sY + p.r * 0.5;
        } else {
          p.mode = 'float';
          p.t = 0;
          p.trail?.setIntensity(0, 0.6);
          o.position.y = sY - p.r * 0.2;
        }
      } else {
        if (Math.abs(vy) > 8 || vh > 20) {
          try {
            ctx.fx.dust(_v, p.big ? 3 : 1.5, 0xcbb894);
            if (p.big && p.bounces < 3) ctx.damage?.apply({ position: _v.clone(), radius: 10, impulse: 5000 + vh * 80, kind: 'impact', source: 'leviathan.piece', damage: 300 + vh * 8 });
          } catch {
            /* fx off */
          }
        }
        if (Math.abs(vy) > 3 && p.bounces < 5) {
          p.vel.y = Math.abs(vy) * 0.25;
          p.vel.x *= 0.7;
          p.vel.z *= 0.7;
          p.ang.multiplyScalar(0.6);
          o.position.y = sY + p.r * 0.5;
        } else {
          // slide to a stop
          o.position.y = sY + p.r * 0.35;
          p.vel.y = 0;
          const k = Math.max(0, 1 - (dt * 6) / Math.max(1, vh * 0.2));
          p.vel.x *= k;
          p.vel.z *= k;
          p.ang.multiplyScalar(Math.max(0, 1 - dt * 3));
          if (vh < 1) {
            p.mode = 'rest';
            p.restT = 0;
            p.trail?.setIntensity(0.25, 0.7);
          }
        }
      }
    }
  }

  shift(dx: number, dz: number): void {
    void dx;
    void dz;
    // the piece groups are top-level scene children: core shifts them
  }

  private bury(i: number): void {
    const p = this.list[i];
    p.trail?.stop();
    p.trail = null;
    try {
      this.ctx.physicsBudget.bury(p.obj, { owner: this.owner });
    } catch {
      p.obj.removeFromParent();
    }
    this.list.splice(i, 1);
  }

  private remove(i: number): void {
    const p = this.list[i];
    p.trail?.stop();
    p.obj.removeFromParent();
    this.list.splice(i, 1);
  }

  clear(): void {
    for (let i = this.list.length - 1; i >= 0; i--) this.remove(i);
    this.sets = 0;
  }
}

const _m4 = new THREE.Matrix4();
const _m5 = new THREE.Matrix4();
const _c = new THREE.Vector3();
const _zero = new THREE.Vector3();
