import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import { G, groups } from '../../core/Physics';
import { sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { FleetVehicleHandle } from '../fleet/types';
import { DUMMY_LOOK, DummySeats, playerScale, seatDummies } from '../fleet/special/Dummies';
import { CRASHLAB } from './config';
import { Grade } from './Grade';
import { Report } from './Report';
import { FAR_RAIL, BACK_S, LabSite, Survey, fitGrade, type LabFrame } from './Site';
import { SLED_HALF, Sled } from './Sled';
import { LabSound } from './sound';
import { Targets } from './Targets';
import { LAB_TARGETS, type ICrashLab, type LabDummies, type LabReport, type LabTarget } from './types';

type Phase = 'idle' | 'boarding' | 'armed' | 'countdown' | 'run' | 'flight' | 'impact';
type CamView = 'none' | 'side' | 'over' | 'dummy' | 'after';

const KMH = 3.6;
const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _lab = { s: 0, x: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _zero = { x: 0, y: 0, z: 0 };

interface Launch {
  m: THREE.Matrix4;
  vel: THREE.Vector3;
  seed: number;
}

/**
 * T6-N02 · Crash Lab: the system. Owns the (single) built site (the surveyed main lab or a `lab here` portable rail),
 * its sled(s), the target, the payload lock (PlayerVehicle.lockTo), the timing gate (time hold + high-speed grade +
 * booth cameras), dummies / airbags, the measurements and the results card. Slot postCamera: the booth cameras are
 * written after the rig. ABSOLUTE frame → every LOCAL pose is derived per step (floating-origin free); the only
 * cached LOCAL points (contact point, lock pose, boarding start) are shifted on `originShift`.
 */
export class CrashLabSystem implements FeatureSystem, ICrashLab {
  readonly name = 'crashlab';
  private survey: Survey | null = null;
  private main: LabFrame | null = null;
  private lab: LabSite | null = null;
  private targets: Targets | null = null;
  private sled: Sled | null = null;
  private opp: Sled | null = null;
  private oppCar: FleetVehicleHandle | null = null;
  private oppLift = 0.12;
  private oppDelay = 0;
  oppDef = 'semi';
  private sledGeo: { body: THREE.BufferGeometry; flame: THREE.BufferGeometry } | null = null;
  readonly grade: Grade;
  readonly report: Report;
  private sound: LabSound;
  // settings
  speedKmh = CRASHLAB.speed.kmh;
  target: LabTarget = 'block';
  dummies: LabDummies = 2;
  payload = 'current';
  slowmo = true;
  hud = true;
  // state
  private phase: Phase = 'idle';
  private lock = { p: new THREE.Vector3(), q: new THREE.Quaternion(), v: new THREE.Vector3(), cycle: 0 };
  private boardT = 0;
  private boardFrom = new THREE.Vector3();
  private boardQ = new THREE.Quaternion();
  private countT = 0;
  private fireHeld = false;
  private holdTurbo = 0;
  private leaveT = 0;
  private gateDone = false;
  private contactDone = false;
  private holdT = -1;
  private testClock = 0;
  private streak = 0;
  private testN = 0;
  private V = 0;
  private massKg = 1500;
  private payloadName = 'car';
  private readonly contact = new THREE.Vector3();
  private contactSteps = -1;
  private vBefore = 0;
  private broke = false;
  private mach = false;
  private machDone = false;
  private backDone = false;
  private keep: number | null = null;
  private peakG = 0;
  private parts = 0;
  private carPanes = 0;
  private destroyed = 0;
  private cardT = -1;
  private camView: CamView = 'none';
  private savedFov = 0;
  last: LabReport | null = null;
  // dummies / airbags
  private readonly seats: DummySeats;
  private testDummies = 0;
  private jerkT = -1;
  private thrownIds: number[] = [];
  private furthest = 0;
  private measureT = 0;
  private launchQ: Launch[] = [];
  private launchSpare: Launch[] = [];
  private bags: THREE.InstancedMesh | null = null;
  private bagT = -1;
  private bagGeo: THREE.SphereGeometry | null = null;
  // HUD
  private chip: HudButtonHandle | null = null;
  private fireBtn: HudButtonHandle | null = null;
  private chipText = '';
  private ray: RAPIER.Ray | null = null;
  private offs: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.seats = new DummySeats(ctx, 7100, 20);
    this.grade = new Grade(ctx);
    this.sound = new LabSound(ctx);
    this.report = new Report(ctx, { next: () => this.next(), again: () => this.reset(), close: () => this.closeCard() });
    ctx.crashlab = this;
    this.chip = ctx.ui.addButton({
      id: 'crashlab.chip', slot: 'chip', label: '120 km/h · BLOCK', icon: '🧪', modes: ['car'], priority: 3,
      visible: () => this.locked, onPress: () => this.cycleSpeed(1), onLongPress: () => this.cycleTarget(1),
    });
    this.fireBtn = ctx.ui.addButton({
      id: 'crashlab.fire', slot: 'context', label: 'FIRE (hold)', icon: '🚀', modes: ['car'], priority: 6, touchOnly: true,
      visible: () => this.phase === 'armed' || this.phase === 'countdown', onHold: (down) => (this.fireHeld = down),
      progress: () => (this.phase === 'armed' ? Math.min(1, this.holdTurbo) : -1),
    });
  }

  // ─────────────────────────────── ICrashLab ───────────────────────────────
  get site(): { ax: number; az: number; yaw: number } | null {
    return this.main ? { ax: this.main.ax, az: this.main.az, yaw: this.main.yaw } : null;
  }
  get armed(): boolean {
    return this.phase === 'armed' || this.phase === 'countdown';
  }
  get firing(): boolean {
    return this.phase === 'run' || this.phase === 'flight' || this.phase === 'impact';
  }
  get locked(): boolean {
    return this.phase === 'boarding' || this.phase === 'armed' || this.phase === 'countdown' || this.phase === 'run';
  }
  private get pv(): PlayerVehicle {
    return this.ctx.vehicle as unknown as PlayerVehicle;
  }

  init(): void {
    const ctx = this.ctx;
    this.survey = new Survey(ctx);
    ctx.tasks.enqueue('crashlab', () => {
      if (!this.survey) return true;
      const done = this.survey.step(4);
      if (done) this.main = this.survey.best;
      return done;
    }, -1);
    this.sledGeo = Sled.buildGeo();
    this.grade.init();
    this.report.init();
    this.bagGeo = new THREE.SphereGeometry(0.34, 12, 8);
    const bagMat = sharedStandard({ color: 0xf6f4ee, roughness: 0.7, metalness: 0 });
    const bags = new THREE.InstancedMesh(this.bagGeo, bagMat, 4);
    bags.name = 'crashlab.airbags';
    bags.frustumCulled = false;
    bags.visible = false;
    bags.userData.noOriginShift = true; // LOCAL matrices rewritten every frame
    bags.userData.owner = 'crashlab';
    this.bags = bags;
    ctx.engine.scene.add(bags);
    warmMaterials(ctx, [{ material: bagMat, instanced: true }]);
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.onShift(e.delta.x, e.delta.z)),
      ev.on('carReset', () => this.onCarReset()),
      ev.on('partDetached', (e) => {
        if (this.firing && e.part.indexOf(':') < 0) this.parts++;
      }),
      ev.on('glassBreak', (e) => {
        if (this.firing && e.shattered) this.carPanes = 1;
      }),
      ev.on('damage.destroyed', () => {
        if (this.firing) this.destroyed++;
      }),
      ev.on('perf.prewarm', (e) => {
        if (e.key === 'crashlab') this.ensureSurvey();
      }),
    );
  }

  /** The survey, finished now (Teleport menu, `lab go`). */
  ensureSurvey(): LabFrame | null {
    if (!this.main && this.survey) {
      while (!this.survey.step(50));
      this.main = this.survey.best;
    }
    return this.main;
  }

  // ─────────────────────────────── site lifecycle ───────────────────────────────
  private buildSite(f: LabFrame): void {
    this.dropSite();
    const ctx = this.ctx;
    const lab = new LabSite(ctx, f);
    lab.build();
    this.lab = lab;
    this.targets = new Targets(ctx, lab);
    if (f.hall && this.target === 'world') this.target = 'block';
    this.targets.set(this.target);
    if (this.sledGeo) {
      this.sled = new Sled(ctx, this.sledGeo, 1);
      ctx.engine.scene.add(this.sled.root);
      this.sled.park(SLED_HALF);
      this.sled.frame(lab, 1, 0);
    }
    this.setupOpp();
  }

  private dropSite(): void {
    this.release(false);
    this.oppCar?.despawn();
    this.oppCar = null;
    this.opp?.dispose();
    this.opp = null;
    this.sled?.dispose();
    this.sled = null;
    this.targets?.dispose();
    this.targets = null;
    this.lab?.dispose();
    this.lab = null;
    this.phase = 'idle';
  }

  /** The head-on sled + its fleet payload on the far rail (only for the head-on target). */
  private setupOpp(): void {
    const lab = this.lab;
    this.oppCar?.despawn();
    this.oppCar = null;
    if (!lab || this.target !== 'headon' || !this.sledGeo) {
      this.opp?.hide();
      return;
    }
    if (!this.opp) {
      this.opp = new Sled(this.ctx, this.sledGeo, -1);
      this.ctx.engine.scene.add(this.opp.root);
    }
    const sPark = lab.f.L + FAR_RAIL - SLED_HALF - 4;
    this.opp.park(sPark);
    this.opp.frame(lab, 1, 0);
    const fl = this.ctx.fleet;
    const def = fl?.def(this.oppDef) ?? fl?.def('semi');
    if (!fl || !def) return;
    const half = def.body.length / 2;
    const sc = sPark - SLED_HALF + 0.3 + half;
    const p = lab.toLocal(0, lab.railY(sc) + CRASHLAB.sled.deck, sc, new THREE.Vector3());
    const h = fl.spawn(def.id, { position: p, yaw: lab.f.yaw + Math.PI }, { ai: 'none', seed: 4242 });
    if (!h) return;
    this.oppCar = h;
    const b = h.body;
    this.oppLift = b ? b.translation(_rv).y - p.y : 0.12;
  }

  private oppHalf(): number {
    return (this.oppCar?.def.body.length ?? 6) / 2;
  }

  // ─────────────────────────────── commands / actions ───────────────────────────────
  go(): string {
    const f = this.ensureSurvey();
    if (!f) return 'error: no site';
    if (!this.lab || this.lab.f !== f) this.buildSite(f);
    void this.board(true);
    const d = this.ctx.origin.offset;
    return `crash lab at ${Math.round(f.ax)}, ${Math.round(f.az)} (local ${Math.round(f.ax - d.x)}, ${Math.round(f.az - d.z)}), rail ${f.L} m, target ${this.target}, ${this.speedKmh} km/h`;
  }

  here(): string {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const st = ctx.vehicle.state;
    const car = ctx.game.mode === 'car' && ctx.vehicle.active;
    const cam = ctx.engine.camera;
    const at = car ? st.position : cam.position;
    let yaw: number;
    if (car) yaw = Math.atan2(st.forward.x, st.forward.z);
    else {
      cam.getWorldDirection(_v);
      yaw = Math.atan2(_v.x, _v.z);
    }
    const S = CRASHLAB.site;
    const ax = at.x + off.x - Math.sin(yaw) * 2, az = at.z + off.z - Math.cos(yaw) * 2;
    const base = { ax, az, yaw };
    const fit = fitGrade(ctx, base, -30, S.portableRail + 60, 0.7);
    const f: LabFrame = { ...base, L: S.portableRail, a: fit.a, b: fit.b, hall: false, portable: true };
    if (this.target !== 'headon') this.target = 'world';
    this.buildSite(f);
    void this.board(true);
    return `portable rail ${S.portableRail} m heading ${Math.round((((yaw * 180) / Math.PI) % 360 + 360) % 360)}°: target ${this.target} (lab target block|glass|… to put one at the end)`;
  }

  /** Put the payload on the sled (become the fleet payload first). */
  private async board(snap: boolean, direct = false): Promise<void> {
    this.boardBusy++;
    try {
      await this.boardInner(snap, direct);
    } finally {
      this.boardBusy--;
    }
    if (this.boardBusy === 0 && this.pendingFire && this.phase === 'armed') {
      this.pendingFire = false;
      this.startCountdown();
    }
  }

  private boardBusy = 0;
  private pendingFire = false;

  private async boardInner(snap: boolean, direct: boolean): Promise<void> {
    const ctx = this.ctx;
    const want = this.payload === 'current' ? null : this.payload.startsWith('fleet.') ? this.payload : `fleet.${this.payload}`;
    try {
      if (want && ctx.control.active?.id !== want) await ctx.control.become(want);
      else if (ctx.game.mode !== 'car') await ctx.control.become('car');
    } catch {
      /* stay with what we have */
    }
    if (!this.lab || !this.sled) return;
    this.restoreTest();
    const v = this.pv;
    const lab = this.lab;
    this.sled.park(SLED_HALF);
    this.poseLock(SLED_HALF, 0);
    // far away: the game's own teleport (fade, streaming prepare, origin re-centre); its carReset boards us
    const far = ctx.vehicle.state.position.distanceToSquared(this.lock.p) > 800 * 800;
    // not playing yet (title / menu / garage: a deep link at boot): board once the drive starts, through the teleport
    if (snap && far && !direct && ctx.game.state !== 'driving' && ctx.game.state !== 'paused') {
      this.wantBoard = true;
      return;
    }
    if (snap && far && !direct && ctx.game.state === 'driving' && ctx.vehicle.active && !ctx.vehicle.state.exploded) {
      this.arriving = 6;
      ctx.game.teleportCar({ position: { x: this.lock.p.x, y: this.lock.p.y - v.lockLift, z: this.lock.p.z }, yaw: lab.f.yaw });
      return;
    }
    if (snap) {
      // full health, placed on the deck (vehicle.reset restores the car)
      v.reset({ position: { x: this.lock.p.x, y: this.lock.p.y - v.lockLift, z: this.lock.p.z }, yaw: lab.f.yaw });
      v.lockTo(this.lock);
      this.phase = 'armed';
      try {
        ctx.cameraRig.setMode('chase');
        ctx.cameraRig.snap();
      } catch {
        /* camera */
      }
    }
    this.seatDummies();
  }

  fire(): string {
    if (!this.lab) return 'error: no lab (lab go / lab here)';
    if (this.boardBusy > 0 || this.arriving > 0 || this.wantBoard) {
      this.pendingFire = true;
      return `boarding, then firing at ${this.speedKmh} km/h into ${this.target}`;
    }
    if (this.phase === 'idle' || this.phase === 'impact' || this.phase === 'flight') {
      this.pendingFire = true;
      void this.board(true);
      return `boarding, then firing at ${this.speedKmh} km/h into ${this.target}`;
    }
    if (this.phase === 'armed') this.startCountdown();
    return `firing at ${this.speedKmh} km/h into ${this.target}`;
  }

  private startCountdown(): void {
    if (this.phase !== 'armed') return;
    this.phase = 'countdown';
    this.countT = 0;
    this.lastBeep = -1;
  }

  abort(): void {
    if (this.phase === 'countdown') {
      this.phase = 'armed';
      this.grade.setCount('');
      this.ctx.events.emit('toast', { text: '🧪 countdown aborted' });
    }
  }

  /** R / AGAIN: everything whole again, the payload back on the sled at full health. */
  reset(): void {
    this.closeCard();
    if (!this.lab) return;
    void this.board(true);
  }

  next(): string {
    const S = CRASHLAB.speed;
    const nk = Math.min(S.max, this.speedKmh * 2);
    this.speedKmh = nk >= S.max * 0.97 ? S.max : Math.round(nk);
    this.closeCard();
    if (this.lab) void this.board(true);
    return `NEXT: ${this.speedKmh} km/h`;
  }

  private closeCard(): void {
    this.report.hide();
    this.cardT = -1;
    this.setCam('none');
  }

  cycleSpeed(d: number): void {
    const sn = CRASHLAB.speed.snaps;
    let i = sn.findIndex((k) => k >= this.speedKmh - 0.5);
    if (i < 0) i = sn.length - 1;
    else if (sn[i] > this.speedKmh + 0.5 && d > 0) i--;
    i = (i + d + sn.length) % sn.length;
    this.speedKmh = sn[i];
    this.ctx.events.emit('toast', { text: `🧪 ${this.speedKmh} km/h` });
  }

  cycleTarget(d: number): void {
    const list = this.lab && !this.lab.f.hall ? [...LAB_TARGETS, 'world' as LabTarget] : LAB_TARGETS;
    const i = Math.max(0, list.indexOf(this.target));
    this.setTarget(list[(i + d + list.length) % list.length]);
    this.ctx.events.emit('toast', { text: `🧪 target: ${this.target}` });
  }

  setTarget(t: LabTarget): void {
    this.target = t;
    if (this.firing) return; // takes effect on the next reset
    this.targets?.set(t);
    this.setupOpp();
  }

  // ─────────────────────────────── per step ───────────────────────────────
  /** Lock pose for the payload whose sled centre is at rail metre s, moving at v m/s. */
  private poseLock(sSled: number, v: number): void {
    const lab = this.lab;
    if (!lab) return;
    const pv = this.pv;
    const half = pv.halfLength || 2.1;
    const sp = sSled + SLED_HALF - 0.3 - half;
    lab.toLocal(0, lab.railY(sp) + CRASHLAB.sled.deck + pv.lockLift, sp, this.lock.p);
    lab.quat(this.lock.q);
    const fw = lab.forward;
    this.lock.v.set(fw.x * v, lab.f.b * v, fw.z * v);
  }

  /** Front of the payload (rail metre). */
  private payloadFront(): number {
    const lab = this.lab;
    const b = this.ctx.vehicle.chassis;
    if (!lab || !b) return -Infinity;
    const t = b.translation(_rv);
    _p.set(t.x, t.y, t.z);
    return lab.toLab(_p, _lab).s + (this.pv.halfLength || 2.1);
  }

  fixedUpdate(dt: number): void {
    const lab = this.lab;
    const sled = this.sled;
    if (!lab || !sled) return;
    const pv = this.pv;
    const ph = this.phase;
    if (ph === 'idle') {
      this.stepOpp(dt, false);
      return;
    }
    if (ph === 'boarding') {
      this.boardT = Math.min(1, this.boardT + dt / 0.5);
      this.poseLock(sled.s, 0);
      const k = this.boardT * this.boardT * (3 - 2 * this.boardT);
      this.lock.p.lerpVectors(this.boardFrom, _v.copy(this.lock.p), k);
      this.lock.q.slerpQuaternions(this.boardQ, _q.copy(this.lock.q), k);
      if (this.boardT >= 1) {
        this.phase = 'armed';
        this.seatDummies();
        this.ctx.events.emit('toast', { text: '🧪 locked on the sled · hold Shift (BOOST / FIRE) to launch · Q / E target / speed · hold S to leave' });
      }
      return;
    }
    if (ph === 'armed' || ph === 'countdown') {
      this.poseLock(sled.s, 0);
      this.stepOpp(dt, false);
      return;
    }
    if (ph === 'run') {
      if (this.ctx.vehicle.state.exploded || !pv.lock) {
        this.releasePayload(lab, sled.v);
        return;
      }
      const stopped = sled.step(dt);
      this.stepOpp(dt, true);
      this.poseLock(sled.s, sled.v);
      // transit → test speed: the water brakes scream (spray sheets every 0.2 s)
      if (sled.braking) {
        if (!this.braking) {
          this.braking = true;
          this.sprayT = 0;
          this.sound.hiss(1);
        }
        if ((this.sprayT -= dt) <= 0) {
          this.sprayT = 0.2;
          sled.spray(lab, sled.v * 0.6);
        }
      } else this.braking = false;
      // Mach: the hall's glass goes as the shock arrives with the payload
      const front = this.payloadFront();
      if (this.mach && !this.machDone && front > lab.f.L - 160) this.machShatter();
      this.checkGate(front, sled.v);
      if (stopped) {
        sled.spray(lab, this.V);
        this.sound.hiss(Math.min(1, this.V / 60));
        this.releasePayload(lab, this.V);
      }
      return;
    }
    if (ph === 'flight') {
      this.stepOpp(dt, true);
      const front = this.payloadFront();
      this.checkGate(front, this.V);
      if (this.mach && !this.machDone && front > lab.f.L - 160) this.machShatter();
      if (!this.contactDone) this.checkContact(front, dt);
      return;
    }
    if (ph === 'impact') {
      this.stepOpp(dt, true);
      this.measure(dt);
    }
  }

  /** The head-on sled + its payload (held on the deck until the opp sled stops: then free with its velocity). */
  private stepOpp(dt: number, running: boolean): void {
    const opp = this.opp;
    const lab = this.lab;
    const car = this.oppCar;
    if (!opp || !lab || this.target !== 'headon') return;
    if (running && !opp.running && !opp.stopped) {
      this.oppDelay -= dt;
      if (this.oppDelay <= 0) opp.launch(this.V, lab.f.L + CRASHLAB.sled.brakeGap + SLED_HALF);
    }
    const s0 = opp.s;
    const stopped = running ? opp.step(dt) : false;
    if (!car || !car.alive) return;
    const b = car.body;
    if (!b) return;
    if (stopped) {
      opp.spray(lab, this.V);
      b.enableCcd(true);
      return;
    }
    if (opp.stopped) return;
    // held on the deck at the START of this step, moving with the sled (integrates to the new position)
    const half = this.oppHalf();
    const sc = s0 - SLED_HALF + 0.3 + half;
    lab.toLocal(0, lab.railY(sc) + CRASHLAB.sled.deck + this.oppLift, sc, _p);
    lab.quat(_q);
    _q.multiply(_qFlip);
    const fw = lab.forward;
    const v = opp.v;
    b.setTranslation(_p, true);
    b.setRotation(_q, true);
    b.setLinvel({ x: -fw.x * v, y: -lab.f.b * v, z: -fw.z * v }, true);
    b.setAngvel(_zero, true);
  }

  private releasePayload(lab: LabSite, v: number): void {
    const pv = this.pv;
    pv.lockTo(null);
    const b = this.ctx.vehicle.chassis;
    if (b) {
      b.enableCcd(true);
      const fw = lab.forward;
      b.setLinvel({ x: fw.x * v, y: lab.f.b * v, z: fw.z * v }, true);
    }
    this.phase = 'flight';
    this.thrawTargets();
  }

  private thrawTargets(): void {
    this.targets?.thaw();
  }

  private gateDist(v: number): number {
    const Gt = CRASHLAB.gate;
    return Math.min(Gt.maxDist, Math.max(Gt.minDist, v * Gt.lead));
  }

  private faceFor(): number {
    const lab = this.lab!;
    if (this.target === 'headon' && this.opp && this.opp.running) return this.opp.s - SLED_HALF + 0.3 + 0; // opp front
    return lab.f.L;
  }

  private checkGate(front: number, v: number): void {
    if (this.gateDone || !this.lab) return;
    const face = this.target === 'world' ? this.worldAhead(front) : this.faceFor();
    const closing = this.target === 'headon' ? v * 2 : v;
    if (face - front <= this.gateDist(closing)) this.gate();
  }

  /** Portable rail: the first thing ahead of the payload (ray), as a rail metre (Infinity = nothing in range). */
  private worldAhead(front: number): number {
    const b = this.ctx.vehicle.chassis;
    const lab = this.lab;
    if (!b || !lab) return Infinity;
    if (!this.ray) this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
    const t = b.translation(_rv);
    const fw = lab.forward;
    const half = this.pv.halfLength || 2.1;
    const r = this.ray;
    r.origin.x = t.x + fw.x * (half - 0.4);
    r.origin.y = t.y + 0.4;
    r.origin.z = t.z + fw.z * (half - 0.4);
    r.dir.x = fw.x;
    r.dir.y = 0;
    r.dir.z = fw.z;
    const len = Math.max(8, this.V * 0.1 + 8);
    const hit = this.ctx.physics.world.castRay(r, len, true, undefined, groups(G.ALL, G.WORLD | G.PARKED | G.PROP | G.PLANE), undefined, b);
    if (!hit) return Infinity;
    return front + hit.timeOfImpact - 0.4;
  }

  private checkContact(front: number, dt: number): void {
    const lab = this.lab;
    if (!lab) return;
    const b = this.ctx.vehicle.chassis;
    const v = b ? Math.max(1, Math.abs(b.linvel(_rv).x * lab.forward.x + _rv.z * lab.forward.z)) : this.V;
    let face: number;
    let closing = v;
    if (this.target === 'headon') {
      face = this.opp ? this.opp.s - SLED_HALF + 0.3 : lab.f.L;
      const oc = this.oppCar?.body;
      if (oc && this.opp?.stopped) {
        const ol = oc.linvel(_rv);
        const ov = -(ol.x * lab.forward.x + ol.z * lab.forward.z);
        closing += Math.max(0, ov);
        face = this.oppFront(lab);
      } else if (this.opp?.running) closing += this.opp.v;
    } else if (this.target === 'world') face = this.worldAhead(front);
    else face = lab.f.L;
    // dynamic bodies: release earlier hits happen in physics; contact effects one step ahead
    if (face - front <= closing * dt * 1.05 + 0.05) this.onContact(v, lab);
    // Mach through the hall: the back wall goes as it arrives
    if (this.contactDone && this.mach && !this.backDone && lab.f.hall && front + v * dt * 1.5 >= lab.f.L + BACK_S - 0.5) this.punchBack(lab, v);
  }

  private oppFront(lab: LabSite): number {
    const oc = this.oppCar?.body;
    if (!oc) return lab.f.L;
    const t = oc.translation(_rv);
    _p.set(t.x, t.y, t.z);
    return lab.toLab(_p, _lab).s - this.oppHalf();
  }

  /** Contact: D01 impact, the target's verdict, payload damage, dummies, airbags, measurement start. */
  private onContact(v: number, lab: LabSite): void {
    if (this.contactDone) return;
    this.contactDone = true;
    if (!this.gateDone) this.gate();
    const ctx = this.ctx;
    const pv = this.pv;
    const fw = _v2.copy(lab.forward);
    const b = ctx.vehicle.chassis;
    const t = b ? b.translation(_rv) : null;
    const half = pv.halfLength || 2.1;
    if (t) this.contact.set(t.x + fw.x * half, t.y + 0.4, t.z + fw.z * half);
    this.vBefore = v;
    this.massKg = pv.mass || 1500;
    const kmh = v * KMH;
    const H = CRASHLAB.hit;
    const out = this.targets && this.target !== 'headon' && this.target !== 'world' ? this.targets.hit(v, this.massKg, this.mach, fw, this.contact) : { keep: null, broke: false };
    this.broke = out.broke;
    this.keep = out.keep;
    if (out.keep !== null && b) {
      const kv = v * out.keep;
      b.setLinvel({ x: fw.x * kv, y: Math.max(0.5, kv * 0.02), z: fw.z * kv }, true);
    }
    // D01 impact at the nose (the target, the car's own handle, everything around)
    const imp = (this.massKg / 1000) * v * H.impulseK;
    ctx.damage?.apply({ position: this.contact.clone(), radius: 2 + v / H.radiusDiv, impulse: imp, kind: 'impact', source: 'crashlab', dir: fw.clone() });
    // the payload: above 200 km/h the front zone crush is maxed, a split chance (v − 200) / 400
    if (kmh > H.splitFrom && !ctx.vehicle.state.exploded) {
      try {
        _p.set(0, 0.3, half * 0.9);
        pv.crumpleAt(_p, _s.set(0, 0, 1), 0.9, 1.4);
        if (Math.random() < (kmh - H.splitFrom) / H.splitSpan) pv.splitCar(v);
      } catch {
        /* damage 2.0 not ready */
      }
    }
    // fx + sound + director
    const fx = ctx.fx;
    fx.sparks(this.contact, _p.copy(fw).negate(), Math.min(2, 0.6 + v / 80));
    fx.dust(this.contact, Math.min(3, 1 + v / 60), 0xd9d2c5);
    if (kmh > 250) fx.flash?.(this.contact.x, this.contact.y, this.contact.z, Math.min(6, kmh / 200), 0.25, 40);
    this.sound.thump(Math.min(2, v / 60));
    ctx.cameraRig.shake(Math.min(1.2, 0.3 + v / 120), 0.6);
    const mj = (0.5 * this.massKg * v * v) / 1e6;
    ctx.events.emit('crashlab.impact', { position: this.contact.clone(), kmh: Math.round(kmh), mj, target: this.target });
    ctx.events.emit('bigMoment', { position: this.contact.clone(), score: Math.min(3, 1.2 + v / 150), kind: 'crashlab', subject: ctx.vehicle.object, radius: 25 });
    // airbags + dummies + the stand
    if (kmh > 25) this.bagT = 0;
    this.cheerT = 0;
    this.contactSteps = 0;
    this.phase = 'impact';
    this.measureT = 0;
    this.furthest = 0;
    this.testDummies = this.seats.count;
    if (this.seats.count) {
      if (kmh < H.beltKmh) this.jerkT = 0;
      else this.ejectDummies(v, fw);
    }
  }

  /** Mach 1: the payload keeps going and punches out through the back wall. */
  private punchBack(lab: LabSite, v: number): void {
    this.backDone = true;
    const b = this.ctx.vehicle.chassis;
    if (!b) return;
    const t = b.translation(_rv);
    _p.set(t.x, t.y + 1, t.z).addScaledVector(lab.forward, (this.pv.halfLength || 2.1) + 0.5);
    lab.tearAround(_p, 8, lab.forward);
    b.setLinvel({ x: lab.forward.x * v * 0.9, y: 3, z: lab.forward.z * v * 0.9 }, true);
    this.ctx.events.emit('bigMoment', { position: _p.clone(), score: 2.6, kind: 'crashlab', subject: this.ctx.vehicle.object, radius: 30 });
  }

  /** Mach: every window of the hall goes with the shock. */
  private machShatter(): void {
    this.machDone = true;
    const lab = this.lab;
    if (!lab) return;
    const c = lab.toLocal(0, lab.railY(lab.f.L) + 10, lab.f.L + 12, new THREE.Vector3());
    this.ctx.glass?.shatterSphere(c, 120, { speed: 900, source: 'crashlab.mach' });
  }

  private measure(dt: number): void {
    const b = this.ctx.vehicle.chassis;
    const lab = this.lab;
    this.measureT += dt;
    if (this.contactSteps >= 0 && b && lab) {
      this.contactSteps++;
      if (this.contactSteps === 6) {
        // Δv over the 0.1 s around contact, contact time from the crush length
        const lv = b.linvel(_rv);
        const fw = lab.forward;
        const dvx = fw.x * this.vBefore - lv.x, dvy = lab.f.b * this.vBefore - lv.y, dvz = fw.z * this.vBefore - lv.z;
        const dv = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);
        const after = Math.max(0, lv.x * fw.x + lv.z * fw.z);
        const tc = Math.max(0.004, CRASHLAB.hit.crush / Math.max(0.5, (this.vBefore + after) / 2));
        this.peakG = Math.round((2 * dv) / tc / 9.81);
        this.contactSteps = -1;
      }
    }
  }

  /** Time hold + grade + booth cameras. */
  private gate(): void {
    if (this.gateDone) return;
    this.gateDone = true;
    this.testClock = 0;
    this.thrawTargets();
    if (!this.slowmo) {
      this.cardT = CRASHLAB.card.delay + 2;
      return;
    }
    this.holdT = 0;
    this.grade.set(this.hud);
    this.grade.setCam('2 · SIDE BOOTH');
    this.ctx.ui.setCinematic('crashlab', true);
    this.setCam('side');
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  private lastBeep = -1;

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    const rdt = ctx.engine.realDt;
    this.testClock += dt;
    // the teleport never reported back (refused / interrupted): board right where we are
    if (this.arriving > 0 && (this.arriving -= rdt) <= 0) void this.board(true, true);
    if (this.wantBoard && ctx.game.state === 'driving' && this.boardBusy === 0) {
      this.wantBoard = false;
      if (this.lab) void this.board(true);
    }
    // build / drop the main site by distance
    if (this.main && (!this.lab || this.lab.f.portable === false)) {
      const f = this.main;
      const off = ctx.origin.offset;
      const cam = ctx.engine.camera.position;
      const s = f.L + 10;
      const dx = f.ax + Math.sin(f.yaw) * s * 0.5 - off.x - cam.x, dz = f.az + Math.cos(f.yaw) * s * 0.5 - off.z - cam.z;
      const d2 = dx * dx + dz * dz;
      const S = CRASHLAB.site;
      if (!this.lab && d2 < S.buildR * S.buildR) {
        ctx.events.emit('perf.prewarm', { key: 'crashlab' });
        this.buildSite(f);
      } else if (this.lab && this.arriving <= 0 && !this.wantBoard && this.boardBusy === 0 && d2 > S.dropR * S.dropR && (this.phase === 'idle' || (this.phase === 'impact' && !this.report.open))) this.dropSite();
    }
    const lab = this.lab;
    const sled = this.sled;
    if (lab && sled) {
      sled.frame(lab, this.phase === 'run' ? alpha : 1, rdt);
      if (this.opp && this.target === 'headon') this.opp.frame(lab, this.opp.running ? alpha : 1, rdt);
      // sound: the roar by distance
      const cam = ctx.engine.camera.position;
      lab.toLocal(0, lab.railY(sled.s), sled.s, _p);
      const d = cam.distanceTo(_p);
      this.sound.rocket(sled.burn, 1 / (1 + d / 120));
    }
    if (this.phase !== 'idle' && ctx.vehicle.active) this.lastPos.copy(ctx.vehicle.state.position);
    this.controls(rdt);
    // the stand: duck at Mach 1, then leap and cheer (real time, after the hit)
    if (this.cheerT >= 0) {
      this.cheerT += rdt;
      this.lab?.cheer(this.cheerT, this.mach || this.vBefore > 110);
      if (this.cheerT > 5) this.cheerT = -1;
    }
    this.stepHold(rdt, dt);
    // F03: no automatic take-overs from boarding to the end of the hold (the booth cams own that), a running shot
    // (the teleport's arrival boom) is cut when the payload locks on; the aftermath is the director's again
    const hold = this.locked || this.phase === 'flight' || this.holdT >= 0;
    if (hold !== this.dirHeld) {
      this.dirHeld = hold;
      const d = ctx.director;
      d?.suspend?.('crashlab', hold);
      if (hold && d?.shot) d.cancel();
    }
    this.updateDummies(dt);
    this.launchDummies();
    this.updateBags(dt);
    this.updateCam(rdt);
    this.grade.update(rdt);
    this.updateChip();
    // the card
    if (this.cardT >= 0) {
      this.cardT -= rdt;
      if (this.cardT < 0) this.showCard();
    }
  }

  private controls(rdt: number): void {
    const ctx = this.ctx;
    const pv = this.pv;
    const st = ctx.input.state;
    const turbo = !!st.turbo || this.fireHeld;
    // card open: BOOST / Shift = NEXT 2×
    if (this.report.open) {
      if (turbo && !this.turboWas) this.next();
      this.turboWas = turbo;
      return;
    }
    this.turboWas = turbo;
    // boarding by driving onto the sled
    if (this.phase === 'idle' && this.lab && this.sled && ctx.game.mode === 'car' && ctx.vehicle.active && !ctx.vehicle.state.exploded && !this.firing) {
      const b = ctx.vehicle.chassis;
      if (b) {
        const t = b.translation(_rv);
        _p.set(t.x, t.y, t.z);
        const lab = this.lab;
        lab.toLab(_p, _lab);
        const deck = lab.railY(_lab.s) + CRASHLAB.sled.deck;
        if (_lab.s > -1 && _lab.s < SLED_HALF * 2 && Math.abs(_lab.x) < 2.4 && t.y > deck - 0.6 && t.y < deck + 3 && ctx.vehicle.state.speedKmh < 70) {
          this.boardFrom.copy(_p);
          this.boardQ.copy(ctx.vehicle.state.quaternion);
          this.boardT = 0;
          this.restoreTest();
          this.sled.park(SLED_HALF);
          this.poseLock(SLED_HALF, 0);
          this.lock.p.copy(this.boardFrom);
          this.lock.q.copy(this.boardQ);
          pv.lockTo(this.lock);
          this.phase = 'boarding';
        }
      }
    }
    if (this.phase === 'armed') {
      // Q / E (pad SPECIAL1 / 2) through the lock: target / speed
      if (this.lock.cycle) {
        if (this.lock.cycle < 0) this.cycleTarget(1);
        else this.cycleSpeed(1);
        this.lock.cycle = 0;
      }
      this.holdTurbo = turbo ? this.holdTurbo + rdt : 0;
      if (this.holdTurbo >= 1) {
        this.holdTurbo = 0;
        this.startCountdown();
      }
      // hold S (brake) to leave the sled
      this.leaveT = st.brake > 0.5 && !turbo ? this.leaveT + rdt : 0;
      if (this.leaveT > 0.7) this.leave();
    } else if (this.phase === 'countdown') {
      if (st.handbrake) {
        this.abort();
        return;
      }
      this.countT += rdt;
      const step = 0.75;
      const n = Math.floor(this.countT / step);
      if (n !== this.lastBeep && n <= 3) {
        this.lastBeep = n;
        this.grade.setCount(n < 3 ? String(3 - n) : 'FIRE');
        this.sound.beep(n >= 3);
      }
      if (this.countT >= step * 3) {
        // the chassis may still be held by the terrain-ready freeze after a long teleport
        const b = ctx.vehicle.chassis;
        if (b && b.isEnabled()) this.launch();
      }
    } else if (this.lastCountShown && this.phase !== 'run') {
      this.grade.setCount('');
      this.lastCountShown = false;
    }
  }

  private turboWas = false;
  private braking = false;
  private sprayT = 0;
  private dirHeld = false;
  private arriving = 0;
  private wantBoard = false;
  private cardShown = false;
  private readonly lastPos = new THREE.Vector3();
  private cheerT = -1;
  private lastCountShown = false;

  leave(): void {
    if (!this.locked || !this.lab) return;
    const lab = this.lab;
    this.pv.lockTo(null);
    this.phase = 'idle';
    this.leaveT = 0;
    // set down beside the ramp
    const s = -30;
    lab.toLocal(-6, 0, s, _p);
    const g = this.ctx.world.groundHeightAt(_p.x, _p.z);
    this.ctx.vehicle.reset({ position: { x: _p.x, y: Number.isFinite(g) ? g : _p.y, z: _p.z }, yaw: lab.f.yaw });
    this.clearDummies();
    this.ctx.events.emit('toast', { text: '🧪 off the sled' });
  }

  private launch(): void {
    const lab = this.lab;
    const sled = this.sled;
    if (!lab || !sled) return;
    const ctx = this.ctx;
    this.grade.setCount('FIRE');
    this.lastCountShown = true;
    window.setTimeout(() => {
      if (this.phase !== 'countdown') this.grade.setCount('');
    }, 700);
    const kmh = this.speedKmh;
    this.mach = kmh >= CRASHLAB.hit.machKmh;
    this.V = kmh / KMH + (this.mach ? 0.02 : 0);
    const sStop = lab.f.L - CRASHLAB.sled.brakeGap - SLED_HALF;
    sled.launch(this.V, sStop);
    this.testN++;
    this.streak++;
    this.gateDone = this.contactDone = this.machDone = this.backDone = false;
    this.parts = this.carPanes = this.destroyed = 0;
    this.peakG = 0;
    this.keep = null;
    this.broke = false;
    this.cardT = -1;
    this.testDummies = 0;
    this.massKg = this.pv.mass || 1500;
    this.payloadName = this.payload === 'current' ? (ctx.fleet?.def((this.pv as unknown as { defId?: string }).defId ?? '')?.name ?? 'your car') : this.payload.replace('fleet.', '');
    // head-on: both noses meet at the face together
    if (this.target === 'headon' && this.opp) {
      const t1 = this.travelTime(sled);
      this.opp.launch(this.V, lab.f.L + CRASHLAB.sled.brakeGap + SLED_HALF);
      const t2 = this.travelTime(this.opp);
      this.opp.park(this.opp.s);
      this.oppDelay = Math.max(0, t1 - t2);
    }
    this.phase = 'run';
    this.cardShown = false;
    lab.toLocal(0, lab.railY(sled.s), sled.s, _p);
    ctx.events.emit('crashlab.fire', { position: _p.clone(), target: this.target, kmh });
    ctx.events.emit('toast', { text: `🚀 ${kmh} km/h → ${this.target.toUpperCase()}` });
  }

  /** Game seconds from launch to the stop (a dry run of the sled's planned profile). */
  private travelTime(s: Sled): number {
    return s.timeToStop();
  }

  /** Hold curve (real time): ease in → 3 % for 2 s → ease to the linger scale → linger → back to 1. */
  private stepHold(rdt: number, dt: number): void {
    if (this.holdT < 0) return;
    const Gt = CRASHLAB.gate;
    const t = (this.holdT += rdt);
    const t1 = Gt.easeIn, t2 = t1 + Gt.holdS, t3 = t2 + Gt.easeOut, t4 = t3 + Gt.lingerS, t5 = t4 + 0.6;
    let k: number;
    if (t < t1) k = 1 + (Gt.scale - 1) * (t / t1);
    else if (t < t2) k = Gt.scale;
    else if (t < t3) k = Gt.scale + (Gt.linger - Gt.scale) * ((t - t2) / Gt.easeOut);
    else if (t < t4) k = Gt.linger;
    else if (t < t5) k = Gt.linger + (1 - Gt.linger) * ((t - t4) / 0.6);
    else k = 1;
    const ctx = this.ctx;
    ctx.game.holdTimeScale('crashlab', k >= 0.999 ? null : k);
    this.grade.setTime(this.testClock);
    void dt;
    // cameras: side booth → overhead (or the dummy cam every 3rd test in a row) at half the hold
    if (t >= t1 + Gt.holdS * 0.5 && this.camView === 'side') {
      if (this.streak % 3 === 0 && this.seats.count && this.ctx.vehicle.object) {
        this.setCam('dummy');
        this.grade.setCam('4 · DUMMY');
      } else {
        this.setCam('over');
        this.grade.setCam('3 · OVERHEAD');
      }
    }
    if (t >= t3 && this.camView !== 'after' && this.camView !== 'none') {
      this.grade.set(false);
      this.setCam('after');
      this.ctx.ui.setCinematic('crashlab', false);
    }
    if (t >= t5) {
      this.holdT = -1;
      ctx.game.holdTimeScale('crashlab', null);
      this.cardT = CRASHLAB.card.delay;
    }
  }

  private showCard(): void {
    const r: LabReport = {
      n: this.testN, payload: this.payloadName, target: this.target, kmh: Math.round(this.vBefore * KMH), peakG: this.peakG,
      mj: Math.round(((0.5 * this.massKg * this.vBefore * this.vBefore) / 1e6) * 100) / 100, massT: Math.round(this.massKg / 100) / 10,
      parts: this.parts + (this.lab?.panelsLost ?? 0) + this.destroyed, panes: (this.lab?.panesBroken ?? 0) + (this.targets?.panes ?? 0) + this.carPanes,
      dummies: this.testDummies, thrown: this.thrownIds.length, furthest: Math.round(this.furthest), mach: this.mach, broke: this.broke,
    };
    this.last = r;
    this.cardShown = true;
    this.setCam('none');
    this.report.record(r);
    this.report.show(r);
    this.ctx.events.emit('crashlab.report', { report: r });
  }

  // ─────────────────────────────── cameras ───────────────────────────────
  private setCam(v: CamView): void {
    const cam = this.ctx.engine.camera;
    if (v !== 'none' && this.camView === 'none') this.savedFov = cam.fov;
    if (v === 'none' && this.camView !== 'none') {
      cam.fov = this.savedFov || cam.fov;
      cam.updateProjectionMatrix();
      try {
        this.ctx.cameraRig.snap();
      } catch {
        /* camera */
      }
    }
    this.camView = v;
  }

  private updateCam(rdt: number): void {
    const v = this.camView;
    const lab = this.lab;
    if (v === 'none' || !lab) return;
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const c = this.contact;
    const fw = lab.forward;
    const rx = -fw.z, rz = fw.x; // right of the rail (the side booth)
    let fov = CRASHLAB.cam.fov;
    const obj = ctx.vehicle.object;
    if (v === 'side') {
      const B = CRASHLAB.cam.booth;
      cam.position.set(c.x + rx * B, c.y + 1.2, c.z + rz * B);
      cam.lookAt(c.x, c.y, c.z);
    } else if (v === 'over') {
      // the hall: the lens under the gantry booth (the roof purlin runs right above it); portable: a drone 22 m up
      if (lab.f.hall) {
        lab.toLocal(0, lab.railY(lab.f.L) + CRASHLAB.cam.overheadH - 1.7, lab.f.L + 1, _p);
        cam.position.copy(_p);
      } else cam.position.set(c.x - fw.x * 1, c.y + CRASHLAB.cam.overheadH, c.z - fw.z * 1);
      cam.up.set(fw.x, 0, fw.z);
      cam.lookAt(c.x + fw.x * 2, c.y, c.z + fw.z * 2);
      cam.up.copy(UP);
      fov = 42;
    } else if (v === 'dummy' && obj) {
      obj.updateMatrixWorld();
      _p.set(0.35, 1.05, 0.2).applyMatrix4(obj.matrixWorld);
      cam.position.copy(_p);
      _v.set(0, 0.95, 6).applyMatrix4(obj.matrixWorld);
      cam.lookAt(_v);
      fov = 72;
    } else if (v === 'after') {
      const at = obj && obj.position.distanceToSquared(c) < 300 * 300 ? obj.position : c;
      if (lab.f.hall) {
        // from the back of the stand: the cheering heads in the foreground, the blast glass, the wreck in the hall
        lab.toLocal(-(CRASHLAB.cam.after), lab.railY(lab.f.L) + 5.9, lab.f.L + 3, _v);
        cam.position.copy(_v);
      } else {
        const fc = lab.toLocal(0, 0, lab.f.L + 6, _v);
        cam.position.set(fc.x + rx * 34, c.y + 7, fc.z + rz * 34);
      }
      cam.lookAt(at.x, at.y + 0.5, at.z);
      fov = 50;
    }
    if (Math.abs(cam.fov - fov) > 0.05) {
      cam.fov += (fov - cam.fov) * Math.min(1, rdt * 12);
      cam.updateProjectionMatrix();
    }
    cam.updateMatrixWorld();
    ctx.cameraRig.lateUpdate?.();
  }

  // ─────────────────────────────── dummies + airbags ───────────────────────────────
  /** Seat the dummies (C01 characters, the fleet's shared `seatDummies`) in the payload: 2 / 4 / 20. The school bus brings its own 20. */
  private seatDummies(): void {
    this.clearDummies();
    const ctx = this.ctx;
    const defId = (this.pv as unknown as { defId?: string | null }).defId;
    if (!ctx.characters || !ctx.vehicle.visual || defId === 'schoolbus' || !this.dummies) return;
    seatDummies(ctx, this.seats, this.dummies);
    this.jerkT = -1;
  }

  private clearDummies(): void {
    this.seats.hide();
    const rd = this.ctx.ragdolls;
    if (rd) for (const id of this.thrownIds) rd.release(id);
    this.thrownIds.length = 0;
    this.furthest = 0;
    while (this.launchQ.length) this.launchSpare.push(this.launchQ.pop()!);
  }

  private ejectDummies(v: number, fw: THREE.Vector3): void {
    const obj = this.ctx.vehicle.object;
    if (!obj || !this.ctx.ragdolls) return;
    obj.updateMatrixWorld();
    const D = CRASHLAB.dummies;
    const S = this.seats;
    const k = playerScale(this.ctx);
    for (let i = 0; i < S.count; i++) {
      if (S.gone[i]) continue;
      S.leave(i);
      const l = this.launchSpare.pop() ?? { m: new THREE.Matrix4(), vel: new THREE.Vector3(), seed: 0 };
      // out through the windscreen: from the seat, forward to the glass line
      const sp = S.seats[i];
      _m2.makeTranslation(sp.x * k, sp.y * k + 0.35, sp.z * k + 0.9 + (i >> 1) * 0.15);
      l.m.multiplyMatrices(obj.matrixWorld, _m2);
      l.vel.copy(fw).multiplyScalar(v * D.keep);
      l.vel.y += D.up + Math.random() * 1.5;
      l.vel.x += (Math.random() - 0.5) * 2.5;
      l.vel.z += (Math.random() - 0.5) * 2.5;
      l.seed = 7100 + i;
      this.launchQ.push(l);
    }
  }

  /** ≤ 4 ragdoll launches per frame. */
  private launchDummies(): void {
    const rd = this.ctx.ragdolls;
    for (let n = 0; n < 4 && this.launchQ.length; n++) {
      const l = this.launchQ.shift()!;
      if (rd) {
        const id = rd.launch({
          look: DUMMY_LOOK, seed: l.seed, from: { matrix: l.m, clip: 'sit', t: 0 }, velocity: l.vel,
          spin: { x: (Math.random() - 0.5) * 8, y: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 8 },
          owner: { kind: 'none', lieTime: Infinity }, source: 'car', conscious: false,
        });
        if (id >= 0) this.thrownIds.push(id);
      }
      this.launchSpare.push(l);
    }
  }

  private updateDummies(dt: number): void {
    const obj = this.ctx.vehicle.object;
    // seated: ride along (belted jerk after a slow hit)
    if (this.seats.count && obj) {
      obj.updateMatrixWorld();
      let a = 0;
      if (this.jerkT >= 0) {
        this.jerkT += dt;
        const t = this.jerkT;
        a = t < 0.12 ? 0.75 * Math.sin((t / 0.12) * Math.PI * 0.5) : t < 0.5 ? 0.75 * Math.cos(((t - 0.12) / 0.38) * Math.PI * 0.6) : 0;
        if (t > 0.5) this.jerkT = -1;
      }
      this.seats.ride(obj.matrixWorld, playerScale(this.ctx), a);
    }
    // thrown: furthest (horizontal) from the contact point
    const rd = this.ctx.ragdolls;
    if (rd && this.thrownIds.length && this.phase === 'impact' && this.measureT < CRASHLAB.dummies.measureS) {
      for (const id of this.thrownIds) {
        if (!rd.pelvisOf(id, _p)) continue;
        const dx = _p.x - this.contact.x, dz = _p.z - this.contact.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d > this.furthest) this.furthest = d;
      }
    }
  }

  private updateBags(dt: number): void {
    const bags = this.bags;
    if (!bags) return;
    const obj = this.ctx.vehicle.object;
    if (this.bagT < 0 || !obj) {
      bags.visible = false;
      return;
    }
    this.bagT += dt;
    const t = this.bagT;
    const s = t < 0.03 ? t / 0.03 : t < 0.25 ? 1 : Math.max(0, 1 - (t - 0.25) / 1.0);
    if (s <= 0.01 && t > 0.25) {
      this.bagT = -1;
      bags.visible = false;
      return;
    }
    bags.visible = true;
    obj.updateMatrixWorld();
    const vis = this.ctx.vehicle.visual;
    const he = vis?.dims.halfExtents, off = vis?.dims.colliderOffset;
    const hx = he ? he.x : 0.85, hz = he ? he.z : 2.1, oy = off ? off.y : 0.5, ox = off ? off.x : 0, oz = off ? off.z : 0;
    for (let i = 0; i < 4; i++) {
      const side = i % 2 ? -1 : 1;
      const curtain = i >= 2;
      _p.set(ox + side * hx * (curtain ? 0.86 : 0.42), oy + (curtain ? 0.45 : 0.15), oz + hz * (curtain ? -0.05 : 0.28));
      _s.set(curtain ? 0.35 * s : s, s * (curtain ? 1.1 : 1), curtain ? 2.2 * s : s * 0.9);
      _m2.compose(_p, _q.identity(), _s.addScalar(1e-3));
      _m.multiplyMatrices(obj.matrixWorld, _m2);
      bags.setMatrixAt(i, _m);
    }
    bags.instanceMatrix.needsUpdate = true;
  }

  // ─────────────────────────────── reset / misc ───────────────────────────────
  /** Everything of the last test undone: target, hall, glass, sleds, ragdolls (the payload is boarded by the caller). */
  private restoreTest(): void {
    const lab = this.lab;
    if (!lab) return;
    this.ctx.game.holdTimeScale('crashlab', null);
    this.ctx.ui.setCinematic('crashlab', false);
    this.holdT = -1;
    this.grade.set(false);
    this.grade.setCount('');
    this.setCam('none');
    this.report.hide();
    this.cardT = -1;
    this.bagT = -1;
    const near = lab.toLocal(0, lab.railY(lab.f.L), lab.f.L + 10, new THREE.Vector3());
    try {
      this.ctx.damage?.restoreAll({ near, radius: 120 });
    } catch {
      /* damage */
    }
    lab.restore();
    this.targets?.restore();
    this.sled?.park(SLED_HALF);
    this.setupOpp();
    this.clearDummies();
    this.gateDone = this.contactDone = this.machDone = this.backDone = false;
    this.contactSteps = -1;
    this.phase = 'idle';
  }

  /** Game R: if the payload belongs to the lab, R restarts the test. */
  private onCarReset(): void {
    const lab = this.lab;
    if (lab && this.arriving > 0) {
      this.arriving = 0;
      void this.board(true, true);
      return;
    }
    if (!lab || this.phase === 'idle') return;
    // far from the lab before the reset (drove away after a test): a normal reset, the lab rests
    lab.toLab(this.lastPos, _lab);
    if (_lab.s < -400 || _lab.s > lab.f.L + 900 || Math.abs(_lab.x) > 600) {
      this.restoreTest();
      return;
    }
    // during the aftermath (auto-reset 6 s after the payload blew up, or R before the card): a fresh payload goes
    // back on the sled, the wreckage, dummies and the coming card stay
    if (this.phase === 'impact' && !this.cardShown) {
      this.repark();
      return;
    }
    // the reset left the payload elsewhere: back onto the sled, everything whole
    void this.board(true);
  }

  /** The payload back on the parked sled at full health (no restore of the test). */
  private repark(): void {
    const lab = this.lab;
    const sled = this.sled;
    if (!lab || !sled) return;
    sled.park(SLED_HALF);
    this.poseLock(SLED_HALF, 0);
    const v = this.pv;
    v.reset({ position: { x: this.lock.p.x, y: this.lock.p.y - v.lockLift, z: this.lock.p.z }, yaw: lab.f.yaw });
    v.lockTo(this.lock);
    this.seats.hide();
    this.bagT = -1;
  }

  private release(keepPhase: boolean): void {
    if (this.pv.lock) this.pv.lockTo(null);
    this.ctx.game.holdTimeScale('crashlab', null);
    this.ctx.ui.setCinematic('crashlab', false);
    this.holdT = -1;
    this.grade.set(false);
    this.setCam('none');
    this.clearDummies();
    this.report.hide();
    if (!keepPhase) this.phase = 'idle';
  }

  private onShift(dx: number, dz: number): void {
    this.lock.p.x -= dx;
    this.lock.p.z -= dz;
    this.boardFrom.x -= dx;
    this.boardFrom.z -= dz;
    this.contact.x -= dx;
    this.contact.z -= dz;
    this.lastPos.x -= dx;
    this.lastPos.z -= dz;
    for (const l of this.launchQ) {
      l.m.elements[12] -= dx;
      l.m.elements[14] -= dz;
    }
  }

  private updateChip(): void {
    if (!this.chip || !this.locked) return;
    const t = `${this.speedKmh >= CRASHLAB.hit.machKmh ? 'MACH 1' : `${this.speedKmh} km/h`} · ${this.target.toUpperCase()}`;
    if (t !== this.chipText) {
      this.chipText = t;
      this.chip.setLabel(t);
    }
  }

  /** State for gca.json(). */
  get stateJson(): Record<string, unknown> {
    const f = this.main;
    return {
      armed: this.armed, firing: this.firing, phase: this.phase, speed: this.speedKmh, target: this.target, payload: this.payload, dummies: this.dummies,
      site: f ? { ax: Math.round(f.ax), az: Math.round(f.az), yaw: Math.round((f.yaw * 180) / Math.PI), townsDodged: this.survey?.dodged ?? 0 } : null, built: !!this.lab, portable: !!this.lab?.f.portable,
      lastReport: this.last,
    };
  }

  command(args: string[]): string {
    return labCommand(this, args);
  }

  // used by the agent
  setPayload(p: string): string {
    const fl = this.ctx.fleet;
    if (p === 'current' || p === 'car') {
      this.payload = 'current';
      return 'payload: current vehicle';
    }
    const id = p.replace(/^fleet\./, '');
    if (!fl?.def(id)) return `error: no fleet vehicle "${id}"`;
    this.payload = `fleet.${id}`;
    if (this.lab) void this.board(true);
    return `payload: ${id}`;
  }

  dispose(): void {
    if (this.dirHeld) this.ctx.director?.suspend?.('crashlab', false);
    this.dirHeld = false;
    this.dropSite();
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.ctx.tasks.cancel('crashlab');
    this.seats.dispose();
    this.grade.dispose();
    this.report.dispose();
    this.sound.dispose();
    this.bags?.removeFromParent();
    this.bags?.dispose();
    this.bagGeo?.dispose();
    this.sledGeo?.body.dispose();
    this.sledGeo?.flame.dispose();
    this.chip?.remove();
    this.fireBtn?.remove();
  }
}

