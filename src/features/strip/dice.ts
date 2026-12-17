import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import type { Strip, StripPart, TowerRt } from './Strip';

/**
 * T5-N04 · The Dice Stack: five 30 m dice (4,000 t each) balanced on their corners, each its own Rapier body. They
 * stand kinematic (no simulation) until one takes a > 1,500 hp hit (D01), a car rams the bottom die above 70 km/h or
 * the implosion fires: that die and every die above it turn dynamic, the hit one shoved away from the hit, and the
 * stack topples: real dice bouncing on their corners down the boulevard, crushing traffic (R04) and hitting whatever
 * they roll into (D01, energy scaled). Strip reset / D01 restore stacks them again.
 */

const HALF = 15;
const MASS = 4e6;
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const _v = new THREE.Vector3();

interface Die {
  body: RAPIER_T.RigidBody | null;
  col: RAPIER_T.Collider | null;
  dmg: DestructibleHandle | null;
  awake: boolean;
  /** LOCAL rest pose at build (shifted by core with the body; we re-read it from the rest matrix on reset) */
  hitT: number;
  landed: boolean;
  peak: number;
}

export class DiceStack implements StripPart {
  private s!: Strip;
  private t: TowerRt | null = null;
  private dice: Die[] = [];

  *build(s: Strip): Generator<void, void, void> {
    this.s = s;
    const t = s.towers.find((x) => x.def.kind === 'dice') ?? null;
    if (!t) return;
    this.t = t;
    t.isDown = () => this.dice.some((d) => d.awake);
    t.collapse = () => this.wake(0, null, 7);
    const ctx = s.ctx;
    const w = ctx.physics.world;
    for (let k = 0; k < t.bands.length; k++) {
      const die: Die = { body: null, col: null, dmg: null, awake: false, hitT: 0, landed: false, peak: 0 };
      try {
        const m = t.rest[k];
        _p.setFromMatrixPosition(m).add(s.root.position);
        _q.setFromRotationMatrix(m);
        const b = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(_p.x, _p.y, _p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCcdEnabled(true).setAngularDamping(0.05));
        const c = w.createCollider(
          RAPIER.ColliderDesc.cuboid(HALF, HALF, HALF).setDensity(MASS / (8 * HALF * HALF * HALF)).setFriction(0.7).setRestitution(0.25).setCollisionGroups(groups(G.WORLD, G.ALL)),
          b,
        );
        ctx.physics.tag(c, { kind: 'building', material: 'plastic' });
        die.body = b;
        die.col = c;
        if (ctx.damage) {
          const kk = k;
          die.dmg = ctx.damage.register({
            kind: 'structure', material: 'stone', center: _p.clone(), half: new THREE.Vector3(HALF * 1.4, HALF * 1.4, HALF * 1.4), hp: 1500, owner: this, height: HALF * 3,
            onHit: () => undefined,
            onDestroyed: (_h, hit) => this.wake(kk, hit, 6),
            onRestore: () => this.restack(),
          });
          die.dmg.bindCollider(c.handle);
        }
      } catch (err) {
        reportError('[strip] die failed', err);
      }
      this.dice.push(die);
    }
    yield;
  }

  /** Die k and every die above it fall (the hit one shoved `kick` m/s away from the hit). */
  wake(k: number, hit: DamageHit | null, kick: number): void {
    const s = this.s;
    if (!s || !this.t) return;
    for (let j = k; j < this.dice.length; j++) {
      const d = this.dice[j];
      if (d.awake || !d.body) continue;
      d.awake = true;
      d.landed = false;
      d.peak = 0;
      try {
        d.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
        const m = d.body.mass();
        if (j === k) {
          let dx = 0, dz = 0;
          if (hit) {
            dx = hit.dir.x;
            dz = hit.dir.z;
          } else {
            // toward the boulevard (strip −X for the east-side stack)
            s.rel(-Math.sign(this.t.def.x), 0, 0.3, _v);
            dx = _v.x;
            dz = _v.z;
          }
          const L = Math.sqrt(dx * dx + dz * dz) || 1;
          d.body.applyImpulse({ x: (dx / L) * kick * m, y: 2 * m, z: (dz / L) * kick * m }, true);
        }
        d.body.setAngvel({ x: (Math.random() - 0.5) * 0.6, y: (Math.random() - 0.5) * 0.4, z: (Math.random() - 0.5) * 0.6 }, true);
      } catch (err) {
        reportError('[strip] die wake failed', err);
      }
    }
    s.ctx.events.emit('toast', { text: '🎲 The Dice Stack topples!' });
    s.ctx.cameraRig.shake(0.5, 1);
  }

