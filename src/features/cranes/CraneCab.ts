import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import type { Crane } from './Crane';
import type { CraneKind } from './types';
import { CRANES } from './config';

const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _m = new THREE.Matrix4();

export interface CabHost {
  nearest(kind: CraneKind, at: THREE.Vector3, r: number): Crane | null;
  spawn(kind: CraneKind, x: number, z: number, yaw: number): Crane | null;
  groundAt(x: number, z: number): number;
}

/**
 * Y06 · the crane cab: the Playable for both crane kinds (mode 'crane'), the generic input block → the crane's input
 * (A/D slew, W/S boom / trolley, Space / Ctrl cable, Shift pump), V cut / release, F out, its orbit camera (drag /
 * right stick; it turns with the house so "where the camera looks" = where the ball is pumped), touch UP / DOWN /
 * PUMP / CUT buttons and the meter chip.
 */
export class CraneCab {
  crane: Crane | null = null;
  active = false;
  /** Agent `crane go`: the crane the next enter() takes. */
  prefer: Crane | null = null;
  private touchUp = false;
  private touchDown = false;
  private touchPump = false;
  private camOff = 0;
  private camPitch = CRANES.cam.pitch;
  private zoom = 1;
  private readonly pivot = new THREE.Vector3();
  private camSnap = true;
  private shakeAmp = 0;
  private meterT = 0;
  private chip: HudButtonHandle | null = null;
  private readonly focusV = new THREE.Vector3();
  private readonly playables = new Map<CraneKind, Playable>();

  constructor(private ctx: GameContext, private host: CabHost) {
    const M = ['crane'] as const;
    ctx.input.registerAction('cranes.cut', { label: 'Cut the cable / release the load', keys: ['KeyV'], pad: ['SPECIAL2'], touch: 'r4', modes: M });
    ctx.ui.addButton({ id: 'cranes.up', slot: 'r1', label: 'UP', icon: '⤒', modes: M, touchOnly: true, onHold: (on) => (this.touchUp = on) });
    ctx.ui.addButton({ id: 'cranes.down', slot: 'r2', label: 'DOWN', icon: '⤓', modes: M, touchOnly: true, onHold: (on) => (this.touchDown = on) });
    ctx.ui.addButton({ id: 'cranes.pump', slot: 'r3', label: 'PUMP', icon: '〰️', modes: M, touchOnly: true, onHold: (on) => (this.touchPump = on) });
    ctx.ui.addButton({
      id: 'cranes.cut', slot: 'r4', label: 'CUT', icon: '✂️', modes: M, action: 'cranes.cut',
      visible: () => !!this.crane,
    });
    this.chip = ctx.ui.addButton({ id: 'cranes.meter', slot: 'chip', label: '', icon: '🏗️', modes: M, priority: 6, visible: () => this.active && !!this.crane });
    ctx.events.on('cranes.hit', ({ position, impulse }) => {
      const d = ctx.engine.camera.position.distanceTo(position);
      if (this.active && d < 160) this.shakeAmp = Math.max(this.shakeAmp, Math.min(1.4, impulse / 90) * (1 - d / 160));
    });
  }

  playable(kind: CraneKind): Playable {
    let p = this.playables.get(kind);
    if (p) return p;
    const cab = this;
    const ctx = this.ctx;
    p = {
      id: `cranes.${kind}`,
      mode: 'crane',
      enter(h: Handoff) {
        cab.enter(kind, h);
      },
      exit(): Handoff {
        const out = cab.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
        cab.leave();
        return out;
      },
      place(h: Handoff) {
        const c = cab.crane;
        if (c && c.site < 0) {
          c.remove();
          cab.crane = null;
        }
        cab.enter(kind, h);
      },
      handoff(out: Handoff) {
        return cab.handoff(out);
      },
      get focus() {
        return cab.active && cab.crane ? cab.focusV.copy(cab.crane.position) : null;
      },
      explode() {
        cab.crane?.explode?.();
      },
      reset() {
        cab.crane?.restore();
      },
      interact() {
        void ctx.control.become('car');
        return true;
      },
    };
    this.playables.set(kind, p);
    return p;
  }

  private enter(kind: CraneKind, h: Handoff): void {
    let c = this.prefer && this.prefer.kind === kind ? this.prefer : null;
    this.prefer = null;
    c ??= this.host.nearest(kind, h.position, 160);
    if (!c) {
      const ahead = kind === 'tower' ? 26 : 18;
      c = this.host.spawn(kind, h.position.x + Math.sin(h.yaw) * ahead, h.position.z + Math.cos(h.yaw) * ahead, h.yaw);
    }
    if (!c) return;
    // the car we came from may sit where the crane is: it goes
    const v = this.ctx.vehicle;
    if (v.active && v.state.position.distanceTo(c.position) < 7) v.despawn();
    this.crane = c;
    c.operated = true;
    this.active = true;
    this.camOff = 0;
    this.camPitch = CRANES.cam.pitch;
    this.zoom = 1;
    this.camSnap = true;
  }

