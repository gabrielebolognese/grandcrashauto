import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import { LOOP } from './config';
import type { HyperloopSystem } from './HyperloopSystem';
import type { LineRT, Pod } from './track';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** Y09: riding a hyperloop pod (Space / pad DOWN = emergency brake, F = eject / get off at a station, X = blow the tube ahead). */
    pod: true;
  }
}

const DEG = Math.PI / 180;
const M = ['pod'] as const;
const _tp = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _qe = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _f = new THREE.Vector3();
const _l = new THREE.Vector3();
const _u = new THREE.Vector3();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _look = new THREE.Vector3();

type View = 'cabin' | 'chase' | 'side';

/**
 * Y09 · Riding a pod (player mode 'pod'). Boarding hides the car (Become); the camera sits in the cabin behind the
 * windshield (C: chase outside the tube, trackside fly-bys). Space / pad DOWN / phone BRAKE = emergency brake (15 m/s²),
 * F / pad INTERACT / phone EJECT = eject through the roof (30 m/s up + the pod's velocity, as a skydiver) or, standing
 * at a station, get off (your car waits at the lift). X = the pod's charge blows the tube 600 m ahead (out you go).
 */
export class Rider {
  pod: Pod | null = null;
  pending: Pod | null = null;
  private exitHow: 'eject' | 'station' | null = null;
  private playableObj: Playable | null = null;
  private readonly focusV = new THREE.Vector3();
  private touchBrake = false;
  // camera
  private view: View = 'cabin';
  private yaw = 0;
  private pitch = 0;
  private idle = 0;
  private fov = 70;
  private trauma = 0;
  private t = 0;
  private sideAt = new THREE.Vector3();
  private sideT = 0;
  private chasePos = new THREE.Vector3();
  private snapNext = true;

  constructor(private sys: HyperloopSystem) {
    const ui = sys.ctx.ui;
    ui.addButton({
      id: 'hyperloop.brake', slot: 'r1', label: 'BRAKE', icon: '🛑', modes: M, touchOnly: true,
      onHold: (down) => (this.touchBrake = down),
      active: () => !!this.pod?.riderBrake,
    });
    ui.addButton({ id: 'hyperloop.eject', slot: 'r2', label: 'EJECT', icon: '⏏', modes: M, touchOnly: true, onPress: () => void this.interact() });
    ui.setModeCard?.('pod', () => {
      const p = this.pod;
      if (!p) return null;
      const kmh = Math.round(p.speed * 3.6);
      return { big: String(kmh), unit: 'km/h', line: this.nextLine(p), meter: Math.min(1, p.speed / LOOP.vmax) };
    });
  }

