import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { HudButtonHandle } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import { Magnet } from '../magnet/Magnet';
import type { Heli } from '../heli/Heli';
import type { Site } from './Site';
import type { YardSystem } from './YardSystem';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T6-N01: operating a scrapyard's magnet crane (generic block: move = slew / trolley, up / down = winch). */
    yardcrane: true;
  }
}

const MAST = 22;
const JIB = 28;
const TIP_Y = MAST + 0.4;
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _uv = { x: 0, y: 0 };
const _t = { x: 0, y: 0, z: 0 };

/**
 * T6-N01 · The yard's magnet crane: a fixed 22 m slewing tower with a 28 m jib and a trolley, carrying Y08's Magnet
 * (the same class, a crane mount instead of the heli: `Magnet.mountOverride` returns a Heli-shaped stand-in whose body
 * is a kinematic hook under the trolley). Its own mode 'yardcrane' (Y06's 'crane' mode has its own touch buttons):
 * A/D slew, W/S trolley, V / Space winch down, T / Ctrl winch up, M magnet on/off, Shift supermagnet, F out.
 * Pad: stick slew / trolley, SPECIAL1 magnet, SPECIAL2 / SPECIAL3 winch. Phone: stick + MAGNET / ▲ / ▼.
 * A magnet that touches the top of a car tower pulls its top slab loose (then grabs it).
 */
export class YardCrane {
  site: Site | null = null;
  active = false;
  slew = 0;
  trolley = 16;
  magnet: Magnet | null = null;
  private tip: RAPIER.RigidBody | null = null;
  private readonly root = new THREE.Object3D();
  private readonly vel = new THREE.Vector3();
  private readonly prevTip = new THREE.Vector3();
  private mount: Heli | null = null;
  private camOff = Math.PI;
  private camPitch = 0.42;
  private readonly pivot = new THREE.Vector3();
  private snap = true;
  private touchUp = false;
  private touchDown = false;
  private superCd = 0;
  private pullT = 0;
  private leaveNext = false;
  private playableObj: Playable | null = null;
  private chip: HudButtonHandle | null = null;
  private chipT = 0;
  /** Per-site pose when nobody operates it. */
  private readonly idle = new Map<Site, { slew: number; trolley: number }>();

  constructor(private sys: YardSystem) {
    const ctx = sys.ctx;
    const M = ['yardcrane'] as const;
    ctx.input.registerAction('scrapyard.magnet', { label: 'Yard crane: magnet on / off', keys: ['KeyM'], pad: ['SPECIAL1'], touch: 'r1', modes: M });
    ctx.input.registerAction('scrapyard.winchDown', { label: 'Yard crane: winch down', keys: ['KeyV'], pad: ['SPECIAL2'], modes: M, kind: 'hold' });
    ctx.input.registerAction('scrapyard.winchUp', { label: 'Yard crane: winch up', keys: ['KeyT'], pad: ['SPECIAL3'], modes: M, kind: 'hold' });
    ctx.ui.addButton({ id: 'scrapyard.magnet', slot: 'r1', label: 'MAGNET', icon: '🧲', modes: M, action: 'scrapyard.magnet', active: () => !!this.magnet?.on });
    ctx.ui.addButton({ id: 'scrapyard.winchUp', slot: 'r2', label: 'UP', icon: '⤒', modes: M, touchOnly: true, onHold: (on) => (this.touchUp = on) });
    ctx.ui.addButton({ id: 'scrapyard.winchDown', slot: 'r3', label: 'DOWN', icon: '⤓', modes: M, touchOnly: true, onHold: (on) => (this.touchDown = on) });
    this.chip = ctx.ui.addButton({ id: 'scrapyard.craneMeter', slot: 'chip', label: '', icon: '🧲', modes: M, priority: 6, visible: () => this.active });
  }

  init(): void {
    const m = new Magnet(this.sys.ctx);
    m.init();
    m.mountOverride = () => (this.active && this.tip ? this.mount : null);
    this.magnet = m;
  }

  siteBuilt(s: Site): void {
    this.idle.set(s, { slew: (s.seed % 628) / 100, trolley: 14 });
    this.draw(s, this.idle.get(s)!.slew, 14, true);
  }

