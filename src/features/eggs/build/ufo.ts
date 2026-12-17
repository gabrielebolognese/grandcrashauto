import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { RAPIER as R, G, groups } from '../../../core/Physics';
import { warmMaterials } from '../../../core/warm';
import type { DestructibleHandle } from '../../damage/types';
import { Egg } from '../egg';
import { EGGS_CFG } from '../config';
import { UFO_EGG, UFO_Y } from '../gen';
import { paintSaucerHalf } from '../models';
import { Painter } from '../paint';

const ST_DORMANT = 0;
const ST_POWER = 1;
const ST_GONE = 2;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qt = new THREE.Quaternion();
const Z = new THREE.Vector3(0, 0, 1);
const X = new THREE.Vector3(1, 0, 0);

/**
 * O03 · Crashed UFO: a 180 m saucer half-buried (tilted 17°) in a smoking crater on a 14 m mesa, green lights pulsing.
 * It is a dormant bomb: D01 hits add up (or ram it with a car) → ≥ `ufoHp` → 3 s power-up (lights strobe faster, a
 * rising hum, the screen shakes) → a huge F01 blast (D01 radius 300 m), a GREEN ring shockwave 600 m across (its own
 * ring + dome meshes), every car / boat / prop within 300 m lifted, a flooded W06 crater, and the saucer split in
 * two halves that slide apart and sink.
 */
export class UfoEgg extends Egg {
  private st = ST_DORMANT;
  private dmgSum = 0;
  private t = 0;
  private pt = 0;
  private smokeT = 0;
  private shakeT = 0;
  private dmg: DestructibleHandle | null = null;
  private hull: RAPIER.Collider | null = null;
  private ring: THREE.Mesh | null = null;
  private dome: THREE.Mesh | null = null;
  private ringMat: THREE.MeshBasicMaterial | null = null;
  private domeMat: THREE.MeshBasicMaterial | null = null;
  private modId = -1;
  /** After the blast: seconds, the halves' separation / sink. */
  private after = -1;
  private readonly centre = new THREE.Vector3();
  private readonly restQ = new THREE.Quaternion();

