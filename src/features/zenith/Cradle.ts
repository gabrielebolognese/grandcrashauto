import * as THREE from 'three';
import { sharedStandard } from '../../core/materials';
import type { Handoff, Playable } from '../../game/registry';
import { CORE_R, H_ROOF, LOBE_A, lobeW, sectionOf, tipR, modOf } from './gen';
import { cradleGeometry } from './geo';
import { ST_STAND, type Zenith } from './Zenith';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T5-N12: Zenith's window-cleaning cradle (generic block: move Y = up / down, move X = traverse). */
    cradle: true;
  }
}

/**
 * T5-N12 · the window-cleaning cradle (`zenith.cradle`, mode 'cradle'): a gondola on two ropes from the roof, along a
 * lobe's facade (side → rounded tip → side). W/S (stick) up / down 6 m/s (Shift ×3), A/D traverse; X (pad Y, phone
 * SMASH) smashes the panel in front (shards rain down); G (pad D-pad ↑, phone CUT) cuts a rope: it swings on the
 * other one, then falls 1 km. F climbs out onto the plaza (the car).
 */

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Matrix4();
const GRAV = 9.81;

export class Cradle {
  active = false;
  lobe = 1;
  /** 0..1 along the lobe outline (0.5 = the tip). */
  f = 0.5;
  h = 980;
  ropes = 2;
  swing = 0;
  swingV = 0;
  falling = false;
  crashed = false;
  /** Tower-local position + velocity while falling. */
  private px = 0;
  private py = 0;
  private pz = 0;
  private vx = 0;
  private vy = 0;
  private vz = 0;
  /** Facade frame now (tower-local): point, outward normal. */
  private readonly pt = new THREE.Vector3();
  private readonly nrm = new THREE.Vector3(1, 0, 0);
  readonly focusV = new THREE.Vector3();
  private mesh: THREE.Mesh | null = null;
  private ropesL: THREE.LineSegments | null = null;
  private geos: THREE.BufferGeometry[] = [];
  private lineMat: THREE.LineBasicMaterial | null = null;
  private camYaw = 0;
  private camPitch = 0.25;
  private readonly camPos = new THREE.Vector3();
  snap = true;
  private crashT = 0;
  private playableObj: Playable | null = null;
  smashed = 0;

  constructor(private z: Zenith) {
    const ctx = z.ctx;
    const M = ['cradle'] as const;
    ctx.input.registerAction('zenith.cut', { label: 'Zenith cradle: cut a rope', keys: ['KeyG'], pad: ['SPECIAL3'], touch: 'r5', modes: M });
    ctx.ui.addButton({ id: 'zenith.smash', slot: 'r3', label: 'SMASH', icon: '🔨', modes: M, touchOnly: true, onPress: () => this.smash() });
    ctx.ui.addButton({ id: 'zenith.cut', slot: 'r5', label: 'CUT ROPE', icon: '✂️', modes: M, action: 'zenith.cut', visible: () => this.ropes > 0 && !this.crashed });
  }