  siteGone(s: Site): void {
    if (this.site === s) this.leave();
    this.idle.delete(s);
  }

  // ─────────────────────────────── playable ───────────────────────────────
  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const crane = this;
    const ctx = this.sys.ctx;
    this.playableObj = {
      id: 'scrapyard.crane',
      mode: 'yardcrane',
      enter(h: Handoff) {
        crane.enter(h.position);
      },
      exit(): Handoff {
        const out = crane.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
        crane.leave();
        return out;
      },
      place(h: Handoff) {
        crane.leave();
        crane.enter(h.position);
      },
      handoff: (out: Handoff) => crane.handoff(out),
      get focus() {
        return crane.active ? crane.pivot : null;
      },
      interact() {
        void ctx.control.become('car');
        return true;
      },
      reset() {
        crane.magnet?.setOn(false);
      },
    };
    return this.playableObj;
  }

  /** Car-mode F within 9 m of a crane base. */
  interact(p: THREE.Vector3): boolean {
    for (const s of this.sys.list) {
      if (!s.built || !s.full || !s.layout) continue;
      s.toSite(p.x, p.z, _uv);
      const du = _uv.x - s.layout.crane.u, dv = _uv.y - s.layout.crane.v;
      if (du * du + dv * dv > 81) continue;
      this.prefer = s;
      void this.sys.ctx.control.become('scrapyard.crane');
      return true;
    }
    return false;
  }

  prefer: Site | null = null;

  private enter(at: THREE.Vector3): void {
    let s = this.prefer;
    this.prefer = null;
    if (!s) {
      let bd = 600 * 600;
      for (const x of this.sys.list) {
        if (!x.built || !x.full || !x.layout) continue;
        const d = x.position.distanceToSquared(at);
        if (d < bd) {
          bd = d;
          s = x;
        }
      }
    }
    if (!s || !s.layout) {
      this.sys.ctx.events.emit('toast', { text: 'no scrapyard crane nearby (yard go first)' });
      this.leaveNext = true;
      return;
    }
    const st = this.idle.get(s);
    this.site = s;
    this.slew = st?.slew ?? 0;
    this.trolley = st?.trolley ?? 16;
    this.active = true;
    this.snap = true;
    this.camOff = Math.PI * 0.85;
    this.camPitch = 0.42;
    this.tipPos(s, _p);
    this.prevTip.copy(_p);
    const ctx = this.sys.ctx;
    this.tip = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(_p.x, _p.y, _p.z));
    this.root.position.copy(_p);
    this.mount = {
      body: this.tip, model: { bottomY: 0.1 }, spec: { mass: 80000 }, visual: { root: this.root }, vel: this.vel,
      crashed: false, disposed: false, heading: 0, place: () => undefined,
    } as unknown as Heli;
    const m = this.magnet;
    if (m) {
      m.fitted = true;
      m.setCable(Math.min(14, TIP_Y - 4));
    }
    // the car we came from may block the cab: fine, it waits where it is
    ctx.events.emit('toast', { text: '🧲 YARD CRANE · A/D slew · W/S trolley · V/T winch · M magnet · F out' });
  }

  private leave(): void {
    const ctx = this.sys.ctx;
    const s = this.site;
    if (s) this.idle.set(s, { slew: this.slew, trolley: this.trolley });
    const m = this.magnet;
    if (m) {
      m.detach(true);
      m.fitted = false;
    }
    if (this.tip) ctx.physics.removeBody(this.tip);
    this.tip = null;
    this.mount = null;
    this.active = false;
    this.site = null;
    this.touchUp = this.touchDown = false;
  }

  private handoff(out: Handoff): Handoff {
    const s = this.site;
    if (s && s.layout) {
      // step out at the foot of the crane, on the aisle side
      s.toWorld(s.layout.crane.u, 0.2, s.layout.crane.v + 4, out.position);
      out.yaw = s.yaw + Math.PI;
    }
    out.velocity.set(0, 0, 0);
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  /** LOCAL world point under the trolley (the hook). */
  private tipPos(s: Site, out: THREE.Vector3): THREE.Vector3 {
    const L = s.layout!;
    return s.toWorld(L.crane.u + Math.cos(this.slew) * this.trolley, TIP_Y - 0.8, L.crane.v - Math.sin(this.slew) * this.trolley, out);
  }

  // ─────────────────────────────── per step / frame ───────────────────────────────
  fixedUpdate(dt: number): void {
    const s = this.site;
    if (this.active && s && s.layout && this.tip) {
      const ctx = this.sys.ctx;
      const st = ctx.input.state;
      if (ctx.game.mode === 'yardcrane') {
        this.slew -= (st.moveX || 0) * 0.55 * dt;
        this.trolley = THREE.MathUtils.clamp(this.trolley + (st.moveY || 0) * 7 * dt, 5, JIB - 1.5);
      }
      this.tipPos(s, _p);
      this.vel.subVectors(_p, this.prevTip).multiplyScalar(1 / Math.max(1e-4, dt));
      this.prevTip.copy(_p);
      _t.x = _p.x;
      _t.y = _p.y;
      _t.z = _p.z;
      this.tip.setNextKinematicTranslation(_t);
    }
    this.magnet?.fixedUpdate(dt);
  }

  postStep(): void {
    this.magnet?.postStep();
  }

  update(dt: number, alpha: number): void {
    const ctx = this.sys.ctx;
    if (this.leaveNext) {
      this.leaveNext = false;
      if (ctx.game.mode === 'yardcrane') void ctx.control.become('car');
    }
    const m = this.magnet;
    const s = this.site;
    if (this.active && s && s.layout && m) {
      // input
      if (ctx.game.mode === 'yardcrane') {
        const st = ctx.input.state;
        const up = ctx.input.held('scrapyard.winchUp') || st.down > 0.3 || this.touchUp;
        const down = ctx.input.held('scrapyard.winchDown') || st.up > 0.3 || this.touchDown;
        m.winch = (up ? 1 : 0) - (down ? 1 : 0);
        if (ctx.input.pressed('scrapyard.magnet')) m.toggle();
        this.superCd -= dt;
        if (st.boost && this.superCd <= 0 && m.on) {
          this.superCd = 5;
          m.supercharge();
        }
      }
      this.tipPos(s, _p);
      this.root.position.lerp(_p, 1);
      this.draw(s, this.slew, this.trolley, false);
      this.pullTowers(s, m);
    }
    m?.update(dt, alpha, ctx.engine.realDt);
  }

  /** The magnet (on) right above a tower top pulls the top slab loose. */
  private pullTowers(s: Site, m: Magnet): void {
    if (!m.on || !m.disc || (this.pullT -= this.sys.ctx.engine.realDt) > 0) return;
    this.pullT = 0.2;
    const t = m.disc.translation(_t as RAPIER.Vector);
    s.toSite(t.x, t.z, _uv);
    const H = this.sys.stacks;
    for (let i = 0; i < s.cols.length; i++) {
      const c = s.cols[i];
      if (c.n <= 0 || c.queued) continue;
      if (Math.abs(_uv.x - c.u) > 2.6 || Math.abs(_uv.y - c.v) > 1.6) continue;
      const top = s.y + c.n * 1.1;
      if (t.y - top > 3 || t.y < top - 1.5) continue;
      H.lift(s, i);
      break;
    }
  }

  /** The slewing part of the crane (moving slots 16–26), site frame. */
  draw(s: Site, slew: number, trolley: number, parked: boolean): void {
    const L = s.layout;
    if (!L) return;
    const { u, v } = L.crane;
    const cx = Math.cos(slew), cz = -Math.sin(slew);
    const Y = 0xffc23d, D = 0x34373d;
    s.part(16, u, MAST + 0.4, v, 3.2, 0.8, 3.2, 0, slew, 0, D);
    s.part(17, u + cx * (JIB / 2), MAST + 1.2, v + cz * (JIB / 2), JIB, 1.1, 1.1, 0, slew, 0, Y);
    s.part(18, u - cx * 4.5, MAST + 1.1, v - cz * 4.5, 9, 0.8, 1.4, 0, slew, 0, Y);
    s.part(19, u - cx * 8, MAST + 0.4, v - cz * 8, 2.4, 2.2, 2.4, 0, slew, 0, 0x8a8f96);
    s.part(20, u + cx * 1.2 + cz * 1.7, MAST - 0.6, v + cz * 1.2 - cx * 1.7, 2.2, 2.2, 2.0, 0, slew, 0, 0xfff4e0);
    s.part(21, u, MAST + 3.6, v, 0.7, 5.6, 0.7, 0, slew, 0, Y);
    // pendant line head → jib tip
    const dy = MAST + 1.7 - (MAST + 6.3);
    const len = Math.sqrt(JIB * JIB + dy * dy);
    s.part(22, u + cx * (JIB / 2), MAST + 4, v + cz * (JIB / 2), len, 0.12, 0.12, 0, slew, Math.atan2(dy, JIB), D);
    s.part(23, u + cx * trolley, MAST + 0.35, v + cz * trolley, 1.5, 0.6, 1.5, 0, slew, 0, D);
    if (parked) {
      // the magnet hangs parked a few metres under the trolley
      s.part(24, u + cx * trolley, MAST - 3, v + cz * trolley, 0.08, 6.4, 0.08, 0, 0, 0, 0x1f2126);
      s.part(25, u + cx * trolley, MAST - 6.4, v + cz * trolley, 2.4, 0.5, 2.4, 0, slew, 0, 0x34373f);
    } else {
      s.part(24, 0, -60, 0, 0, 0, 0);
      s.part(25, 0, -60, 0, 0, 0, 0);
    }
  }

  /** The orbit camera around the magnet / trolley (uiUpdate: after the camera rig). */
  camera(realDt: number): void {
    const ctx = this.sys.ctx;
    const s = this.site;
    const m = this.magnet;
    if (!this.active || !s || ctx.game.mode !== 'yardcrane' || ctx.game.state !== 'driving') return;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.camOff -= lx * 0.0045;
      this.camPitch = THREE.MathUtils.clamp(this.camPitch + ly * 0.0035, 0.05, 1.3);
    }
    // look between the trolley and the magnet
    this.tipPos(s, _p);
    if (m?.disc) {
      const t = m.disc.translation(_t as RAPIER.Vector);
      _p.set((_p.x + t.x) / 2, (_p.y + t.y) / 2, (_p.z + t.z) / 2);
    }
    if (this.snap) this.pivot.copy(_p);
    else this.pivot.lerp(_p, 1 - Math.exp(-dt * 4));
    const yaw = s.yaw + Math.PI / 2 - this.slew + this.camOff;
    const dist = 34;
    const cp = Math.cos(this.camPitch);
    _d.set(Math.sin(yaw) * cp, -Math.sin(this.camPitch), Math.cos(yaw) * cp);
    cam.position.copy(this.pivot).addScaledVector(_d, -dist);
    let g = 0;
    try {
      g = ctx.world.groundHeightAt(cam.position.x, cam.position.z);
    } catch {
      /* world */
    }
    if (cam.position.y < g + 2) cam.position.y = g + 2;
    _m.lookAt(cam.position, this.pivot, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    if (Math.abs(cam.fov - 58) > 0.05 || cam.far < CONFIG.camera.far) {
      cam.fov += (58 - cam.fov) * Math.min(1, dt * 3);
      cam.far = Math.max(cam.far, CONFIG.camera.far);
      cam.updateProjectionMatrix();
    }
    this.snap = false;
    ctx.cameraRig.lateUpdate?.();
    if ((this.chipT -= realDt) <= 0 && this.chip && m) {
      this.chipT = 0.25;
      this.chip.setLabel(`${m.on ? 'MAGNET ON' : 'magnet off'} · cable ${Math.round(m.cable)} m · trolley ${Math.round(this.trolley)} m${m.held.length ? ` · ${m.held.length} held` : ''}`);
    }
  }

  originShift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
    this.prevTip.x -= dx;
    this.prevTip.z -= dz;
  }

  dispose(): void {
    this.leave();
    this.magnet?.dispose();
    this.magnet = null;
  }
}