  *build(): Generator<void, void, void> {
    const halves = [];
    for (const side of [-1, 1]) {
      const m = new Painter();
      const g = new Painter();
      paintSaucerHalf(m, g, side, false);
      halves.push({ matte: m.build(), glow: g.build() });
    }
    yield;
    this.makeBatch(halves);
    _qt.setFromAxisAngle(Z, UFO_EGG.tilt);
    this.restQ.copy(this.rot).multiply(_qt);
    this.toLocal(0, UFO_Y, 0, this.centre);
    this.pose(0);
    for (let i = 0; i < 2; i++) this.batch!.setGlow(i, 1, 1, 1);
    yield;
    // the saucer collider (tilted disc)
    const desc = R.ColliderDesc.cylinder(13, UFO_EGG.saucerR)
      .setTranslation(this.centre.x, this.centre.y, this.centre.z)
      .setRotation({ x: this.restQ.x, y: this.restQ.y, z: this.restQ.z, w: this.restQ.w })
      .setCollisionGroups(groups(G.WORLD))
      .setFriction(0.5);
    this.hull = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(this.hull, { kind: 'building', material: 'metal' });
    this.colliders.push(this.hull);
    // the green ring + dome (hidden until the blast; own materials: their opacity animates)
    this.ringMat = new THREE.MeshBasicMaterial({ color: 0x55ff8a, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
    this.domeMat = this.ringMat.clone();
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.86, 1, 96, 1), this.ringMat);
    ring.rotation.x = -Math.PI / 2;
    const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 40, 14, 0, Math.PI * 2, 0, Math.PI / 2), this.domeMat);
    for (const o of [ring, dome]) {
      o.visible = false;
      o.userData.owner = 'eggs';
      o.frustumCulled = false;
      o.renderOrder = 5;
      this.ctx.engine.scene.add(o);
    }
    this.ring = ring;
    this.dome = dome;
    try {
      warmMaterials(this.ctx, [{ material: this.ringMat }, { material: this.domeMat }]);
    } catch {
      /* best effort */
    }
    yield;
    const dmg = this.ctx.damage;
    if (dmg) {
      this.dmg = dmg.register({
        kind: 'misc', material: 'metal', center: this.centre, radius: UFO_EGG.saucerR + 6, hp: Infinity, owner: this,
        onHit: (_h, hit) => {
          if (this.st !== ST_DORMANT) return;
          this.dmgSum += hit.amount;
        },
      });
    }
  }

  /** Write both halves: `sep` 0..1 = blown apart and sunk. */
  private pose(sep: number): void {
    const b = this.batch;
    if (!b) return;
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1;
      // slide apart along the split normal (x'), roll outward, sink
      _w.set(side * 34 * sep, -40 * sep * sep, 0).applyQuaternion(this.rot);
      _v.copy(this.centre).add(_w);
      _q.setFromAxisAngle(Z, side * 0.55 * sep);
      _qt.setFromAxisAngle(X, side * 0.2 * sep);
      _q.multiply(_qt).premultiply(this.restQ);
      this.setPartWorld(i, _v, _q);
    }
  }

  override update(dt: number): void {
    const b = this.batch;
    if (!b) return;
    this.t += dt;
    const ctx = this.ctx;
    const C = EGGS_CFG;
    // a car ramming the hull wakes it at once
    if (this.st === ST_DORMANT) {
      const vs = ctx.vehicle?.state;
      if (vs && ctx.game.mode === 'car' && Math.abs(vs.speed) > 12) {
        const dx = vs.position.x - this.centre.x;
        const dz = vs.position.z - this.centre.z;
        if (dx * dx + dz * dz < (UFO_EGG.saucerR + 10) ** 2 && Math.abs(vs.position.y - this.centre.y) < 40) this.dmgSum = Math.max(this.dmgSum, C.ufoHp);
      }
      if (this.dmgSum >= C.ufoHp) this.powerUp();
    }
    // lights: slow breathing when dormant, a strobe that speeds up while powering, dark after
    let k = 0;
    if (this.st === ST_DORMANT) k = this.host.tier === 0 ? 1.4 : 0.9 + 0.8 * (0.5 + 0.5 * Math.sin(this.t * 1.6));
    else if (this.st === ST_POWER) {
      this.pt += dt;
      const f = 2 + 24 * (this.pt / C.ufoPowerS) ** 2;
      k = (Math.sin(this.pt * f * Math.PI * 2) > 0 ? 4 : 0.4) * (1 + this.pt);
      this.shakeT -= dt;
      if (this.shakeT <= 0 && this.host.focusDist(this) < 2500) {
        this.shakeT = 0.25;
        this.ctx.cameraRig.shake(0.08 + 0.25 * (this.pt / C.ufoPowerS), 0.3);
      }
      if (this.pt >= C.ufoPowerS) this.detonate();
    }
    for (let i = 0; i < 2; i++) b.setGlow(i, k * 0.5, k * 1.4, k * 0.8);
    // smoke from the crater (more of it after the blast)
    this.smokeT -= dt;
    if (this.smokeT <= 0 && this.host.focusDist(this) < 3000) {
      this.smokeT = this.st === ST_GONE ? 0.25 : 0.7;
      const a = Math.random() * Math.PI * 2;
      const r = 40 + Math.random() * 80;
      this.toLocal(Math.cos(a) * r, UFO_Y + 4, Math.sin(a) * r, _v);
      ctx.fx.smoke(_v, this.st === ST_GONE ? 2.2 : 1.2);
    }
    // after the blast: the ring + dome race out, the halves part and sink
    if (this.after >= 0) {
      this.after += dt;
      const a = this.after;
      const R = C.ufoRadius;
      const g = Math.min(1, a / 2.2);
      const e = 1 - (1 - g) ** 3;
      if (this.ring && this.ringMat) {
        this.ring.visible = a < 3.2;
        this.ring.position.set(this.centre.x, 15, this.centre.z);
        this.ring.scale.setScalar(Math.max(1, R * e * 1.02));
        this.ringMat.opacity = Math.max(0, 1 - a / 3.2) * 0.95;
      }
      if (this.dome && this.domeMat) {
        this.dome.visible = a < 1.6;
        this.dome.position.set(this.centre.x, 5, this.centre.z);
        this.dome.scale.setScalar(Math.max(1, R * 0.9 * Math.min(1, a / 1.2)));
        this.domeMat.opacity = Math.max(0, 1 - a / 1.6) * 0.55;
      }
      this.pose(Math.min(1, a / 14));
    }
  }

  private powerUp(): void {
    this.st = ST_POWER;
    this.pt = 0;
    this.wrecked = true;
    this.host.toast('🛸 ⚠ The UFO is powering up… RUN');
    this.host.sfx('hum', this.centre, 1.6, EGGS_CFG.ufoPowerS / 3);
  }

  private detonate(): void {
    const ctx = this.ctx;
    const C = EGGS_CFG;
    this.st = ST_GONE;
    this.after = 0;
    this.host.sfx('humStop', this.centre);
    _v.copy(this.centre);
    const fx = ctx.fx;
    if (fx.blast) fx.blast({ position: _v, tier: 'huge', radius: C.ufoRadius, style: 'neon', source: 'eggs.ufo', sourceRef: this, impulse: 40 });
    else {
      ctx.damage?.apply({ position: _v, radius: C.ufoRadius, impulse: 4e6, kind: 'explosion', source: 'eggs.ufo', sourceRef: this, legacyEvent: true });
      fx.explosionEx?.({ position: _v, radius: 60, kind: 'secondary', nearSurface: 'ground' });
    }
    // every car, boat and loose thing within 300 m goes up
    ctx.physics.applyRadialImpulse(_v, C.ufoRadius, 22, G.ALL & ~G.WORLD, 0.85);
    fx.flash?.(_v.x, _v.y + 40, _v.z, 12, 1.4, 2500);
    // the crater drops below the sea: the halves sink into a green-lit lagoon
    const terr = ctx.terrain as unknown as { addModifier?(m: object): number } | undefined;
    if (terr?.addModifier) {
      const o = ctx.origin.offset;
      this.modId = terr.addModifier({ kind: 'crater', ax: this.centre.x + o.x, az: this.centre.z + o.z, r: 190, depth: 46, rim: 10, source: 'eggs.ufo' });
    }
    if (this.hull) {
      this.hull.setEnabled(false);
    }
    ctx.game.slowMo(0.3, 1.8);
    this.host.toast('🛸 💥');
  }

  hit(): string {
    if (this.st !== ST_DORMANT) return 'it already went off (eggs reset ufo)';
    this.dmgSum = EGGS_CFG.ufoHp;
    return 'the saucer wakes up: 3 s to get clear';
  }

  reset(): void {
    this.host.sfx('humStop', this.centre);
    this.st = ST_DORMANT;
    this.dmgSum = 0;
    this.pt = 0;
    this.after = -1;
    this.wrecked = false;
    if (this.ring) this.ring.visible = false;
    if (this.dome) this.dome.visible = false;
    this.hull?.setEnabled(true);
    this.pose(0);
    const terr = this.ctx.terrain as unknown as { removeModifier?(id: number): void } | undefined;
    if (this.modId >= 0) terr?.removeModifier?.(this.modId);
    this.modId = -1;
  }

  override detail(): string {
    return this.st === ST_DORMANT ? `dormant (${Math.round(this.dmgSum)}/${EGGS_CFG.ufoHp} damage)` : this.st === ST_POWER ? 'POWERING UP' : 'split in two, sinking';
  }

  aim(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, UFO_Y + 30, 0);
  }

  override onShift(dx: number, dz: number): void {
    super.onShift(dx, dz);
    this.centre.x -= dx;
    this.centre.z -= dz;
  }

  override dispose(): void {
    this.host.sfx('humStop', this.centre);
    this.dmg?.unregister();
    this.dmg = null;
    for (const o of [this.ring, this.dome]) {
      if (!o) continue;
      o.removeFromParent();
      o.geometry.dispose();
    }
    this.ringMat?.dispose();
    this.domeMat?.dispose();
    this.ring = this.dome = null;
    this.hull = null;
    super.dispose();
  }
}