  private nextLine(p: Pod): string {
    if (p.free) return p.mode === 'fly' ? `airborne · ${Math.round(p.flown)} m out` : p.mode === 'slide' ? 'ploughing!' : 'wrecked · F climb out';
    if (p.mode === 'dwell') return `${p.line.L.stationNames[p.d > 0 ? 0 : p.line.L.stations.length - 1]} · departs in ${Math.ceil(p.t)} s · F get off`;
    if (p.mode === 'brake' || p.mode === 'stuck') return 'EMERGENCY STOP';
    const L = p.line.L;
    return `→ ${p.d > 0 ? L.endB : L.endA} · ${(((p.d > 0 ? L.len - p.s : p.s) / 1000) | 0)} km`;
  }

  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const self = this;
    this.playableObj = {
      id: 'hyperloop.pod',
      mode: 'pod',
      enter: (h) => self.enter(h),
      exit: () => self.exit(),
      place: (h) => self.place(h),
      handoff: (out) => self.handoff(out),
      get focus() {
        return self.pod ? self.focusV : null;
      },
      explode: () => self.explode(),
      reset: () => self.reset(),
      interact: () => self.interact(),
      get crashed() {
        return !!self.pod && (self.pod.mode === 'wreck' || self.pod.mode === 'sunk');
      },
    };
    return this.playableObj;
  }

  enter(h: Handoff): void {
    const sys = this.sys;
    let p = this.pending;
    this.pending = null;
    if (!p) {
      // Become from anywhere: the nearest pod in service
      const off = sys.ctx.origin.offset;
      const ax = h.position.x + off.x, az = h.position.z + off.z;
      let bd = Infinity;
      for (const rt of sys.lines.values()) {
        if (!rt.ready) continue;
        for (const o of rt.pods) {
          if (o.free) continue;
          sys.podPose(o, _tp, _q);
          const d = (_tp.x - ax) ** 2 + (_tp.z - az) ** 2;
          if (d < bd) {
            bd = d;
            p = o;
          }
        }
      }
      if (!p) throw new Error('no hyperloop line surveyed yet (try again in a few seconds)');
    }
    this.take(p);
  }

  private take(p: Pod): void {
    const sys = this.sys;
    if (this.pod && this.pod !== p) this.pod.rider = false;
    this.pod = p;
    p.rider = true;
    p.riderBrake = false;
    sys.riding = p;
    this.exitHow = null;
    this.view = 'cabin';
    this.yaw = 0;
    this.pitch = 0;
    this.snapNext = true;
    try {
      sys.ctx.cameraRig.setMode('chase');
    } catch {
      /* rig */
    }
    sys.podLocal(p, this.focusV);
    const L = p.line.L;
    sys.ctx.events.emit('toast', { text: `🚄 ${L.name} · Space brake · F eject · X blow the tube ahead · C camera`, ms: 3800 });
  }

  exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: false });
    const sys = this.sys;
    const p = this.pod;
    const ctx = sys.ctx;
    if (p && this.exitHow === 'station') {
      // down the lift: beside the station on the ground
      const st = this.stationOf(p);
      if (st) {
        sys.stationPoint(st.rt, st.i, _tp);
        const off = ctx.origin.offset;
        out.position.set(_tp.x - off.x, 0, _tp.z - off.z);
        try {
          out.position.y = ctx.world.groundHeightAt(out.position.x, out.position.z) + 0.6;
        } catch {
          out.position.y = _tp.y + 0.6;
        }
        out.velocity.set(0, 0, 0);
        out.grounded = true;
        out.agl = 0;
      }
    } else if (p && this.exitHow === 'eject') {
      // through the roof: 30 m/s up on top of the pod's velocity
      out.position.y += LOOP.podR + LOOP.radius + 1.5;
      out.velocity.y += LOOP.ejectUp;
      out.grounded = false;
      ctx.fx.mist?.(out.position, out.velocity, 6);
      sys.sound.glass(out.position, false);
    }
    if (p) {
      p.rider = false;
      p.riderBrake = false;
    }
    this.pod = null;
    sys.riding = null;
    sys.hideRidden = false;
    sys.cabin.visible = false;
    sys.sound.cabin(0);
    this.exitHow = null;
    return out;
  }

  place(h: Handoff): void {
    // move = re-board at the nearest station of the nearest line
    const off = this.sys.ctx.origin.offset;
    const n = this.sys.nearestLine(h.position.x + off.x, h.position.z + off.z);
    if (!n) return;
    let bi = 0, bd = Infinity;
    for (let i = 0; i < n.rt.L.stations.length; i++) {
      const d = Math.abs(n.rt.L.stations[i] * n.rt.L.secLen - n.s);
      if (d < bd) {
        bd = d;
        bi = i;
      }
    }
    const p = this.sys.podAtStation(n.rt, bi);
    if (p) this.take(p);
  }

  handoff(out: Handoff): Handoff {
    const p = this.pod;
    const ctx = this.sys.ctx;
    if (!p) {
      out.position.copy(ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = 0;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    this.sys.podLocal(p, out.position);
    this.sys.podVel(p, out.velocity);
    const vh = Math.sqrt(out.velocity.x ** 2 + out.velocity.z ** 2);
    if (vh > 0.5) out.yaw = Math.atan2(out.velocity.x, out.velocity.z);
    else {
      _f.set(0, 0, 1).applyQuaternion(this.podQuat(p));
      out.yaw = Math.atan2(_f.x, _f.z);
    }
    out.pitch = 0;
    let g = 0;
    try {
      g = ctx.world.groundHeightAt(out.position.x, out.position.z);
    } catch {
      g = 0;
    }
    out.agl = Math.max(0, out.position.y - g);
    out.grounded = out.agl < 2;
    return out;
  }

  private podQuat(p: Pod): THREE.Quaternion {
    this.sys.podPose(p, _tp, _q);
    return _q;
  }

  /** The station (line + index) a standing pod is at, or null. */
  private stationOf(p: Pod): { rt: LineRT; i: number } | null {
    if (p.free || p.v > 1) return null;
    const L = p.line.L;
    for (let i = 0; i < L.stations.length; i++) if (Math.abs(L.stations[i] * L.secLen - p.s) < 80) return { rt: p.line, i };
    return null;
  }

  /** F: off at a station (standing), else eject. */
  interact(): boolean {
    const p = this.pod;
    const ctx = this.sys.ctx;
    if (!p) return false;
    if (this.stationOf(p)) {
      this.exitHow = 'station';
      void ctx.control.become('car').then((r) => {
        if (r.startsWith('error')) ctx.events.emit('toast', { text: `🚄 ${r}`, ms: 2000 });
      });
      return true;
    }
    this.exitHow = 'eject';
    void ctx.control.become('foot').then((r) => {
      if (r.startsWith('error')) ctx.events.emit('toast', { text: `🚄 ${r}`, ms: 2000 });
    });
    return true;
  }

  /** X: the pod's charge blows the tube ahead (in the tube) or the pod itself (outside). */
  explode(): void {
    const p = this.pod;
    const sys = this.sys;
    const ctx = sys.ctx;
    if (!p) return;
    if (p.free) {
      sys.podLocal(p, _p);
      ctx.fx.blast?.({ position: _p, tier: 'medium', radius: 24, fireball: 10, source: 'hyperloop.pod', sourceRef: p });
      return;
    }
    const L = p.line.L;
    const ahead = Math.max(250, Math.min(900, p.v * 2.2 + 150));
    for (let extra = 0; extra < 1500; extra += L.secLen) {
      const k = Math.floor((p.s + p.d * (ahead + extra)) / L.secLen);
      if (k < 0 || k >= L.n) break;
      if (!sys.breakable(p.line, k) || p.line.sec[k] === 2) continue;
      const off = ctx.origin.offset;
      const s = (k + 0.5) * L.secLen;
      _p.set(L.ax + L.dx * s - off.x, 0, L.az + L.dz * s - off.z);
      _p.y = L.y ? L.y[k] : 0;
      ctx.fx.blast?.({ position: _p, tier: 'small', radius: 9, fireball: 6, damage: false, source: 'hyperloop.pod' });
      sys.breakSection(p.line, k, 'rider', true);
      // the rider rides through: no brake at the charge
      p.brakeIn = -1;
      if (p.mode === 'brake' || p.mode === 'stuck') p.mode = 'run';
      ctx.events.emit('toast', { text: `💥 Tube blown ${Math.round(ahead + extra)} m ahead`, ms: 1500 });
      return;
    }
    ctx.events.emit('toast', { text: '🚄 no tube to blow ahead (station or tunnel)', ms: 1500 });
  }

  reset(): void {
    const sys = this.sys;
    const ctx = sys.ctx;
    const p = this.pod;
    ctx.ui.fade(() => {
      const off = ctx.origin.offset;
      const at = p ? sys.podLocal(p, _p) : ctx.engine.camera.position;
      const n = sys.nearestLine(at.x + off.x, at.z + off.z);
      if (!n) return;
      let bi = 0, bd = Infinity;
      for (let i = 0; i < n.rt.L.stations.length; i++) {
        const d = Math.abs(n.rt.L.stations[i] * n.rt.L.secLen - n.s);
        if (d < bd) {
          bd = d;
          bi = i;
        }
      }
      if (p && p.free) sys.respawn(p);
      const np = sys.podAtStation(n.rt, bi);
      if (np) this.take(np);
    });
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  /** Fixed-rate input (called from update while mode is 'pod'). */
  input(): void {
    const p = this.pod;
    const ctx = this.sys.ctx;
    if (!p || ctx.game.mode !== 'pod') return;
    const st = ctx.input.state;
    const brake = st.up > 0.5 || st.down > 0.5 || this.touchBrake;
    if (brake && !p.riderBrake && !p.free && p.v > 5) ctx.cameraRig.shake(0.35, 0.6);
    p.riderBrake = brake && !p.free;
  }

  /** Camera + cabin + HUD sound (after the pods moved). */
  frame(realDt: number): void {
    const sys = this.sys;
    const ctx = sys.ctx;
    const p = this.pod;
    if (!p || ctx.game.mode !== 'pod') {
      sys.cabin.visible = false;
      sys.hideRidden = false;
      return;
    }
    this.input();
    sys.podLocal(p, this.focusV);
    sys.sound.cabin(p.free && p.mode !== 'fly' ? 0 : p.speed);
    const rig = ctx.cameraRig.mode;
    const view: View = rig === 'hood' ? 'chase' : rig === 'orbit' ? 'side' : 'cabin';
    if (view !== this.view) {
      this.view = view;
      this.snapNext = true;
    }
    if (ctx.cameraRig.override) {
      sys.cabin.visible = false;
      sys.hideRidden = false;
      return;
    }
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    sys.podPose(p, _tp, _q);
    const off = ctx.origin.offset;
    _p.set(_tp.x - off.x, _tp.y, _tp.z - off.z);
    _f.set(0, 0, 1).applyQuaternion(_q);
    _l.set(1, 0, 0).applyQuaternion(_q);
    _u.set(0, 1, 0).applyQuaternion(_q);
    const speed = p.speed;
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    const looking = Math.abs(lx) + Math.abs(ly) > 0.01;
    let fovWant = 70;
    sys.hideRidden = view === 'cabin';
    sys.cabin.visible = view === 'cabin';
    if (view === 'cabin') {
      sys.cabin.position.copy(_p);
      sys.cabin.quaternion.copy(_q);
      if (this.snapNext) {
        this.yaw = 0;
        this.pitch = 0;
      }
      if (looking) {
        this.yaw = THREE.MathUtils.clamp(this.yaw - lx * 0.0032, -2.6, 2.6);
        this.pitch = THREE.MathUtils.clamp(this.pitch + ly * 0.0032, -0.7, 0.7);
        this.idle = 0;
      } else if ((this.idle += dt) > 2.5) {
        const k = 1 - Math.exp(-dt * 1.5);
        this.yaw -= this.yaw * k;
        this.pitch -= this.pitch * k;
      }
      cam.position.copy(_p).addScaledVector(_f, LOOP.podLen / 2 - 4.4).addScaledVector(_u, 0.42);
      _e.set(-this.pitch, this.yaw + Math.PI, 0, 'YXZ');
      // camera looks down its −Z: rotate pod frame by 180° about Y so −Z = forward
      cam.quaternion.copy(_q).multiply(_qe.setFromEuler(_e));
      fovWant = 72 + Math.min(22, speed * 0.075);
    } else if (view === 'chase') {
      // behind and above (outside the tube), heading from the velocity when free so tumbles don't spin the view
      if (p.free) {
        sys.podVel(p, _v);
        _v.y = 0;
        if (_v.lengthSq() > 1) _f.copy(_v).normalize();
        else _f.set(_f.x, 0, _f.z).normalize();
        _u.set(0, 1, 0);
      }
      _look.copy(_p).addScaledVector(_f, 30).addScaledVector(_u, 1);
      const want = _v.copy(_p).addScaledVector(_f, -38).addScaledVector(_u, 9);
      if (this.snapNext || !p.free) this.chasePos.copy(want);
      else this.chasePos.lerp(want, 1 - Math.exp(-dt * 5));
      cam.position.copy(this.chasePos);
      const g = this.groundAt(cam.position.x, cam.position.z) + 1.5;
      if (cam.position.y < g) cam.position.y = g;
      cam.up.set(0, 1, 0);
      cam.lookAt(_look);
      fovWant = 62 + Math.min(18, speed * 0.06);
    } else {
      // trackside fly-by: a spot 25 m beside the line, ~450 m ahead; jump ahead once the pod passed it
      const ahead = Math.max(250, speed * 2.2);
      const rel = _v.copy(this.sideAt).sub(_p);
      if (this.snapNext || rel.dot(_f) < -120 || rel.length() > ahead * 3 || (this.sideT += dt) > 12) {
        this.sideT = 0;
        const side = Math.random() < 0.5 ? 1 : -1;
        this.sideAt.copy(_p).addScaledVector(_f, ahead).addScaledVector(_l, side * (LOOP.radius + 22));
        const g = this.groundAt(this.sideAt.x, this.sideAt.z);
        this.sideAt.y = Math.max(this.sideAt.y - 4, g + 2);
      }
      cam.position.copy(this.sideAt);
      cam.up.set(0, 1, 0);
      cam.lookAt(_p);
      fovWant = 48;
    }
    this.trauma = Math.max(0, this.trauma - dt * 0.9);
    const judder = view === 'cabin' && !p.free ? Math.min(0.05, speed * 0.00018) : 0;
    const tr = this.trauma * this.trauma + judder;
    if (tr > 1e-4) {
      const a = tr * 0.04, t = this.t;
      _e.set(a * Math.sin(t * 37.1), a * Math.sin(t * 29.3 + 1.7), a * 0.6 * Math.sin(t * 23.9 + 3.1), 'YXZ');
      cam.quaternion.multiply(_qe.setFromEuler(_e));
    }
    this.fov = this.snapNext ? fovWant : this.fov + (fovWant - this.fov) * (1 - Math.exp(-dt * 3));
    this.snapNext = false;
    this.lens(cam, this.fov);
  }

  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.sys.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : -1e9;
    } catch {
      return -1e9;
    }
  }

  private lens(cam: THREE.PerspectiveCamera, vfov: number): void {
    const c = CONFIG.camera;
    const ref = c.aspectRef > 0 ? c.aspectRef : 16 / 9;
    const aspect = cam.aspect > 0 ? cam.aspect : ref;
    const k = aspect > ref ? c.aspectWideK : c.aspectNarrowK;
    const t = Math.tan((vfov * DEG) / 2) * Math.pow(ref / aspect, k);
    const fov = THREE.MathUtils.clamp((2 * Math.atan(t)) / DEG, 8, 110);
    const q = (this.sys.ctx.quality?.current ?? {}) as { terrainViewDistance?: number; viewDistance?: number };
    const far = Math.max(c.far, Math.max(q.terrainViewDistance ?? 0, q.viewDistance ?? 0) * 1.2 + 150);
    const near = this.view === 'cabin' ? 0.1 : c.near;
    let dirty = false;
    if (Math.abs(fov - cam.fov) > 1e-3) {
      cam.fov = fov;
      dirty = true;
    }
    if (Math.abs(far - cam.far) > far * 0.02 || Math.abs(cam.near - near) > 1e-4) {
      cam.far = far;
      cam.near = near;
      dirty = true;
    }
    if (dirty) cam.updateProjectionMatrix();
  }
}
