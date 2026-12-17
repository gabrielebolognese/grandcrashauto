import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import type { Weapons } from '../weapons/Weapons';
import type { WeaponDef, WeaponFireContext, WeaponHost } from '../weapons/types';
import { SCFG } from './config';
import type { Battery } from './Flak';
import type { Light } from './Lights';
import type { Raid } from './Raid';
import { PLAYER_KEY, type RaidTarget } from './targets';

/**
 * T7-N09 · THE FLAK GUN (playable `searchlight.flak`, mode 'flak'). In a raid you take over the nearest quad 40 mm
 * battery; outside one a gun is set up on the nearest roof / open ground. Mouse (pointer lock) / right stick / drag
 * aims, LMB / J fires (X01 FIRE), RMB / I zooms (X01 ALT), wheel switches 40 mm quad ↔ 88 mm heavy, T = your own
 * searchlight (it follows your aim), G = fuse band (short / medium / long altitude), C = gunner · over the shoulder ·
 * watch the target, F = leave. The sight computes the lead: a ring sits where your shells will meet the nearest
 * plane in front of you (green when you are on it). Shells are simulated (≤ 96): gravity, drag, proximity fuse
 * (18 m / 30 m from a plane), altitude fuse (the band), ground impact; bursts go through the raid's flak (puff, crack,
 * damage to planes and balloons).
 */
const DEG = Math.PI / 180;
const CAP = 96;
const FUSE_NAME = ['SHORT', 'MEDIUM', 'LONG'];
type View = 'gunner' | 'shoulder' | 'watch';
const VIEWS: View[] = ['gunner', 'shoulder', 'watch'];

const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _q2 = new THREE.Quaternion();

