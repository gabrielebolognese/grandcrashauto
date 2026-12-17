import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { PL } from './config';
import { PLANET_UNIFORMS } from './mesh';
import type { Planet } from './Planet';

export type CrackPhase = 'whole' | 'rumble' | 'cracked' | 'reform';

const _p = new THREE.Vector3();
const _a = new THREE.Vector3();

/**
 * T2-N14 · crack the core. rumble (2 s: shake, seams glowing up through `uSeam`) → cracked (the 12 plates drift apart
 * along their centroid directions at 6 ± 2 m/s, decaying so they hang ~50 m apart, slow spins; the lava core shows
 * and lights the walls through the planet shader's core light; buildings near the seams break into debris that falls
 * into the gaps) → reform (3 s ease-in pull back, a 0.2 s slam: F02 shell, D01 ring impulses along the seams,
 * hit-stop, shake). The plates are kinematic bodies: what stands on them rides along.
 */
export class Crack {
  phase: CrackPhase = 'whole';
  private t = 0;
  /** Start pose of the reform tween per plate (offset + angle). */
  private from: { off: THREE.Vector3; ang: number }[] = [];
  readonly core: THREE.Mesh;
  private coreMat: THREE.MeshBasicMaterial;
  private seam = 0;

  constructor(private ctx: GameContext) {
    const g = new THREE.IcosahedronGeometry(1, 3);
    this.coreMat = new THREE.MeshBasicMaterial({ color: 0xff6a1a, toneMapped: false });
    this.core = new THREE.Mesh(g, this.coreMat);
    this.core.name = 'planetoid.core';
    this.core.userData.owner = 'planetoid';
    this.core.userData.noOriginShift = true;
    this.core.visible = false;
  }

  get cracked(): boolean {
    return this.phase === 'cracked' || this.phase === 'reform';
  }

  /** Start the rumble (→ crack). */
  start(p: Planet): string {
    if (this.phase === 'rumble') return 'already rumbling';
    if (this.phase === 'cracked') return 'already cracked ("planet reform" pulls it back)';
    if (this.phase === 'reform') return 'reforming…';
    this.phase = 'rumble';
    this.t = 0;
    const ctx = this.ctx;
    ctx.cameraRig.shake(0.25, PL.crack.rumble);
    ctx.cameraRig.vibrate?.(0.35, PL.crack.rumble);
    ctx.events.emit('vibrate', { pattern: [60, 40, 60, 40, 200] });
    void p;
    return '🌋 the core is cracking…';
  }

  /** Pull the plates back (→ slam). */
  reform(p: Planet): string {
    if (this.phase === 'whole') return 'the planet is whole';
    if (this.phase === 'reform') return 'already reforming';
    if (this.phase === 'rumble') {
      this.phase = 'whole';
      return 'the rumble settles';
    }
    this.phase = 'reform';
    this.t = 0;
    this.from = p.plates.map((pl) => ({ off: pl.off.clone(), ang: pl.ang }));
    return '🧲 reforming: brace for the slam';
  }

  /** Fixed step: plate motion + phase timers. */
  fixedUpdate(dt: number, p: Planet): void {
    const C = PL.crack;
    if (this.phase === 'whole') return;
    this.t += dt;
    for (const pl of p.plates) {
      pl.prevOff.copy(pl.off);
      pl.prevAng = pl.ang;
    }
    if (this.phase === 'rumble') {
      if (this.t >= C.rumble) this.burst(p);
      return;
    }
    if (this.phase === 'cracked') {
      const k = Math.exp(-dt / Math.max(0.5, C.decay));
      for (const pl of p.plates) {
        pl.off.addScaledVector(pl.vel, dt);
        pl.vel.multiplyScalar(k);
        pl.ang += pl.spin * dt;
      }
      p.drive();
      return;
    }
    // reform: ease-in (accelerating) back to rest, the slam at the end
    const u = Math.min(1, this.t / Math.max(0.3, C.reform));
    const e = 1 - u * u * u;
    for (let i = 0; i < p.plates.length; i++) {
      const pl = p.plates[i];
      const f = this.from[i];
      if (!f) continue;
      pl.off.copy(f.off).multiplyScalar(e);
      pl.ang = f.ang * e;
      pl.vel.set(0, 0, 0);
    }
    p.drive();
    if (u >= 1) this.slam(p);
  }

  /** Render: seam glow, core, the core light uniform. */
  update(dt: number, p: Planet): void {
    const U = PLANET_UNIFORMS;
    U.uTime.value += dt;
    const C = PL.crack;
    let want = 0;
    if (this.phase === 'rumble') want = Math.min(1, this.t / C.rumble);
    else if (this.phase === 'cracked' || this.phase === 'reform') want = 1;
    this.seam += (want - this.seam) * (1 - Math.exp(-dt * (want > this.seam ? 6 : 0.8)));
    U.uSeam.value = this.seam;
    const showCore = this.phase === 'cracked' || this.phase === 'reform' || this.seam > 0.6;
    this.core.visible = showCore;
    U.uCorePos.value.copy(p.centre);
    U.uCoreRange.value = p.def.R * 1.6;
    U.uCoreI.value = showCore ? C.lava * Math.min(1, this.seam) * (0.85 + 0.15 * Math.sin(U.uTime.value * 3.1)) : 0;
    if (showCore) {
      this.core.position.copy(p.centre);
      const s = p.def.R * 0.2 * (1 + 0.04 * Math.sin(U.uTime.value * 2.3));
      this.core.scale.setScalar(s);
      this.coreMat.color.setRGB(1, 0.42 + 0.1 * Math.sin(U.uTime.value * 4.7), 0.1);
    }
  }

