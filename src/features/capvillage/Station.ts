import * as THREE from 'three';
import { RAPIER } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { CFG } from './config';
import { merge, paint } from './geo';
import type { Village, VillageSite } from './Village';

const SPORE = new THREE.Color(0xc8ff9a);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _t = new THREE.Vector3();
const _lv = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const TANKS: [number, number][] = [[-13, 5], [-14, -1.5], [-13, -8]];

/**
 * B12-b · the spore research station at the foot of the village parasol: a white lab dome with a teal pod, a sampling
 * mast with a glowing collector, a dish, three glass spore tanks (shoot one: it bursts in a green cloud) and the
 * SPORE LIFT, a vent pad that throws a car on a ballistic arc over the rim onto the village deck (a spore cushion
 * catches it). Frame: origin = station centre on the ground, +Z = toward the parasol.
 */
export class Station {
  /** ABSOLUTE station centre + ground y, and the vent pad (ABSOLUTE x/z/y). */
  ax = 0;
  az = 0;
  ay = 0;
  vx = 0;
  vz = 0;
  vy = 0;
  /** Facing (rad): +Z of the station frame → toward the parasol. */
  yaw = 0;
  private root: THREE.Group | null = null;
  private lab: THREE.Mesh | null = null;
  private labGlow: THREE.Mesh | null = null;
  private tanks: THREE.InstancedMesh | null = null;
  private body: RAPIER.RigidBody | null = null;
  private labCols: RAPIER.Collider[] = [];
  private tankCols: (RAPIER.Collider | null)[] = [];
  private dmg: DestructibleHandle[] = [];
  private geos: THREE.BufferGeometry[] = [];
  labDown = false;
  tanksDown = 0;
  launches = 0;
  /** Spore Lift flight: time left (s), cool-down, cushion used. */
  private flight = 0;
  private cool = 0;
  private cushioned = false;
  private puffT = 0;

  constructor(private ctx: GameContext, readonly site: VillageSite, private glow: THREE.Material) {
    this.place();
  }

