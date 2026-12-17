import * as THREE from 'three';
import { libMaterial } from '../../core/materials';
import { warmMaterials, onPrewarm } from '../../core/warm';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import type { LotRec } from '../citydamage/lots';
import { clankSound } from '../absurd/sound';
import { emitDustRing } from '../heavy/fxkit';
import { MachineSound, rumble } from '../heavy/sfx';
import { ColossusCamera } from './Cam';
import { Collapse, pieceDefs } from './Collapse';
import { COLOSSUS } from './config';
import { Conveyor } from './Conveyor';
import { buildBeaconGeo, buildGroup, buildLightsGeo, DIM, rangeBox, type GroupName } from './geo';
import { Machine, wrap, type MachineMeshes } from './Machine';
import { RunawayWheel } from './RunawayWheel';
import type { ColossusCam, ColossusStats, IColossus } from './types';
import { colossusCommand } from './agent';
import { ColossusSound } from './sound';

const D2R = Math.PI / 180;
const GROUPS: GroupName[] = ['base', 'upper', 'boom', 'wheel'];
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const NCAB = 6;

interface Eat {
  lot: LotRec | null;
  /** LOCAL facade point. */
  fx: number;
  fz: number;
  t: number;
  phase: 'approach' | 'eat';
  up: boolean;
  lo: number;
}

/**
 * T6-N03 · Colossus BW-1 (feature 'colossus', mode 'colossus'): one machine (the parked one by the quarry east of the
 * city, or wherever you Become it), its conveyor + spoil piles, the collapse, loose runaway wheels, the camera, the
 * sound, the HUD, the `colossus …` autopilot. Geometry is built in ≤ 2 ms slices after boot (ctx.tasks), flushed at
 * once when needed earlier.
 */
export class ColossusSystem implements FeatureSystem, IColossus {
  readonly name = 'colossus';
  machine: Machine | null = null;
  belt: Conveyor | null = null;
  fall: Collapse | null = null;
  readonly cam: ColossusCamera;
  readonly runaways: RunawayWheel[] = [];
  active = false;
  exists = false;
  private vis: MachineMeshes | null = null;
  private lods: Record<GroupName, THREE.BufferGeometry[]> = { base: [], upper: [], boom: [], wheel: [] };
  private ranges: Record<GroupName, Record<string, [number, number]>> = { base: {}, upper: {}, boom: {}, wheel: {} };
  private extra: THREE.BufferGeometry[] = [];
  private buildStep = 0;
  private mat: THREE.Material | null = null;
  private lineMat: THREE.LineBasicMaterial | null = null;
  private lines: THREE.LineSegments | null = null;
  private cablePos = new Float32Array(NCAB * 6);
  private cableTip = new Float32Array(NCAB * 3);
  private cableWhip = -1;
  private cablesCut = false;
  private sound: MachineSound;
  private csound: ColossusSound;
  private lastSlew = 0;
  private lastTilt = 0;
  /** Seconds standing still (the start-up horn sounds when it moves off after ≥ 3 s). */
  private still = 99;
  private touchUp = false;
  private touchDown = false;
  private touchGod = false;
  private dropDone = false;
  private chip: HudButtonHandle | null = null;
  private chipT = 0;
  private realT = 0;
  eat: Eat | null = null;
  private readonly focusV = new THREE.Vector3();
  private playableObj: Playable | null = null;
  private parkedChecked = 0;
  private readonly pathFn = (o: Float32Array): void => this.machine?.beltPath(o);
  private unfoldDust = false;

