import * as THREE from 'three';
import type { Handoff, Playable } from '../../game/registry';
import type { RailHudState } from './hud';
import type { RailSystem } from './RailSystem';
import type { Train } from './Train';

const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const M = ['train'] as const;

/**
 * R03 · You at the controls (player mode 'train'). W / S (stick, phone stick) move the lever: power up, or below zero
 * the service brake; Space / pad B / RT / E-BRAKE = emergency brake; H horn; V cuts the brakes (RUNAWAY: lever jammed
 * at full power, horn stuck, sparks); C camera; F gets off when stopped; X blows the loco; R re-rails.
 */
export class TrainDriver {
  train: Train | null = null;
  /** `train ride` / Become onto an existing train: taken by the next enter(). */
  pendingAdopt: Train | null = null;
  private ebrakeTouch = false;
  private hudName = '';
  private hornWas = false;
  private playableObj: Playable | null = null;

  constructor(private sys: RailSystem) {
    const ctx = sys.ctx;
    const inp = ctx.input;
    inp.registerAction('rails.horn', { label: 'Train horn (hold)', keys: ['KeyH'], pad: ['HORN'], touch: 'r4', modes: M, kind: 'hold' });
    inp.registerAction('rails.runaway', { label: 'RUNAWAY: cut the brakes (lever jammed at full power)', keys: ['KeyV'], pad: ['SPECIAL2'], touch: 'r5', modes: M });
    const ui = ctx.ui;
    ui.addButton({ id: 'rails.horn', slot: 'r4', label: 'HORN', icon: '📯', modes: M, action: 'rails.horn', touchOnly: true });
    ui.addButton({
      id: 'rails.runaway', slot: 'r5', label: 'RUNAWAY', icon: '🔥', modes: M, action: 'rails.runaway', touchOnly: true,
      active: () => !!this.train?.runaway,
    });
    ui.addButton({
      id: 'rails.ebrake', slot: 'r6', label: 'E-BRAKE', icon: '🛑', modes: M, touchOnly: true,
      onHold: (down) => (this.ebrakeTouch = down),
      active: () => !!this.train?.ebrake,
    });
    ui.addButton({
      id: 'rails.off', slot: 'r3', label: 'GET OFF', icon: '🚪', modes: M, touchOnly: true,
      visible: () => !!this.train && this.train.v < 1.5,
      onPress: () => void this.getOff(),
    });
  }

  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const self = this;
    this.playableObj = {
      id: 'rails.loco',
      mode: 'train',
      enter: (h) => self.enter(h),
      exit: () => self.exit(),
      place: (h) => self.place(h),
      handoff: (out) => self.handoff(out),
      get focus() {
        const t = self.train;
        return t ? t.loco.pos : null;
      },
      explode: () => self.explode(),
      reset: () => self.reset(),
      interact: () => self.getOff(),
      get crashed() {
        return !!self.train?.derailed;
      },
    };
    return this.playableObj;
  }

  /** Take control: an adopted train (train ride) or a fresh freight at the nearest line point. */
  enter(h: Handoff): void {
    const sys = this.sys;
    let t = this.pendingAdopt;
    this.pendingAdopt = null;
    if (!t || !sys.trains.includes(t)) {
      const off = sys.ctx.origin.offset;
      sys.ensureLines();
      const near = sys.nearestTrack(h.position.x + off.x, h.position.z + off.z);
      if (!near) throw new Error('no rail line yet (the Lakeside Loop is still being surveyed: try again in a second)');
      const tr = near.track;
      // heading: the line direction closest to where you were facing
      const tp = tr.sample(near.s, sys.pt);
      const dir: 1 | -1 = Math.sin(h.yaw) * tp.tx + Math.cos(h.yaw) * tp.tz >= 0 ? 1 : -1;
      const v0 = Math.max(0, h.velocity.x * tp.tx * dir + h.velocity.z * tp.tz * dir);
      t = sys.spawnTrain(tr, 'freight', 8, near.s + dir * 60, dir, Math.min(v0, 25), 0, true);
      if (!t) throw new Error('could not put a train on the line');
    }
    this.take(t);
    // the car we came from is parked right here: it goes (`become car` brings it back)
    const v = sys.ctx.vehicle;
    if (v.active && v.state.position.distanceTo(t.loco.pos) < 30) v.despawn();
  }

  private take(t: Train): void {
    const prev = this.train;
    if (prev && prev !== t) this.release(prev);
    this.train = t;
    this.hudName = `${t.kind} · ${this.sys.lineName(t)}`;
    t.player = true;
    t.ai = false;
    t.notch = t.v > 1 ? 0.4 : 0;
    t.ebrake = false;
    this.sys.ensureBodies(t);
    this.sys.cam.snap(Math.atan2(t.heading(_v).x, _v.z));
    this.sys.hud.show(true);
    this.sys.ctx.events.emit('toast', { text: `🚂 ${t.length} cars · W / S lever · Space e-brake · H horn · V runaway · C camera`, ms: 3600 });
  }

  private release(t: Train): void {
    t.player = false;
    t.ai = !t.derailed;
    t.horn = false;
    t.ebrake = false;
    if (!t.runaway) t.notch = 0;
  }

  exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    // step off beside the loco (left side, clear of its body)
    const t = this.train;
    if (t) {
      _v.set(5.2, 0, 0).applyQuaternion(t.loco.quat);
      out.position.add(_v);
      try {
        out.position.y = this.sys.ctx.world.groundHeightAt(out.position.x, out.position.z);
      } catch {
        /* keep */
      }
      this.release(t);
    }
    this.train = null;
    this.sys.hud.show(false);
    if (this.hornWas) this.sys.ctx.events.emit('rails.horn', { position: out.position, on: false });
    this.hornWas = false;
    return out;
  }

  place(h: Handoff): void {
    const t = this.train;
    if (!t) return;
    const off = this.sys.ctx.origin.offset;
    this.sys.rerail(t, h.position.x + off.x, h.position.z + off.z);
    this.sys.cam.snap(Math.atan2(t.heading(_v).x, _v.z));
  }

  handoff(out: Handoff): Handoff {
    const t = this.train;
    const ctx = this.sys.ctx;
    if (!t) {
      out.position.copy(ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = 0;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    const c = t.loco;
    out.position.copy(c.pos);
    t.heading(_v);
    out.velocity.copy(_v).multiplyScalar(t.derailed ? 0 : t.v);
    out.yaw = Math.atan2(_v.x, _v.z);
    out.pitch = Math.asin(Math.max(-1, Math.min(1, _v.y)));
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  explode(): void {
    const t = this.train;
    if (t) this.sys.explodeCar(t, t.loco);
  }

  reset(): void {
    const t = this.train;
    const ctx = this.sys.ctx;
    if (!t) {
      void ctx.control.become('car');
      return;
    }
    ctx.ui.fade(() => {
      const off = ctx.origin.offset;
      this.sys.rerail(t, t.loco.pos.x + off.x, t.loco.pos.z + off.z);
      this.sys.cam.snap(Math.atan2(t.heading(_v).x, _v.z));
    });
  }

  /** F: off the train when it stands still (your car waits beside the loco). */
  getOff(): boolean {
    const ctx = this.sys.ctx;
    const t = this.train;
    if (!t) return false;
    if (t.v > 1.5 && !t.derailed) {
      ctx.events.emit('toast', { text: '🚂 stop the train first (S / Space)', ms: 1600 });
      return true;
    }
    const h = this.exit();
    const pose = { position: { x: h.position.x, y: h.position.y, z: h.position.z }, yaw: h.yaw };
    const v = ctx.vehicle;
    if (v.active) v.reset(pose);
    else v.spawn(ctx.save.data.garage.current, pose);
    ctx.game.setMode('car');
    try {
      ctx.cameraRig.setMode('chase');
      ctx.cameraRig.snap();
    } catch {
      /* camera */
    }
    ctx.events.emit('controlChanged', { id: 'car', mode: 'car' });
    return true;
  }

  /** Fixed step: the lever, brakes, horn, runaway from the input. */
  fixed(dt: number): void {
    const t = this.train;
    const ctx = this.sys.ctx;
    if (!t || ctx.game.mode !== 'train') return;
    const inp = ctx.input;
    const st = inp.state;
    if (!t.runaway && !t.derailed) {
      const y = st.moveY || 0;
      if (Math.abs(y) > 0.05) t.notch = Math.max(-1, Math.min(1, t.notch + y * 1.1 * dt));
      // snap to the stop notch when crossing it with the keys, so "coast" is easy to find
      if (Math.abs(t.notch) < 0.02 && Math.abs(y) < 0.05) t.notch = 0;
      const eb = st.up > 0.5 || st.grab || this.ebrakeTouch;
      if (eb) t.ebrake = true;
      else if (t.ebrake && (t.v < 0.2 || y > 0.3)) t.ebrake = false;
    }
    if (inp.pressed('rails.runaway')) this.sys.runaway(t);
    const horn = inp.held('rails.horn') || t.runaway || t.hornT > 0;
    t.horn = horn;
  }

  /** Per frame: HUD, horn events. */
  frame(dt: number): void {
    const t = this.train;
    const ctx = this.sys.ctx;
    if (!t || ctx.game.mode !== 'train') {
      this.sys.hud.show(false);
      return;
    }
    this.sys.hud.show(true);
    if (t.horn !== this.hornWas) {
      this.hornWas = t.horn;
      ctx.events.emit('rails.horn', { position: _p.copy(t.loco.pos), on: t.horn });
    }
    const pc = ctx.quality.isMobile;
    const h = this.hs;
    h.name = this.hudName;
    h.kmh = t.derailed ? 0 : t.v * 3.6;
    h.notch = t.notch;
    h.ebrake = t.ebrake;
    h.runaway = t.runaway;
    h.derailed = t.derailed;
    h.obstacle = t.obstacle;
    h.limitKmh = t.nextLimit * 3.6;
    h.limitAt = t.nextLimitAt;
    h.cars = t.length;
    h.hint = pc ? '' : 'W/S lever · Space e-brake · H horn · V runaway · C camera · F off · R re-rail';
    this.sys.hud.update(dt, h);
  }

  /** Reused HUD state (no per-frame object). */
  private readonly hs: RailHudState = {
    name: '', kmh: 0, notch: 0, ebrake: false, runaway: false, derailed: false, obstacle: Infinity, limitKmh: Infinity, limitAt: 0, cars: 0, hint: '',
  };
}
