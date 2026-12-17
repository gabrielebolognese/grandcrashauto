import * as THREE from 'three';
import { libMaterial } from '../../core/materials';
import { G, groups, RAPIER } from '../../core/Physics';
import { onPrewarm, warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import { clankSound } from '../absurd/sound';
import { inFlat } from '../colossus/Machine';
import { emitClods, emitDustRing, emitPuff, fxKit } from '../heavy/fxkit';
import { MachineSound, rumble } from '../heavy/sfx';
import type { Weapons } from '../weapons/Weapons';
import { MoleCamera } from './Cam';
import { MOLE } from './config';
import { buildCutter, buildGantry, buildShield, INVERT_Y, R_SHIELD, SHIELD_LEN } from './geo';
import { MolePath, newSample } from './Path';
import { TunnelRide } from './Ride';
import { Surface } from './Surface';
import { TUNNEL_UNIFORMS, Tunnel, xrayGrid, xrayMaterial } from './Tunnel';
import type { IMole, MoleCam, MoleStats } from './types';

const D2R = Math.PI / 180;
const ONE = new THREE.Vector3(1, 1, 1);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const S0 = newSample();
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

export const MOLE_DOC = [
  'mole [here] [depth <m>] · become the Mole under you, heading where the camera looks (default 20 m of cover)',
  'mole <place> [depth <m>] · start under a place (e.g. mole downtown depth 12)',
  'mole gas <-1..1> · thrust (autopilot; the stick takes over) · mole steer <-1..1> [for <s>] (+ = right) · mole pitch <deg> (−30 dive … +30 climb)',
  'mole overdrive on|off · mole breakout · mole blast · mole explode · mole reset · mole exit',
  'mole xray on|off|auto · mole cam bore|xray|surface|head · mole run downtown (the autopilot run under downtown at 14 m) · mole fill · mole status',
].join('\n');

/**
 * T6-N08 · Mole (feature 'mole', mode 'mole'): ONE tunnel-boring machine. A kinematic path-follower: the nose moves
 * along its heading / pitch (rate-limited), the path records it (ABSOLUTE ring buffer), lining rings appear at the
 * shield tail, the 8 gantries sample the path behind, the surface above feels it (Surface.ts). Breakout domes and
 * erupts the ground (portal), blast ring opens a sinkhole, explode a huge one. X-ray swaps materials (additive,
 * through everything) and shows D08's gas lines.
 */
export class MoleSystem implements FeatureSystem, IMole {
  readonly name = 'mole';
  readonly cam: MoleCamera;
  readonly surface: Surface;
  readonly ride: TunnelRide;
  tunnel: Tunnel | null = null;
  path: MolePath;
  active = false;
  exists = false;
  /** ABSOLUTE nose (cutter face centre). */
  ax = 0;
  ay = 0;
  az = 0;
  yaw = 0;
  pitch = 0;
  pitchAim = 0;
  v = 0;
  s = 0;
  gen = 0;
  surfaced = false;
  /** Breakout allowed (cover went below 4 m only after it was deeper once). */
  private armed = true;
  overdrive = false;
  private touchOD = false;
  private touchUp = false;
  private touchDown = false;
  dead = false;
  private deadT = 0;
  // autopilot
  private autoThrust: number | null = null;
  private autoSteer = 0;
  private autoSteerT = 0;
  private autoPitch: number | null = null;
  private autoOD: boolean | null = null;
  private home: { ax: number; az: number } | null = null;
  private breakHeld = false;
  // start pose (R)
  private start = { ax: 0, ay: 0, az: 0, yaw: 0, depth: 20, surface: false };
  private ringNext = 0;
  private bored = 0;
  private lastNodeS = 0;
  private surfT = 0;
  private crushT = 0;
  private blastCd = 0;
  private cutterA = 0;
  private realT = 0;
  private flickerT = 2;
  private xrayForced: boolean | null = null;
  private xrayOn = false;
  private gasLinesWere = false;
  private cover = 20;
  private S = 0;
  private sound: MachineSound;
  // breakout sequence
  private brk: { t: number; real: number; ax: number; ay: number; az: number; yaw: number; erupted: boolean; flat: boolean } | null = null;
  private shotT = 0;
  private readonly shotP = new THREE.Vector3();
  private shotYaw = 0;
  private slowReal = 0;
  private portalsMade = 0;
  // visuals
  private root: THREE.Group | null = null;
  private cutterPivot: THREE.Group | null = null;
  private shieldMesh: THREE.Mesh | null = null;
  private cutterMesh: THREE.Mesh | null = null;
  private gantries: THREE.InstancedMesh | null = null;
  private grid: THREE.Mesh | null = null;
  private vcMat: THREE.Material | null = null;
  private xrayMach: THREE.MeshBasicMaterial | null = null;
  private readonly geos: THREE.BufferGeometry[] = [];
  private body: RAPIER.RigidBody | null = null;
  private playableObj: Playable | null = null;
  private readonly focusV = new THREE.Vector3();
  private readonly nose = new THREE.Vector3();
  private readonly rootM = new THREE.Matrix4();
  private pendingDepth: number | null = null;
  private pendingYaw: number | null = null;
  private pendingAt: { ax: number; az: number } | null = null;
  cmd: ((args: string[]) => string) | null = null;
  private bootCmd: string | null = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('mole') : null;
  private bootT = 1.5;

  constructor(readonly ctx: GameContext) {
    this.cam = new MoleCamera(ctx);
    this.surface = new Surface(ctx);
    this.ride = new TunnelRide(ctx);
    this.sound = new MachineSound(ctx);
    this.path = new MolePath(Math.max(400, Math.round(MOLE.pathNodes)), MOLE.ringStep);
    ctx.mole = this;
    const M = ['mole'] as const;
    const inp = ctx.input;
    inp.registerAction('mole.breakout', { label: 'Mole: hold = BREAKOUT (nose up 30°, full power, up through anything)', keys: ['KeyE'], pad: ['SPECIAL1'], touch: 'r3', modes: M, kind: 'hold' });
    const ui = ctx.ui;
    ui.addButton({ id: 'mole.up', slot: 'r1', label: 'CLIMB', icon: '▲', modes: M, touchOnly: true, onHold: (on) => (this.touchUp = on) });
    ui.addButton({ id: 'mole.down', slot: 'r2', label: 'DIVE', icon: '▼', modes: M, touchOnly: true, onHold: (on) => (this.touchDown = on) });
    ui.addButton({ id: 'mole.breakout', slot: 'r3', label: 'BREAKOUT', icon: '⛰️', modes: M, action: 'mole.breakout', visible: () => !this.surfaced });
    ui.addButton({ id: 'mole.od', slot: 'r4', label: 'OVERDRIVE', icon: '⚡', modes: M, touchOnly: true, onPress: () => (this.touchOD = !this.touchOD), active: () => this.overdrive });
    ui.addButton({
      id: 'mole.cam', slot: 'chip', label: 'X-RAY', icon: '🩻', modes: M, priority: 6,
      onPress: () => this.cam.setView(this.cam.view === 'xray' ? 'bore' : 'xray'),
      active: () => this.xrayOn,
    });
    ui.setModeCard('mole', () => {
      if (!this.exists) return null;
      if (this.surfaced) return { big: String(Math.round(Math.abs(this.v) * 3.6)), unit: 'km/h', line: `ON THE SURFACE · ${Math.round(this.bored)} m bored · Ctrl dives`, meter: 0 };
      return {
        big: String(Math.max(0, Math.round(this.cover))), unit: 'm DEEP',
        line: `${Math.round(Math.abs(this.v) * 3.6)} km/h${this.overdrive ? ' ⚡' : ''} · ${Math.round(this.bored)} m · ${this.surface.cracks} cracks · ${this.surface.toppled} down`,
        meter: Math.min(1, this.S / 2),
      };
    });
    ctx.events.on('originShift', ({ delta }) => {
      this.cam.originShift(delta.x, delta.z);
      this.ride.originShift(delta.x, delta.z);
    });
  }

  // ─────────────────────────────── build ───────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.vcMat = libMaterial('vc.flat', ctx);
    this.xrayMach = xrayMaterial(MOLE.xrayMachine);
    this.tunnel = new Tunnel(ctx);
    this.grid = xrayGrid(MOLE.xrayTunnel);
    ctx.engine.scene.add(this.grid);
    warmMaterials(ctx, [
      { material: this.vcMat, shadow: true },
      { material: this.vcMat, instanced: true, shadow: true },
      { material: this.tunnel.mat },
      { material: this.tunnel.mat, instanced: 'color' },
      { material: this.tunnel.xrayMat, instanced: 'color' },
      { material: this.xrayMach },
      { material: this.xrayMach, instanced: true },
    ]);
    if (this.grid) warmMaterials(ctx, [{ material: this.grid.material as THREE.Material }]);
    onPrewarm(ctx, 'became:mole', () => {
      this.ensureBuilt();
      return this.root;
    });
  }

  private ensureBuilt(): void {
    if (this.root) return;
    const ctx = this.ctx;
    const mat = this.vcMat ?? libMaterial('vc.flat', ctx);
    const root = new THREE.Group();
    root.name = 'mole';
    root.userData.owner = 'mole';
    root.userData.noOriginShift = true;
    root.visible = false;
    const sg = buildShield(0), cg = buildCutter(0), gg = buildGantry();
    this.geos.push(sg, cg, gg);
    const shield = new THREE.Mesh(sg, mat);
    shield.name = 'mole.shield';
    const pivot = new THREE.Group();
    const cutter = new THREE.Mesh(cg, mat);
    cutter.name = 'mole.cutter';
    pivot.add(cutter);
    root.add(shield, pivot);
    if (this.tunnel) root.add(this.tunnel.chamber);
    ctx.engine.scene.add(root);
    const gan = new THREE.InstancedMesh(gg, mat, Math.max(1, Math.round(MOLE.gantries)));
    gan.name = 'mole.gantries';
    gan.userData.owner = 'mole';
    gan.userData.noOriginShift = true;
    gan.frustumCulled = false;
    gan.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    gan.visible = false;
    ctx.engine.scene.add(gan);
    this.root = root;
    this.cutterPivot = pivot;
    this.shieldMesh = shield;
    this.cutterMesh = cutter;
    this.gantries = gan;
  }

  private ensureBody(): void {
    if (this.body) return;
    const ctx = this.ctx;
    try {
      const w = ctx.physics.world;
      const b = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
      const half = (SHIELD_LEN + 1.6) / 2;
      // a cylinder along the bore: Rapier cylinders stand on Y, turned onto Z, from the face back
      const cd = RAPIER.ColliderDesc.cylinder(half, R_SHIELD)
        .setRotation({ x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 })
        .setTranslation(0, 0, -half + 1.2)
        .setCollisionGroups(groups(G.WORLD, G.ALL))
        .setFriction(0.9);
      const c = w.createCollider(cd, b);
      ctx.physics.tag(c, { kind: 'misc', material: 'metal' });
      this.body = b;
    } catch {
      this.body = null;
    }
  }

  // ─────────────────────────────── spawn / control ───────────────────────────────
  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private cameraYaw(): number {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_v);
    return Math.abs(_v.x) + Math.abs(_v.z) > 1e-3 ? Math.atan2(_v.x, _v.z) : 0;
  }

  /** IMole.spawn: underground at a LOCAL point (default: under what you control), cover depth m. */
  spawn(at?: THREE.Vector3 | null, depth?: number, yaw?: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const p = at ?? ctx.control.active.focus ?? ctx.engine.camera.position;
    this.place(p.x + o.x, p.z + o.z, yaw ?? this.cameraYaw(), depth ?? 20, false);
  }

  /** Put the machine at an ABSOLUTE spot: underground (cover depth) or in a launch pit at the surface. */
  place(ax: number, az: number, yaw: number, depth: number, pit: boolean): void {
    this.ensureBuilt();
    this.ensureBody();
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const g = this.groundAt(ax - o.x, az - o.z);
    const cover = THREE.MathUtils.clamp(depth, 2.5, 150);
    this.start = { ax, ay: pit ? g + R_SHIELD * 0.2 : g - cover - R_SHIELD, az, yaw, depth: cover, surface: pit };
    this.resetToStart();
    if (pit) {
      // the launch pit: a crater, the portal collar pointing down the dive, the train waiting on the surface
      const flat = inFlat(ax, az);
      ctx.craters?.add({ position: _p.set(ax - o.x, g, az - o.z), radius: 13, kind: 'crater', cut: !flat, depth: 5, rim: 1.2, source: 'mole' });
      this.tunnel?.addPortal({ ax, ay: g, az, yaw, pitch: -20 * D2R, kind: 'entry', node: this.path.n - 1, gen: this.gen });
      this.portalsMade++;
    } else {
      // the launch shaft above the start
      const sx = ax - Math.sin(yaw) * 70, sz = az - Math.cos(yaw) * 70;
      const sg = this.groundAt(sx - o.x, sz - o.z);
      this.tunnel?.addPortal({ ax: sx, ay: sg - 0.6, az: sz, yaw, pitch: 0, kind: 'shaft', node: Math.max(0, Math.round((this.s - 70) / this.path.step)), gen: this.gen });
      ctx.craters?.mark(_p.set(sx - o.x, sg, sz - o.z), 9, 'dirt', 600);
    }
  }

  /** Back to the start pose: a fresh line, 140 m bored behind it (the train needs it). */
  private resetToStart(): void {
    const st = this.start;
    const o = this.ctx.origin.offset;
    this.gen++;
    this.dead = false;
    this.deadT = 0;
    this.brk = null;
    this.shotT = 0;
    this.v = 0;
    this.yaw = st.yaw;
    this.pitch = this.pitchAim = st.surface ? -20 * D2R : 0;
    this.surfaced = false;
    this.armed = !st.surface;
    this.ax = st.ax;
    this.ay = st.ay;
    this.az = st.az;
    const step = this.path.step;
    const N = Math.ceil(140 / step);
    this.path.reset(0);
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    for (let k = 0; k <= N; k++) {
      const back = (N - k) * step;
      const x = st.ax - sy * back, z = st.az - cy * back;
      const g = this.groundAt(x - o.x, z - o.z);
      const y = st.surface ? g + R_SHIELD - 0.4 : st.ay;
      this.path.push(x, y, z, this.yaw, 0, g);
    }
    if (st.surface) {
      // the last nodes dip into the pit
      const k = (this.path.n - 1) % this.path.cap;
      this.path.y[k] = st.ay;
      this.path.pitch[k] = this.pitch;
    }
    this.s = N * step;
    this.lastNodeS = this.s;
    this.ringNext = 0;
    this.surface.resetLine();
    this.exists = true;
    if (this.root) this.root.visible = true;
    if (this.gantries) this.gantries.visible = true;
    this.cam.snap();
  }

  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const sys = this;
    const ctx = this.ctx;
    this.playableObj = {
      id: 'mole',
      mode: 'mole',
      enter(h: Handoff) {
        sys.enter(h);
      },
      exit(): Handoff {
        const out = sys.climbOut({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
        sys.leave();
        return out;
      },
      place(h: Handoff) {
        const o = ctx.origin.offset;
        sys.place(h.position.x + o.x, h.position.z + o.z, h.yaw, sys.start.depth, false);
      },
      handoff(out: Handoff) {
        return sys.handoffOut(out);
      },
      get focus() {
        return sys.active && sys.exists ? sys.focusV.set(sys.ax - ctx.origin.offset.x, sys.ay, sys.az - ctx.origin.offset.z) : null;
      },
      explode() {
        sys.explode();
      },
      reset() {
        sys.resetToStart();
        ctx.events.emit('toast', { text: '🕳️ Back at the start of the line', ms: 1400 });
      },
      interact() {
        void ctx.control.become('foot');
        return true;
      },
    };
    return this.playableObj;
  }

  private enter(h: Handoff): void {
    this.ensureBuilt();
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    if (this.pendingAt) {
      this.place(this.pendingAt.ax, this.pendingAt.az, this.pendingYaw ?? this.cameraYaw(), this.pendingDepth ?? 20, false);
    } else {
      const ax = h.position.x + o.x, az = h.position.z + o.z;
      const near = this.exists && !this.dead && (this.ax - ax) ** 2 + (this.az - az) ** 2 < 300 * 300;
      if (!near || this.pendingDepth !== null) this.place(ax, az, this.pendingYaw ?? this.cameraYaw(), this.pendingDepth ?? 20, false);
    }
    this.pendingAt = null;
    this.pendingDepth = null;
    this.pendingYaw = null;
    this.active = true;
    this.touchOD = this.touchUp = this.touchDown = false;
    // the car we came from stays parked on the street above
    (ctx.weapons as Weapons | undefined)?.lend?.({ owner: 'mole', fire: 'BLAST', alt: '—', weapon: 'MOLE', weaponIcon: '🕳️' });
    this.cam.snap();
    ctx.events.emit('toast', { text: '🕳️ MOLE · W/S thrust · A/D steer · Space/Ctrl climb/dive · Shift OVERDRIVE · hold E BREAKOUT · FIRE blast ring · C camera', ms: 4600 });
  }

  private leave(): void {
    const ctx = this.ctx;
    this.active = false;
    if (this.autoThrust === null) this.v = 0;
    (ctx.weapons as Weapons | undefined)?.lend?.(null, 'mole');
    this.sound.stop();
    this.setXray(false);
    if (this.tunnel) this.tunnel.chamber.visible = false;
    ctx.ui.setCinematic('mole', false);
    if (this.slowReal > 0) ctx.game.holdTimeScale('mole', null);
    this.slowReal = 0;
  }

  /** F: out through the nearest portal (≤ 250 m) or a fresh emergency shaft above the nose. */
  private climbOut(out: Handoff): Handoff {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    let ax = this.ax, az = this.az;
    const p = this.surfaced ? null : this.tunnel?.nearestPortal(this.ax, this.az, 250) ?? null;
    if (p && p.kind !== 'shaft') {
      // stand beside the mouth
      ax = p.ax + Math.cos(p.yaw) * 12;
      az = p.az - Math.sin(p.yaw) * 12;
    } else if (p) {
      ax = p.ax + 6;
      az = p.az;
    } else if (!this.surfaced) {
      const g = this.groundAt(ax - o.x, az - o.z);
      this.tunnel?.addPortal({ ax, ay: g - 0.6, az, yaw: this.yaw, pitch: 0, kind: 'shaft', node: this.path.n - 1, gen: this.gen });
      ctx.craters?.mark(_p.set(ax - o.x, g, az - o.z), 8, 'dirt', 600);
      emitDustRing(ctx, _p, 6, 10, 4, 0.72, 2);
      ax += 6;
    } else {
      ax += Math.cos(this.yaw) * 11;
      az -= Math.sin(this.yaw) * 11;
    }
    out.position.set(ax - o.x, this.groundAt(ax - o.x, az - o.z) + 0.2, az - o.z);
    out.velocity.set(0, 0, 0);
    out.yaw = this.yaw;
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  private handoffOut(out: Handoff): Handoff {
    const o = this.ctx.origin.offset;
    const g = this.groundAt(this.ax - o.x, this.az - o.z);
    out.position.set(this.ax - o.x, Math.max(g, this.ay), this.az - o.z);
    out.velocity.set(Math.sin(this.yaw) * this.v, 0, Math.cos(this.yaw) * this.v);
    out.yaw = this.yaw;
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  // ─────────────────────────────── API ───────────────────────────────
  thrust(v: number | null): void {
    this.autoThrust = v === null ? null : THREE.MathUtils.clamp(v, -1, 1);
  }

  steer(v: number, secs = 0): void {
    this.autoSteer = THREE.MathUtils.clamp(v, -1, 1);
    this.autoSteerT = secs > 0 ? secs : Infinity;
    this.home = null;
  }

  pitchTo(deg: number): void {
    this.autoPitch = THREE.MathUtils.clamp(deg, -MOLE.pitchMax, MOLE.pitchMax);
  }

  setOverdrive(on: boolean | null): void {
    this.autoOD = on;
  }

  breakout(): void {
    if (!this.exists || this.surfaced || this.dead) return;
    this.autoPitch = MOLE.pitchMax;
    this.breakHeld = true;
  }

  setXrayForced(on: boolean | null): void {
    this.xrayForced = on;
  }

  xray(on: boolean): void {
    this.xrayForced = on;
  }

  fill(): void {
    this.tunnel?.fill();
    this.surface.clearGeysers();
    if (this.exists) {
      // the machine stays: a fresh line from where it is
      this.start = { ...this.start, ax: this.ax, ay: this.ay, az: this.az, yaw: this.yaw, surface: false };
      const keepSurf = this.surfaced;
      const ay = this.ay;
      this.resetToStart();
      this.surfaced = keepSurf;
      this.ay = ay;
    }
    this.portalsMade = 0;
  }

  /** Autopilot run: start 650 m west of an ABSOLUTE point at `depth`, bore east under it at full thrust. */
  run(ax: number, az: number, depth: number): void {
    this.pendingAt = { ax: ax - 650, az };
    this.pendingDepth = depth;
    this.pendingYaw = Math.PI / 2;
    this.home = { ax: ax + 400, az };
    if (this.active && this.ctx.game.mode === 'mole') {
      this.place(ax - 650, az, Math.PI / 2, depth, false);
      this.pendingAt = null;
      this.pendingDepth = this.pendingYaw = null;
    } else void this.ctx.control.become('mole');
    this.autoThrust = 1;
  }

  /** Become with a requested depth (next enter places it). */
  becomeAt(depth: number | null, at: { ax: number; az: number } | null): void {
    if (this.active && this.ctx.game.mode === 'mole') {
      const o = this.ctx.origin.offset;
      const p = at ?? { ax: this.ctx.engine.camera.position.x + o.x, az: this.ctx.engine.camera.position.z + o.z };
      if (!at && this.exists) this.place(this.ax, this.az, this.yaw, depth ?? this.start.depth, false);
      else this.place(p.ax, p.az, this.cameraYaw(), depth ?? 20, false);
      return;
    }
    this.pendingDepth = depth ?? 20;
    this.pendingAt = at;
    void this.ctx.control.become('mole');
  }

  get stats(): MoleStats {
    const sf = this.surface;
    return {
      active: this.active, depth: Math.round(this.cover * 10) / 10, speedKmh: Math.round(Math.abs(this.v) * 36) / 10, boredM: Math.round(this.bored),
      cracks: sf.cracks, manholes: sf.manholes, geysers: sf.geysersN, toppled: sf.toppled, hopped: sf.hopped, portals: this.tunnel?.portals.length ?? 0,
      rings: this.tunnel?.ringCount ?? 0, xray: this.xrayOn, surfaced: this.surfaced, cam: this.cam.view, overdrive: this.overdrive,
    };
  }

  command(args: string[]): string {
    return this.cmd ? this.cmd(args) : 'error: mole not ready';
  }

  setCam(v: MoleCam): void {
    this.cam.setView(v);
  }

  // ─────────────────────────────── big moments ───────────────────────────────
  /** FIRE: a charge in the cutter face: the surface above erupts into a sinkhole. */
  blast(): string {
    const ctx = this.ctx;
    if (!this.exists || this.dead) return 'error: no Mole';
    if (this.blastCd > 0) return `error: recharging (${this.blastCd.toFixed(1)} s)`;
    this.blastCd = MOLE.blastCooldown;
    const o = ctx.origin.offset;
    const x = this.ax - o.x, z = this.az - o.z;
    const g = this.groundAt(x, z);
    const cover = Math.max(0, this.cover);
    const rc = 10 + 0.3 * cover;
    const flat = inFlat(this.ax, this.az);
    _p.set(x, g, z);
    ctx.craters?.add({ position: _p, radius: rc, kind: 'crater', depth: 6, cut: !flat, rim: 1, source: 'mole.blast' });
    _w.set(x, g + 0.5, z);
    ctx.damage?.apply({ position: _w, radius: MOLE.blastR, impulse: 14, kind: 'explosion', source: 'mole.blast', legacyEvent: true });
    emitDustRing(ctx, _p, rc, 22, 9, 0.68, 4);
    emitDustRing(ctx, _p, rc * 0.5, 12, 5, 0.6, 3);
    ctx.damage?.debris.burst(_w, { count: 18, size: 0.7, look: flat ? 'concrete' : 'dirt', speed: 11 });
    // whatever stood there falls in
    const cd = ctx.cityDamage;
    if (cd) {
      const seen = this.blastSeen;
      seen.clear();
      cd.forEachSection(_p, rc, (set, lot) => {
        const key = `${set}|${lot}`;
        if (seen.has(key)) return;
        seen.add(key);
        this.blastLots.push(set, lot);
      });
      for (let i = 0; i < this.blastLots.length; i += 2) {
        try {
          cd.collapse(this.blastLots[i] as string, this.blastLots[i + 1] as number, 0);
        } catch {
          /* d02 */
        }
      }
      this.blastLots.length = 0;
    }
    ctx.features.shockwave?.spawn({ position: _p.clone(), tier: 'small', strength: 0.7, source: 'mole', damage: false });
    // down below: the flash in the tunnel
    fxKit(ctx)?.flash(x, this.ay, z, 14, 6, 50);
    this.cam.shake(0.8);
    rumble(ctx, _p, 1);
    ctx.events.emit('mole.blast', { position: _p, radius: rc, huge: false });
    return `blast ring: sinkhole r ${rc.toFixed(0)} m`;
  }
  private readonly blastSeen = new Set<string>();
  private readonly blastLots: (string | number)[] = [];

  /** X: a huge underground blast: a caldera-sized sinkhole above, every building within 80 m checked. */
  explode(): void {
    const ctx = this.ctx;
    if (!this.exists || this.dead) return;
    const o = ctx.origin.offset;
    const x = this.ax - o.x, z = this.az - o.z;
    const g = this.groundAt(x, z);
    const cover = Math.max(0, this.cover);
    const k = THREE.MathUtils.clamp(1 - cover / 90, 0.35, 1);
    const flat = inFlat(this.ax, this.az);
    _p.set(x, g + 1, z);
    ctx.fx.blast?.({ position: _p.clone(), tier: 'huge', radius: MOLE.explodeR, impulse: 30 * k, source: 'mole.explode' });
    if (!ctx.fx.blast) ctx.damage?.apply({ position: _p, radius: MOLE.explodeR, impulse: 30 * k, kind: 'explosion', source: 'mole.explode', legacyEvent: true });
    _p.y = g;
    ctx.craters?.add({ position: _p, radius: MOLE.explodeCrater, kind: 'crater', depth: 10, cut: !flat, rim: 3, fire: true, source: 'mole.explode' });
    const terr = ctx.terrain;
    if (!flat && terr?.addModifier && this.surface.trenches < MOLE.modifierBudget) {
      this.surface.trenches++;
      try {
        terr.addModifier({ kind: 'caldera', ax: this.ax, az: this.az, r: 42, depth: 12, source: 'mole' });
      } catch {
        /* terrain */
      }
    }
    emitDustRing(ctx, _p, 40, 36, 16, 0.62, 7);
    ctx.damage?.debris.burst(_p, { count: 40, size: 1, look: flat ? 'concrete' : 'dirt', speed: 18, hot: 0.4 });
    const cd = ctx.cityDamage;
    if (cd) {
      this.blastSeen.clear();
      cd.forEachSection(_p, MOLE.explodeCheckR, (set, lot, s) => {
        const key = `${set}|${lot}`;
        if (this.blastSeen.has(key)) return;
        this.blastSeen.add(key);
        const d = Math.sqrt((s.cx - x) ** 2 + (s.cz - z) ** 2);
        if (d < MOLE.explodeCheckR * 0.5 || Math.random() < 0.55) this.blastLots.push(set, lot);
      });
      for (let i = 0; i < this.blastLots.length; i += 2) {
        try {
          cd.collapse(this.blastLots[i] as string, this.blastLots[i + 1] as number, 0);
        } catch {
          /* d02 */
        }
      }
      this.blastLots.length = 0;
    }
    ctx.features.shockwave?.spawn({ position: _p.clone(), tier: 'huge', strength: 0.8, source: 'mole', damage: false });
    ctx.game.slowMo(0.3, 2.2);
    ctx.events.emit('bigMoment', { position: _p.clone(), score: 3.2, kind: 'explosion', radius: 90, subject: null });
    ctx.events.emit('mole.blast', { position: _p, radius: MOLE.explodeCrater, huge: true });
    this.cam.shake(1);
    this.dead = true;
    this.deadT = 6;
    this.v = 0;
    if (this.root) this.root.visible = false;
    if (this.gantries) this.gantries.visible = false;
    ctx.events.emit('toast', { text: '💥 The Mole is gone · back at the start in 6 s (R now)', ms: 2600 });
  }

  /** The nose came within 2 m of daylight: dome, erupt, portal. */
  private startBreakout(): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    // where the head will come out: a little ahead of the nose
    const ax = this.ax + Math.sin(this.yaw) * 4, az = this.az + Math.cos(this.yaw) * 4;
    const g = this.groundAt(ax - o.x, az - o.z);
    const flat = inFlat(ax, az);
    this.brk = { t: 0, real: 0, ax, ay: g, az, yaw: this.yaw, erupted: false, flat };
    _p.set(ax - o.x, g, az - o.z);
    // the pavement domes up
    const terr = ctx.terrain;
    if (!flat && terr?.addModifier && this.surface.trenches < MOLE.modifierBudget) {
      this.surface.trenches++;
      try {
        terr.addModifier({ kind: 'mound', ax, az, r: MOLE.moundR, depth: MOLE.moundH, source: 'mole' });
      } catch {
        /* terrain */
      }
    }
    const dp = ctx.damage?.debris;
    if (dp) {
      const n = 12;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + rnd(-0.2, 0.2);
        const r = rnd(2.5, 8);
        _w.set(_p.x + Math.sin(a) * r, g + 0.4, _p.z + Math.cos(a) * r);
        _e.set(rnd(-0.5, 0.5), a, rnd(-0.5, 0.5));
        _q.setFromEuler(_e);
        _v.set(Math.sin(a) * rnd(1.5, 4), rnd(5, 9), Math.cos(a) * rnd(1.5, 4));
        dp.spawn({ position: _w.clone(), quaternion: _q.clone(), half: new THREE.Vector3(rnd(0.9, 1.6), 0.18, rnd(0.9, 1.6)), shape: 'slab', look: flat ? 'concrete' : 'dirt', velocity: _v.clone(), angular: new THREE.Vector3(rnd(-3, 3), rnd(-1, 1), rnd(-3, 3)), life: 40 });
      }
    }
    emitDustRing(ctx, _p, 10, 18, 5, 0.72, 3);
    rumble(ctx, _p, 1);
    this.cam.shake(0.9);
    this.shotT = 4.6;
    this.shotP.copy(_p);
    this.shotYaw = this.yaw;
    this.slowReal = 2.2;
    ctx.game.holdTimeScale('mole', 0.35);
    ctx.ui.setCinematic('mole', true);
    ctx.events.emit('bigMoment', { position: _p.clone(), score: 3, kind: 'mole.breakout', radius: 40, subject: this.root ?? null });
  }

  private erupt(): void {
    const ctx = this.ctx;
    const b = this.brk;
    if (!b) return;
    b.erupted = true;
    const o = ctx.origin.offset;
    _p.set(b.ax - o.x, b.ay, b.az - o.z);
    _w.set(_p.x, _p.y + 1, _p.z);
    ctx.damage?.apply({ position: _w, radius: MOLE.breakoutR, impulse: MOLE.breakoutImpulse, kind: 'explosion', source: 'mole.breakout', legacyEvent: true, sourceRef: this });
    ctx.craters?.add({ position: _p, radius: MOLE.portalR, kind: 'crater', depth: 5, cut: !b.flat, rim: 1.4, source: 'mole' });
    ctx.features.shockwave?.spawn({ position: _p.clone(), tier: 'medium', strength: 0.8, source: 'mole', damage: false });
    emitDustRing(ctx, _p, MOLE.breakoutR, 34, 13, 0.7, 5);
    emitDustRing(ctx, _p, 8, 16, 6, 0.6, 3.5);
    _v.set(0, 1, 0);
    for (let i = 0; i < 14; i++) {
      _w.set(_p.x + rnd(-5, 5), _p.y + rnd(0, 3), _p.z + rnd(-5, 5));
      emitPuff(ctx, _w, _v, rnd(6, 14), 0.66, rnd(2, 4), rnd(4, 7));
    }
    emitClods(ctx, _w.copy(_p), _v.set(0, 9, 0), 40, b.flat ? 0x8d8a84 : 0x6b5a45);
    ctx.damage?.debris.burst(_w.set(_p.x, _p.y + 1, _p.z), { count: 26, size: 0.8, look: b.flat ? 'concrete' : 'dirt', speed: 14 });
    ctx.glass?.shatterSphere(_p, 45);
    this.tunnel?.addPortal({ ax: b.ax, ay: b.ay, az: b.az, yaw: b.yaw, pitch: MOLE.pitchMax * D2R, kind: 'exit', node: this.path.n - 1, gen: this.gen });
    this.portalsMade++;
    this.cam.shake(1);
    ctx.events.emit('mole.breakout', { position: _p });
    ctx.events.emit('toast', { text: '⛰️ BREAKOUT!', ms: 1600 });
  }

  /** Ctrl on the surface: nose down, a portal, back under. */
  private dive(): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    this.surfaced = false;
    this.armed = false;
    this.pitch = Math.min(this.pitch, -8 * D2R);
    this.pitchAim = -MOLE.pitchMax * D2R;
    const ax = this.ax + Math.sin(this.yaw) * 6, az = this.az + Math.cos(this.yaw) * 6;
    const g = this.groundAt(ax - o.x, az - o.z);
    const flat = inFlat(ax, az);
    _p.set(ax - o.x, g, az - o.z);
    ctx.craters?.add({ position: _p, radius: 11, kind: 'crater', depth: 5, cut: !flat, rim: 1, source: 'mole' });
    this.tunnel?.addPortal({ ax, ay: g, az, yaw: this.yaw, pitch: -MOLE.pitchMax * D2R, kind: 'entry', node: this.path.n - 1, gen: this.gen });
    this.portalsMade++;
    emitDustRing(ctx, _p, 10, 20, 7, 0.7, 3.5);
    rumble(ctx, _p, 0.9);
    ctx.events.emit('mole.dive', { position: _p });
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  private readInput(c: { thrust: number; steer: number; pitchIn: number; od: boolean; breakout: boolean }): void {
    const ctx = this.ctx;
    const st = ctx.input.state;
    let thrust = THREE.MathUtils.clamp(st.moveY || 0, -1, 1);
    let steer = THREE.MathUtils.clamp(st.moveX || 0, -1, 1);
    if (Math.abs(thrust) > 0.05) this.autoThrust = null;
    else if (this.autoThrust !== null) thrust = this.autoThrust;
    if (Math.abs(steer) > 0.05) {
      this.autoSteerT = 0;
      this.home = null;
    } else if (this.autoSteerT > 0) steer = this.autoSteer;
    const up = st.up > 0.3 || this.touchUp, down = st.down > 0.3 || this.touchDown;
    if (up || down) this.autoPitch = null;
    const pitchIn = (up ? 1 : 0) - (down ? 1 : 0);
    const od = !!st.boost || this.touchOD || this.autoOD === true;
    const breakout = ctx.input.held('mole.breakout') || this.breakHeld;
    if (ctx.input.pressed('weapon.fire')) {
      const r = this.blast();
      if (r.startsWith('error')) ctx.events.emit('toast', { text: r.replace(/^error: /, '⏳ '), ms: 900 });
    }
    c.thrust = thrust;
    c.steer = steer;
    c.pitchIn = pitchIn;
    c.od = od;
    c.breakout = breakout;
  }

  private readonly ctl = { thrust: 0, steer: 0, pitchIn: 0, od: false, breakout: false };

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.realT += realDt;
    this.surface.frame(dt);
    if (this.slowReal > 0) {
      this.slowReal -= realDt;
      if (this.slowReal <= 0) ctx.game.holdTimeScale('mole', null);
    }
    if (this.shotT > 0) {
      this.shotT -= realDt;
      if (this.shotT <= 0) ctx.ui.setCinematic('mole', false);
    }
    if (this.tunnel && this.tunnel.portals.length > 1) {
      this.ride.check(dt, this.tunnel, this.path, this.gen);
      this.ride.update(dt, realDt, this.path);
    }
    if (!this.exists || !this.root) return;
    if (this.dead) {
      this.deadT -= dt;
      if (this.deadT <= 0) this.resetToStart();
      if (this.active && ctx.game.mode === 'mole') this.camera(realDt);
      return;
    }
    const controlled = this.active && ctx.game.mode === 'mole';
    const c = this.ctl;
    if (controlled) this.readInput(c);
    else {
      c.thrust = this.autoThrust ?? 0;
      c.steer = this.autoSteerT > 0 ? this.autoSteer : 0;
      c.pitchIn = 0;
      c.od = this.autoOD === true;
      c.breakout = this.breakHeld;
    }
    if (this.home && c.thrust > 0) {
      // autopilot run: steer toward the home point
      const want = Math.atan2(this.home.ax - this.ax, this.home.az - this.az);
      let d = want - this.yaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      c.steer = THREE.MathUtils.clamp(-d * 3, -1, 1);
      if ((this.home.ax - this.ax) ** 2 + (this.home.az - this.az) ** 2 < 60 * 60) this.home = null;
    }
    if (this.autoSteerT > 0 && this.autoSteerT !== Infinity) this.autoSteerT -= dt;
    this.overdrive = c.od;
    this.blastCd = Math.max(0, this.blastCd - dt);
    this.step(Math.min(0.1, dt), c);
    this.render(dt);
    if (controlled) {
      this.camera(realDt);
      this.audio(realDt, c);
    }
    this.updateXray(controlled);
  }

  private step(dt: number, c: { thrust: number; steer: number; pitchIn: number; od: boolean; breakout: boolean }): void {
    if (dt <= 0) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const od = c.od;
    const breaking = !this.surfaced && (c.breakout || this.brk !== null);
    // ── speed ──
    let target: number;
    if (breaking) target = MOLE.breakoutSpeed * (od ? 2 : 1);
    else if (this.surfaced) target = c.thrust * MOLE.surfaceSpeed * (od ? 2 : 1);
    else target = c.thrust * MOLE.speed * (od ? MOLE.overdriveX : 1);
    const acc = MOLE.accel * (od ? 3 : 1) * dt;
    this.v += THREE.MathUtils.clamp(target - this.v, -acc * 1.5, acc);
    // ── heading: rate-limited, turn radius ≥ 40 m ──
    const maxRate = Math.min(MOLE.steerRate * D2R * (od ? 1.5 : 1), Math.max(0.6, Math.abs(this.v)) / MOLE.turnRadius);
    this.yaw -= c.steer * maxRate * dt * Math.sign(this.v || 1);
    this.yaw = Math.atan2(Math.sin(this.yaw), Math.cos(this.yaw));
    // ── pitch ──
    const pmax = MOLE.pitchMax * D2R;
    if (breaking) this.pitchAim = pmax;
    else if (this.autoPitch !== null) this.pitchAim = this.autoPitch * D2R;
    else if (c.pitchIn !== 0) this.pitchAim = THREE.MathUtils.clamp(this.pitchAim + c.pitchIn * MOLE.pitchRate * 2 * D2R * dt * (od ? 2 : 1), -pmax, pmax);
    if (this.surfaced && (c.pitchIn < 0 || (this.autoPitch !== null && this.autoPitch < -5))) this.dive();
    const x = this.ax - o.x, z = this.az - o.z;
    const g = this.groundAt(x, z);
    if (this.surfaced) {
      // ride the ground: the shield sits on it, pitch follows the slope
      const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
      const ga = this.groundAt(x + fx * 7, z + fz * 7), gb = this.groundAt(x - fx * 7, z - fz * 7);
      const slope = Math.atan2(ga - gb, 14);
      this.pitch += (slope - this.pitch) * Math.min(1, dt * 3);
      this.pitchAim = this.pitch;
      const yT = g + R_SHIELD - 0.4;
      this.ay += (yT - this.ay) * Math.min(1, dt * 6);
      this.ax += fx * this.v * dt;
      this.az += fz * this.v * dt;
    } else {
      const rate = MOLE.pitchRate * D2R * (breaking ? 4 : od ? 2 : 1) * dt;
      this.pitch += THREE.MathUtils.clamp(this.pitchAim - this.pitch, -rate, rate);
      const cp = Math.cos(this.pitch);
      this.ax += Math.sin(this.yaw) * cp * this.v * dt;
      this.az += Math.cos(this.yaw) * cp * this.v * dt;
      this.ay += Math.sin(this.pitch) * this.v * dt;
      // never below 200 m
      if (g - this.ay > 200) this.ay = g - 200;
    }
    const gNow = this.groundAt(this.ax - o.x, this.az - o.z);
    this.cover = gNow - (this.ay + R_SHIELD);
    if (!this.surfaced) {
      if (this.cover > 4) this.armed = true;
      if (this.brk === null && this.armed && this.cover <= 2 && this.v > 0.2) this.startBreakout();
      if (this.brk) {
        this.brk.t += dt;
        if (!this.brk.erupted && this.brk.t >= 0.6) this.erupt();
        // out: the shield rests on the ground
        if (this.ay >= gNow + R_SHIELD - 0.8 && this.brk.erupted) {
          this.surfaced = true;
          this.brk = null;
          this.breakHeld = false;
          this.autoPitch = null;
          this.pitchAim = 0;
        }
      }
      if (!this.brk && !c.breakout) this.breakHeld = false;
    }
    // ── the path: nodes every ring step ──
    if (this.v > 0) {
      const ds = this.v * dt;
      this.s += ds;
      this.bored += ds;
      const step = this.path.step;
      while (this.path.n * step <= this.s) {
        const back = this.s - this.path.n * step;
        const cp = Math.cos(this.pitch);
        const nx = this.ax - Math.sin(this.yaw) * cp * back, nz = this.az - Math.cos(this.yaw) * cp * back;
        const ny = this.ay - Math.sin(this.pitch) * back;
        this.path.push(nx, ny, nz, this.yaw, this.pitch, this.groundAt(nx - o.x, nz - o.z));
      }
    } else if (this.v < 0) {
      // reversing: back along the bored line (it is truncated: forward again = a new branch from here)
      const s0 = this.path.first * this.path.step + 20;
      this.s = Math.max(s0, this.s + this.v * dt);
      if (this.path.sample(this.s, S0)) {
        this.ax = S0.x;
        this.ay = S0.y;
        this.az = S0.z;
        this.yaw = S0.yaw;
        this.pitch = this.pitchAim = S0.pitch;
        const keep = Math.floor(this.s / this.path.step) + 1;
        if (keep < this.path.n) this.path.n = Math.max(this.path.first + 1, keep);
        if (this.ringNext > this.path.n) this.ringNext = this.path.n;
      }
      if (this.s <= s0 + 0.01) this.v = 0;
    }
    // ── lining rings at the shield tail ──
    const tunnel = this.tunnel;
    if (tunnel) {
      const step = this.path.step;
      const P = this.path;
      if (this.ringNext < P.first) this.ringNext = P.first;
      let placed = 0;
      while (this.ringNext < P.n && this.ringNext * step <= this.s - SHIELD_LEN && placed < 64) {
        const k = this.ringNext % P.cap;
        if (P.g[k] - P.y[k] > R_SHIELD + 0.5) {
          tunnel.addRing(P.x[k], P.y[k], P.z[k], P.yaw[k], P.pitch[k]);
          placed++;
          if (placed === 1 && this.active && this.cam.inside && (this.ringNext & 1) === 0 && !this.overdrive) clankSound(ctx, 0.12);
        }
        this.ringNext++;
      }
    }
    // ── the surface ──
    this.surfT -= dt;
    if (this.surfT <= 0) {
      this.surfT += MOLE.surfaceTick;
      if (this.surfT < 0) this.surfT = MOLE.surfaceTick;
      if (!this.surfaced) this.surfaceTick(od);
      else this.S = 0;
    }
    if (this.surfaced) this.crushTick(dt);
    this.cutterA += (MOLE.rpm / 60) * Math.PI * 2 * dt * (od ? 2.5 : 1) * (Math.abs(this.v) > 0.1 ? 1 : 0.25);
  }

  private surfaceTick(od: boolean): void {
    const power = Math.min(1, Math.abs(this.v) / Math.max(0.1, MOLE.speed));
    const cover = Math.max(0, this.cover);
    const S = power * THREE.MathUtils.clamp((MOLE.feelDepth - cover) / 20, 0, 1) * (od ? 2 : 1) * MOLE.surfaceK;
    this.S = S;
    const r = (6 + cover * 0.5) * (od ? 2 : 1);
    const lagS = this.s - MOLE.troughLag;
    const lagValid = lagS > this.path.first * this.path.step && this.path.sample(lagS, S0);
    this.surface.tick({
      ax: this.ax, az: this.az, yaw: this.yaw, S, depth: cover, r,
      lagAx: lagValid ? S0.x : 0, lagAz: lagValid ? S0.z : 0, lagYaw: lagValid ? S0.yaw : 0, lagValid,
    });
    if (this.surface.shake > 0) {
      if (this.cam.view === 'surface' || this.cam.view === 'xray') this.cam.shake(this.surface.shake * 0.7);
      else this.cam.shake(0.15 + this.S * 0.1);
      this.surface.shake = 0;
    }
  }

  /** On the surface: the head chews through what is in front of it. */
  private crushTick(dt: number): void {
    this.crushT -= dt;
    if (this.crushT > 0 || Math.abs(this.v) < 0.3) return;
    this.crushT = 0.25;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    _p.set(this.ax - o.x + Math.sin(this.yaw) * 2, this.ay, this.az - o.z + Math.cos(this.yaw) * 2);
    ctx.damage?.apply({ position: _p, radius: 8, impulse: 16 + Math.abs(this.v) * 2, kind: 'impact', source: 'mole', sourceRef: this, noDedupe: true });
  }

  private render(dt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const root = this.root!;
    root.visible = true;
    _e.set(-this.pitch, this.yaw, 0);
    _q.setFromEuler(_e);
    this.nose.set(this.ax - o.x, this.ay, this.az - o.z);
    root.position.copy(this.nose);
    root.quaternion.copy(_q);
    root.updateMatrix();
    root.updateMatrixWorld(true);
    this.rootM.copy(root.matrixWorld);
    this.cutterPivot!.rotation.z = this.cutterA;
    const near = this.cover < 1 || this.surfaced;
    this.shieldMesh!.castShadow = this.cutterMesh!.castShadow = near;
    // the train
    const gan = this.gantries!;
    gan.visible = true;
    const n = gan.count;
    const L = MOLE.gantryLen, gap = MOLE.gantryGap;
    for (let i = 0; i < n; i++) {
      const s = this.s - SHIELD_LEN - gap - L / 2 - i * (L + gap);
      this.path.sample(s, S0);
      let y = S0.y;
      const gx = S0.x - o.x, gz = S0.z - o.z;
      const gg = this.groundAt(gx, gz);
      // surface nodes: the gantry floor (5.1 m under the axis) on the ground
      if (y > gg - 1) y = gg - INVERT_Y;
      _e.set(-S0.pitch, S0.yaw, 0);
      _q.setFromEuler(_e);
      _m.compose(_p.set(gx, y, gz), _q, ONE);
      gan.setMatrixAt(i, _m);
    }
    gan.instanceMatrix.needsUpdate = true;
    gan.castShadow = near;
    // kinematic shield body
    const b = this.body;
    if (b) {
      _rt.x = this.nose.x;
      _rt.y = this.nose.y;
      _rt.z = this.nose.z;
      // _q is the last gantry's: recompute the machine's
      _e.set(-this.pitch, this.yaw, 0);
      _q.setFromEuler(_e);
      _rq.x = _q.x;
      _rq.y = _q.y;
      _rq.z = _q.z;
      _rq.w = _q.w;
      b.setNextKinematicTranslation(_rt);
      b.setNextKinematicRotation(_rq);
    }
    // the work lights stutter now and then
    this.flickerT -= dt;
    let L0 = 1;
    if (this.flickerT < 0) {
      L0 = 0.55 + Math.random() * 0.3;
      if (this.flickerT < -0.12) this.flickerT = rnd(2.5, 7);
    }
    TUNNEL_UNIFORMS.light.value = L0 * (this.overdrive ? 1.15 : 1);
    // muck at the face (head cam) and dust at the shield tail (bore cam)
    if (this.active && Math.abs(this.v) > 0.2 && !this.surfaced) {
      const k = fxKit(ctx);
      if (k && Math.random() < 0.5) {
        if (this.cam.view === 'head') {
          _p.set(rnd(-5, 5), rnd(-5, 5), 1.6).applyMatrix4(this.rootM);
          emitClods(ctx, _p, _v.set(0, -2, 0), 3, 0x6b5f52);
          if (Math.random() < 0.3) emitPuff(ctx, _p, _v.set(0, 0, 0), 0.5, 0.55, 1.2, 2);
        } else if (this.cam.view === 'bore') {
          _p.set(rnd(-3, 3), rnd(-3, 2), -SHIELD_LEN - 2).applyMatrix4(this.rootM);
          emitPuff(ctx, _p, _v.set(0, 0.2, 0), 0.3, 0.6, 1.6, 4);
        }
      }
    }
  }

  private camera(realDt: number): void {
    const t = this.tunnel;
    const showCh = this.cam.view === 'head' && !this.surfaced && this.shotT <= 0 && !this.dead;
    if (t) t.chamber.visible = showCh;
    this.cam.update(realDt, {
      nose: this.nose, yaw: this.yaw, pitch: this.pitch, root: this.rootM, s: this.s, path: this.path,
      surfaced: this.surfaced, shotT: this.shotT, shot: this.shotP, shotYaw: this.shotYaw,
    });
  }

  private updateXray(controlled: boolean): void {
    const want = this.xrayForced !== null ? this.xrayForced : controlled && this.cam.view === 'xray' && this.shotT <= 0;
    this.setXray(want);
    const gr = this.grid;
    if (gr) {
      gr.visible = want && this.exists && !this.dead;
      if (gr.visible) {
        const o = this.ctx.origin.offset;
        const x = this.ax - o.x, z = this.az - o.z;
        gr.position.set(x, this.groundAt(x, z) + 0.15, z);
        ((gr.material as THREE.ShaderMaterial).uniforms.uCenter.value as THREE.Vector3).copy(gr.position);
      }
    }
  }

  private setXray(on: boolean): void {
    if (this.xrayOn === on) return;
    this.xrayOn = on;
    const ctx = this.ctx;
    this.tunnel?.setXray(on);
    const xm = this.xrayMach, vm = this.vcMat;
    if (xm && vm) {
      for (const m of [this.shieldMesh, this.cutterMesh, this.gantries]) {
        if (!m) continue;
        m.material = on ? xm : vm;
        m.renderOrder = on ? 21 : 0;
      }
    }
    const gas = ctx.features.gasmains;
    if (gas) {
      if (on) {
        this.gasLinesWere = gas.linesOn;
        gas.showLines(true);
      } else if (!this.gasLinesWere) gas.showLines(false);
    }
  }

  private audio(realDt: number, c: { thrust: number }): void {
    const on = this.ctx.game.state === 'driving' && !this.dead;
    const k = Math.min(1.3, Math.abs(this.v) / MOLE.speed * (this.overdrive ? 0.5 : 1) + 0.25);
    this.sound.update(on, true, k, Math.abs(c.thrust), realDt);
  }

  uiUpdate(realDt: number): void {
    const st = this.ctx.game.state;
    if (this.bootCmd && st === 'driving' && (this.bootT -= realDt) <= 0) {
      const c = this.bootCmd;
      this.bootCmd = null;
      try {
        console.info('[mole] deep link:', this.ctx.commands.run(c.includes('mole') || c.includes(';') ? c : `mole ${c}`));
      } catch (err) {
        console.warn('[mole] deep link failed', err);
      }
    }
    if (this.active && (st !== 'driving' || this.ctx.game.mode !== 'mole')) this.sound.stop();
  }

  dispose(): void {
    const ctx = this.ctx;
    this.sound.stop();
    this.tunnel?.dispose();
    if (this.root) ctx.engine.scene.remove(this.root);
    if (this.grid) {
      ctx.engine.scene.remove(this.grid);
      this.grid.geometry.dispose();
      (this.grid.material as THREE.Material).dispose();
    }
    if (this.gantries) {
      ctx.engine.scene.remove(this.gantries);
      this.gantries.dispose();
    }
    for (const g of this.geos) g.dispose();
    this.xrayMach?.dispose();
    if (this.body) {
      try {
        ctx.physics.world.removeRigidBody(this.body);
      } catch {
        /* gone */
      }
      this.body = null;
    }
  }
}