  private leave(): void {
    const c = this.crane;
    if (c) {
      c.operated = false;
      c.input.slew = c.input.luff = c.input.cable = 0;
      c.input.pump = false;
    }
    this.active = false;
    this.touchUp = this.touchDown = this.touchPump = false;
  }

  handoff(out: Handoff): Handoff {
    const c = this.crane;
    if (c) {
      out.yaw = c.exitPoint(out.position);
      out.position.y = this.host.groundAt(out.position.x, out.position.z);
    }
    out.velocity.set(0, 0, 0);
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  /** A crane was removed: let go of it. */
  forget(c: Crane): void {
    if (this.prefer === c) this.prefer = null;
    if (this.crane === c) {
      this.crane = null;
      if (this.active) void this.ctx.control.become('car');
    }
  }

  /** Per frame while simulating (postCamera slot): input → crane, then the camera. */
  update(realDt: number): void {
    const ctx = this.ctx;
    const c = this.crane;
    if (!this.active || !c || ctx.game.mode !== 'crane') return;
    const st = ctx.input.state;
    const inp = c.input;
    inp.slew = THREE.MathUtils.clamp(st.moveX || 0, -1, 1);
    inp.luff = THREE.MathUtils.clamp(st.moveY || 0, -1, 1);
    inp.cable = (st.up > 0.3 || this.touchUp ? 1 : 0) - (st.down > 0.3 || this.touchDown ? 1 : 0);
    inp.pump = !!st.boost || this.touchPump;
    if (ctx.input.pressed('cranes.cut')) {
      const r = c.primary();
      if (!r.startsWith('error')) ctx.events.emit('toast', { text: r.startsWith('cable cut') ? '✂️ CABLE CUT' : r });
    }
    this.camera(realDt, c);
    if ((this.meterT -= realDt) <= 0 && this.chip) {
      this.meterT = 0.2;
      const s = c.stats();
      const txt = c.kind === 'crawler'
        ? `${s.drive ? 'DRIVE · ' : ''}${s.speed} m/s · top ${s.swing} · cable ${s.cable} m · boom ${s.boomDeg}°`
        : `hook ${s.drop} m · trolley ${s.trolley} m${s.load ? ` · ${s.load}` : ''}`;
      this.chip.setLabel(txt);
    }
  }

  private camera(realDt: number, c: Crane): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.camOff = wrapA(this.camOff - lx * 0.0045);
      this.camPitch = THREE.MathUtils.clamp(this.camPitch + ly * 0.0035, -0.05, 1.3);
    }
    c.camPivot(_p);
    if (this.camSnap) this.pivot.copy(_p);
    else this.pivot.lerp(_p, 1 - Math.exp(-dt * 5));
    const yaw = c.viewYaw() + this.camOff;
    const dist = c.camDist() * this.zoom;
    const cp = Math.cos(this.camPitch);
    _d.set(Math.sin(yaw) * cp, -Math.sin(this.camPitch), Math.cos(yaw) * cp);
    cam.position.copy(this.pivot).addScaledVector(_d, -dist);
    const g = this.host.groundAt(cam.position.x, cam.position.z);
    if (cam.position.y < g + 1.5) cam.position.y = g + 1.5;
    if (this.shakeAmp > 0.001) {
      const a = this.shakeAmp;
      cam.position.x += (Math.random() - 0.5) * a * 1.4;
      cam.position.y += (Math.random() - 0.5) * a * 1.4;
      cam.position.z += (Math.random() - 0.5) * a * 1.4;
      this.shakeAmp *= Math.exp(-dt * 5);
    }
    _m.lookAt(cam.position, this.pivot, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    if (Math.abs(cam.fov - 58) > 0.05 || cam.far < CONFIG.camera.far) {
      cam.fov += (58 - cam.fov) * Math.min(1, dt * 3);
      cam.far = Math.max(cam.far, CONFIG.camera.far);
      cam.updateProjectionMatrix();
    }
    c.input.aim.set(Math.sin(yaw), 0, Math.cos(yaw));
    this.camSnap = false;
    ctx.cameraRig.lateUpdate?.();
  }

  originShift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
  }
}

function wrapA(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}