const _qFlip = new THREE.Quaternion().setFromAxisAngle(UP, Math.PI);

/** `lab …` (agent / console). */
function labCommand(s: CrashLabSystem, args: string[]): string {
  const sub = (args[0] ?? 'status').toLowerCase();
  const a1 = (args[1] ?? '').toLowerCase();
  switch (sub) {
    case 'go':
      return s.go();
    case 'here':
      return s.here();
    case 'payload':
      return s.setPayload(a1 || 'current');
    case 'target': {
      const t = a1 as LabTarget;
      if (![...LAB_TARGETS, 'world'].includes(t)) return `error: target ${LAB_TARGETS.join('|')}|world`;
      if (t === 'headon' && args[2]) s.oppDef = args[2].replace(/^fleet\./, '');
      s.setTarget(t);
      return `target: ${t}${t === 'headon' ? ` (oncoming ${s.oppDef})` : ''}`;
    }
    case 'speed': {
      const S = CRASHLAB.speed;
      const k = a1 === 'mach' || a1 === 'mach1' ? S.max : parseFloat(a1);
      if (!Number.isFinite(k)) return 'error: lab speed <kmh|mach>';
      s.speedKmh = Math.round(Math.min(S.max, Math.max(S.min, k)));
      return `speed: ${s.speedKmh} km/h${s.speedKmh >= CRASHLAB.hit.machKmh ? ' (MACH 1)' : ''}`;
    }
    case 'dummies': {
      const n = a1 === 'bus' ? 20 : parseInt(a1, 10);
      if (![0, 2, 4, 20].includes(n)) return 'error: lab dummies 0|2|4|bus';
      s.dummies = n as LabDummies;
      return `dummies: ${n}`;
    }
    case 'fire':
      return s.fire();
    case 'next':
      return s.next();
    case 'reset':
      s.reset();
      return 'reset: the lab is whole, the payload is back on the sled';
    case 'abort':
      s.abort();
      return 'aborted';
    case 'leave':
      s.leave();
      return 'off the sled';
    case 'grade':
    case 'hud':
      s.hud = a1 !== 'off';
      return `high-speed look ${s.hud ? 'on' : 'off'}`;
    case 'slowmo':
      s.slowmo = a1 !== 'off';
      return `gate slow-mo ${s.slowmo ? 'on' : 'off'}`;
    case 'report':
      return s.last ? `${JSON.stringify(s.last)}\n${s.report.board()}` : s.report.board();
    case 'status':
      return JSON.stringify(s.stateJson);
    default:
      return LAB_DOC;
  }
}

export const LAB_DOC = 'lab go | here | payload <current|fleet id> | target block|glass|bus|stack|tower|headon [<fleet id>]|world | speed <kmh|mach> | dummies 0|2|4|bus | fire | next | reset | abort | leave | grade on|off | slowmo on|off | report | status · Crash Lab rocket sled (T6-N02)';
