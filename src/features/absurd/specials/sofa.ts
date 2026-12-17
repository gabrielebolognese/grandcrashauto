import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import type { CharacterHandle } from '../../characters/types';
import { BodyInterpolator, G, groups } from '../../../core/Physics';
import { libMaterial } from '../../../core/materials';
import { box } from '../../../world/props/GeoBuilder';
import { M, VehGeoBuilder } from '../../fleet/gen/VehGeoBuilder';
import { GenVisual } from '../../fleet/GenVisual';
import { PART } from '../../fleet/types';
import { ABSURD } from '../config';
import { SOFA_SEATS, SOFA_TV } from '../defs';
import { popSound } from '../sound';
import type { AbsurdHost, ToyHook } from '../types';

/**
 * V07 · Couch Rocket (special 'absurd.sofa'): a sofa with a lawn-mower engine and two couch potatoes (C01 characters
 * seated on it, one on the phone). The TV on its stand in front flies off first in any crash (one step's velocity
 * change > 6 m/s: a real tumbling body for 20 s); a crash > 14 m/s or an explosion throws the couch potatoes too (C03)
 * with a burst of cushions. V = LAUNCH them (18 m/s up + forward), V again = two fresh ones. R puts it all back.
 * V07-b: they wave: hello when cruising, both arms up and swaying when quick, arms flung up when flat out / airborne.
 */

const _m = new THREE.Matrix4();
const _t = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _lv = { x: 0, y: 0, z: 0 };
const _tp = { x: 0, y: 0, z: 0 };
const SEEDS = [0x50fa1, 0x50fa7];
const _arm = new THREE.Vector3();

/** The flying TV (one at a time, shared mesh). */
class FlyingTv {
  body: RAPIER.RigidBody | null = null;
  mesh: THREE.Mesh | null = null;
  private interp = new BodyInterpolator();
  private age = 0;

  constructor(private ctx: GameContext) {}

  private ensureMesh(): THREE.Mesh {
    if (this.mesh) return this.mesh;
    const T = SOFA_TV;
    const b = new VehGeoBuilder(0, 0);
    b.add(box(T.w, T.h, T.d), 0x1d1f24, { part: PART.hood });
    b.add(box(T.w - 0.08, T.h - 0.08, 0.02), 0x2f6fb0, { part: PART.hood }, M(0, 0, -0.06));
    b.add(box(0.3, 0.05, 0.2), 0x1d1f24, { part: PART.hood }, M(0, -T.h / 2 - 0.03, 0));
    const m = new THREE.Mesh(b.build(), libMaterial('vc.flat', this.ctx));
    m.name = 'absurd.tv';
    m.userData.owner = 'absurd';
    m.castShadow = true;
    m.visible = false;
    this.ctx.engine.scene.add(m);
    this.mesh = m;
    return m;
  }

  launch(pos: THREE.Vector3, quat: THREE.Quaternion, vel: THREE.Vector3, s: number): void {
    this.remove();
    const world = this.ctx.physics.world;
    const T = SOFA_TV;
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(pos.x, pos.y, pos.z).setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w })
        .setLinvel(vel.x, vel.y, vel.z).setAngvel({ x: (Math.random() - 0.5) * 9, y: (Math.random() - 0.5) * 6, z: (Math.random() - 0.5) * 9 })
        .setCcdEnabled(true).setCanSleep(true),
    );
    const c = world.createCollider(RAPIER.ColliderDesc.cuboid((T.w / 2) * s, (T.h / 2) * s, (T.d / 2 + 0.03) * s).setMass(25 * s * s * s).setRestitution(0.3).setFriction(0.6)
      .setCollisionGroups(groups(G.DEBRIS, G.ALL & ~G.PLAYER)), body);
    this.ctx.physics.tag(c, { kind: 'debris', material: 'glass' });
    this.body = body;
    this.interp.reset(body);
    const m = this.ensureMesh();
    m.visible = true;
    m.scale.setScalar(s);
    this.age = 0;
  }

  step(dt: number): void {
    const b = this.body;
    if (!b) return;
    if (!this.ctx.physics.world.getRigidBody(b.handle)) {
      this.body = null;
      if (this.mesh) this.mesh.visible = false;
      return;
    }
    if ((this.age += dt) > 20) this.remove();
  }

  postStep(): void {
    if (this.body) this.interp.capture(this.body);
  }

  update(alpha: number): void {
    if (this.body && this.mesh) this.interp.apply(this.mesh, alpha);
  }

  remove(): void {
    const b = this.body;
    if (b && this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
    this.body = null;
    if (this.mesh) this.mesh.visible = false;
  }

  dispose(): void {
    this.remove();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
  }
}