  constructor(readonly ctx: GameContext) {
    this.cam = new ColossusCamera(ctx);
    this.sound = new MachineSound(ctx);
    this.csound = new ColossusSound(ctx);
    ctx.colossus = this;
    const M = ['colossus'] as const;
    const inp = ctx.input;
    inp.registerAction('colossus.wheel', { label: 'Colossus: bucket wheel on / off', keys: ['KeyV'], pad: ['SPECIAL1'], touch: 'r1', modes: M });
    inp.registerAction('colossus.spill', { label: 'Colossus: SPILL the whole belt', keys: ['KeyT'], pad: ['SPECIAL2'], touch: 'r4', modes: M });
    inp.registerAction('colossus.drop', { label: 'Colossus: hold 1 s = DROP the wheel (runaway)', keys: ['KeyG'], pad: ['SPECIAL3'], touch: 'r5', modes: M, kind: 'hold' });
    const ui = ctx.ui;
    ui.addButton({ id: 'colossus.wheel', slot: 'r1', label: 'WHEEL', icon: '⚙️', modes: M, action: 'colossus.wheel', active: () => !!this.machine?.wheelOn });
    ui.addButton({ id: 'colossus.up', slot: 'r2', label: 'BOOM ▲', icon: '▲', modes: M, touchOnly: true, onHold: (on) => (this.touchUp = on) });
    ui.addButton({ id: 'colossus.down', slot: 'r3', label: 'BOOM ▼', icon: '▼', modes: M, touchOnly: true, onHold: (on) => (this.touchDown = on) });
    ui.addButton({ id: 'colossus.spill', slot: 'r4', label: 'SPILL', icon: '⛰️', modes: M, action: 'colossus.spill' });
    ui.addButton({
      id: 'colossus.drop', slot: 'r5', label: 'DROP', icon: '🛞', modes: M, action: 'colossus.drop',
      visible: () => !!this.machine && !this.machine.wheelGone,
      progress: () => {
        const h = ctx.input.heldFor('colossus.drop');
        return h > 0 && !this.dropDone ? Math.min(1, h) : -1;
      },
    });
    ui.addButton({ id: 'colossus.god', slot: 'r6', label: 'GOD GEAR', icon: '⚡', modes: M, touchOnly: true, onPress: () => (this.touchGod = !this.touchGod), active: () => this.touchGod });
    this.chip = ui.addButton({ id: 'colossus.meter', slot: 'chip', label: '', icon: '🏗️', modes: M, priority: 6, visible: () => this.active && this.exists });
    ctx.events.on('originShift', ({ delta }) => this.originShift(delta.x, delta.z));
    ctx.events.on('physicsBudget.cleanup', ({ owner }) => {
      if (owner && owner !== 'colossus') return;
      for (const w of this.runaways.slice()) w.remove();
      this.runaways.length = 0;
    });
  }

  // ─────────────────────────────── build ───────────────────────────────
  init(): void {
    this.mat = libMaterial('vc.flat', this.ctx);
    this.lineMat = new THREE.LineBasicMaterial({ color: 0x1b1b1f });
    warmMaterials(this.ctx, [
      { material: this.mat, shadow: true },
      { material: libMaterial('ic.flat', this.ctx), instanced: 'color', shadow: true },
      { material: libMaterial('emissive.neon', this.ctx) },
      { material: this.lineMat, line: true },
    ]);
    this.ctx.tasks.enqueue('colossus', () => this.buildSlice(), -1);
    onPrewarm(this.ctx, 'became:colossus', () => {
      this.ensureBuilt();
      return this.vis?.root ?? null;
    });
  }

  /** One group LOD per call (≤ ~2–6 ms each); true = done. */
  private buildSlice(): boolean {
    const k = this.buildStep++;
    if (k < 12) {
      const g = GROUPS[Math.floor(k / 3)];
      const lod = k % 3;
      const r = buildGroup(g, lod);
      this.lods[g][lod] = r.geo;
      if (lod === 0) this.ranges[g] = r.ranges;
      return false;
    }
    this.assemble();
    return true;
  }

  ensureBuilt(): boolean {
    if (this.machine) return true;
    try {
      this.ctx.tasks.flush('colossus');
    } catch {
      /* tasks */
    }
    if (!this.machine) {
      while (!this.buildSlice()) {
        /* finish here */
      }
    }
    return !!this.machine;
  }

