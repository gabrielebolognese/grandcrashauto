import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import type { VehicleDef } from '../../fleet/types';
import { ABSURD } from '../config';
import { SLED_CHUTE, SLED_NOZZLES } from '../defs';
import { chuteSound, Roar } from '../sound';
import type { AbsurdHost, ToyHook } from '../types';

/**
 * V07 · Comet Sled (special 'absurd.sled'): Shift = rocket (45 kN for 12 s per charge, refills in 6 s), aero lift above
 * 1,000 km/h (hops on bumps), a fin-stability yaw damper (the steering asks a small yaw rate), V = brake chute (drag ×12
 * for 4 s; it tears above 900 km/h). Flames with shock diamonds, a smoke ribbon (fx attachTrail), salt rooster tail.
 */

const _q = new THREE.Quaternion();
const _f = new THREE.Vector3();
const _u = new THREE.Vector3();
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const _rw = { x: 0, y: 0, z: 0 };
const _trailOff = new THREE.Vector3();

export function sledHook(ctx: GameContext, host: AbsurdHost, def: VehicleDef): ToyHook {
  const C = () => ABSURD.sled;
  let fuel = C().burnS;
  let burning = false;
  let power = 0; // flame envelope 0..1
  let chuteT = 0; // s of chute left (> 0 = deployed)
  let chuteOpen = 0; // inflation 0..1
  let torn = false;
  let speed = 0;
  let dustT = 0;
  let trail: ReturnType<NonNullable<GameContext['fx']['attachTrail']>> | null = null;
  let trailRoot: THREE.Object3D | null = null;
  const roar = new Roar(ctx, 'rocket');
  const label: [string, string] = ['CHUTE', ''];
  const icon: [string, string] = ['🪂', '✧'];

  const scale = () => host.drivenScale();

  const deploy = () => {
    if (chuteT > 0 || torn) {
      // a second press cuts the chute away (or repacks a torn one when slow)
      if (torn && speed < 30) {
        torn = false;
        ctx.events.emit('toast', { text: '🪂 Chute repacked' });
      }
      return;
    }
    chuteT = C().chuteS;
    chuteOpen = 0;
    chuteSound(ctx, false);
    host.event('chute', 0);
  };

  const hook: ToyHook = {
    kind: 'sled',
    label,
    icon,
    onSpecial: deploy,
    fixedUpdate(dt, h) {
      const b = h.body;
      const v = ctx.vehicle;
      const cfg = C();
      const r = b.rotation(_rq);
      _q.set(r.x, r.y, r.z, r.w);
      _f.set(0, 0, 1).applyQuaternion(_q);
      _u.set(0, 1, 0).applyQuaternion(_q);
      const lv = b.linvel(_rv);
      _v.set(lv.x, lv.y, lv.z);
      speed = _v.length();
      const s = scale();
      const s3 = s * s * s;
      const alive = v.active && !v.state.exploded;
      // rocket
      burning = alive && h.input.turbo && fuel > 0;
      if (burning) fuel = Math.max(0, fuel - dt);
      else fuel = Math.min(cfg.burnS, fuel + (dt * cfg.burnS) / Math.max(0.5, cfg.refillS));
      if (burning) {
        // + the player car's no-pedal coast braking (≤ coastMax g·s), which a rocket on Shift alone would fight
        const F = (cfg.thrust * s3 + (h.input.throttle < 0.05 && !v.state.airborne ? 4 * b.mass() : 0)) * dt;
        _imp.x = _f.x * F;
        _imp.y = _f.y * F;
        _imp.z = _f.z * F;
        b.applyImpulse(_imp, true);
      }
      const kmh = speed * 3.6;
      // aero lift above liftFromKmh (it hops on bumps), along the world up
      if (alive && kmh > cfg.liftFromKmh) {
        const dvv = speed - cfg.liftFromKmh / 3.6;
        _imp.x = 0;
        _imp.y = cfg.liftK * dvv * dvv * s3 * dt * (0.8 + 0.4 * Math.random());
        _imp.z = 0;
        b.applyImpulse(_imp, true);
      }
      // fin stability: above 40 m/s the yaw rate follows a small steering request
      if (alive && speed > 40) {
        const w = b.angvel(_rw);
        const wy = w.x * _u.x + w.y * _u.y + w.z * _u.z;
        const target = -h.input.steer * Math.min(0.5, 14 / speed);
        const I = (b.mass() * (def.body.length * def.body.length + def.body.width * def.body.width) * s * s) / 12;
        const dw = (target - wy) * Math.min(1, 8 * dt);
        _imp.x = _u.x * dw * I;
        _imp.y = _u.y * dw * I;
        _imp.z = _u.z * dw * I;
        b.applyTorqueImpulse(_imp, true);
      }
      // brake chute: extra drag (× chuteDragK of the sled's own) while it's open; tears above chuteTearKmh
      if (chuteT > 0) {
        chuteT -= dt;
        chuteOpen = Math.min(1, chuteOpen + dt / 0.45);
        if (kmh > cfg.chuteTearKmh && chuteOpen > 0.5) {
          torn = true;
          chuteT = 0;
          host.chuteTorn();
          chuteSound(ctx, true);
          host.event('chuteTorn', kmh);
        } else {
          const k = def.engine.drag * (def.mass / 1000) * s * s * (cfg.chuteDragK - 1) * chuteOpen;
          const d = Math.min(speed * 0.5, (k * speed * speed * dt) / Math.max(1, b.mass())); // never reverses
          if (speed > 0.5) {
            const m = b.mass();
            _imp.x = (-_v.x / speed) * d * m;
            _imp.y = (-_v.y / speed) * d * m;
            _imp.z = (-_v.z / speed) * d * m;
            b.applyImpulse(_imp, true);
          }
        }
        if (chuteT <= 0 && !torn) host.event('chuteAway', kmh);
      } else chuteOpen = Math.max(0, chuteOpen - dt * 1.5);
    },
    update(dt) {
      const v = ctx.vehicle;
      const root = v.object;
      const alive = v.active && !v.state.exploded && !!root;
      power += ((burning && alive ? 1 : 0) - power) * Math.min(1, dt * (burning ? 14 : 5));
      roar.set(alive ? power * (0.7 + 0.3 * Math.random()) : 0, Math.min(1, speed / 370));
      if (!root || !alive) {
        trail?.setIntensity(0, 0);
        return;
      }
      const s = scale();
      const fx = host.fx;
      fx.pose(root, s);
      fx.setFlamePower(power, 1, 0xfff6e8, 0xff6a1a);
      for (let i = 0; i < SLED_NOZZLES.length; i++) {
        const n = SLED_NOZZLES[i];
        fx.flame(i, n, i === 0 ? 0.19 : 0.15, 3.2 + Math.min(4, speed * 0.012), power);
      }
      fx.chuteAt(chuteOpen > 0.01 ? SLED_CHUTE : null, chuteOpen, Math.sin(host.time * 7.3) * 0.03, Math.sin(host.time * 5.1) * 0.04);
      // smoke ribbon from the main nozzle while burning
      if (root !== trailRoot) {
        trail?.stop();
        trail = null;
        trailRoot = root;
      }
      if (!trail && power > 0.2 && ctx.fx.attachTrail) {
        _trailOff.copy(SLED_NOZZLES[0]).multiplyScalar(s);
        _trailOff.z -= 0.6 * s;
        trail = ctx.fx.attachTrail(root, _trailOff.clone(), { fire: 0.4, smoke: 0.9, size: 0.9 * s, cap: 900 });
      }
      trail?.setIntensity(power * 0.5, power * 0.95, (0.8 + Math.min(1.2, speed / 250)) * s);
      // salt / dust rooster tail on the ground above 300 km/h
      if (!v.state.airborne && speed > 85 && (dustT -= dt) <= 0) {
        dustT = 0.05;
        _p.set(0, 0.2, -2.8 * s).applyQuaternion(root.quaternion).add(root.position);
        ctx.fx.dust(_p, Math.min(1.6, speed / 200), 0xf4efe6);
      }
      label[0] = torn ? (speed < 30 ? 'REPACK' : 'TORN') : chuteT > 0 ? 'CHUTE ●' : 'CHUTE';
      if (host.meterDue()) host.meter('🚀', fuel / C().burnS, `${Math.round(speed * 3.6)} km/h · M${(speed / 343).toFixed(2)}`);
    },
    stats() {
      return { speedKmh: Math.round(speed * 3.6), mach: +(speed / 343).toFixed(3), fuel: +(fuel / C().burnS).toFixed(2), burning, chute: chuteT > 0 ? 'open' : torn ? 'torn' : 'packed' };
    },
    dispose() {
      roar.stop();
      trail?.stop();
      trail = null;
    },
  };
  return hook;
}