  build(): void {
    const g = cradleGeometry();
    this.geos.push(g);
    const mesh = new THREE.Mesh(g, sharedStandard({ vertexColors: true, roughness: 0.6, metalness: 0.2 }));
    mesh.castShadow = true;
    mesh.visible = false;
    this.mesh = mesh;
    this.z.root.add(mesh);
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3));
    this.geos.push(lg);
    this.lineMat = new THREE.LineBasicMaterial({ color: 0x30343a });
    const rl = new THREE.LineSegments(lg, this.lineMat);
    rl.frustumCulled = false;
    rl.visible = false;
    this.ropesL = rl;
    this.z.root.add(rl);
  }

  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const c = this;
    const z = this.z;
    this.playableObj = {
      id: 'zenith.cradle',
      mode: 'cradle',
      enter(h: Handoff) {
        c.enter(h);
      },
      exit(): Handoff {
        const out = c.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
        c.leave();
        return out;
      },
      place(h: Handoff) {
        c.enter(h);
      },
      handoff(out: Handoff) {
        return c.handoff(out);
      },
      get focus() {
        return c.active ? c.focusV : null;
      },
      explode() {
        c.smash();
      },
      reset() {
        c.restore();
      },
      interact() {
        void z.ctx.control.become('car');
        return true;
      },
      get crashed() {
        return c.crashed;
      },
    };
    return this.playableObj;
  }

  private enter(h: Handoff): void {
    const z = this.z;
    if (!z.built) {
      z.ctx.events.emit('toast', { text: '🏙 Zenith is still being built', ms: 1600 });
      return;
    }
    // the lobe facing where we come from; near the tower: our height, else up top
    const r = z.root.position;
    const tx = h.position.x - r.x, ty = h.position.y - r.y, tz = h.position.z - r.z;
    const ang = Math.atan2(tz, tx);
    let best = 1, bd = Infinity;
    for (let i = 0; i < 3; i++) {
      const d = Math.abs(Math.atan2(Math.sin(ang - LOBE_A[i]), Math.cos(ang - LOBE_A[i])));
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    const near = Math.sqrt(tx * tx + tz * tz) < 300;
    this.lobe = near ? best : 1;
    this.f = 0.5;
    this.h = near ? Math.max(30, Math.min(H_ROOF - 6, ty)) : 960;
    this.ropes = 2;
    this.swing = this.swingV = 0;
    this.falling = false;
    this.crashed = false;
    this.active = true;
    this.snap = true;
    this.camYaw = 0;
    this.camPitch = 0.25;
    if (this.mesh) this.mesh.visible = true;
    if (this.ropesL) this.ropesL.visible = true;
    // the car we came in goes (it would hang in the air or block the plaza)
    const v = z.ctx.vehicle;
    if (v.active && near) v.despawn();
    this.frame();
    z.ctx.events.emit('toast', { text: '🪟 window cradle · W/S up-down · A/D along the lobe · X smash a panel · G cut a rope · F out', ms: 3400 });
  }

  private leave(): void {
    this.active = false;
    if (this.mesh) this.mesh.visible = false;
    if (this.ropesL) this.ropesL.visible = false;
  }

  restore(): void {
    this.ropes = 2;
    this.swing = this.swingV = 0;
    this.falling = false;
    this.crashed = false;
    this.h = 960;
    this.f = 0.5;
    this.snap = true;
  }

  handoff(out: Handoff): Handoff {
    const z = this.z;
    const r = z.root.position;
    // out on the plaza below the cradle (or where it crashed)
    const ox = this.falling || this.crashed ? this.px : this.pt.x + this.nrm.x * 12;
    const oz = this.falling || this.crashed ? this.pz : this.pt.z + this.nrm.z * 12;
    out.position.set(r.x + ox, 0, r.z + oz);
    let g = 0;
    try {
      g = z.ctx.world.groundHeightAt(out.position.x, out.position.z);
    } catch {
      g = 0;
    }
    out.position.y = (Number.isFinite(g) ? g : 0) + 0.4;
    out.yaw = Math.atan2(this.nrm.x, this.nrm.z);
    out.velocity.set(0, 0, 0);
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  // ─────────────────────────────── facade frame ───────────────────────────────
  /** Point + outward normal on lobe `lobe` at fraction f, height h (tower-local, unswayed). */
  private facade(): void {
    const s = sectionOf(this.h);
    const t = tipR(s), w = lobeW(s) / 2, rc = t - w, r0 = CORE_R + 1;
    const side = Math.max(0, rc - r0);
    const P = 2 * side + Math.PI * w;
    let p = this.f * P;
    let u: number, v: number, nu: number, nv: number;
    if (p < side) {
      u = r0 + p;
      v = -w;
      nu = 0;
      nv = -1;
    } else if (p < side + Math.PI * w) {
      const phi = -Math.PI / 2 + (p - side) / w;
      u = rc + Math.cos(phi) * w;
      v = Math.sin(phi) * w;
      nu = Math.cos(phi);
      nv = Math.sin(phi);
    } else {
      p -= side + Math.PI * w;
      u = rc - p;
      v = w;
      nu = 0;
      nv = 1;
    }
    const a = LOBE_A[this.lobe], ca = Math.cos(a), sa = Math.sin(a);
    this.pt.set(u * ca - v * sa, this.h, u * sa + v * ca);
    this.nrm.set(nu * ca - nv * sa, 0, nu * sa + nv * ca);
  }

  private frame(): void {
    this.facade();
    this.px = this.pt.x + this.nrm.x * 1.3;
    this.py = this.h;
    this.pz = this.pt.z + this.nrm.z * 1.3;
  }

  // ─────────────────────────────── actions ───────────────────────────────
  smash(): void {
    if (!this.active || this.falling || this.crashed) return;
    const z = this.z;
    const ang = Math.atan2(this.pt.z, this.pt.x);
    z.breakAt(ang, this.h + 1.6, 0, false);
    z.modLocal(modOf(this.h), this.pt.x, this.h + 1.6, this.pt.z, _v);
    _w.set(this.nrm.x * 3, -2, this.nrm.z * 3);
    try {
      z.ctx.glass?.shardBurst(_v, 2, 0xbfe6ff, _w);
      z.ctx.fx.glassShards(_v, 30);
    } catch {
      /* fx gone */
    }
    this.smashed++;
    z.ctx.cameraRig.shake(0.08, 0.2);
  }

  cutRope(): void {
    if (this.ropes <= 0 || this.crashed) return;
    const z = this.z;
    this.ropes--;
    if (this.ropes === 1) {
      this.swingV = 1.6;
      z.ctx.events.emit('toast', { text: '✂️ one rope gone: the cradle swings on the other', ms: 1800 });
      z.ctx.cameraRig.shake(0.3, 0.5);
      return;
    }
    // free fall
    this.falling = true;
    this.vx = this.nrm.x * 3;
    this.vz = this.nrm.z * 3;
    this.vy = 0;
    z.ctx.events.emit('toast', { text: `✂️ the last rope: ${Math.round(this.h)} m of nothing`, ms: 2000 });
  }

  // ─────────────────────────────── per frame (real time, after the camera rig) ───────────────────────────────
  uiUpdate(realDt: number): void {
    const z = this.z;
    if (!this.active || z.ctx.game.state !== 'driving' || (z.ctx.game.mode as string) !== 'cradle') return;
    const dt = Math.min(0.1, realDt * z.ctx.engine.timeScale);
    const st = z.ctx.input.state;
    if (z.ctx.input.pressed('zenith.cut')) this.cutRope();
    if (!this.falling && !this.crashed) {
      const boost = st.boost ? 3 : 1;
      this.h = Math.max(3, Math.min(H_ROOF - 3, this.h + (st.moveY || 0) * 6 * boost * dt));
      this.facade();
      const s = sectionOf(this.h);
      const P = 2 * Math.max(0, tipR(s) - lobeW(s) / 2 - CORE_R - 1) + Math.PI * (lobeW(s) / 2);
      this.f = Math.max(0, Math.min(1, this.f + ((st.moveX || 0) * 4 * boost * dt) / P));
      this.frame();
      if (this.ropes === 1) {
        // a pendulum on the remaining rope (rope length = roof − h)
        const L = Math.max(10, H_ROOF - this.h);
        this.swingV += (-(GRAV / L) * Math.sin(this.swing) * 18 - this.swingV * 0.05) * dt;
        this.swing += this.swingV * dt;
        const out = Math.max(0, Math.sin(this.swing)) * 6;
        this.px += this.nrm.x * out;
        this.pz += this.nrm.z * out;
      }
      // a module that is not standing any more: the ropes go
      if (z.modState[modOf(this.h)] !== ST_STAND) {
        this.ropes = 0;
        this.falling = true;
        this.vx = this.vz = this.vy = 0;
      }
    } else if (this.falling) {
      this.vy -= GRAV * dt;
      this.px += this.vx * dt;
      this.py += this.vy * dt;
      this.pz += this.vz * dt;
      const r = z.root.position;
      let g = 0;
      try {
        g = z.ctx.world.groundHeightAt(r.x + this.px, r.z + this.pz) - r.y;
      } catch {
        g = 0;
      }
      if (this.py <= g + 0.2) this.crash(g);
    } else if (this.crashed) {
      this.crashT += realDt;
      if (this.crashT > 2.5) {
        this.crashT = -1e9;
        void z.ctx.control.become('foot');
      }
    }
    this.updateMesh();
    this.camera(realDt);
  }

  private crash(g: number): void {
    const z = this.z;
    this.falling = false;
    this.crashed = true;
    this.crashT = 0;
    this.py = g;
    const sp = -this.vy;
    z.localOf(this.px, g + 0.5, this.pz, _v);
    try {
      z.ctx.damage?.apply({ position: _v, radius: 8, impulse: Math.min(30, sp / 4), kind: 'impact', source: 'zenith.cradle', sourceRef: z, legacyEvent: true });
      z.ctx.craters?.add({ position: _v, radius: 3.5, source: 'zenith.cradle' });
      z.ctx.fx.dust(_v, 2.5);
      z.ctx.damage?.debris.burst(_v, { count: 14, size: 0.7, look: 'metal', color: 0xffd23a, speed: 10 });
    } catch {
      /* fx gone */
    }
    z.ctx.cameraRig.shake(0.9, 0.8);
    z.ctx.events.emit('toast', { text: `💥 the cradle hits the plaza at ${Math.round(sp * 3.6)} km/h`, ms: 2400 });
  }

  /** Mesh + ropes (also while not driven: hidden then). */
  updateMesh(): void {
    const mesh = this.mesh;
    if (!mesh || !this.active) return;
    const z = this.z;
    const k = modOf(Math.max(0, Math.min(H_ROOF - 1, this.py)));
    if (this.falling || this.crashed) {
      mesh.position.set(this.px, this.py, this.pz);
    } else {
      mesh.position.set(this.px, this.py, this.pz).applyMatrix4(z.U.uMod.value[k]);
    }
    mesh.rotation.set(0, Math.atan2(-this.nrm.x, -this.nrm.z), this.ropes === 1 ? Math.sin(this.swing) * 0.5 + 0.25 : this.falling ? this.py * 0.01 : 0);
    this.focusV.copy(mesh.position).add(z.root.position);
    // ropes up to the roof outline above the cradle
    const rl = this.ropesL;
    if (!rl) return;
    const arr = (rl.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    const tx = -this.nrm.z, tz = this.nrm.x;
    for (let i = 0; i < 2; i++) {
      const sgn = i ? 1 : -1;
      const keep = this.ropes === 2 || (this.ropes === 1 && i === 1);
      const bx = mesh.position.x + tx * 2.6 * sgn, by = mesh.position.y + 1.6, bz = mesh.position.z + tz * 2.6 * sgn;
      arr[i * 6] = bx;
      arr[i * 6 + 1] = by;
      arr[i * 6 + 2] = bz;
      if (keep && !this.falling && !this.crashed) {
        _v.set(this.pt.x + this.nrm.x * 1.3 + tx * 2.6 * sgn, H_ROOF + 1, this.pt.z + this.nrm.z * 1.3 + tz * 2.6 * sgn).applyMatrix4(z.U.uMod.value[19]);
        arr[i * 6 + 3] = _v.x;
        arr[i * 6 + 4] = _v.y;
        arr[i * 6 + 5] = _v.z;
      } else {
        arr[i * 6 + 3] = bx;
        arr[i * 6 + 4] = by + 14;
        arr[i * 6 + 5] = bz;
      }
    }
    (rl.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  /** Orbit camera out from the facade, looking back at the cradle (look input turns it). */
  private camera(rdt: number): void {
    const z = this.z;
    const cam = z.ctx.engine.camera;
    const mesh = this.mesh;
    if (!mesh) return;
    const st = z.ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.camYaw = THREE.MathUtils.clamp(this.camYaw - lx * 0.004, -1.4, 1.4);
      this.camPitch = THREE.MathUtils.clamp(this.camPitch + ly * 0.003, -1.1, 1.2);
    }
    const nyaw = Math.atan2(this.nrm.x, this.nrm.z) + this.camYaw;
    const dist = this.falling || this.crashed ? 26 : 16;
    const cp = Math.cos(this.camPitch);
    _w.set(Math.sin(nyaw) * cp * dist, Math.sin(this.camPitch) * dist + 2, Math.cos(nyaw) * cp * dist);
    _v.copy(this.focusV).add(_w);
    if (this.snap) this.camPos.copy(_v);
    else this.camPos.lerp(_v, 1 - Math.exp(-Math.min(0.1, rdt) * 6));
    this.snap = false;
    cam.position.copy(this.camPos);
    _m.lookAt(cam.position, this.focusV, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    z.ctx.cameraRig.lateUpdate?.();
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.ropesL?.removeFromParent();
    for (const g of this.geos) g.dispose();
    this.lineMat?.dispose();
  }
}
