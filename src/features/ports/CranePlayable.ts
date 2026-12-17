import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { RAPIER } from '../../core/Physics';
import { CONFIG } from '../../config';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import type { LiveBox } from './Boxes';
import { PORTS } from './config';
import { CRANE_DIM, type GantryCrane } from './Crane';
import type { Port } from './Port';
import type { PortSystem } from './PortSystem';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T5-N03: driving a ship-to-shore gantry crane (generic block: move Y = rails, move X = trolley, up/down = hoist). */
    gantry: true;
  }
}

/**
 * T5-N03 · the playable gantry crane (`ports.crane`, mode 'gantry'): W/S roll the crane along the quay rails (Shift ×4),
 * A/D trolley in / out along the boom, Space / Ctrl hoist, E grab / release (a box, a car, a truck: any dynamic body
 * within reach under the spreader; a yard box is lifted off its stack), Q swing-release (throws the load with the
 * trolley's motion), C (core camera key) toggles cab view / orbit cam, F climbs down the ladder (back into the car).
 * Held loads are velocity-driven toward the spreader each frame (no joints: the physics budget never fights them).
 */

const M = ['gantry'] as const;
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _qq = new THREE.Quaternion();
const _qb = new THREE.Quaternion();

interface Held {
  body: RAPIER_T.RigidBody;
  lb: LiveBox | null;
  /** spreader → body centre drop (m) */
  drop: number;
}

export class CraneCab {
  active = false;
  port: Port | null = null;
  crane: GantryCrane | null = null;
  /** `port crane` / the ladder: the crane the next enter() takes */
  prefer: { port: Port; crane: GantryCrane } | null = null;
  /** the ladder candidate (car / foot next to a crane foot) */
  candidate: { port: Port; crane: GantryCrane } | null = null;
  private held: Held | null = null;
  private view = 0;
  private camMode: unknown = null;
  private camOff = 0;
  private camPitch = 0.42;
  private touchUp = false;
  private touchDown = false;
  private readonly pivot = new THREE.Vector3();
  private snap = true;
  private meterT = 0;
  private chip: HudButtonHandle | null = null;
  private readonly focusV = new THREE.Vector3();
  private readonly lastSpreader = new THREE.Vector3();
  private readonly spreaderVel = new THREE.Vector3();
  private playableObj: Playable | null = null;
  private exitAt = new THREE.Vector3();
  private exitYaw = 0;

