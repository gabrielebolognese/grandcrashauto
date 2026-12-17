import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { G, groups } from '../../../core/Physics';
import { ABSURD } from '../config';
import { PLOW, plowWing } from '../defs';
import { wakeNear } from '../push';
import { clankSound } from '../sound';
import type { AbsurdHost, ToyHook } from '../types';

/**
 * V07 · Lumo Plow 30 (special 'absurd.plow'): a 6 t hatchback pushing a 30 m V-blade. The blade = two convex-hull
 * wedge colliders on the chassis (density 0, low friction, PLAYER vs props / cars / debris / people: it rides over
 * kerbs and terrain), sloped so cars pile on it and roll over the top at speed. Every 0.15 s along its front edge:
 * D01 'crush' (speed × √6) that bulldozes buildings, props and cars, kinematic traffic woken so it gets shoved,
 * white spray (fx.dust), sparks off the cutting edge when it's down. V = blade up / down (+0.6 m).
 */

const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _w = new THREE.Matrix4();
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };
const _tr = { x: 0, y: 0, z: 0 };
const SQRT6 = Math.sqrt(6);

export function plowHook(ctx: GameContext, host: AbsurdHost): ToyHook {
  const label: [string, string] = ['BLADE ▲', ''];
  const icon: [string, string] = ['⬆️', '✧'];
  let chassis: RAPIER.RigidBody | null = null;
  const cols: RAPIER.Collider[] = [];
  let scale = 1;
  let up = false;
  let lift = 0; // visual + collider lift (m, unscaled)
  let speed = 0;
  let tickT = 0;
  let sparkT = 0;
  let crushes = 0;
  let k = 0;

  const removeCols = () => {
    const w = ctx.physics.world;
    for (const c of cols) if (w.colliders.contains(c.handle)) ctx.physics.removeCollider(c);
    cols.length = 0;
  };

  const addCols = (b: RAPIER.RigidBody, s: number) => {
    removeCols();
    const w = ctx.physics.world;
    for (const side of [1, -1] as const) {
      const wg = plowWing(side);
      _w.makeRotationY(wg.yaw).setPosition(wg.cx * s, PLOW.y0 * s, wg.cz * s);
      const pts = new Float32Array(PLOW.section.length * 2 * 3);
      let i = 0;
      for (const e of [-0.5, 0.5]) {
        for (const [f, y] of PLOW.section) {
          // section frame: length along local X, forward along local Z
          _p.set(e * wg.len * s, y * s, f * s).applyMatrix4(_w);
          pts[i++] = _p.x;
          pts[i++] = _p.y;
          pts[i++] = _p.z;
        }
      }
      const d = RAPIER.ColliderDesc.convexHull(pts);
      if (!d) continue;
      d.setDensity(0).setFriction(0.08).setRestitution(0.05)
        .setCollisionGroups(groups(G.PLAYER, G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE))
        .setTranslation(0, lift * s, 0);
      const c = w.createCollider(d, b);
      ctx.physics.tag(c, { kind: 'debris', material: 'metal' });
      cols.push(c);
    }
    chassis = b;
    scale = s;
  };

  return {
    kind: 'plow',
    label,
    icon,
    onSpecial: () => {
      up = !up;
      clankSound(ctx, 1);
      host.event('blade', up ? 1 : 0);
    },
    fixedUpdate(dt, h) {
      const b = h.body;
      const s = host.drivenScale();
      if (b !== chassis || s !== scale || cols.length === 0) addCols(b, s);
      const C = ABSURD.plow;
      const target = up ? C.lift : 0;
      if (Math.abs(lift - target) > 1e-3) {
        lift += Math.sign(target - lift) * Math.min(Math.abs(target - lift), dt * 1.5);
        for (const c of cols) c.setTranslationWrtParent({ x: 0, y: lift * s, z: 0 });
      }
      const lv = b.linvel(_rt);
      speed = Math.sqrt(lv.x * lv.x + lv.z * lv.z);
      if ((tickT -= dt) > 0) return;
      tickT = C.tick;
      const v = ctx.vehicle;
      if (!v.active || v.state.exploded) return;
      const r = b.rotation(_rq);
      _q.set(r.x, r.y, r.z, r.w);
      const t = b.translation(_tr);
      // wake kinematic traffic in front of the blade so it gets shoved instead of passing through
      _p.set(0, 1.2 * s, (PLOW.apexZ - 1.5) * s).applyQuaternion(_q);
      _p.x += t.x;
      _p.y += t.y;
      _p.z += t.z;
      wakeNear(ctx, _p, 17 * s);
      if (speed < C.minSpeed) return;
      // D01 crush along the front edge: 3 of 9 points per tick (round robin), speed × √6
      const dmg = ctx.damage;
      for (let n = 0; n < 3; n++) {
        const i = k++ % 9;
        const side = i < 4 ? 1 : i < 8 ? -1 : 0;
        const u = side === 0 ? 0 : ((i % 4) + 0.5) / 4; // 0 = apex, 1 = tip
        _p.set(side * PLOW.half * u, (1.2 + lift) * s, PLOW.apexZ - Math.tan(PLOW.sweep) * PLOW.half * u + 1.2);
        _p.x *= s;
        _p.z *= s;
        _p.applyQuaternion(_q);
        _p.x += t.x;
        _p.y += t.y;
        _p.z += t.z;
        if (dmg) {
          const at = _p.clone();
          crushes += dmg.apply({ position: at, radius: 3.6 * s, impulse: speed * SQRT6 * C.crushK, kind: 'crush', source: 'absurd.plow', sourceRef: ctx.vehicle, velocity: _n.set(lv.x, 0, lv.z).clone(), falloff: 'linear' }) > 0 ? 1 : 0;
        }
        // people in front go flying ahead of the blade
        ctx.npcs.ragdollHit?.(_p.x, _p.y - 0.8 * s, _p.z, 3.4 * s, lv.x * 1.25, 3 + speed * 0.25, lv.z * 1.25);
        _n.set(_p.x, _p.y - 0.8 * s, _p.z);
        ctx.ragdolls?.throwAt(_n, 3.4 * s, lv.x * 1.25, 3 + speed * 0.25, lv.z * 1.25);
        // white spray thrown off the blade
        if (speed > 8) ctx.fx.dust(_p, Math.min(2.2, speed / 14), 0xf8f8f4);
      }
    },
    update(dt) {
      const v = ctx.vehicle;
      const root = v.object;
      if (!root || !v.active) return;
      const s = host.drivenScale();
      host.blade(root, s, lift);
      // sparks off the cutting edge when the blade is down and moving
      if (lift < 0.05 && speed > 9 && !v.state.airborne && (sparkT -= dt) <= 0) {
        sparkT = 0.06;
        const side = Math.random() < 0.5 ? 1 : -1;
        const u = Math.random();
        _p.set(side * PLOW.half * u * s, 0.05, (PLOW.apexZ - Math.tan(PLOW.sweep) * PLOW.half * u + 0.5) * s).applyQuaternion(root.quaternion).add(root.position);
        _n.set(0, 1, 0);
        ctx.fx.sparks(_p, _n, Math.min(1.4, speed / 20));
      }
      label[0] = up ? 'BLADE ▼' : 'BLADE ▲';
      icon[0] = up ? '⬇️' : '⬆️';
      if (host.meterDue()) host.meter('🚜', -1, `${Math.round(speed * 3.6)} km/h · blade ${up ? 'up' : 'down'} · ${crushes} crushed`);
    },
    stats() {
      return { speedKmh: Math.round(speed * 3.6), blade: up ? 'up' : 'down', crushes };
    },
    dispose() {
      removeCols();
      chassis = null;
      host.blade(null, 1, 0);
    },
  };
}