export function sofaHook(ctx: GameContext, host: AbsurdHost, tv: FlyingTv): ToyHook {
  const label: [string, string] = ['LAUNCH', ''];
  const icon: [string, string] = ['🛋️', '✧'];
  const seated: (CharacterHandle | null)[] = [];
  const gone = [false, false];
  let tvGone = false;
  let speed = 0;
  let launched = 0;
  let first = true;
  let crashDv = 0;
  const prevVel = new THREE.Vector3();
  const prevPos = new THREE.Vector3();
  const crashVel = new THREE.Vector3();
  let exploded = ctx.vehicle.state.exploded;
  const ch = ctx.characters;
  for (let i = 0; i < 2; i++) {
    let h: CharacterHandle | null = null;
    try {
      h = ch ? ch.create({ look: 'random', seed: SEEDS[i], shadow: true, rubberneck: false, clip: i ? 'sitPhone' : 'sit' }) : null;
    } catch {
      h = null;
    }
    seated.push(h);
  }
  const scale = () => (ctx.vehicle.visual instanceof GenVisual ? ctx.vehicle.visual.scale : 1);
  const hideTv = (on: boolean) => {
    if (ctx.vehicle.visual instanceof GenVisual) ctx.vehicle.visual.setExtraHide(on ? 1 << PART.hood : 0);
  };
  const reseat = () => {
    gone[0] = gone[1] = false;
    for (const h of seated) if (h) h.visible = true;
    tvGone = false;
    hideTv(false);
    tv.remove();
    first = true;
  };
  const throwTv = (vel: THREE.Vector3) => {
    if (tvGone) return;
    const o = ctx.vehicle.object;
    if (!o) return;
    tvGone = true;
    hideTv(true);
    const s = scale();
    _p.set(SOFA_TV.x, SOFA_TV.y, SOFA_TV.z).multiplyScalar(s).applyQuaternion(o.quaternion).add(o.position);
    _f.set(0, 0, 1).applyQuaternion(o.quaternion);
    _v.copy(vel).addScaledVector(_f, 3).setY(vel.y + 3.5);
    tv.launch(_p, o.quaternion, _v, s);
    ctx.fx.glassShards(_p, 10);
    host.event('tv', vel.length(), _p);
  };
  const fly = (i: number, vel: THREE.Vector3, up: number, fwd: number, soot: number) => {
    if (gone[i]) return;
    const h = seated[i];
    const o = ctx.vehicle.object;
    gone[i] = true;
    if (h) h.visible = false;
    const rd = ctx.ragdolls;
    if (!o || !rd || !h) return;
    const s = scale();
    const seat = SOFA_SEATS[i];
    o.updateMatrixWorld();
    _m.multiplyMatrices(o.matrixWorld, _t.makeTranslation(seat.x * s, seat.y * s, seat.z * s));
    _f.set(0, 0, 1).applyQuaternion(o.quaternion);
    _v.copy(vel).addScaledVector(_f, fwd);
    _v.y += up;
    _v.x += (Math.random() - 0.5) * 2 + (i ? -1.5 : 1.5) * (up > 10 ? 1 : 0);
    const id = rd.launch({
      look: h.appearance, seed: SEEDS[i], from: { matrix: _m, clip: i ? 'sitPhone' : 'sit', t: 0 }, velocity: _v,
      spin: { x: (Math.random() - 0.5) * 6, y: (Math.random() - 0.5) * 3, z: (Math.random() - 0.5) * 6 },
      owner: { kind: 'none', lieTime: Infinity }, source: 'car', conscious: true, soot,
    });
    if (id >= 0) launched++;
  };
  const flyAll = (vel: THREE.Vector3, up: number, fwd: number, soot: number) => {
    let n = 0;
    for (let i = 0; i < 2; i++) if (!gone[i]) {
      fly(i, vel, up, fwd, soot);
      n++;
    }
    if (n) host.event('launch', n);
    return n;
  };
  const offReset = ctx.events.on('carReset', reseat);
  /** V07-b: arms. Clips carry it at every LOD; the C01 animator (near the camera) adds the waves on top. */
  const lastMood = [-1, -1];
  const wave = (h: CharacterHandle, i: number, mood: number) => {
    const t = host.time;
    if (mood === 2) {
      h.play('sitPanic', 0.2);
      // the baked clip does it all: release the arms once, then let the live row go
      if (lastMood[i] !== 2) h.live()?.aimArm('L', null).aimArm('R', null).headLook(0, 0);
      lastMood[i] = 2;
      return;
    }
    lastMood[i] = mood;
    const an = h.live();
    if (mood === 1) {
      if (!an) {
        h.play('sitPanic', 0.3);
        return;
      }
      h.play('sit', 0.3);
      // both hands above the head, swaying in big arcs (model space: +X = its left, shoulders at y ≈ 1.04 seated)
      const ph = t * 4.2 + i * 1.7;
      an.aimArm('L', _arm.set(0.32 + 0.13 * Math.sin(ph), 1.5 + 0.05 * Math.cos(ph * 2), 0.14));
      an.aimArm('R', _arm.set(-0.32 + 0.13 * Math.sin(ph + 0.6), 1.5 + 0.05 * Math.sin(ph * 2), 0.14));
      an.headLook(18 * Math.sin(ph * 0.5), -8);
      return;
    }
    h.play(i ? 'sitPhone' : 'sit', 0.4);
    if (!an) return;
    // passenger 0 waves hello for 2.4 s every 6 s (its right hand, a quick side-to-side wrist wave)
    const cyc = (t + i * 3) % 6;
    if (i === 0 && cyc < 2.4) {
      an.aimArm('R', _arm.set(-0.44 + 0.11 * Math.sin(t * 10), 1.44 + 0.03 * Math.cos(t * 20), 0.16));
      an.headLook(-25, -4);
    } else {
      an.aimArm('L', null).aimArm('R', null);
      an.headLook(0, 0);
    }
  };

  return {
    kind: 'sofa',
    label,
    icon,
    onSpecial: () => {
      if (gone[0] && gone[1]) {
        // two fresh couch potatoes plop down
        gone[0] = gone[1] = false;
        for (const h of seated) if (h) h.visible = true;
        popSound(ctx);
        return;
      }
      const L = ABSURD.sofa.launch;
      if (flyAll(ctx.vehicle.state.velocity, L, L * 0.55, 0)) {
        popSound(ctx);
        ctx.fx.debrisBurst?.({ position: ctx.vehicle.state.position, velocity: _v.set(0, L * 0.6, 0), count: 4, size: 0.4, kind: 'cushion' });
        ctx.events.emit('toast', { text: '🛋️ Couch potatoes, airborne!' });
      }
    },
    fixedUpdate(_dt, h) {
      const lv = h.body.linvel(_lv);
      const tp = h.body.translation(_tp);
      speed = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
      const jumped = (tp.x - prevPos.x) ** 2 + (tp.y - prevPos.y) ** 2 + (tp.z - prevPos.z) ** 2 > 144;
      const dv = Math.sqrt((lv.x - prevVel.x) ** 2 + (lv.y - prevVel.y) ** 2 + (lv.z - prevVel.z) ** 2);
      if (!first && !jumped && dv > 6 && !ctx.vehicle.state.exploded && dv > crashDv) {
        crashDv = dv;
        crashVel.copy(prevVel);
      }
      first = false;
      prevVel.set(lv.x, lv.y, lv.z);
      prevPos.set(tp.x, tp.y, tp.z);
    },
    update() {
      const v = ctx.vehicle;
      const o = v.object;
      const st = v.state;
      if (st.exploded && !exploded) {
        throwTv(_v.copy(st.velocity).setY(st.velocity.y + 8));
        flyAll(st.velocity, 9, 2, 0.8);
        ctx.fx.debrisBurst?.({ position: st.position, velocity: st.velocity, count: 8, size: 0.45, kind: 'cushion' });
      } else if (!st.exploded && exploded) reseat();
      exploded = st.exploded;
      if (crashDv > 0) {
        const dv = crashDv;
        crashDv = 0;
        throwTv(crashVel);
        if (dv > 14) {
          flyAll(crashVel, 3, 1, 0);
          ctx.fx.debrisBurst?.({ position: st.position, velocity: crashVel, count: 6, size: 0.4, kind: 'cushion' });
        }
      }
      if (!o) return;
      o.updateMatrixWorld();
      const s = scale();
      // V07-b: the couch potatoes' mood: 0 = cruising (one waves hello now and then, one on the phone), 1 = quick
      // (both arms up, swaying like a rollercoaster), 2 = wild (airborne / flat out / turbo: arms flung up, panic)
      const kmh = speed * 3.6;
      const S = ABSURD.sofa;
      const mood = st.airborne || st.turboActive || kmh > S.wildKmh ? 2 : kmh > S.helloKmh ? 1 : 0;
      for (let i = 0; i < 2; i++) {
        const h = seated[i];
        if (!h || gone[i]) continue;
        const p = SOFA_SEATS[i];
        _m.multiplyMatrices(o.matrixWorld, _t.makeTranslation(p.x * s, p.y * s, p.z * s));
        h.setMatrix(_m);
        wave(h, i, mood);
      }
      label[0] = gone[0] && gone[1] ? 'RESEAT' : 'LAUNCH';
      icon[0] = gone[0] && gone[1] ? '🛋️' : '🚀';
      if (host.meterDue()) host.meter('🛋️', -1, `${Math.round(speed * 3.6)} km/h${tvGone ? ' · no TV' : ''}`);
    },
    stats() {
      return { speedKmh: Math.round(speed * 3.6), passengers: (gone[0] ? 0 : 1) + (gone[1] ? 0 : 1), launched, tv: tvGone ? 'flying' : 'on' };
    },
    dispose() {
      offReset();
      for (const h of seated) h?.dispose();
      seated.length = 0;
    },
  };
}

export { FlyingTv };