  constructor(private ctx: GameContext, private sys: PortSystem) {
    ctx.input.registerAction('ports.grab', { label: 'Gantry crane: grab / release the load', keys: ['KeyE'], pad: ['SPECIAL1'], touch: 'r1', modes: M });
    ctx.input.registerAction('ports.swing', { label: 'Gantry crane: swing release (throw the load)', keys: ['KeyQ'], pad: ['SPECIAL2'], touch: 'r2', modes: M });
    ctx.ui.addButton({ id: 'ports.grab', slot: 'r1', label: 'GRAB', icon: '🪝', modes: M, action: 'ports.grab' });
    ctx.ui.addButton({ id: 'ports.swing', slot: 'r2', label: 'SWING', icon: '↗️', modes: M, action: 'ports.swing', visible: () => !!this.held });
    ctx.ui.addButton({ id: 'ports.up', slot: 'r3', label: 'UP', icon: '▲', modes: M, touchOnly: true, onHold: (on) => (this.touchUp = on) });
    ctx.ui.addButton({ id: 'ports.down', slot: 'r4', label: 'DOWN', icon: '▼', modes: M, touchOnly: true, onHold: (on) => (this.touchDown = on) });
    this.chip = ctx.ui.addButton({ id: 'ports.meter', slot: 'chip', label: '', icon: '🏗️', modes: M, priority: 6, visible: () => this.active && !!this.crane });
    ctx.ui.addButton({
      id: 'ports.board', slot: 'context', label: 'CRANE', icon: '🏗️', modes: ['car', 'foot'], priority: 5,
      visible: () => !!this.candidate,
      onPress: () => void this.boardCandidate(),
    });
  }

  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const cab = this;
    const ctx = this.ctx;
    this.playableObj = {
      id: 'ports.crane',
      mode: 'gantry',
      enter(h: Handoff) {
        cab.enter(h);
      },
      exit(): Handoff {
        const out = cab.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
        cab.leave();
        return out;
      },
      place(h: Handoff) {
        cab.leave();
        cab.enter(h);
      },
      handoff(out: Handoff) {
        return cab.handoff(out);
      },
      get focus() {
        return cab.active && cab.crane ? cab.focusV : null;
      },
      explode() {
        // X in the cab: the legs give way, you ride it down
        const c = cab.crane;
        if (c && c.up) c.topple(c.next ? 1 : -1, PORTS.crane.omega0 + 0.1);
      },
      reset() {
        const c = cab.crane;
        if (c && !c.up) {
          c.restore();
          c.setCarrying(false);
        }
      },
      interact() {
        void ctx.control.become('car');
        return true;
      },
    };
    return this.playableObj;
  }

  private pick(at: THREE.Vector3): { port: Port; crane: GantryCrane } | null {
    let best: { port: Port; crane: GantryCrane } | null = null;
    let bd = Infinity;
    for (const port of this.sys.ports.values()) {
      if (!port.built) continue;
      for (const c of port.cranes) {
        if (!c.up) continue;
        c.base(_p);
        const d = _p.distanceTo(at);
        if (d < bd) {
          bd = d;
          best = { port, crane: c };
        }
      }
    }
    return best;
  }

  private enter(h: Handoff): void {
    const pick = this.prefer ?? this.pick(h.position);
    this.prefer = null;
    if (!pick) {
      this.ctx.events.emit('toast', { text: '🏗️ no gantry crane standing near you (port go nearest first)', ms: 2200 });
      return;
    }
    this.port = pick.port;
    this.crane = pick.crane;
    this.crane.operated = true;
    this.crane.setCarrying(false);
    this.active = true;
    this.snap = true;
    this.view = 0;
    this.camOff = 0;
    this.camPitch = 0.42;
    this.camMode = this.ctx.cameraRig.mode;
    this.crane.spreaderMatrix(_m);
    this.lastSpreader.setFromMatrixPosition(_m);
    this.focusV.copy(this.lastSpreader);
    // the car we came in goes (it would sit in the crane's legs)
    const v = this.ctx.vehicle;
    if (v.active) {
      this.crane.base(_p);
      if (v.state.position.distanceTo(_p) < 26) v.despawn();
    }
    this.ctx.events.emit('toast', { text: '🏗️ in the cab · W/S rails · A/D trolley · Space/Ctrl hoist · E grab · Q swing · F out', ms: 3200 });
  }

  private leave(): void {
    this.release(false);
    const c = this.crane;
    if (c) {
      // ladder spot: the landward leg on the far side of the quay
      c.toWorld(CRANE_DIM.LEG_X + 4, 0.5, CRANE_DIM.LEG_Z + 6, this.exitAt);
      c.toWorld(CRANE_DIM.LEG_X + 4, 0.5, CRANE_DIM.LEG_Z + 30, _p);
      this.exitYaw = Math.atan2(_p.x - this.exitAt.x, _p.z - this.exitAt.z);
      c.operated = false;
    }
    this.active = false;
    this.touchUp = this.touchDown = false;
  }

  handoff(out: Handoff): Handoff {
    const c = this.crane;
    if (c) {
      if (this.active) {
        c.toWorld(CRANE_DIM.LEG_X + 4, 0.5, CRANE_DIM.LEG_Z + 6, this.exitAt);
        c.toWorld(CRANE_DIM.LEG_X + 4, 0.5, CRANE_DIM.LEG_Z + 30, _p);
        this.exitYaw = Math.atan2(_p.x - this.exitAt.x, _p.z - this.exitAt.z);
      }
      out.position.copy(this.exitAt);
      out.position.y = this.ctx.world.groundHeightAt(this.exitAt.x, this.exitAt.z) + 0.3;
      out.yaw = this.exitYaw;
    }
    out.velocity.set(0, 0, 0);
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  /** A port unloaded / a crane removed under us: get out. */
  forget(port: Port): void {
    if (this.prefer?.port === port) this.prefer = null;
    if (this.candidate?.port === port) this.candidate = null;
    if (this.port !== port) return;
    this.release(false);
    this.port = null;
    this.crane = null;
    if (this.active) {
      this.active = false;
      void this.ctx.control.become('car');
    }
  }

  async boardCandidate(): Promise<boolean> {
    const c = this.candidate;
    if (!c) return false;
    this.prefer = c;
    const r = await this.ctx.control.become('ports.crane');
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: r.replace(/^error:\s*/, '⚠️ '), ms: 2200 });
    return true;
  }

  /** 4 Hz in car / foot: are we at a crane foot? */
  scanCandidate(): void {
    this.candidate = null;
    const ctx = this.ctx;
    const mode = ctx.game.mode as string;
    if ((mode !== 'car' && mode !== 'foot') || ctx.game.state !== 'driving') return;
    const f = ctx.control.active.focus;
    if (!f) return;
    for (const port of this.sys.ports.values()) {
      if (!port.built || port.dist > 1500) continue;
      for (const c of port.cranes) {
        if (!c.up) continue;
        c.base(_p);
        const dx = f.x - _p.x, dz = f.z - _p.z;
        if (dx * dx + dz * dz < 26 * 26 && Math.abs(f.y - _p.y) < 6) {
          this.candidate = { port, crane: c };
          return;
        }
      }
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, rdt: number): void {
    const ctx = this.ctx;
    const c = this.crane;
    if (!this.active || !c || (ctx.game.mode as string) !== 'gantry') return;
    if (!c.up && c.state === 2 && c.omega === 0) {
      // it went over with you in it
      this.release(false);
    }
    const st = ctx.input.state;
    const G = PORTS.gantry;
    const k = Math.min(0.1, Math.max(0, dt));
    if (c.up) {
      // rails (never through the neighbours)
      const sp = G.rail * (st.boost ? G.railBoost : 1);
      let du = c.du + (st.moveY || 0) * sp * k;
      du = Math.max(-G.railRange, Math.min(G.railRange, du));
      const uNew = c.u + du;
      if (c.prev && uNew < c.prev.uNow + 32) du = c.prev.uNow + 32 - c.u;
      if (c.next && uNew > c.next.uNow - 32) du = c.next.uNow - 32 - c.u;
      const port = this.port!;
      du = Math.max(-port.P.L / 2 + 15 - c.u, Math.min(port.P.L / 2 - 15 - c.u, du));
      c.moveTo(du);
      // trolley (D = out over the water) + hoist
      const tz = c.trolleyZ - (st.moveX || 0) * G.trolley * k;
      c.trolleyZ = Math.max(CRANE_DIM.BOOM_TIP + 4, Math.min(CRANE_DIM.BOOM_BACK - 6, tz));
      const hoist = (st.up > 0.3 || this.touchUp ? 1 : 0) - (st.down > 0.3 || this.touchDown ? 1 : 0);
      c.hoistY = Math.max(-2, Math.min(CRANE_DIM.BOOM_Y - 6, c.hoistY + hoist * G.hoist * k * (st.boost ? 2 : 1)));
      c.dirty = true;
    }
    c.spreaderMatrix(_m);
    _p.setFromMatrixPosition(_m);
    if (k > 0) {
      _v.subVectors(_p, this.lastSpreader).divideScalar(k);
      this.spreaderVel.lerp(_v, Math.min(1, k * 10));
    }
    this.lastSpreader.copy(_p);
    this.focusV.copy(_p);
    if (ctx.input.pressed('ports.grab')) this.grabOrRelease();
    if (ctx.input.pressed('ports.swing')) this.release(true);
    this.carry(k);
    // C (core camera key) cycles the rig: we follow it as a cab / orbit toggle
    if (ctx.cameraRig.mode !== this.camMode) {
      this.camMode = ctx.cameraRig.mode;
      this.view = 1 - this.view;
      this.snap = true;
    }
    this.camera(rdt, c);
    if ((this.meterT -= rdt) <= 0 && this.chip) {
      this.meterT = 0.2;
      const over = c.trolleyZ < -19 ? 'over the water' : 'over the quay';
      const load = this.held ? (this.held.lb ? `${Math.round(this.held.lb.mass)} t box` : `${Math.round(this.held.body.mass() / 1000)} t`) : 'empty';
      this.chip.setLabel(`rail ${c.du >= 0 ? '+' : ''}${Math.round(c.du)} m · trolley ${Math.round(-c.trolleyZ)} m ${over} · hook ${Math.round(c.hoistY)} m · ${load}`);
    }
  }

  private grabOrRelease(): void {
    if (this.held) {
      this.release(false);
      return;
    }
    const c = this.crane!;
    const port = this.port!;
    c.spreaderMatrix(_m);
    _p.setFromMatrixPosition(_m);
    const reach = PORTS.gantry.grabR;
    // 1) a live box under the spreader
    const boxes = this.sys.boxes;
    let best: LiveBox | null = null;
    let bd = reach + 3;
    if (boxes) {
      for (const lb of boxes.list) {
        if (!lb.body) continue;
        lb.body.translation(_q);
        const d = Math.abs(_q.x - _p.x) + Math.abs(_q.z - _p.z) * 0.3 + Math.max(0, _p.y - (_q.y + lb.hy) - 0.4);
        if (d < bd) {
          bd = d;
          best = lb;
        }
      }
    }
    if (!best) {
      // 2) the top of a stack under it
      const col = port.columnAt(_p.x, _p.z);
      if (col >= 0 && port.colTop[col] > 0 && _p.y - port.columnTopY(col) < reach + 0.5 && _p.y > port.columnTopY(col) - 1.5) best = port.promoteTop(col);
    }
    if (best && best.body) {
      best.held = true;
      this.held = { body: best.body, lb: best, drop: best.hy + 0.4 };
      this.ctx.events.emit('toast', { text: `🪝 locked: a ${Math.round(best.mass)} t container`, ms: 1200 });
      this.sys.sound.clang(_p, 0.6);
      return;
    }
    // 3) any dynamic body (a car, a truck, a wreck) within reach below
    let hit: RAPIER_T.RigidBody | null = null;
    try {
      const ball = new RAPIER.Ball(reach);
      _q.set(_p.x, _p.y - reach, _p.z);
      this.ctx.physics.world.intersectionsWithShape(_q, { x: 0, y: 0, z: 0, w: 1 }, ball, (col) => {
        const b = col.parent();
        if (b && b.isDynamic() && b.mass() < 200000) {
          hit = b;
          return false;
        }
        return true;
      });
    } catch {
      hit = null;
    }
    const hb = hit as RAPIER_T.RigidBody | null;
    if (hb) {
      hb.wakeUp();
      hb.translation(_q);
      this.held = { body: hb, lb: null, drop: Math.max(1.2, Math.min(4, _p.y - _q.y)) };
      this.ctx.events.emit('toast', { text: `🪝 locked: ${Math.round(hb.mass() / 1000)} t`, ms: 1200 });
      this.sys.sound.clang(_p, 0.6);
      return;
    }
    this.ctx.events.emit('toast', { text: '🪝 nothing under the spreader (lower it onto a box: Ctrl / ▼)', ms: 1400 });
  }

  /** Let go: swing = throw with the trolley / rail motion, ×4 (a 30 t box flies into the ship). */
  private release(swing: boolean): void {
    const h = this.held;
    if (!h) return;
    this.held = null;
    if (h.lb) h.lb.held = false;
    try {
      if (this.ctx.physics.world.getRigidBody(h.body.handle)) {
        _v.copy(this.spreaderVel);
        if (swing) _v.multiplyScalar(4).add(_w.set(0, 3, 0));
        h.body.setLinvel(_v, true);
      }
    } catch {
      /* gone */
    }
    if (swing) this.ctx.events.emit('toast', { text: '↗️ swing release!', ms: 900 });
  }

  /** Drive the held body to the spreader (velocity control, rotation follows the crane for boxes). */
  private carry(dt: number): void {
    const h = this.held;
    if (!h || dt <= 0) return;
    const b = h.body;
    try {
      if (!this.ctx.physics.world.getRigidBody(b.handle)) {
        this.held = null;
        return;
      }
    } catch {
      this.held = null;
      return;
    }
    const c = this.crane!;
    c.spreaderMatrix(_m);
    _p.setFromMatrixPosition(_m);
    _p.y -= h.drop;
    b.translation(_q);
    _v.subVectors(_p, _q).multiplyScalar(6).add(this.spreaderVel);
    const L = _v.length();
    if (L > 30) _v.multiplyScalar(30 / L);
    b.setLinvel(_v, true);
    if (h.lb) {
      _qq.setFromRotationMatrix(_m);
      b.rotation(_qb);
      _qb.slerp(_qq, Math.min(1, dt * 4));
      b.setRotation(_qb, true);
      b.setAngvel(_w.set(0, 0, 0), true);
    } else {
      b.angvel(_w);
      b.setAngvel(_w.multiplyScalar(0.9), true);
    }
  }

  private camera(rdt: number, c: GantryCrane): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, rdt));
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.camOff = Math.atan2(Math.sin(this.camOff - lx * 0.0045), Math.cos(this.camOff - lx * 0.0045));
      this.camPitch = THREE.MathUtils.clamp(this.camPitch + ly * 0.0035, -0.3, 1.4);
    }
    c.spreaderMatrix(_m);
    _p.setFromMatrixPosition(_m);
    if (this.snap) this.pivot.copy(_p);
    else this.pivot.lerp(_p, 1 - Math.exp(-dt * 6));
    const yawF = this.port!.P.yaw + Math.PI;
    if (this.view === 0) {
      // the cab under the trolley, looking down at the spreader
      c.toWorld(3.6, CRANE_DIM.BOOM_Y - 5.4, c.trolleyZ - 0.9, cam.position);
      const yaw = yawF + Math.PI + this.camOff;
      const pitch = 0.9 + this.camPitch * 0.4;
      _q.set(Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
      _w.copy(cam.position).add(_q);
      _m.lookAt(cam.position, _w, UP);
    } else {
      const yaw = yawF + Math.PI * 0.75 + this.camOff;
      const dist = 80;
      const cp = Math.cos(this.camPitch);
      _q.set(Math.sin(yaw) * cp, -Math.sin(this.camPitch), Math.cos(yaw) * cp);
      cam.position.copy(this.pivot).addScaledVector(_q, -dist);
      const g = ctx.world.groundHeightAt(cam.position.x, cam.position.z);
      if (cam.position.y < Math.max(g, 0) + 2) cam.position.y = Math.max(g, 0) + 2;
      _m.lookAt(cam.position, this.pivot, UP);
    }
    cam.quaternion.setFromRotationMatrix(_m);
    if (Math.abs(cam.fov - 60) > 0.05 || cam.far < CONFIG.camera.far) {
      cam.fov += (60 - cam.fov) * Math.min(1, dt * 3);
      cam.far = Math.max(cam.far, CONFIG.camera.far);
      cam.updateProjectionMatrix();
    }
    this.snap = false;
    ctx.cameraRig.lateUpdate?.();
  }

  originShift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
    this.lastSpreader.x -= dx;
    this.lastSpreader.z -= dz;
    this.focusV.x -= dx;
    this.focusV.z -= dz;
    this.exitAt.x -= dx;
    this.exitAt.z -= dz;
  }
}