  private burst(p: Planet): void {
    const ctx = this.ctx;
    const C = PL.crack;
    this.phase = 'cracked';
    this.t = 0;
    p.setCore(true);
    for (const pl of p.plates) {
      const sp = C.speed + (Math.random() * 2 - 1) * C.jitter;
      pl.vel.copy(pl.dir).multiplyScalar(sp);
      _a.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).cross(pl.dir).normalize();
      pl.axis.copy(_a.lengthSq() > 0.1 ? _a : _p.set(0, 1, 0));
      pl.spin = (Math.random() < 0.5 ? -1 : 1) * C.spin * (0.5 + Math.random());
    }
    // buildings along the seams break off (D01 debris that tumbles into the gaps)
    let broke = 0;
    for (let i = 0; i < p.buildings.length; i++) {
      const b = p.buildings[i];
      if (!b.alive) continue;
      _p.copy(b.c).normalize();
      const own = p.plates[b.plate]?.dir;
      if (!own) continue;
      // nearest other seed close to as near as our own = on a seam
      let second = -2;
      for (const pl of p.plates) if (pl.index !== b.plate) second = Math.max(second, pl.dir.dot(_p));
      if (own.dot(_p) - second > 0.08 || Math.random() < 0.4) continue;
      this.breakBuilding(p, i);
      if (++broke >= 12) break;
    }
    const at = _p.copy(p.centre);
    try {
      ctx.fx.flash?.(at.x, at.y, at.z, 14, 1.6, p.def.R * 4);
      ctx.fx.explosionEx?.({ position: at, radius: p.def.R * 0.35, kind: 'secondary', light: true });
    } catch (err) {
      reportError('[planetoid] crack fx failed', err);
    }
    try {
      ctx.features.shockwave?.spawn({ position: at.clone(), tier: 'huge', source: 'planetoid.crack', reach: p.def.R * 2.4, strength: 0.6, airOnly: true, damage: false });
    } catch (err) {
      reportError('[planetoid] crack shockwave failed', err);
    }
    ctx.cameraRig.shake(0.7, 1.4);
    ctx.game.slowMo(0.35, 1.6);
    ctx.events.emit('bigMoment', { position: at.clone(), score: 2.6, kind: 'planetoid.crack', radius: p.def.R });
  }

  breakBuilding(p: Planet, i: number): void {
    const b = p.killBuilding(i);
    if (!b) return;
    const ctx = this.ctx;
    const pl = p.plates[b.plate];
    // world position (the plate may be moved / turned)
    _p.copy(b.c);
    if (pl) _p.applyQuaternion(pl.q).add(pl.off);
    _p.add(p.centre);
    try {
      ctx.damage?.debris.burst(_p.clone(), { count: 10, size: Math.min(3, Math.max(1, b.half.y * 0.35)), look: 'concrete', color: b.wall, speed: 6 });
      ctx.fx.dust(_p, 2);
    } catch (err) {
      reportError('[planetoid] building debris failed', err);
    }
  }

  private slam(p: Planet): void {
    const ctx = this.ctx;
    this.phase = 'whole';
    this.t = 0;
    p.setCore(false);
    for (const pl of p.plates) {
      pl.off.set(0, 0, 0);
      pl.prevOff.set(0, 0, 0);
      pl.ang = pl.prevAng = 0;
      pl.q.identity();
      pl.vel.set(0, 0, 0);
    }
    p.drive();
    const R = p.def.R;
    const C = p.centre;
    try {
      ctx.features.shockwave?.spawn({ position: C.clone(), tier: 'huge', source: 'planetoid.reform', reach: R * 2.2, strength: 0.7, airOnly: true, damage: false });
    } catch (err) {
      reportError('[planetoid] slam shockwave failed', err);
    }
    // everything near the seams bounces: D01 shake rings at points around the equator + the poles
    const dmg = ctx.damage;
    if (dmg) {
      for (let k = 0; k < 10; k++) {
        const th = (k / 8) * Math.PI * 2;
        if (k < 8) _p.set(Math.sin(th), 0, Math.cos(th));
        else _p.set(0, k === 8 ? 1 : -1, 0);
        _p.multiplyScalar(R + 2).add(C);
        try {
          dmg.apply({ position: _p.clone(), radius: R * 0.55, impulse: 900, kind: 'shake', source: 'planetoid.reform', damage: 0 });
        } catch (err) {
          reportError('[planetoid] slam damage failed', err);
        }
      }
    }
    ctx.cameraRig.shake(0.9, 0.9);
    ctx.features.slowmo?.hitStop(0.22);
    ctx.events.emit('bigMoment', { position: C.clone(), score: 2.2, kind: 'planetoid.reform', radius: R });
  }

  /** Back to whole at once (leave / new planet). */
  reset(p: Planet | null): void {
    this.phase = 'whole';
    this.t = 0;
    this.seam = 0;
    PLANET_UNIFORMS.uSeam.value = 0;
    PLANET_UNIFORMS.uCoreI.value = 0;
    this.core.visible = false;
    if (p) {
      p.setCore(false);
      for (const pl of p.plates) {
        pl.off.set(0, 0, 0);
        pl.prevOff.set(0, 0, 0);
        pl.vel.set(0, 0, 0);
        pl.ang = pl.prevAng = 0;
        pl.q.identity();
      }
      p.settle();
    }
  }

  dispose(): void {
    this.core.removeFromParent();
    this.core.geometry.dispose();
    this.coreMat.dispose();
  }
}