  /** Pick the flattest bearing around the parasol (seeded order, deterministic terrain). */
  private place(): void {
    const S = this.site;
    const T = this.ctx.terrain;
    const o = this.ctx.origin.offset;
    const r1 = S.R + 34, r2 = S.R + 78;
    let best = 0, bs = Infinity;
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2 + (S.num % 7) * 0.3;
      const x1 = S.ax + Math.cos(a) * r1, z1 = S.az + Math.sin(a) * r1;
      const x2 = S.ax + Math.cos(a) * r2, z2 = S.az + Math.sin(a) * r2;
      if (!T) break;
      const h1 = T.heightAt(x1 - o.x, z1 - o.z), h2 = T.heightAt(x2 - o.x, z2 - o.z);
      const h3 = T.heightAt(x1 - o.x + 12, z1 - o.z), h4 = T.heightAt(x1 - o.x, z1 - o.z + 12);
      const sc = Math.abs(h1 - h2) * 0.5 + Math.abs(h3 - h1) + Math.abs(h4 - h1);
      if (sc < bs) {
        bs = sc;
        best = a;
      }
    }
    this.ax = S.ax + Math.cos(best) * r1;
    this.az = S.az + Math.sin(best) * r1;
    this.vx = S.ax + Math.cos(best) * r2;
    this.vz = S.az + Math.sin(best) * r2;
    this.ay = T ? T.heightAt(this.ax - o.x, this.az - o.z) : S.ay;
    this.vy = T ? T.heightAt(this.vx - o.x, this.vz - o.z) : S.ay;
    // +Z of the frame points from the station to the parasol
    this.yaw = Math.atan2(S.ax - this.ax, S.az - this.az);
  }

  build(): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const root = (this.root = new THREE.Group());
    root.position.set(this.ax - o.x, this.ay, this.az - o.z);
    root.rotation.y = this.yaw;
    root.userData.owner = 'capvillage';
    // lab: dome + pod + mast + dish + sign + footing
    const vc: THREE.BufferGeometry[] = [
      paint(new THREE.CylinderGeometry(10.5, 11, 2.4, 20), 0xb8b0a4, 0, -0.4, 0),
      paint(new THREE.SphereGeometry(9.5, 18, 9, 0, Math.PI * 2, 0, Math.PI / 2), 0xeef2f0, 0, 0.8, 0),
      paint(new THREE.CylinderGeometry(9.6, 9.6, 0.5, 20), 0x3aa6a0, 0, 1.0, 0),
      paint(new THREE.CylinderGeometry(4.2, 4.2, 4.6, 12), 0x3aa6a0, 8.6, 2.3, -6),
      paint(new THREE.SphereGeometry(4.2, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2), 0xeef2f0, 8.6, 4.6, -6),
      paint(new THREE.BoxGeometry(3.2, 3.4, 2.4), 0xd8dcd8, 0, 1.7, -9.4),
      paint(new THREE.BoxGeometry(2, 2.6, 0.3), 0x4a5560, 0, 1.4, -10.6),
      // sampling mast + guy collar + collector cage
      paint(new THREE.CylinderGeometry(0.35, 0.6, 30, 6), 0xb8bcc4, 11, 15, 7),
      paint(new THREE.TorusGeometry(1.4, 0.15, 4, 12), 0xb8bcc4, 11, 29, 7, Math.PI / 2, 0, 0),
      // dish
      paint(new THREE.CylinderGeometry(0.3, 0.4, 5, 6), 0x9aa0a8, -4, 2.5, -15),
      paint(new THREE.SphereGeometry(3.2, 12, 5, 0, Math.PI * 2, 0, Math.PI * 0.3), 0xf0f2f4, -4, 5.6, -14.2, -1.0, 0.4, 0),
      // tank footings + manifold pipe
      ...TANKS.map(([x, z]) => paint(new THREE.CylinderGeometry(2.1, 2.3, 1.2, 10), 0x7a8088, x, 0.2, z)),
      paint(new THREE.CylinderGeometry(0.35, 0.35, 15, 6), 0x7a8088, -11, 1.1, -1.5, Math.PI / 2, 0, 0),
      // sign board on two posts, striped
      paint(new THREE.BoxGeometry(0.3, 4, 0.3), 0x4a3a30, -3, 2, -22),
      paint(new THREE.BoxGeometry(0.3, 4, 0.3), 0x4a3a30, 3, 2, -22),
      paint(new THREE.BoxGeometry(7, 2, 0.25), 0xfff4e0, 0, 3.4, -22),
      paint(new THREE.BoxGeometry(7, 0.45, 0.3), 0x3aa6a0, 0, 3.0, -22),
      paint(new THREE.BoxGeometry(7, 0.45, 0.3), 0x8a5ab8, 0, 3.8, -22),
    ];
    const glow: THREE.BufferGeometry[] = [
      paint(new THREE.CylinderGeometry(9.55, 9.55, 0.9, 20, 1, true), 0x7af0ff, 0, 3.2, 0),
      paint(new THREE.IcosahedronGeometry(1.1, 1), 0xc8ff9a, 11, 29, 7),
      paint(new THREE.CylinderGeometry(4.25, 4.25, 0.5, 12, 1, true), 0xc8ff9a, 8.6, 3.6, -6),
    ];
    // the vent pad (Spore Lift), placed in the station frame
    _v.set(this.vx - this.ax, 0, this.vz - this.az).applyAxisAngle(UP, -this.yaw);
    const px = _v.x, pz = _v.z, py = this.vy - this.ay;
    const pad = [
      paint(new THREE.CylinderGeometry(7.2, 7.8, 1.4, 20), 0x5a5a62, px, py - 0.55, pz),
      paint(new THREE.CylinderGeometry(4.6, 4.6, 0.2, 16), 0x2a2e34, px, py + 0.2, pz),
    ];
    const padGlow = [paint(new THREE.TorusGeometry(5.6, 0.35, 4, 28), 0xc8ff9a, px, py + 0.25, pz, Math.PI / 2, 0, 0)];
    for (let k = 0; k < 3; k++) {
      // chevrons on the run-up (outer side), pointing at the pad
      const d = 12 + k * 5;
      _v.set(px, 0, pz).normalize();
      const cx = px + _v.x * d, cz = pz + _v.z * d;
      const yaw = Math.atan2(-_v.x, -_v.z);
      padGlow.push(paint(new THREE.ConeGeometry(1.6, 2.6, 3), 0x7af0ff, cx, py + 0.15, cz, -Math.PI / 2, yaw, 0, 1, 1, 0.15));
    }
    const labGeo = merge(vc);
    const glowGeo = merge(glow);
    const padGeo = merge(pad);
    const padGlowGeo = merge(padGlow);
    this.geos.push(labGeo, glowGeo, padGeo, padGlowGeo);
    const glowMat = this.glow;
    this.lab = new THREE.Mesh(labGeo, libMaterial('vc.flat'));
    this.lab.castShadow = !!ctx.quality.current.shadows;
    this.lab.receiveShadow = true;
    this.labGlow = new THREE.Mesh(glowGeo, glowMat);
    const padMesh = new THREE.Mesh(padGeo, libMaterial('vc.flat'));
    padMesh.receiveShadow = true;
    root.add(this.lab, this.labGlow, padMesh, new THREE.Mesh(padGlowGeo, glowMat));
    // tanks: one instanced draw, hidden one by one
    const tg = merge([
      paint(new THREE.CylinderGeometry(1.7, 1.7, 6.4, 12), 0x9adf7a, 0, 3.8, 0),
      paint(new THREE.SphereGeometry(1.7, 12, 5, 0, Math.PI * 2, 0, Math.PI / 2), 0xd8ffb8, 0, 7.0, 0),
    ]);
    this.geos.push(tg);
    this.tanks = new THREE.InstancedMesh(tg, glowMat, TANKS.length);
    for (let i = 0; i < TANKS.length; i++) this.tanks.setMatrixAt(i, _m.makeTranslation(TANKS[i][0], 0, TANKS[i][1]));
    this.tanks.instanceMatrix.needsUpdate = true;
    root.add(this.tanks);
    ctx.engine.scene.add(root);
    root.updateMatrixWorld(true);
    this.buildPhysics(root);
  }

  private buildPhysics(root: THREE.Group): void {
    const ctx = this.ctx;
    const W = ctx.physics.world;
    const rp = root.position;
    _q.setFromAxisAngle(UP, this.yaw);
    const b = (this.body = W.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(rp.x, rp.y, rp.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })));
    const tag = (c: RAPIER.Collider, m: 'concrete' | 'glass' | 'metal') => ctx.physics.tag(c, { kind: 'building', material: m });
    const dome = tag(W.createCollider(RAPIER.ColliderDesc.ball(9.5).setTranslation(0, 0.8, 0), b), 'concrete');
    const pod = tag(W.createCollider(RAPIER.ColliderDesc.cylinder(3.4, 4.2).setTranslation(8.6, 3.4, -6), b), 'concrete');
    const mast = tag(W.createCollider(RAPIER.ColliderDesc.cylinder(15, 0.6).setTranslation(11, 15, 7), b), 'metal');
    this.labCols.push(dome, pod, mast);
    const dmg = ctx.damage;
    _v.set(0, 4, 0).applyMatrix4(root.matrixWorld);
    if (dmg) {
      this.dmg.push(
        dmg.register({
          kind: 'structure', material: 'concrete', center: _v, radius: 13, height: 12, hp: CFG.labHp, colliders: [dome.handle, pod.handle, mast.handle], owner: this,
          onHit: () => {},
          onDestroyed: () => this.labGoes(),
        }),
      );
    }
    for (let i = 0; i < TANKS.length; i++) {
      const [x, z] = TANKS[i];
      const c = tag(W.createCollider(RAPIER.ColliderDesc.cylinder(3.6, 1.8).setTranslation(x, 3.8, z), b), 'glass');
      this.tankCols.push(c);
      if (!dmg) continue;
      _v.set(x, 4, z).applyMatrix4(root.matrixWorld);
      this.dmg.push(
        dmg.register({
          kind: 'structure', material: 'glass', center: _v, radius: 2.4, height: 7.5, hp: CFG.tankHp, colliders: [c.handle], owner: TANKS[i],
          explodes: { radius: 14, impulse: 2500, delay: [0.05, 0.25] },
          onHit: () => {},
          onDestroyed: () => this.tankGoes(i),
        }),
      );
    }
  }

  private tankGoes(i: number): void {
    const ctx = this.ctx;
    const tk = this.tanks;
    const root = this.root;
    if (!tk || !root) return;
    tk.setMatrixAt(i, _m.makeScale(0, 0, 0));
    tk.instanceMatrix.needsUpdate = true;
    ctx.physics.removeCollider(this.tankCols[i]);
    this.tankCols[i] = null;
    this.tanksDown++;
    _p.set(TANKS[i][0], 4, TANKS[i][1]).applyMatrix4(root.matrixWorld);
    ctx.damage?.debris.burst(_p, { count: 8, size: 0.9, look: 'glass', speed: 10 });
    ctx.fx.dust(_p, 3.5, SPORE);
    _p.y += 6;
    ctx.fx.dust(_p, 2.5, SPORE);
  }

  private labGoes(): void {
    if (this.labDown) return;
    const ctx = this.ctx;
    const root = this.root;
    if (!root) return;
    this.labDown = true;
    if (this.lab) this.lab.visible = false;
    if (this.labGlow) this.labGlow.visible = false;
    for (const c of this.labCols) ctx.physics.removeCollider(c);
    this.labCols.length = 0;
    _p.set(0, 3, 0).applyMatrix4(root.matrixWorld);
    try {
      ctx.damage?.rubble.addPile({ center: _p.clone().setY(this.ay), halfX: 10, halfZ: 10, height: 3.2, yaw: this.yaw, look: 'concrete', color: 0xeef2f0, smoke: 1 });
      ctx.damage?.debris.burst(_p, { count: 18, size: 1.6, look: 'concrete', speed: 12 });
      ctx.damage?.debris.burst(_p, { count: 8, size: 0.8, look: 'glass', speed: 14 });
      // the sample store goes up: a green blast that breaks the tanks too
      ctx.damage?.apply({ kind: 'explosion', position: _p, radius: 26, impulse: 6000, damage: 400, source: 'capvillage.lab', legacyEvent: true, sourceRef: this });
    } catch {
      /* optional */
    }
    for (let k = 0; k < 4; k++) {
      _v.set(_p.x + (k - 1.5) * 9, _p.y + 2 + k * 3, _p.z);
      ctx.fx.dust(_v, 4, SPORE);
    }
    ctx.events.emit('toast', { text: '🧪 SPORE LAB DOWN', ms: 1600 });
  }

  /** The vent in LOCAL coordinates. */
  ventLocal(out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(this.vx - o.x, this.vy, this.vz - o.z);
  }

  /** Spore Lift: per frame (game time). `village` = the target deck (null = a straight-up throw). */
  update(dt: number, village: Village | null): void {
    const ctx = this.ctx;
    this.cool -= dt;
    // idle puffs over the vent (cheap: one dust every 0.7 s while you're within 400 m)
    const ch = ctx.game.mode === 'car' ? ctx.vehicle.chassis : null;
    this.ventLocal(_p);
    if ((this.puffT -= dt) <= 0) {
      this.puffT = 0.7;
      const f = ctx.control?.active?.focus;
      if (f && (f.x - _p.x) ** 2 + (f.z - _p.z) ** 2 < 400 * 400) {
        _v.set(_p.x, _p.y + 1.5, _p.z);
        ctx.fx.dust(_v, 0.8, SPORE);
      }
    }
    if (!ch || !ch.isDynamic()) {
      this.flight = 0;
      return;
    }
    const t = ch.translation(_t);
    if (this.flight > 0) {
      this.flight -= dt;
      // the cushion: falling fast just above the deck → slowed in a spore puff (once)
      if (village && !village.fallen && !this.cushioned) {
        const S = village.site;
        const o = ctx.origin.offset;
        const r = Math.sqrt((t.x + o.x - S.cx) ** 2 + (t.z + o.z - S.cz) ** 2);
        const v = ch.linvel(_lv);
        if (r < village.deckR && v.y < -CFG.catchV && t.y - village.deckY(r) < CFG.catchH) {
          this.cushioned = true;
          _lv.set(v.x * 0.5, -CFG.catchV, v.z * 0.5);
          ch.setLinvel(_lv, true);
          _v.set(t.x, t.y - 2, t.z);
          ctx.fx.dust(_v, 3, SPORE);
          ctx.events.emit('vibrate', { pattern: 40 });
        }
      }
      return;
    }
    if (this.cool > 0) return;
    const dx = t.x - _p.x, dz = t.z - _p.z;
    if (dx * dx + dz * dz > CFG.liftR * CFG.liftR || Math.abs(t.y - _p.y) > 4) return;
    this.launch(ch, village);
  }

  /** Throw the car from the vent onto the village deck (a ballistic arc that clears the rim). */
  launch(ch: RAPIER.RigidBody, village: Village | null): void {
    const ctx = this.ctx;
    const g = Math.max(1, -ctx.physics.world.gravity.y);
    const o = ctx.origin.offset;
    const t = ch.translation(_t);
    let vx = 0, vz = 0, vy: number;
    if (village && !village.fallen) {
      const S = village.site;
      // land on the plaza a little short of the pole
      const tx = S.cx + (this.vx - S.cx) * 0.12 - o.x, tz = S.cz + (this.vz - S.cz) * 0.12 - o.z;
      const ty = village.deckY(S.R * 0.12) + 1;
      const D = Math.sqrt((tx - t.x) ** 2 + (tz - t.z) ** 2) || 1;
      const rimD = Math.max(1, Math.sqrt((S.cx - o.x - t.x) ** 2 + (S.cz - o.z - t.z) ** 2) - S.R);
      const rimY = S.top - 40 * S.scale;
      let apex = ty + CFG.liftApex;
      let T = 1;
      for (let k = 0; k < 24; k++) {
        vy = Math.sqrt(2 * g * Math.max(1, apex - t.y));
        T = vy / g + Math.sqrt((2 * Math.max(0.5, apex - ty)) / g);
        const tr = rimD / (D / T);
        const yr = t.y + vy * tr - 0.5 * g * tr * tr;
        if (yr > rimY + CFG.liftClear) break;
        apex += 8;
      }
      vy = Math.sqrt(2 * g * Math.max(1, apex - t.y));
      vx = ((tx - t.x) / D) * (D / T);
      vz = ((tz - t.z) / D) * (D / T);
    } else {
      vy = 45;
    }
    _lv.set(vx, vy, vz);
    ch.setLinvel(_lv, true);
    _lv.set(0, 0, 0);
    ch.setAngvel(_lv, true);
    this.flight = 22;
    this.cool = 3;
    this.cushioned = false;
    this.launches++;
    this.ventLocal(_p);
    for (let k = 0; k < 3; k++) {
      _v.set(_p.x, _p.y + 2 + k * 6, _p.z);
      ctx.fx.dust(_v, 3.5 - k * 0.8, SPORE);
    }
    ctx.events.emit('toast', { text: village && !village.fallen ? '🍄 SPORE LIFT → the cap-top village' : '🍄 SPORE LIFT (the village is down)', ms: 1600 });
    ctx.events.emit('vibrate', { pattern: [30, 40, 60] });
    ctx.events.emit('capvillage.lift', { position: _p.clone() });
  }

  dispose(): void {
    const ctx = this.ctx;
    for (const d of this.dmg) {
      try {
        d.unregister();
      } catch {
        /* gone */
      }
    }
    this.dmg.length = 0;
    ctx.physics.removeBody(this.body);
    this.body = null;
    this.labCols.length = 0;
    this.tankCols.length = 0;
    this.root?.removeFromParent();
    this.tanks?.dispose();
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    this.root = this.lab = this.labGlow = this.tanks = null;
  }
}