  /** Back on their corners (kinematic, rest poses). */
  restack(): void {
    const s = this.s;
    const t = this.t;
    if (!s || !t) return;
    for (let k = 0; k < this.dice.length; k++) {
      const d = this.dice[k];
      if (d.dmg?.dead) {
        try {
          d.dmg.restore();
        } catch {
          /* D01 gone */
        }
      }
      if (!d.body) continue;
      try {
        d.body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
        _p.setFromMatrixPosition(t.rest[k]).add(s.root.position);
        _q.setFromRotationMatrix(t.rest[k]);
        d.body.setTranslation({ x: _p.x, y: _p.y, z: _p.z }, true);
        d.body.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
        d.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
        d.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      } catch {
        /* gone */
      }
      d.awake = false;
      s.batch?.setMatrixAt(t.ids[k], t.rest[k]);
    }
  }

  fixed(dt: number): void {
    const s = this.s;
    const t = this.t;
    if (!s || !t) return;
    const ctx = s.ctx;
    // a fast car into the bottom die
    if (!this.dice[0]?.awake && ctx.game.mode === 'car' && ctx.vehicle.active) {
      const st = ctx.vehicle.state;
      if (Math.abs(st.speed) > 19) {
        const b0 = this.dice[0]?.body;
        if (b0) {
          const p = b0.translation(_t as unknown as RAPIER_T.Vector);
          const dx = st.position.x - p.x, dz = st.position.z - p.z;
          if (dx * dx + dz * dz < 26 * 26 && st.position.y < p.y + 20) this.wake(0, null, 5);
        }
      }
    }
    const tr = ctx.features.traffic;
    for (const d of this.dice) {
      if (!d.awake || !d.body || !d.col) continue;
      let speed = 0;
      try {
        const v = d.body.linvel(_t as unknown as RAPIER_T.Vector);
        speed = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
      } catch {
        continue;
      }
      d.peak = Math.max(d.peak, speed);
      if (speed < 2.5) {
        if (!d.landed && d.peak > 8) {
          d.landed = true;
          try {
            const p = d.body.translation(_t as unknown as RAPIER_T.Vector);
            ctx.fx.dust(_p.set(p.x, p.y - HALF, p.z), 2.6, 0xe9cfa6);
          } catch {
            /* fx */
          }
        }
        continue;
      }
      if (tr) {
        try {
          ctx.physics.world.contactPairsWith(d.col, (o) => void tr.crush(o.handle));
        } catch {
          /* physics */
        }
      }
      d.hitT -= dt;
      if (d.hitT > 0) continue;
      d.hitT = 0.25;
      try {
        const p = d.body.translation(_t as unknown as RAPIER_T.Vector);
        const e = 0.5 * MASS * speed * speed;
        ctx.damage?.apply({ position: new THREE.Vector3(p.x, p.y, p.z), radius: HALF * 1.6, impulse: Math.min(16, speed * 0.5), kind: 'crush', source: 'strip.dice', sourceRef: this, damage: Math.min(6000, e / 20000) });
        if (speed > 10) ctx.fx.dust(_p.set(p.x, p.y - HALF, p.z), 1.6, 0xe9cfa6);
      } catch {
        /* damage off */
      }
    }
  }

  update(): void {
    const s = this.s;
    const t = this.t;
    const b = s?.batch;
    if (!s || !t || !b) return;
    for (let k = 0; k < this.dice.length; k++) {
      const d = this.dice[k];
      if (!d.awake || !d.body) continue;
      try {
        const p = d.body.translation(_t as unknown as RAPIER_T.Vector);
        const r = d.body.rotation(_r as unknown as RAPIER_T.Rotation);
        _p.set(p.x - s.root.position.x, p.y - s.root.position.y, p.z - s.root.position.z);
        _q.set(r.x, r.y, r.z, r.w);
        b.setMatrixAt(t.ids[k], _m.compose(_p, _q, _one));
        if (p.y < s.root.position.y - 500) this.restack();
      } catch {
        /* gone */
      }
    }
  }

  reset(): void {
    if (this.dice.some((d) => d.awake)) this.restack();
  }

  dispose(): void {
    const s = this.s;
    if (!s) return;
    const w = s.ctx.physics.world;
    for (const d of this.dice) {
      try {
        d.dmg?.unregister();
      } catch {
        /* D01 gone */
      }
      if (d.body) {
        try {
          w.removeRigidBody(d.body);
        } catch {
          /* gone */
        }
      }
    }
    this.dice.length = 0;
  }
}
