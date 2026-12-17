import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { ABSURD } from '../config';
import { JET_NOZZLE } from '../defs';
import { conePush } from '../push';
import { Roar, whooshSound } from '../sound';
import type { AbsurdHost, ToyHook } from '../types';

/**
 * V07 · Ferro Thrust (special 'absurd.jetcar'): a roof turbojet. W spools it (18 kN), Shift lights the afterburner
 * (30 kN, a ×3 flame with shock diamonds). Hold Space at a standstill to rev it against the brakes: above 80 %
 * the exhaust cone (11° × 48 m, ABSURD.jet) blows parked cars, traffic, props, debris and people backwards every 0.1 s (a wind
 * that drags toward 64 m/s, not a kick) and the afterburner sets what's right behind the nozzle on fire.
 * Shift alone (no W) at a standstill revs it in place too. V = JET BLAST (a 2 s full-power burst on the brakes, opening with a SLAM: one hard shove down the cone).
 */

const _q = new THREE.Quaternion();
const _f = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const DEG = Math.PI / 180;

export function jetcarHook(ctx: GameContext, host: AbsurdHost): ToyHook {
  const C = () => ABSURD.jet;
  let spool = 0; // 0..1 turbine
  let ab = 0; // afterburner 0..1
  let speed = 0;
  let tickT = 0;
  let burstT = 0; // V: forced full blast on the brakes (s)
  let pushed = 0; // bodies pushed by the last tick
  let blasting = false;
  let roared = false;
  let slamDue = false; // V: one SLAM when the turbine reaches full song
  let slams = 0;
  const roar = new Roar(ctx, 'jet');
  const label: [string, string] = ['JET BLAST', ''];
  const icon: [string, string] = ['🌪️', '✧'];

  const hook: ToyHook = {
    kind: 'jetcar',
    label,
    icon,
    onSpecial: () => {
      burstT = 2.2;
      slamDue = true;
      host.event('jetBlast', 1);
    },
    fixedUpdate(dt, h) {
      const b = h.body;
      const v = ctx.vehicle;
      const cfg = C();
      const alive = v.active && !v.state.exploded;
      const inp = h.input;
      if (burstT > 0) burstT -= dt;
      const want = !alive ? 0 : burstT > 0 ? 1 : Math.max(inp.throttle, inp.turbo ? 1 : 0);
      // turbine lag: spools up in ~1.4 s, down in ~2 s
      spool += (want - spool) * Math.min(1, dt * (want > spool ? 1.6 : 1.1));
      ab += ((alive && (inp.turbo || burstT > 0) ? 1 : 0) - ab) * Math.min(1, dt * 6);
      const r = b.rotation(_rq);
      _q.set(r.x, r.y, r.z, r.w);
      _f.set(0, 0, 1).applyQuaternion(_q);
      const lv = b.linvel(_rv);
      speed = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
      const s = host.drivenScale();
      const s3 = s * s * s;
      // brakes hold it at a standstill (Space or the V burst): the jet only blows
      // (Space, the V burst, or Shift alone without W: rev it in place)
      const held = speed < 6 && (inp.handbrake || burstT > 0 || (inp.turbo && inp.throttle < 0.05));
      if (alive && !held) {
        const F = (cfg.thrust * spool + (cfg.afterburner - cfg.thrust) * ab * spool) * s3 * dt;
        _imp.x = _f.x * F;
        _imp.y = _f.y * F;
        _imp.z = _f.z * F;
        b.applyImpulse(_imp, true);
      } else if (alive && held) {
        // the brakes hold the car still against its own thrust (and the car turbo's push)
        const m = b.mass();
        _imp.x = -lv.x * m * 0.5;
        _imp.y = 0;
        _imp.z = -lv.z * m * 0.5;
        b.applyImpulse(_imp, true);
      }
      // the blast cone, every tick at > minThrottle
      blasting = alive && spool > cfg.minThrottle;
      if (!blasting) return;
      const slam = slamDue && spool > 0.85;
      if (!slam && (tickT -= dt) > 0) return;
      tickT = cfg.tick;
      const t = b.translation(_rt);
      _p.set(JET_NOZZLE.x * s, JET_NOZZLE.y * s, JET_NOZZLE.z * s).applyQuaternion(_q);
      _p.x += t.x;
      _p.y += t.y;
      _p.z += t.z;
      _d.copy(_f).negate();
      // aim the cone a touch down (the exhaust hits the road and spreads)
      _d.y -= 0.06;
      _d.normalize();
      const pw = spool * (1 + 0.6 * ab);
      const len = cfg.coneLen * s * (0.7 + 0.3 * pw);
      pushed = conePush(ctx, {
        apex: _p, dir: _d, length: len, halfAngle: cfg.coneDeg * DEG, baseR: 1.4 * s,
        wind: cfg.wind * pw, share: slam ? 1 : cfg.share, maxDv: (slam ? cfg.slamDv : cfg.dv) * pw, lift: cfg.lift, skip: b, heavy: cfg.heavy,
      });
      if (slam) {
        // V07-b: the opening SLAM: one hard shove down the whole cone, a dust wall, a jolt for the camera
        slamDue = false;
        slams++;
        for (let i = 1; i <= 6; i++) {
          const along = (len * i) / 7;
          ctx.fx.dust(_e.copy(_p).addScaledVector(_d, along), 1.2 + i * 0.25, 0xd9d2c5);
        }
        try {
          ctx.cameraRig.shake(0.45, 0.4);
        } catch {
          /* camera */
        }
        host.event('jetSlam', pushed, _p);
      }
      // people: knocked into ragdolls, flying bodies carried along
      const rag = ctx.ragdolls;
      for (const a of [0.18, 0.45, 0.75]) {
        const along = len * a;
        const rr = 1.4 * s + Math.tan(cfg.coneDeg * DEG) * along + 0.8;
        const wv = cfg.people * pw * (1 - a * 0.6) * (slam ? 1.5 : 1);
        const x = _p.x + _d.x * along, y = _p.y + _d.y * along, z = _p.z + _d.z * along;
        ctx.npcs.ragdollHit?.(x, Math.max(y - 1.2, y - along * 0.06), z, rr + 0.6, _d.x * wv, 3 + wv * 0.15, _d.z * wv);
        _imp.x = x;
        _imp.y = y - 1;
        _imp.z = z;
        rag?.throwAt(_imp, rr, _d.x * wv, 2 + wv * 0.2, _d.z * wv);
      }
      // D01: props / small destructibles in the jet take an impact; the afterburner lights them
      const dmg = ctx.damage;
      if (dmg) {
        const at = _p.clone().addScaledVector(_d, len * 0.3);
        dmg.apply({ position: at, radius: 3 + len * 0.08, impulse: 10 * pw, kind: 'impact', source: 'absurd.jetblast', sourceRef: ctx.vehicle, falloff: 'linear', push: false, velocity: _d.clone().multiplyScalar(40 * pw) });
        if (ab > 0.6 && Math.random() < 0.35) dmg.apply({ position: _p.clone().addScaledVector(_d, 4 * s), radius: 2.5 * s, impulse: 4, kind: 'fire', source: 'absurd.afterburner', sourceRef: ctx.vehicle, noDedupe: true });
      }
    },
    update(dt) {
      const v = ctx.vehicle;
      const root = v.object;
      const alive = v.active && !v.state.exploded && !!root;
      roar.set(alive ? 0.25 + spool * 0.75 + ab * 0.25 : 0, Math.min(1, spool * 0.8 + ab * 0.2));
      if (spool > 0.95 && speed < 3 && !roared) {
        roared = true;
        whooshSound(ctx);
      } else if (spool < 0.5) roared = false;
      if (!root || !alive) return;
      const s = host.drivenScale();
      const fx = host.fx;
      fx.pose(root, s);
      // normal: a blue-white turbine flame; afterburner: ×3 long orange with diamonds
      fx.setFlamePower(0.35 + spool * 0.45 + ab * 0.3, ab, ab > 0.4 ? 0xfff2d8 : 0xe6f2ff, ab > 0.4 ? 0xff5a14 : 0x3d6dff);
      fx.flame(0, JET_NOZZLE, 0.27 + ab * 0.05, 0.8 + spool * 2.2 + ab * 6.5, Math.max(0.15, spool));
      fx.flame(1, JET_NOZZLE, 0, 0, 0);
      fx.flame(2, JET_NOZZLE, 0, 0, 0);
      // blown dust / heat haze kicked off the road behind
      if (blasting && Math.random() < dt * 14) {
        _p.set(0, 0.2, -4 - Math.random() * 12).multiplyScalar(s).applyQuaternion(root.quaternion).add(root.position);
        ctx.fx.dust(_p, 0.6 + spool * 0.8, 0xd9d2c5);
      }
      label[0] = burstT > 0 ? 'BLASTING' : 'JET BLAST';
      if (host.meterDue()) host.meter(ab > 0.5 ? '🔥' : '✈️', spool, `${Math.round(speed * 3.6)} km/h · ${Math.round(spool * 100)}%${blasting ? ` · blast ${pushed}` : ''}`);
    },
    stats() {
      return { speedKmh: Math.round(speed * 3.6), mach: +(speed / 343).toFixed(3), spool: +spool.toFixed(2), afterburner: ab > 0.5, blasting, pushed, slams };
    },
    dispose() {
      roar.stop();
    },
  };
  return hook;
}