  private assemble(): void {
    if (this.machine) return;
    const ctx = this.ctx;
    const mat = this.mat ?? libMaterial('vc.flat', ctx);
    const neon = libMaterial('emissive.neon', ctx);
    const root = new THREE.Group();
    root.name = 'colossus';
    root.userData.owner = 'colossus';
    root.visible = false;
    const mesh = (g: GroupName) => {
      const m = new THREE.Mesh(this.lods[g][0], mat);
      m.name = `colossus.${g}`;
      m.castShadow = true;
      m.receiveShadow = true;
      return m;
    };
    const meshes = { base: mesh('base'), upper: mesh('upper'), boom: mesh('boom'), wheel: mesh('wheel') } as Record<GroupName, THREE.Mesh>;
    const upper = new THREE.Group();
    upper.position.set(0, DIM.pivotY, 0);
    const boom = new THREE.Group();
    boom.position.set(0, DIM.footY, DIM.footZ);
    const wheel = new THREE.Group();
    wheel.position.set(DIM.wheelX, 0, DIM.wheelZ);
    const lg = buildLightsGeo();
    const bg = buildBeaconGeo();
    this.extra.push(lg, bg);
    const lights = new THREE.Mesh(lg, neon);
    const beacon = new THREE.Mesh(bg, neon);
    lights.name = 'colossus.lights';
    beacon.name = 'colossus.beacon';
    root.add(meshes.base, upper);
    upper.add(meshes.upper, lights, beacon, boom);
    boom.add(meshes.boom, wheel);
    wheel.add(meshes.wheel);
    ctx.engine.scene.add(root);
    this.vis = { root, upper, boom, wheel, meshes, lights, beacon, lods: this.lods };
    this.belt = new Conveyor(ctx);
    const m = new Machine(ctx, this.belt, this.vis);
    this.machine = m;
    const lod0 = { base: this.lods.base[0], upper: this.lods.upper[0], boom: this.lods.boom[0], wheel: this.lods.wheel[0] };
    this.fall = new Collapse(ctx, m, pieceDefs(lod0, this.ranges, rangeBox), mat, (o) => this.spawnRunawayFrom(o.v));
    m.onCollapse = (side) => {
      if (this.fall && !this.fall.active) this.collapseSide(side);
    };
    m.onRunaway = () => this.dropWheel();
    // cables (6 line segments: mast head → wheel boom), whipping when cut
    const lgeo = new THREE.BufferGeometry();
    lgeo.setAttribute('position', new THREE.BufferAttribute(this.cablePos, 3).setUsage(THREE.DynamicDrawUsage));
    this.lines = new THREE.LineSegments(lgeo, this.lineMat ?? new THREE.LineBasicMaterial({ color: 0x1b1b1f }));
    this.lines.name = 'colossus.cables';
    this.lines.userData.owner = 'colossus';
    this.lines.userData.noOriginShift = true;
    this.lines.frustumCulled = false;
    this.lines.visible = false;
    ctx.engine.scene.add(this.lines);
  }