export class FlakGun {
  gx = 0;
  gy = 0;
  gz = 0;
  yaw = 0;
  pitch = 0.6;
  zoom = 0;
  fuse = 1;
  view: View = 'gunner';
  lampOn = true;
  private battery: Battery | null = null;
  private ownBattery = false;
  private lamp: Light | null = null;
  private on = false;
  private playableObj: Playable | null = null;
  readonly host: WeaponHost;
  private obj = new THREE.Object3D();
  /** Shells: x y z vx vy vz age heavy (LOCAL). */
  private S = new Float32Array(CAP * 8);
  private ns = 0;
  private barrel = 0;
  private altPrev = false;
  private rigMode = '';
  private lens = { fov: 0, far: 0, near: 0 };
  private saved = { fov: 60, far: 2000, near: 0.3 };
  private ptrLocked = false;
  private sight: HTMLDivElement | null = null;
  private lead: HTMLDivElement | null = null;
  private hud: HTMLDivElement | null = null;
  private hudText = '';
  private leadKey = 0;
  private leadOn = false;
  /** Where Become put the gun (ABSOLUTE), set by become(). */
  private pending: { ax: number; az: number } | null = null;
  private agentAim: RaidTarget | null = null;
  private ready = false;
  shots = 0;
  hits = 0;
  private flashT = 0;
  private flashBig = false;
  private flashP = new THREE.Vector3();
  private onMouse = (e: MouseEvent) => this.mouseDown(e);
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext, private raid: Raid) {
    const M = ['flak'] as const;
    const inp = ctx.input;
    inp.registerAction('searchlight.lamp', { label: 'Flak gun: your searchlight on / off', keys: ['KeyT'], pad: ['SPECIAL1'], modes: ['flak'] });
    inp.registerAction('searchlight.fuse', { label: 'Flak gun: fuse band (short · medium · long)', keys: ['KeyG'], pad: ['SPECIAL2'], modes: ['flak'] });
    ctx.ui.addButton({ id: 'searchlight.lamp', slot: 'r1', label: 'LAMP', icon: '🔦', modes: M, action: 'searchlight.lamp', active: () => this.lampOn });
    ctx.ui.addButton({ id: 'searchlight.fuse', slot: 'r2', label: 'FUSE', icon: '⏱', modes: M, action: 'searchlight.fuse' });
    ctx.ui.setMoveStick?.('flak', false);
    ctx.ui.setModeCard('flak', () => {
      if (!this.on) return null;
      const heavy = ctx.weapons?.current?.id === 'searchlight.flak88';
      return { big: heavy ? '88' : '40', unit: 'mm', line: `FUSE ${FUSE_NAME[this.fuse]} · ${Math.round(SCFG.fuseBands[this.fuse] / 100) / 10} km`, meter: this.raid.active ? this.raid.flak.alive / Math.max(1, this.raid.flak.batteries.length) : 1 };
    });
    this.host = {
      id: 'player.flak', kind: 'turret', team: 'player', object: this.obj, aim: 'camera',
      mounts: [{ name: 'gun1', local: new THREE.Vector3(0, 1.4, 3.6), dir: new THREE.Vector3(0, 0, 1) }],
      velocity: (out) => out.set(0, 0, 0),
    };
  }

  init(): void {
    this.raid.onRebuilt = () => {
      if (!this.on) return;
      // the old battery / lamp went with the old emplacements
      this.battery = null;
      this.ownBattery = false;
      this.lamp = null;
      this.setup(this.gx, this.gz);
    };
    const g = document.createElement('div');
    g.className = 'sl-sight keep';
    const ring = document.createElement('div');
    ring.className = 'sl-ring';
    g.appendChild(ring);
    for (const [x, y, r] of [[0, -74, 0], [0, 60, 0]] as const) {
      const t = document.createElement('div');
      t.className = 'sl-tick';
      t.style.left = `${x}px`;
      t.style.top = `${y}px`;
      t.style.transform = `rotate(${r}deg)`;
      g.appendChild(t);
    }
    document.body.appendChild(g);
    this.sight = g;
    const l = document.createElement('div');
    l.className = 'sl-lead keep';
    document.body.appendChild(l);
    this.lead = l;
    const h = document.createElement('div');
    h.className = 'sl-gunhud keep';
    document.body.appendChild(h);
    this.hud = h;
    document.addEventListener('mousedown', this.onMouse, true);
    this.offs.push(
      () => document.removeEventListener('mousedown', this.onMouse, true),
      this.ctx.events.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
    );
  }

  /** X01 registrations (X01 inits after this feature). */
  ensure(): void {
    if (this.ready) return;
    const w = this.ctx.weapons as unknown as Weapons | undefined;
    if (!w) return;
    this.ready = true;
    for (const d of this.defs()) w.registerWeapon(d);
    w.registerHostProvider('flak', () => (this.on && (this.ctx.game.mode as string) === 'flak' ? this.host : null));
    if (w.addRenderHook) this.offs.push(w.addRenderHook((t) => this.renderShells(t)));
  }

  private defs(): WeaponDef[] {
    const altText = () => (this.zoom ? 'WIDE' : 'ZOOM');
    return [
      {
        id: 'searchlight.quad40', name: 'Quad 40 mm', icon: '⁘', hosts: ['turret'], category: 'gun',
        fire: { mode: 'auto', rate: 7, spreadRad: 0.25 * DEG }, alt: 'mark', altText, mag: 16, reloadS: 1.4,
        projectile: { kind: 'ballistic', speed: SCFG.gunV40, gravity: 1, life: 12, model: 'bullet' },
        hit: { kind: 'explosion', radius: SCFG.reach40, impulse: 4000, fx: 'small', dp: 120 },
        color: 0xffb060, sound: 'none', custom: (w) => this.fire(w, false),
        blurb: 'Four barrels, clip after clip of 40 mm: tracer streams and a wall of bursts at the fuse height.',
      },
      {
        id: 'searchlight.flak88', name: '88 mm heavy', icon: '⬤', hosts: ['turret'], category: 'gun',
        fire: { mode: 'semi', rate: 0.5, spreadRad: 0.05 * DEG }, alt: 'mark', altText, mag: 1, reloadS: 2,
        projectile: { kind: 'ballistic', speed: SCFG.gunV88, gravity: 1, life: 14, model: 'bullet' },
        hit: { kind: 'explosion', radius: SCFG.reach88, impulse: 9000, fx: 'medium', dp: 400 },
        color: 0xffe0b0, sound: 'none', custom: (w) => this.fire(w, true),
        blurb: 'One heavy shell every 2 s: a 45 m burst that takes an engine off.',
      },
    ];
  }

  get active(): boolean {
    return this.on && (this.ctx.game.mode as string) === 'flak';
  }

  // ───────────────────────────── playable ─────────────────────────────
  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const self = this;
    const pl: Playable = {
      id: 'searchlight.flak',
      mode: 'flak',
      enter: (h) => self.enter(h),
      exit: () => self.exit(),
      place: (h) => {
        const o = self.ctx.origin.offset;
        self.pending = { ax: h.position.x + o.x, az: h.position.z + o.z };
        self.release();
        self.setup(h.position.x, h.position.z);
      },
      handoff: (out) => self.handoff(out),
      get focus() {
        return self.on ? _focus.set(self.gx, self.gy, self.gz) : null;
      },
      explode: () => self.explode(),
      reset: () => {
        self.pitch = 0.7;
        self.ns = 0;
      },
      interact: () => {
        void self.ctx.control.become('foot');
        return true;
      },
    };
    this.playableObj = pl;
    return pl;
  }

  /** Become the gun at ABSOLUTE (ax, az) (default: where you are). */
  become(ax?: number, az?: number): Promise<string> {
    this.pending = ax !== undefined && az !== undefined ? { ax, az } : null;
    return this.ctx.control.become('searchlight.flak');
  }

  private enter(h: Handoff): void {
    this.ensure();
    const o = this.ctx.origin.offset;
    const P = this.pending;
    this.pending = null;
    const x = P ? P.ax - o.x : h.position.x, z = P ? P.az - o.z : h.position.z;
    this.setup(x, z);
    const cam = this.ctx.engine.camera;
    this.saved.fov = cam.fov;
    this.saved.far = cam.far;
    this.saved.near = cam.near;
    this.lens.fov = 0;
    this.view = 'gunner';
    this.rigMode = this.ctx.cameraRig.mode;
    this.yaw = h.yaw;
    this.pitch = 0.62;
    this.lampOn = (this.ctx.env.nightFactor ?? 0) > 0.3;
    this.ctx.weapons?.setLoadout('turret', ['searchlight.quad40', 'searchlight.flak88']);
    this.ctx.weapons?.select('searchlight.quad40');
    this.ctx.events.emit('perf.prewarm', { key: 'searchlight' });
    this.ctx.events.emit('toast', { text: '💥 Flak gun · mouse aim (click to capture) · LMB fire · RMB zoom · wheel 40 / 88 mm · T lamp · G fuse · C view · F leave', ms: 4200 });
  }

  /** Take the nearest battery of a raid, else set one up here (LOCAL x z). */
  private setup(x: number, z: number): void {
    const ctx = this.ctx;
    const F = this.raid.flak;
    let best: Battery | null = null, bd = 3000 * 3000;
    if (this.raid.active) {
      for (const b of F.batteries) {
        if (b.dead || b.heavy || b.manned) continue;
        const d = (b.x - x) ** 2 + (b.z - z) ** 2;
        if (d < bd) {
          bd = d;
          best = b;
        }
      }
    }
    if (best) {
      this.battery = best;
      this.ownBattery = false;
    } else {
      // the nearest roof within 80 m, else the ground here
      let y = 0;
      try {
        y = ctx.world.groundHeightAt(x, z);
      } catch {
        y = 0;
      }
      let bx = x, bz = z, top = -1;
      for (const b of ctx.world?.data?.buildings ?? []) {
        const d = (b.x - x) ** 2 + (b.z - z) ** 2;
        if (d > 80 * 80 || b.h < 6 || b.y + b.h <= top) continue;
        top = b.y + b.h;
        bx = b.x;
        bz = b.z;
      }
      if (top > 0) {
        x = bx;
        z = bz;
        y = top;
      }
      this.battery = F.addBattery(x, Number.isFinite(y) ? y : 0, z, false);
      this.ownBattery = !!this.battery;
    }
    const b = this.battery;
    this.gx = b ? b.x : x;
    this.gy = b ? b.y : 0;
    this.gz = b ? b.z : z;
    if (b) b.manned = true;
    F.manned = true;
    this.lamp = this.raid.lights.addLight(this.gx + 3.2, this.gy, this.gz + 1.5);
    this.on = true;
    this.raid.gunAt = this;
  }

  /** Give the battery back / take our own gun and lamp away. */
  private release(): void {
    const F = this.raid.flak;
    if (this.battery) {
      this.battery.manned = false;
      if (this.ownBattery) F.removeBattery(this.battery);
    }
    F.manned = false;
    this.battery = null;
    this.ownBattery = false;
    if (this.lamp) this.raid.lights.removeLight(this.lamp);
    this.lamp = null;
  }

  private exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    this.release();
    this.on = false;
    this.raid.gunAt = null;
    this.ns = 0;
    this.ctx.weapons?.trigger(false);
    this.agentAim = null;
    this.showDom(false);
    this.ctx.ui.setReticle({ kind: 'none' });
    if (this.ptrLocked && document.pointerLockElement) document.exitPointerLock?.();
    this.ptrLocked = false;
    const cam = this.ctx.engine.camera;
    cam.fov = this.saved.fov;
    cam.far = this.saved.far;
    cam.near = this.saved.near;
    cam.updateProjectionMatrix();
    return out;
  }

  private handoff(out: Handoff): Handoff {
    out.position.set(this.gx + Math.sin(this.yaw + 2.4) * 3, this.gy + 0.2, this.gz + Math.cos(this.yaw + 2.4) * 3);
    out.velocity.set(0, 0, 0);
    out.yaw = this.yaw;
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  private explode(): void {
    const ctx = this.ctx;
    _p.set(this.gx, this.gy + 1, this.gz);
    ctx.fx.blast?.({ position: _p, tier: 'medium', radius: 12, impulse: 14, source: 'searchlight.gun' });
    if (this.battery) this.battery.dead = true;
    this.raid.flak.writeMesh();
    void ctx.control.become('foot');
  }

  private shift(dx: number, dz: number): void {
    this.gx -= dx;
    this.gz -= dz;
    for (let i = 0; i < this.ns; i++) {
      this.S[i * 8] -= dx;
      this.S[i * 8 + 2] -= dz;
    }
  }

  private mouseDown(e: MouseEvent): void {
    if (!this.active || this.ctx.game.state !== 'driving') return;
    const canvas = this.ctx.engine.renderer.domElement;
    if (e.target !== canvas || document.pointerLockElement || this.ctx.quality.isMobile) return;
    try {
      const p = canvas.requestPointerLock?.() as unknown as Promise<void> | undefined;
      p?.catch?.(() => undefined);
      this.ptrLocked = true;
    } catch {
      /* not allowed */
    }
  }

  // ───────────────────────────── fire ─────────────────────────────
  private fire(w: WeaponFireContext, heavy: boolean): void {
    if (!this.on) return;
    const i = this.ns < CAP ? this.ns++ : (this.shots % CAP);
    const S = this.S;
    const o = i * 8;
    // muzzle: the barrel pair side by side
    const b = this.barrel++ & 3;
    const rx = -Math.cos(this.yaw), rz = Math.sin(this.yaw);
    const off = heavy ? 0 : (b < 2 ? -0.45 : 0.45) + (b & 1 ? 0.12 : -0.12);
    _d.copy(w.dir);
    const v = heavy ? SCFG.gunV88 : SCFG.gunV40;
    S[o] = this.gx + rx * off + _d.x * 3.6;
    S[o + 1] = this.gy + 1.5 + _d.y * 3.6;
    S[o + 2] = this.gz + rz * off + _d.z * 3.6;
    S[o + 3] = _d.x * v;
    S[o + 4] = _d.y * v;
    S[o + 5] = _d.z * v;
    S[o + 6] = 0;
    S[o + 7] = heavy ? 1 : 0;
    this.shots++;
    if (this.battery) this.battery.recoil = 1;
    this.raid.sound.gun(4, heavy);
    this.ctx.cameraRig.shake(heavy ? 0.25 : 0.06, heavy ? 0.3 : 0.1);
    _p.set(S[o], S[o + 1], S[o + 2]);
    this.flashT = heavy ? 0.12 : 0.06;
    this.flashBig = heavy;
    this.flashP.copy(_p);
    if (heavy) this.ctx.fx.flash?.(_p.x, _p.y, _p.z, 2.5, 28, 40);
    this.ctx.events.emit('weaponFired', { weapon: heavy ? 'searchlight.flak88' : 'searchlight.quad40', host: 'turret', position: _p, dir: _d, team: 'player' });
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    this.ensure();
    this.stepShells(dt);
    if (!this.active) {
      if (this.sight && this.sight.style.display !== 'none') this.showDom(false);
      return;
    }
    const ctx = this.ctx;
    const inp = ctx.input;
    const st = inp.state;
    // aim: look deltas (mouse / right stick / drag) + the move block (WASD / left stick)
    const k = SCFG.mouseK * (this.zoom ? 0.3 : 1);
    this.yaw -= (st.lookX || 0) * k;
    this.pitch -= (st.lookY || 0) * k;
    this.yaw -= (st.moveX || 0) * SCFG.stickK * dt * (this.zoom ? 0.35 : 1);
    this.pitch += (st.moveY || 0) * SCFG.stickK * dt * (this.zoom ? 0.35 : 1);
    this.refreshAgent();
    if (this.agentAim) this.aimAt(this.agentAim, dt);
    this.pitch = THREE.MathUtils.clamp(this.pitch, 2 * DEG, 88 * DEG);
    if (inp.pressed('searchlight.lamp')) {
      this.lampOn = !this.lampOn;
      ctx.events.emit('toast', { text: this.lampOn ? '🔦 Lamp on' : '🔦 Lamp off', ms: 800 });
    }
    if (inp.pressed('searchlight.fuse')) {
      this.fuse = (this.fuse + 1) % 3;
      ctx.events.emit('toast', { text: `⏱ Fuse ${FUSE_NAME[this.fuse]} · bursts at ${SCFG.fuseBands[this.fuse]} m`, ms: 1000 });
    }
    const W = ctx.weapons as unknown as Weapons | undefined;
    const alt = !!W?.altHeld?.();
    if (alt && !this.altPrev) this.zoom = this.zoom ? 0 : 1;
    this.altPrev = alt;
    // C (core camera key): the rig cycles its own mode → our next view
    const rm = ctx.cameraRig.mode;
    if (rm !== this.rigMode) {
      this.rigMode = rm;
      this.view = VIEWS[(VIEWS.indexOf(this.view) + 1) % VIEWS.length];
      ctx.events.emit('toast', { text: `🎥 ${this.view === 'gunner' ? 'Gunner' : this.view === 'shoulder' ? 'Over the shoulder' : 'Watch the target'}`, ms: 900 });
    }
    // the gun + the lamp follow the aim
    const cp = Math.cos(this.pitch);
    _d.set(cp * Math.sin(this.yaw), Math.sin(this.pitch), cp * Math.cos(this.yaw));
    const b = this.battery;
    if (b) {
      b.yaw = this.yaw;
      b.pitch = this.pitch;
    }
    const L = this.lamp;
    if (L) {
      L.want = this.lampOn;
      L.mode = 2;
      L.mx = _d.x;
      L.my = _d.y;
      L.mz = _d.z;
    }
    this.obj.position.set(this.gx, this.gy, this.gz);
    this.obj.rotation.set(-this.pitch, this.yaw, 0, 'YXZ');
    this.obj.updateMatrixWorld(true);
  }

  private aimAt(t: RaidTarget, dt: number): void {
    const lead = this.leadPoint(t, _v);
    const dx = lead.x - this.gx, dy = lead.y - this.gy - 1.5, dz = lead.z - this.gz;
    const wy = Math.atan2(dx, dz), wp = Math.atan2(dy, Math.sqrt(dx * dx + dz * dz));
    const k = Math.min(1, dt * 6);
    let e = wy - this.yaw;
    e = Math.atan2(Math.sin(e), Math.cos(e));
    this.yaw += e * k;
    this.pitch += (wp - this.pitch) * k;
  }

  /** Where shells must go to meet t (velocity × time of flight + the drop), LOCAL into out. */
  private leadPoint(t: RaidTarget, out: THREE.Vector3): THREE.Vector3 {
    const heavy = this.ctx.weapons?.current?.id === 'searchlight.flak88';
    const v = heavy ? SCFG.gunV88 : SCFG.gunV40;
    out.copy(t.pos);
    for (let k = 0; k < 3; k++) {
      const d = Math.sqrt((out.x - this.gx) ** 2 + (out.y - this.gy) ** 2 + (out.z - this.gz) ** 2);
      const tof = d / v;
      out.set(t.pos.x + t.vel.x * tof, t.pos.y + t.vel.y * tof + 0.5 * 9.81 * tof * tof, t.pos.z + t.vel.z * tof);
    }
    return out;
  }

  private stepShells(dt: number): void {
    if (!this.ns) return;
    const S = this.S;
    const T = this.raid.T;
    const F = this.raid.flak;
    const g = CONFIG.physics.gravity;
    const band = this.gy + SCFG.fuseBands[this.fuse];
    for (let i = 0; i < this.ns; ) {
      const o = i * 8;
      S[o + 6] += dt;
      S[o + 4] += g * dt;
      const k = 1 - 0.004 * dt;
      S[o + 3] *= k;
      S[o + 4] *= k;
      S[o + 5] *= k;
      S[o] += S[o + 3] * dt;
      S[o + 1] += S[o + 4] * dt;
      S[o + 2] += S[o + 5] * dt;
      const x = S[o], y = S[o + 1], z = S[o + 2], heavy = S[o + 7] > 0.5;
      let boom = y >= band || S[o + 6] > 12;
      // proximity fuse
      const prox = heavy ? SCFG.prox88 : SCFG.prox40;
      for (let j = 0; j < T.n && !boom; j++) {
        const t = T.list[j];
        if (t.key === PLAYER_KEY) continue;
        if ((t.pos.x - x) ** 2 + (t.pos.y - y) ** 2 + (t.pos.z - z) ** 2 < prox * prox) {
          boom = true;
          this.hits++;
        }
      }
      let ground = false;
      if (!boom && y < this.gy + 60 && S[o + 4] < 0) {
        let gy = this.gy;
        try {
          gy = this.ctx.world.groundHeightAt(x, z);
        } catch {
          /* keep */
        }
        if (y <= gy) ground = true;
      }
      if (boom || ground) {
        if (ground) {
          _p.set(x, y + 0.5, z);
          this.ctx.fx.blast?.({ position: _p, tier: heavy ? 'medium' : 'small', radius: heavy ? 14 : 6, impulse: heavy ? 18 : 8, source: 'searchlight.gun' });
        } else F.burst(x, y, z, 0, heavy);
        this.ns--;
        if (i !== this.ns) S.copyWithin(o, this.ns * 8, this.ns * 8 + 8);
        continue;
      }
      i++;
    }
  }

  private renderShells(t: { streak(hx: number, hy: number, hz: number, dx: number, dy: number, dz: number, len: number, width: number, r: number, g: number, b: number): void; sprite(x: number, y: number, z: number, size: number, r: number, g: number, b: number, rot?: number): void }): void {
    const S = this.S;
    if (this.flashT > 0) {
      this.flashT -= this.ctx.engine.realDt;
      const s = this.flashBig ? 3.2 : 1.6;
      t.sprite(this.flashP.x, this.flashP.y, this.flashP.z, s, 3.2, 2.2, 1, this.shots * 1.7);
    }
    for (let i = 0; i < this.ns; i++) {
      const o = i * 8;
      const vx = S[o + 3], vy = S[o + 4], vz = S[o + 5];
      const v = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1;
      const heavy = S[o + 7] > 0.5;
      t.streak(S[o], S[o + 1], S[o + 2], vx / v, vy / v, vz / v, heavy ? 40 : 26, heavy ? 1.4 : 0.9, 3.2, 1.6, 0.5);
    }
  }

  // ───────────────────────────── camera (postCamera) ─────────────────────────────
  camera(realDt: number): void {
    if (!this.active) return;
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const cp = Math.cos(this.pitch);
    _d.set(cp * Math.sin(this.yaw), Math.sin(this.pitch), cp * Math.cos(this.yaw));
    const target = this.pickLead();
    const far = Math.max(CONFIG.camera.planeFar ?? 9000, 9000);
    if (this.view === 'gunner' || (this.view === 'watch' && !target)) {
      cam.position.set(this.gx - Math.sin(this.yaw) * 1.4, this.gy + 2.6, this.gz - Math.cos(this.yaw) * 1.4);
      _v.copy(cam.position).add(_d);
      _m.lookAt(cam.position, _v, _up);
      cam.quaternion.setFromRotationMatrix(_m);
      this.setLens(this.zoom ? 16 : 58, far, 0.5);
    } else if (this.view === 'shoulder') {
      cam.position.set(this.gx - Math.sin(this.yaw) * 10, this.gy + 5.5, this.gz - Math.cos(this.yaw) * 10);
      _v.set(this.gx, this.gy + 1.5, this.gz).addScaledVector(_d, 300);
      _m.lookAt(cam.position, _v, _up);
      cam.quaternion.setFromRotationMatrix(_m);
      this.setLens(this.zoom ? 22 : 62, far, 0.5);
    } else if (target) {
      cam.position.set(this.gx, this.gy + 3, this.gz);
      _m.lookAt(cam.position, target.pos, _up);
      _q2.copy(cam.quaternion);
      cam.quaternion.setFromRotationMatrix(_m);
      cam.quaternion.slerp(_q2, Math.max(0, 1 - realDt * 6));
      const d = cam.position.distanceTo(target.pos);
      this.setLens(THREE.MathUtils.clamp((2 * Math.atan(70 / Math.max(1, d))) / DEG, 3, 40), far, 0.5);
    }
    this.updateSight(target);
  }

  private setLens(fov: number, far: number, near: number): void {
    const cam = this.ctx.engine.camera;
    const L = this.lens;
    if (Math.abs(L.fov - fov) > 1e-3 || Math.abs(L.far - far) > far * 0.02 || L.near !== near || cam.fov !== fov) {
      L.fov = fov;
      L.far = far;
      L.near = near;
      cam.fov = fov;
      cam.far = far;
      cam.near = near;
      cam.updateProjectionMatrix();
    }
  }

  /** The target in front of the gun (≤ 25° off the aim, coned ones first). */
  private pickLead(): RaidTarget | null {
    const T = this.raid.T;
    const cp = Math.cos(this.pitch);
    const dx = cp * Math.sin(this.yaw), dy = Math.sin(this.pitch), dz = cp * Math.cos(this.yaw);
    let best: RaidTarget | null = null, bs = Infinity;
    for (let i = 0; i < T.n; i++) {
      const t = T.list[i];
      if (t.key === PLAYER_KEY) continue;
      const vx = t.pos.x - this.gx, vy = t.pos.y - this.gy, vz = t.pos.z - this.gz;
      const d = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1;
      if (d > 9000) continue;
      const c = (vx * dx + vy * dy + vz * dz) / d;
      if (c < Math.cos(25 * DEG)) continue;
      const s = (1 - c) * (t.lit ? 0.3 : 1) + (t.key === this.leadKey ? -0.002 : 0);
      if (s < bs) {
        bs = s;
        best = t;
      }
    }
    this.leadKey = best ? best.key : 0;
    return best;
  }

  private updateSight(t: RaidTarget | null): void {
    const ctx = this.ctx;
    this.showDom(true);
    const L = this.lead!;
    const cam = ctx.engine.camera;
    const W = (ctx.engine.renderer.domElement as HTMLCanvasElement).clientWidth || window.innerWidth;
    const H = (ctx.engine.renderer.domElement as HTMLCanvasElement).clientHeight || window.innerHeight;
    let on = false, locked = false;
    let dist = 0;
    if (t) {
      this.leadPoint(t, _v);
      dist = _v.distanceTo(cam.position);
      _p.copy(_v).project(cam);
      if (_p.z < 1 && Math.abs(_p.x) < 1.2 && Math.abs(_p.y) < 1.2) {
        on = true;
        const sx = (_p.x * 0.5 + 0.5) * W, sy = (-_p.y * 0.5 + 0.5) * H;
        L.style.left = `${sx.toFixed(0)}px`;
        L.style.top = `${sy.toFixed(0)}px`;
        // on target: the lead point within the barrels' spread of the aim
        const ax = _v.x - this.gx, ay = _v.y - this.gy - 1.5, az = _v.z - this.gz;
        const al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
        const cp = Math.cos(this.pitch);
        const c = (ax * cp * Math.sin(this.yaw) + ay * Math.sin(this.pitch) + az * cp * Math.cos(this.yaw)) / al;
        locked = c > Math.cos(1.1 * DEG);
      }
    }
    if (on !== this.leadOn) {
      this.leadOn = on;
      L.style.display = on ? 'block' : 'none';
    }
    L.classList.toggle('locked', locked);
    const heavy = ctx.weapons?.current?.id === 'searchlight.flak88';
    const txt = `${heavy ? '88 mm HEAVY' : '40 mm QUAD'} · FUSE ${FUSE_NAME[this.fuse]} ${SCFG.fuseBands[this.fuse]} m · LAMP ${this.lampOn ? 'ON' : 'OFF'}${t ? ` · ${t.kind === 'bomber' ? 'BOMBER' : 'PLANE'} ${(dist / 1000).toFixed(1)} km${t.lit ? ' · CONED' : ''}${locked ? ' · ON TARGET' : ''}` : ''}`;
    if (txt !== this.hudText) {
      this.hudText = txt;
      this.hud!.textContent = txt;
    }
  }

  private showDom(on: boolean): void {
    const d = on ? 'block' : 'none';
    if (this.sight && this.sight.style.display !== d) this.sight.style.display = on && this.view !== 'watch' ? 'block' : 'none';
    if (this.hud && this.hud.style.display !== d) this.hud.style.display = d;
    if (!on && this.lead) {
      this.lead.style.display = 'none';
      this.leadOn = false;
    }
  }

  // ───────────────────────────── agent ─────────────────────────────
  /** `flak aim <words>`: track the nearest bomber / coned plane / any plane (the lead is applied). */
  aimCommand(words: string[]): string {
    if (!this.active) return 'error: not at a flak gun (flak here)';
    const T = this.raid.T;
    const w = words.join(' ');
    if (w === 'off' || w === 'free') {
      this.agentAim = null;
      return '🎯 aim free';
    }
    let best: RaidTarget | null = null, bd = Infinity;
    for (let i = 0; i < T.n; i++) {
      const t = T.list[i];
      if (t.key === PLAYER_KEY) continue;
      if (w.includes('coned') && !t.lit) continue;
      if (w.includes('bomber') && t.kind !== 'bomber') continue;
      const d = (t.pos.x - this.gx) ** 2 + (t.pos.y - this.gy) ** 2 + (t.pos.z - this.gz) ** 2;
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    if (!best) return 'error: nothing in the sky to aim at (raid stream 8)';
    this.agentAim = best;
    return `🎯 tracking a ${best.kind} ${(Math.sqrt(bd) / 1000).toFixed(1)} km out (lead applied) · trigger to fire`;
  }

  /** The agent's aim target is refreshed every frame from the pooled list (keys are stable). */
  refreshAgent(): void {
    if (!this.agentAim) return;
    const key = this.agentAim.key;
    this.agentAim = this.raid.T.byKey(key);
  }

  setFuse(i: number): void {
    this.fuse = THREE.MathUtils.clamp(i, 0, 2);
  }

  setView(v: View): void {
    this.view = v;
  }

  info(): Record<string, unknown> {
    return { on: this.on, gun: this.ctx.weapons?.current?.id ?? null, fuse: FUSE_NAME[this.fuse], lamp: this.lampOn, view: this.view, shells: this.ns, shots: this.shots, proxHits: this.hits, yawDeg: Math.round(this.yaw / DEG), pitchDeg: Math.round(this.pitch / DEG) };
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.sight?.remove();
    this.lead?.remove();
    this.hud?.remove();
  }
}

const _focus = new THREE.Vector3();