  // ─────────────────────────────── spawn / control ───────────────────────────────
  spawn(pose?: { position: THREE.Vector3; yaw: number } | null): boolean {
    if (!this.ensureBuilt()) return false;
    const m = this.machine!;
    let x: number, z: number, yaw: number;
    if (pose) {
      x = pose.position.x;
      z = pose.position.z;
      yaw = pose.yaw;
    } else {
      const h = this.ctx.control.handoff();
      yaw = h.yaw;
      x = h.position.x + Math.sin(yaw) * 160;
      z = h.position.z + Math.cos(yaw) * 160;
    }
    this.restoreWhole(false);
    m.setEnabled(true);
    m.place(x, z, yaw);
    m.slew = 0;
    m.slewAim = null;
    m.luffAim = null;
    m.luff = COLOSSUS.boom.startDeg * D2R;
    m.registerDamage();
    m.unfold = 0;
    this.unfoldDust = true;
    this.vis!.root.visible = true;
    this.exists = true;
    this.cablesCut = false;
    this.cableWhip = -1;
    this.eat = null;
    return true;
  }

  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const sys = this;
    const ctx = this.ctx;
    this.playableObj = {
      id: 'colossus',
      mode: 'colossus',
      enter(h: Handoff) {
        sys.enter(h);
      },
      exit(): Handoff {
        const out = sys.handoffOut({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true }, true);
        sys.leave();
        return out;
      },
      place(h: Handoff) {
        sys.spawn({ position: h.position, yaw: h.yaw });
        sys.cam.reset(h.yaw);
      },
      handoff(out: Handoff) {
        return sys.handoffOut(out, false);
      },
      get focus() {
        return sys.active && sys.exists && sys.machine ? sys.focusV.copy(sys.machine.pos) : null;
      },
      explode() {
        sys.collapse();
      },
      reset() {
        sys.restoreWhole(true);
      },
      interact() {
        void ctx.control.become('car');
        return true;
      },
    };
    return this.playableObj;
  }

  private enter(h: Handoff): void {
    if (!this.ensureBuilt()) return;
    const m = this.machine!;
    const near = this.exists && !m.disabled && m.pos.distanceTo(h.position) < 400 && !(this.fall?.active);
    if (!near) this.spawn({ position: h.position, yaw: h.yaw });
    m.wheelOn = true;
    this.active = true;
    this.touchGod = false;
    // the car we came from goes (it would sit under the crawlers)
    const v = this.ctx.vehicle;
    if (v.active && v.state.position.distanceTo(m.pos) < 90) v.despawn();
    this.cam.reset(m.yaw + m.slew);
    this.ctx.events.emit('toast', { text: '🏗️ COLOSSUS BW-1 · W/S crawl · A/D turn · Space/Ctrl boom · V wheel · T spill · hold G drop the wheel', ms: 4200 });
  }

  private leave(): void {
    this.active = false;
    const m = this.machine;
    if (m) {
      m.input.fwd = m.input.turn = m.input.boom = 0;
      m.input.god = false;
      m.creep = 0;
      m.driveT = 0;
    }
    this.eat = null;
    this.touchUp = this.touchDown = this.touchGod = false;
    this.sound.stop();
    this.csound.stop();
  }

  private handoffOut(out: Handoff, exiting: boolean): Handoff {
    const m = this.machine;
    if (m) {
      // beside the crawlers, on the right
      const d = exiting ? 42 : 0;
      out.position.set(m.pos.x - Math.cos(m.yaw) * d, m.pos.y, m.pos.z + Math.sin(m.yaw) * d);
      out.position.y = m.groundAt(out.position.x, out.position.z);
      out.yaw = m.yaw;
      out.velocity.set(Math.sin(m.yaw) * m.speed, 0, Math.cos(m.yaw) * m.speed);
    }
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  // ─────────────────────────────── API ───────────────────────────────
  wheel(on: boolean): void {
    if (this.machine) this.machine.wheelOn = on && !this.machine.wheelGone;
  }

  boom(deg: number): void {
    if (this.machine) this.machine.luffAim = THREE.MathUtils.clamp(deg, COLOSSUS.boom.minDeg, COLOSSUS.boom.maxDeg) * D2R;
  }

  spill(): void {
    const m = this.machine, b = this.belt;
    if (!m || !b || !this.exists) return;
    const n = b.spill(m.rootM);
    if (n > 0) {
      this.ctx.events.emit('toast', { text: `⛰️ SPILL · ${n} pieces rain off the belt`, ms: 1800 });
      rumble(this.ctx, m.pos, 0.7);
    }
  }

  dropWheel(): string {
    const m = this.machine;
    if (!m || !this.exists || m.disabled) return 'error: no Colossus';
    if (m.wheelGone) return 'error: the wheel is already gone (R brings it back)';
    // the boom's stays snap, the boom drops, the wheel rolls off its axle
    this.cutCables();
    m.boomDropped = true;
    _v.set(0, 0, 1).transformDirection(m.boomM);
    _v.y = 0;
    if (_v.lengthSq() < 1e-4) _v.set(Math.sin(m.yaw), 0, Math.cos(m.yaw));
    _v.normalize().multiplyScalar(COLOSSUS.runaway.kick);
    const w = this.spawnRunawayFrom(_v);
    m.wheelGone = true;
    m.wheelOn = false;
    this.csound.groan(1.3, m.pos, true);
    this.ctx.events.emit('toast', { text: '🛞 THE WHEEL IS LOOSE', ms: 2400 });
    if (w) this.ctx.events.emit('bigMoment', { position: w.position.clone(), score: 2.2, kind: 'runaway', subject: w.group, radius: 40 });
    return 'the boom drops and the 400 t wheel rolls away';
  }

  /** A runaway wheel at the machine's wheel pose, with velocity v (LOCAL). */
  private spawnRunawayFrom(v: THREE.Vector3): RunawayWheel | null {
    const m = this.machine;
    if (!m || !this.mat) return null;
    m.wheelM.decompose(_p, _q, _s);
    const vh = Math.sqrt(v.x * v.x + v.z * v.z);
    const w = this.addRunaway(_p, _q, v, -vh / DIM.wheelR);
    m.wheelGone = true;
    _p.set(0, 0, 0).applyMatrix4(m.wheelM);
    this.ctx.events.emit('colossus.runaway', { position: _p.clone() });
    rumble(this.ctx, _p, 1);
    return w;
  }

  private addRunaway(pos: THREE.Vector3, quat: THREE.Quaternion, vel: THREE.Vector3, spin: number): RunawayWheel | null {
    if (!this.ensureBuilt() || !this.mat) return null;
    while (this.runaways.length >= COLOSSUS.runaway.max) this.runaways.shift()?.remove();
    const w = new RunawayWheel(this.ctx, this.lods.wheel[0], this.mat, pos, quat, vel, spin, (x) => {
      const i = this.runaways.indexOf(x);
      if (i >= 0) this.runaways.splice(i, 1);
    });
    this.runaways.push(w);
    return w;
  }

  /** Spawn ▸ Props ▸ Runaway wheel: rolling along yaw (LOCAL ground point). */
  spawnRunaway(at: THREE.Vector3, yaw: number): RunawayWheel | null {
    if (!this.ensureBuilt()) return null;
    let g = at.y;
    try {
      const gg = this.ctx.world.groundHeightAt(at.x, at.z);
      if (Number.isFinite(gg)) g = gg;
    } catch {
      /* world */
    }
    _p.set(at.x, g + DIM.wheelR + 0.4, at.z);
    _q.setFromAxisAngle(UP, yaw);
    const k = COLOSSUS.runaway.kick;
    _v.set(Math.sin(yaw) * k, 0, Math.cos(yaw) * k);
    const w = this.addRunaway(_p, _q, _v, -k / DIM.wheelR);
    if (w) {
      emitDustRing(this.ctx, _p.set(at.x, g, at.z), 14, 12, 4, 0.72, 3);
      this.ctx.events.emit('bigMoment', { position: w.position.clone(), score: 1.6, kind: 'runaway', subject: w.group, radius: 40 });
    }
    return w;
  }

  collapse(): string {
    return this.collapseSide(0);
  }

  private collapseSide(side: number): string {
    const f = this.fall;
    if (!f || !this.exists) return 'error: no Colossus';
    this.eat = null;
    const r = f.start(side);
    if (!r.startsWith('error') && this.machine) {
      this.csound.groan(1.5, this.machine.pos, true);
      setTimeout(() => this.csound.groan(1.3, null, true), 900);
    }
    return r;
  }

  /** R: the machine stands whole again where it is (the wreck goes, the wheel and the cables come back). */
  restoreWhole(toast: boolean): void {
    const m = this.machine;
    if (!m) return;
    const wasFallen = !!this.fall?.active;
    this.fall?.restore();
    this.belt?.dropRiders(m.rootM);
    this.belt?.clearBelt();
    m.restoreDamage();
    m.wheelGone = false;
    m.boomDropped = false;
    m.hingeOn = false;
    if (this.exists) {
      m.setEnabled(true);
      m.place(m.pos.x, m.pos.z, m.yaw);
      if (wasFallen) {
        m.unfold = 0;
        this.unfoldDust = true;
      }
    }
    this.cablesCut = false;
    this.cableWhip = -1;
    if (toast) this.ctx.events.emit('toast', { text: '🏗️ The Colossus stands again', ms: 1600 });
  }

  get stats(): ColossusStats {
    const m = this.machine;
    return {
      active: this.active,
      speed: m ? +(m.speed * 3.6).toFixed(1) : 0,
      boom: m ? Math.round(m.luff / D2R) : 0,
      slew: m ? Math.round(m.slew / D2R) : 0,
      wheel: !!m?.wheelOn,
      eaten: m?.eaten ?? 0,
      belt: this.belt?.belt ?? 0,
      spoilH: this.belt ? +this.belt.spoilMax.toFixed(1) : 0,
      trenchM: m ? Math.round(m.trenchM) : 0,
      parts: m?.partsHp() ?? {},
      collapsed: !!this.fall?.fallen,
      crushed: (m?.crushed ?? 0) + this.runaways.reduce((s, w) => s + w.crushed, 0),
      runaways: this.runaways.length,
    };
  }

  command(args: string[]): string {
    return colossusCommand(this, args);
  }

  horn(): void {
    this.csound.horn(this.machine?.pos ?? null);
  }

  setCam(v: ColossusCam): void {
    this.cam.setView(v);
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    const m = this.machine;
    if (m && this.exists) {
      const f = this.fall;
      const collapsing = !!f && (f.phase === 1 || f.phase === 2);
      this.autopilot(dt);
      m.fixedUpdate(dt, collapsing);
      if (!m.disabled) this.belt?.fixedUpdate(dt, m.rootM, m.wheelM, this.pathFn, m.wheelOn ? (COLOSSUS.wheel.rpm / 60) * Math.PI * 2 : 0);
      f?.fixedUpdate(dt);
    }
    for (const w of this.runaways) w.fixedUpdate(dt);
  }

  update(dt: number, alpha = 1): void {
    const ctx = this.ctx;
    const m = this.machine;
    const realDt = ctx.engine.realDt;
    this.realT += realDt;
    for (const w of this.runaways) w.render();
    if (!m) return;
    if (!this.exists) this.parkedSpawn();
    if (!this.exists) return;
    const controlled = this.active && ctx.game.mode === 'colossus';
    if (controlled) this.readInput(realDt);
    if (m.unfold < 1) {
      if (this.unfoldDust) {
        this.unfoldDust = false;
        for (const c of DIM.crawlers) emitDustRing(ctx, _p.set(c.x, 0, c.z).applyMatrix4(m.rootM), 22, 14, 7, 0.74, 5);
        emitDustRing(ctx, _p.copy(m.pos), 70, 24, 10, 0.76, 6);
        rumble(ctx, m.pos, 0.9);
      }
      m.unfold = Math.min(1, m.unfold + realDt / 1.5);
    }
    const vis = this.vis!;
    m.render(m.disabled ? 1 : alpha, ctx.engine.camera.position, this.realT);
    vis.root.updateMatrixWorld(true);
    if (!m.disabled) this.belt?.update(dt, vis.root.matrixWorld, this.pathFn, true);
    else {
      if (this.belt && (this.belt.belt > 0 || this.belt.riders.length)) this.belt.spill(m.rootM);
      this.belt?.update(dt, m.rootM, this.pathFn, false);
    }
    this.fall?.render(realDt);
    this.cables(realDt);
    m.syncDamage();
    if (m.shake > 0) {
      this.cam.shake(m.shake);
      m.shake = 0;
    }
    if (controlled) {
      this.cam.update(realDt, vis.root, vis.boom, vis.wheel, this.belt!);
      this.audio(realDt, m);
      this.meter(realDt, m);
    }
  }

  /** `?colossus=<commands>` deep link: run once, 1.5 s after the game first drives. */
  private bootCmd: string | null = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('colossus') : null;
  private bootT = 1.5;

  uiUpdate(realDt: number): void {
    const st = this.ctx.game.state;
    if (this.bootCmd && st === 'driving' && (this.bootT -= realDt) <= 0) {
      const c = this.bootCmd;
      this.bootCmd = null;
      try {
        const r = this.ctx.commands.run(c.includes('colossus') || c.includes(';') ? c : `colossus ${c}`);
        console.info('[colossus] deep link:', r);
      } catch (err) {
        console.warn('[colossus] deep link failed', err);
      }
    }
    if (this.active && (st !== 'driving' || this.ctx.game.mode !== 'colossus')) {
      this.sound.stop();
      this.csound.stop();
    }
  }

  private readInput(realDt: number): void {
    const ctx = this.ctx;
    const m = this.machine!;
    const st = ctx.input.state;
    const inp = m.input;
    inp.fwd = THREE.MathUtils.clamp(st.moveY || 0, -1, 1);
    inp.turn = THREE.MathUtils.clamp(st.moveX || 0, -1, 1);
    inp.boom = (st.up > 0.3 || this.touchUp ? 1 : 0) - (st.down > 0.3 || this.touchDown ? 1 : 0);
    inp.god = !!st.boost || this.touchGod;
    if (Math.abs(inp.fwd) > 0.05 || Math.abs(inp.turn) > 0.05) {
      this.eat = null;
      m.creep = 0;
      m.driveT = 0;
    }
    // the boom slews toward where the camera looks
    if (this.cam.looked) {
      if (this.cam.view === 'chase') m.slewAim = wrap(this.cam.heading() - m.yaw);
      else m.slewAim = wrap((m.slewAim ?? m.slew) - (st.lookX || 0) * 0.0022);
    }
    if (ctx.input.pressed('colossus.wheel')) {
      if (m.wheelGone) ctx.events.emit('toast', { text: '🛞 The wheel is gone: R brings it back', ms: 1500 });
      else {
        m.wheelOn = !m.wheelOn;
        ctx.events.emit('toast', { text: m.wheelOn ? '⚙️ WHEEL ON' : '⚙️ wheel off', ms: 1000 });
      }
    }
    if (ctx.input.pressed('colossus.spill')) this.spill();
    if (ctx.input.held('colossus.drop')) {
      if (!this.dropDone && ctx.input.heldFor('colossus.drop') >= 1) {
        this.dropDone = true;
        const r = this.dropWheel();
        if (r.startsWith('error')) ctx.events.emit('toast', { text: r.replace(/^error: /, ''), ms: 1500 });
      }
    } else this.dropDone = false;
    void realDt;
  }

  private audio(realDt: number, m: Machine): void {
    const ctx = this.ctx;
    const on = ctx.game.state === 'driving' && !m.disabled;
    const top = COLOSSUS.drive.godKmh / 3.6;
    this.sound.update(on, true, Math.min(1.2, Math.abs(m.speed) / top + (m.wheelOn ? 0.15 : 0)), Math.abs(m.input.fwd), realDt);
    const n = m.takeClanks();
    if (on && n > 0 && m.wheelOn) clankSound(ctx, 0.25);
    const b = this.belt;
    this.csound.update(on, b ? b.belt / Math.max(1, b.capacity) : 0, m.wheelOn, realDt);
    // the lattice groans when it slews hard or tilts
    const dt = Math.max(1e-3, realDt);
    const slewRate = Math.abs(m.slew - this.lastSlew) / dt;
    const tilt = m.pitch + m.roll;
    const tiltRate = Math.abs(tilt - this.lastTilt) / dt;
    this.lastSlew = m.slew;
    this.lastTilt = tilt;
    if (on && (slewRate > 0.09 || tiltRate > 0.02)) this.csound.groan(0.8, m.pos);
    // two long blasts of the horn before it moves off (the real ones warn the pit)
    if (Math.abs(m.speed) < 0.02 && Math.abs(m.input.fwd) < 0.05) this.still += realDt;
    else {
      if (this.still > 3 && on) this.csound.horn(m.pos);
      this.still = 0;
    }
  }

  private meter(realDt: number, m: Machine): void {
    if ((this.chipT -= realDt) > 0 || !this.chip) return;
    this.chipT = 0.25;
    const b = this.belt;
    const s = m.disabled ? 'DOWN' : `${(Math.abs(m.speed) * 3.6).toFixed(1)} km/h`;
    this.chip.setLabel(`${s} · boom ${Math.round(m.luff / D2R)}° · ${m.wheelGone ? 'no wheel' : m.wheelOn ? 'wheel ON' : 'wheel off'} · eaten ${m.eaten} · belt ${b?.belt ?? 0} · spoil ${Math.round(b?.spoilMax ?? 0)} m`);
  }

  // ─────────────────────────────── cables ───────────────────────────────
  private cutCables(): void {
    if (this.cablesCut) return;
    this.cablesCut = true;
    this.cableWhip = 0;
    for (let i = 0; i < NCAB; i++) {
      this.cableTip[i * 3] = this.cablePos[i * 6 + 3];
      this.cableTip[i * 3 + 1] = this.cablePos[i * 6 + 4];
      this.cableTip[i * 3 + 2] = this.cablePos[i * 6 + 5];
    }
    const m = this.machine;
    if (m) {
      _p.set(0, DIM.mastTop.y, DIM.mastTop.z).applyMatrix4(m.upperM);
      try {
        this.ctx.fx.sparks(_p, UP, 2);
      } catch {
        /* fx */
      }
    }
  }

  private cables(realDt: number): void {
    const L = this.lines, vis = this.vis, m = this.machine;
    if (!L || !vis || !m) return;
    const pos = this.cablePos;
    const fell = !!this.fall?.fallen;
    if (fell && !this.cablesCut) this.cutCables();
    if (!this.cablesCut) {
      L.visible = vis.root.visible && !m.disabled;
      if (!L.visible) return;
      const um = vis.upper.matrixWorld, bm = vis.boom.matrixWorld;
      for (let i = 0; i < NCAB; i++) {
        const s = i < 3 ? 1 : -1;
        const j = i % 3;
        const off = j === 2 ? 0 : j === 0 ? -0.6 : 0.6;
        _p.set(s * DIM.mastTop.x + off, DIM.mastTop.y, DIM.mastTop.z).applyMatrix4(um);
        if (j === 2) _v.set(s * 2.4, 3.2, 44).applyMatrix4(bm);
        else _v.set(s * DIM.stay.x + off, DIM.stay.y, DIM.stay.z).applyMatrix4(bm);
        pos[i * 6] = _p.x;
        pos[i * 6 + 1] = _p.y;
        pos[i * 6 + 2] = _p.z;
        pos[i * 6 + 3] = _v.x;
        pos[i * 6 + 4] = _v.y;
        pos[i * 6 + 5] = _v.z;
      }
    } else {
      if (this.cableWhip < 0) {
        L.visible = false;
        return;
      }
      this.cableWhip += realDt;
      const T = 3.5;
      if (this.cableWhip > T) {
        this.cableWhip = -1;
        L.visible = false;
        return;
      }
      L.visible = true;
      const k = this.cableWhip / T;
      // anchor: the mast head (standing machine or the fallen mast piece)
      if (!(fell && this.fall?.mastTop(_p))) _p.set(0, DIM.mastTop.y, DIM.mastTop.z).applyMatrix4(vis.upper.matrixWorld);
      const t = this.cableWhip;
      for (let i = 0; i < NCAB; i++) {
        const amp = 26 * (1 - k);
        const tx = this.cableTip[i * 3], ty = this.cableTip[i * 3 + 1], tz = this.cableTip[i * 3 + 2];
        const shrink = 1 - k * 0.75;
        pos[i * 6] = _p.x;
        pos[i * 6 + 1] = _p.y;
        pos[i * 6 + 2] = _p.z;
        pos[i * 6 + 3] = _p.x + (tx - _p.x) * shrink + Math.sin(t * 9 + i * 1.7) * amp;
        pos[i * 6 + 4] = _p.y + (ty - _p.y) * shrink + Math.cos(t * 7 + i * 2.3) * amp * 0.6 - k * 30;
        pos[i * 6 + 5] = _p.z + (tz - _p.z) * shrink + Math.sin(t * 11 + i * 0.9) * amp;
      }
    }
    const attr = L.geometry.getAttribute('position') as THREE.BufferAttribute;
    attr.needsUpdate = true;
  }

  // ─────────────────────────────── the parked one ───────────────────────────────
  parkedLocal(out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    const P = COLOSSUS.parked;
    return out.set(P.ax - o.x, 0, P.az - o.z);
  }

  /** Within 1.5 km of the quarry spot and no machine anywhere: it waits there (wheel off). */
  private parkedSpawn(): void {
    if ((this.parkedChecked -= this.ctx.engine.realDt) > 0) return;
    this.parkedChecked = 1;
    const f = this.ctx.control.active.focus ?? this.ctx.engine.camera.position;
    this.parkedLocal(_p);
    const dx = f.x - _p.x, dz = f.z - _p.z;
    if (dx * dx + dz * dz > 1500 * 1500) return;
    this.spawn({ position: _p, yaw: COLOSSUS.parked.yaw });
    if (this.machine) {
      this.machine.unfold = 1;
      this.machine.wheelOn = false;
    }
    this.unfoldDust = false;
  }

  // ─────────────────────────────── autopilot (agent) ───────────────────────────────
  /** `colossus eat`: face the lot, get the wheel to its facade, then creep in with the boom sweeping the face. */
  startEat(lot: LotRec | null, fx: number, fz: number): string {
    const m = this.machine;
    if (!m || !this.exists) return 'error: no Colossus';
    const dx = fx - m.pos.x, dz = fz - m.pos.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    const yaw = Math.atan2(dx, dz);
    const reach = DIM.footZ + DIM.wheelZ + DIM.wheelR - 2;
    if (d > reach + 40 || d < reach - 60) {
      // too far / too close: it unfolds again right in front of the facade
      m.place(fx - Math.sin(yaw) * (reach + 10), fz - Math.cos(yaw) * (reach + 10), yaw);
      m.unfold = 0;
      this.unfoldDust = true;
    } else m.yawAim = yaw;
    m.slewAim = 0;
    m.wheelOn = true;
    const g = m.groundAt(fx, fz);
    // the wheel's bottom just above the street
    const lo = Math.asin(THREE.MathUtils.clamp((g + DIM.wheelR + 1 - (m.pos.y + DIM.pivotY + DIM.footY)) / DIM.wheelZ, -0.5, 0.5));
    m.luffAim = lo;
    this.eat = { lot, fx, fz, t: 0, phase: 'approach', up: true, lo };
    if (this.active) this.cam.reset(yaw);
    return 'ok';
  }

  private autopilot(dt: number): void {
    const e = this.eat, m = this.machine;
    if (!e || !m) return;
    e.t += dt;
    const reach = DIM.footZ + DIM.wheelZ + DIM.wheelR - 2;
    const dx = e.fx - m.pos.x, dz = e.fz - m.pos.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (e.phase === 'approach') {
      if (m.yawAim === null) {
        m.driveT = 0.2;
        m.driveDir = 1;
        m.driveGod = d - reach > 15;
      }
      if (d <= reach + 1 || e.t > 40) {
        e.phase = 'eat';
        e.t = 0;
        m.driveT = 0;
      }
      return;
    }
    // eat: creep in, the boom sweeps the face from the street to ~6 floors up
    m.creep = 0.25;
    const hi = e.lo + 16 * D2R;
    if (m.luffAim === null || Math.abs(m.luff - m.luffAim) < 0.01) {
      e.up = !e.up;
      m.luffAim = e.up ? hi : e.lo;
    }
    if (e.t > 120 || (e.lot && e.lot.ruined) || d < reach - 90) {
      m.creep = 0;
      m.luffAim = e.lo + 6 * D2R;
      this.eat = null;
    }
  }

  originShift(dx: number, dz: number): void {
    this.machine?.originShift(dx, dz);
    this.belt?.originShift(dx, dz);
    this.fall?.originShift(dx, dz);
    this.cam.originShift(dx, dz);
    if (this.eat) {
      this.eat.fx -= dx;
      this.eat.fz -= dz;
    }
    for (let i = 0; i < NCAB; i++) {
      this.cableTip[i * 3] -= dx;
      this.cableTip[i * 3 + 2] -= dz;
    }
  }

  dispose(): void {
    this.ctx.tasks.cancel('colossus');
    this.sound.stop();
    this.csound.stop();
    for (const w of this.runaways) w.remove();
    this.runaways.length = 0;
    this.fall?.restore();
    this.belt?.dispose();
    this.machine?.dispose();
    if (this.vis) this.vis.root.removeFromParent();
    for (const g of GROUPS) for (const geo of this.lods[g]) geo?.dispose();
    for (const g of this.extra) g.dispose();
    this.lines?.removeFromParent();
    this.lines?.geometry.dispose();
    this.lineMat?.dispose();
    if (this.ctx.colossus === this) this.ctx.colossus = undefined;
  }
}

