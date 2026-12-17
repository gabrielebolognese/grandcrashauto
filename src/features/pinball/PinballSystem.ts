import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { libMaterial, sharedBasic, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { CameraOverride, CameraOverridePose, GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { Board } from './Board';
import { PINBALL } from './config';
import { CANOPY, PLUNGER, Z0 } from './layout';
import { secMaterial, setNeonPulse, warmGeometry } from './materials';
import { PinballSound } from './sound';
import { fitHeight, Survey } from './Survey';
import { FarLod, glowMaterial, setGlow } from './Far';
import { newBall, Table, type Ball, type HitKind, type TableFrame, type TableHost } from './Table';

declare module '../../core/events' {
  interface GameEvents {
    /** T6-N06: a flipper fired (side), or swatted a ball (swat = true, position LOCAL). */
    'pinball.flip': { side: 'left' | 'right'; swat: boolean };
    'pinball.bumper': { position: THREE.Vector3 };
    'pinball.jackpot': { score: number; jackpots: number };
    'pinball.drain': { saved: boolean; score: number };
    'pinball.tilt': { position: THREE.Vector3 };
  }
}

export interface IPinball {
  tables(): number;
  build(ax: number, az: number, yaw?: number): string;
  remove(slot: number): void;
  flip(side: 'left' | 'right' | 'both', on: boolean, holdS?: number): void;
  plunger(power: number): string;
  nudge(): void;
  multiball(n?: number): string;
  tilt(): string;
  restore(): string;
  readonly score: number;
  command(args: string[]): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    pinball: IPinball;
  }
}

type CamMode = 'chase' | 'table' | 'flipper';
type BallSize = 'car' | 'bus' | 'monster' | 'chrome';

const MULTI_DEFS = ['bus', 'firetruck', 'sedan', 'taxi', 'hatch', 'schoolbus', 'suv', 'pickup', 'sports', 'van', 'police', 'micro', 'wagon', 'ambulance', 'boxtruck'];

const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _rv = new RAPIER.Vector3(0, 0, 0);
const UP = new THREE.Vector3(0, 1, 0);

export const PINBALL_DOC = [
  'pinball go · into the plunger lane of Pinball Valley (a car) · pinball here · build a table right ahead',
  'pinball flip left|right|both [hold <s>] · pinball launch [power 0..1] · pinball nudge · pinball multiball [n]',
  'pinball tilt · the table collapses into the valley · pinball restore · pinball ball car|bus|monster|chrome',
  'pinball cam table|flipper|chase (C on the table cycles them) · pinball shot left|right|loop|lanes · pinball lanes',
  'pinball status · pinball remove (the extra table)',
].join('\n');

interface Hi { name: string; score: number }

export class PinballSystem implements FeatureSystem, TableHost, IPinball {
  readonly name = 'pinball';
  readonly slots: (Table | null)[] = [null, null];
  private buildStep = [0, 0];
  private survey: Survey | null = null;
  mainFrame: TableFrame | null = null;
  private readonly sound: PinballSound;
  private readonly player: Ball = newBall(null as unknown as RAPIER.RigidBody, true, null, 1500);
  private balls: Ball[] = [];
  private multi: Ball[] = [];
  private queue = 0;
  private queueT = 0;
  private queueTable: Table | null = null;
  // game
  private _score = 0;
  private jackpots = 0;
  private saves: number[] = [];
  private playing = false;
  private offT = 0;
  private airT = 0;
  private wasUpside = false;
  private wasExploded = false;
  private crashCd = 0;
  private crashAcc = 0;
  private clock = 0;
  private nudges: number[] = [];
  private save: { data: { high: Hi[] }; update(fn: (d: { high: Hi[] }) => void): void };
  // input
  private touchL = false;
  private touchR = false;
  private touchPlunge = false;
  private charging = false;
  private chargeT = 0;
  private pendingLaunch = -1;
  private pendingLane = 0;
  private wantGo = false;
  // camera
  private camMode: CamMode = 'chase';
  private camT = 0; // flipper-cam cut after a big swat (real s)
  private camOn = false;
  private readonly camPos = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  private camInit = false;
  /** Another camera owner took over: don't take it back for a while (real s). */
  private camYield = 0;
  /** The TILT shot: a wide side view of the sliding table (real s). */
  private tiltCamT = 0;
  private tiltTable: Table | null = null;
  private override: CameraOverride;
  // slow-mo
  private slowT = 0;
  private slowCd = 0;
  private cineT = 0;
  private pulse = 1;
  // HUD
  private chip: HudButtonHandle | null = null;
  private chipText = '';
  private chipAcc = 0;
  // chrome ball skin
  private chrome: THREE.Mesh | null = null;
  private chromeWanted = false;
  private chromeSpin = 0;
  private prewarmed = false;
  private lastOn: Table | null = null;
  /** N06-b: rollover-lane bonus multiplier (1..lanes.maxX) for the running game. */
  private bonusX = 1;
  /** N06-b: the core rig mode last seen (C on the table = our next table cam). */
  private lastRig = '';
  /** N06-b: the surveyed table's far LOD while it is beyond the lazy build radius. */
  private farMain: FarLod | null = null;
  private farMainQueued = false;
  private lastOnT = -10;
  private offs: (() => void)[] = [];
  private readonly info = { playing: false, score: 0, mult: 1, jackpotLit: false, savers: 3, high: [] as Hi[], broken: false };

  constructor(readonly ctx: GameContext) {
    this.sound = new PinballSound(ctx);
    this.save = ctx.save.feature('pinball', { high: [] as Hi[] });
    const inp = ctx.input;
    inp.registerAction('pinball.nudge', { label: 'Pinball: NUDGE the table (too much = TILT)', keys: ['KeyT'], pad: ['HORN'], touch: 'r4', modes: ['car'], when: () => this.player.on !== null });
    const onTable = () => this.player.on !== null && ctx.game.mode === 'car';
    ctx.ui.addButton({ id: 'pinball.flipL', slot: 'r5', label: 'FLIP L', icon: '🟦', modes: ['car'], priority: 5, visible: onTable, onHold: (d) => (this.touchL = d) });
    ctx.ui.addButton({ id: 'pinball.flipR', slot: 'r6', label: 'FLIP R', icon: '🟥', modes: ['car'], priority: 5, visible: onTable, onHold: (d) => (this.touchR = d) });
    ctx.ui.addButton({ id: 'pinball.nudge', slot: 'r4', label: 'NUDGE', icon: '💥', modes: ['car'], priority: 5, visible: onTable, action: 'pinball.nudge' });
    ctx.ui.addButton({
      id: 'pinball.launch', slot: 'context', label: 'LAUNCH (hold)', icon: '🚀', modes: ['car'], priority: 7, touchOnly: true,
      visible: () => this.player.on !== null && this.player.laneT > 0, onHold: (d) => (this.touchPlunge = d),
      progress: () => (this.charging ? Math.min(1, this.chargeT / PINBALL.plunger.fullS) : -1),
    });
    this.chip = ctx.ui.addButton({ id: 'pinball.chip', slot: 'chip', label: '0', icon: '🎱', modes: ['car'], priority: 4, visible: onTable, onPress: () => this.cycleCam() });
    const self = this;
    this.override = {
      owner: 'pinball', blendIn: 0.6, blendOut: 0.6, shake: true, cancellable: true,
      pose: (dt, out) => self.camPose(dt, out),
      onEnd: (r) => {
        self.camOn = false;
        if (r === 'replaced') self.camYield = 5;
        if (r === 'cancel') {
          self.camMode = 'chase';
          self.camT = 0;
        }
      },
      shift: (dx, dz) => {
        self.camPos.x -= dx;
        self.camPos.z -= dz;
        self.camLook.x -= dx;
        self.camLook.z -= dz;
      },
    };
  }

  get score(): number {
    return this._score;
  }

  init(): void {
    const ctx = this.ctx;
    this.survey = new Survey(ctx);
    ctx.tasks.enqueue('pinball.survey', () => {
      if (!this.survey) return true;
      const done = this.survey.step(6);
      if (done) this.mainFrame = this.survey.best;
      return done;
    }, -1);
    const wg = warmGeometry();
    warmMaterials(ctx, [
      { material: secMaterial('vc'), geometry: wg },
      { material: secMaterial('chrome'), geometry: wg },
      { material: secMaterial('neon'), geometry: wg },
      { material: libMaterial('ic.glossy'), instanced: 'color' },
      { material: Board.material(), instanced: 'color' },
      { material: sharedBasic({ color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }), instanced: 'color' },
      { material: sharedStandard({ color: 0x4a4f5c, roughness: 0.45, metalness: 0.6 }), instanced: true },
      { material: chromeMat() },
      { material: glowMaterial() },
    ]);
    const pv = ctx.vehicle as unknown as { flipperOwner?: (() => boolean) | null };
    pv.flipperOwner = () => this.player.on !== null && this.player.on.standing;
    const ev = ctx.events;
    this.offs.push(
      ev.on('carReset', () => this.onCarReset()),
      ev.on('stateChanged', () => {
        if (this.wantGo && ctx.game.state === 'driving') {
          this.wantGo = false;
          window.setTimeout(() => this.go(), 300);
        }
      }),
      ev.on('physicsBudget.cleanup', () => this.clearMulti()),
    );
  }

  // ─────────────────────────────── tables ───────────────────────────────
  tables(): number {
    return this.slots.filter((t) => t).length;
  }

  ensureSurvey(): TableFrame | null {
    if (!this.mainFrame && this.survey) {
      let guard = 0;
      while (!this.survey.step(60) && guard++ < 400);
      this.mainFrame = this.survey.best;
    }
    return this.mainFrame;
  }

  private spawnTable(slot: number, f: TableFrame): Table {
    this.slots[slot]?.dispose();
    const t = new Table(this.ctx, f, slot, this);
    this.slots[slot] = t;
    this.buildStep[slot] = 0;
    this.ctx.engine.scene.add(t.root);
    const owner = `pinball.t${slot}`;
    this.ctx.tasks.cancel(owner);
    this.ctx.tasks.enqueue(owner, () => {
      if (this.slots[slot] !== t) return true;
      return t.buildStep(this.buildStep[slot]++);
    });
    return t;
  }

  /** Finish a table's build now (teleports, commands: behind the fade). */
  private finish(t: Table): void {
    if (t.built) return;
    this.ctx.tasks.cancel(`pinball.t${t.slot}`);
    let guard = 0;
    while (!t.buildStep(this.buildStep[t.slot]++) && guard++ < 10);
  }

  build(ax: number, az: number, yaw = 0): string {
    const f: TableFrame = { ax, az, yaw, ay: fitHeight(this.ctx, ax, az, yaw) };
    const t = this.spawnTable(1, f);
    this.finish(t);
    return `pinball: a table stands at ${Math.round(ax)} ${Math.round(az)} (playfield ${Math.round(f.ay)} m up at the flippers)`;
  }

  remove(slot: number): void {
    const t = this.slots[slot];
    if (!t) return;
    for (const b of this.multi) if (b.on === t) b.on = null;
    if (this.player.on === t) this.player.on = null;
    t.dispose();
    this.slots[slot] = null;
  }

  /** The table the player is on, else the nearest built one within 4 km. */
  private activeTable(): Table | null {
    if (this.player.on) return this.player.on;
    let best: Table | null = null, bd = 4000 * 4000;
    const pos = this.focus(_p2);
    for (const t of this.slots) {
      if (!t || !t.built) continue;
      t.toWorld(0, 0, 800, _p);
      const d = _p.distanceToSquared(pos);
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    return best;
  }

  private focus(out: THREE.Vector3): THREE.Vector3 {
    const s = this.ctx.vehicle.state;
    if (this.ctx.game.mode === 'car' && this.ctx.vehicle.active) return out.copy(s.position);
    const c = this.ctx.control.active?.focus;
    return c ? out.copy(c) : out.copy(this.ctx.engine.camera.position);
  }

  // ─────────────────────────────── per step ───────────────────────────────
  fixedUpdate(dt: number): void {
    const ctx = this.ctx;
    const v = ctx.vehicle;
    // the balls: the player car + multiball cars
    const balls = this.balls;
    balls.length = 0;
    const P = this.player;
    P.on = null;
    if (ctx.game.mode === 'car' && v.active && v.chassis && !v.state.exploded) {
      P.body = v.chassis;
      P.mass = v.chassis.mass();
      balls.push(P);
    }
    for (let i = this.multi.length - 1; i >= 0; i--) {
      const b = this.multi[i];
      const h = b.fleet;
      if (!h || !h.alive) {
        this.multi.splice(i, 1);
        continue;
      }
      if (!h.body) continue;
      b.body = h.body;
      b.on = null;
      balls.push(b);
    }
    let any = false;
    for (const t of this.slots) if (t && t.built) any = true;
    if (!any) return;
    for (const b of balls) {
      for (const t of this.slots) {
        if (t && t.built && t.locate(b)) {
          b.on = t;
          break;
        }
      }
    }
    // flipper input → the player's table (commands reach the nearest)
    const inp = ctx.input;
    const live = inp.enabled && ctx.game.mode === 'car' && P.on !== null;
    const L = live && (inp.isKeyDown('KeyQ') || inp.padDown('SPECIAL1') || this.touchL);
    const R = live && (inp.isKeyDown('KeyE') || inp.padDown('SPECIAL2') || this.touchR);
    for (const t of this.slots) {
      if (!t || !t.built) continue;
      const mine = t === (P.on as Table | null);
      const wasL = t.flips[0]?.held, wasR = t.flips[1]?.held;
      t.setFlip('left', mine && L);
      t.setFlip('right', mine && R);
      if (mine && L && !wasL) {
        this.flipFx('left');
        t.rotateLanes(-1);
      }
      if (mine && R && !wasR) {
        this.flipFx('right');
        t.rotateLanes(1);
      }
    }
    // plunger
    const T = P.on as Table | null;
    if (T && T.standing && P.laneT > 0) {
      const st = inp.state;
      const held = live && (st.handbrake || st.turbo || this.touchPlunge);
      if (this.pendingLaunch >= 0) {
        this.launch(T, this.pendingLaunch);
        this.pendingLaunch = -1;
      } else if (held) {
        this.charging = true;
        this.chargeT += dt;
        T.holdInLane(P, Math.min(1, this.chargeT / PINBALL.plunger.fullS));
      } else if (this.charging) {
        this.launch(T, Math.min(1, this.chargeT / PINBALL.plunger.fullS));
      }
    } else if (this.charging) {
      this.charging = false;
      this.chargeT = 0;
    }
    for (const t of this.slots) if (t) t.fixedUpdate(dt, balls);
    // multiball drops
    if (this.queue > 0) {
      this.queueT -= dt;
      if (this.queueT <= 0) {
        this.queueT = PINBALL.multiball.every;
        this.queue--;
        this.dropBall();
      }
    }
  }

  private launch(T: Table, power: number): void {
    const P = PINBALL.plunger;
    const kmh = P.minKmh + (P.maxKmh - P.minKmh) * Math.max(0, Math.min(1, power));
    T.launch(this.player, kmh / 3.6);
    this.charging = false;
    this.chargeT = 0;
    this.sound.plunger(power);
    this.ctx.cameraRig.shake(0.25 + power * 0.3, 0.4);
    this.ctx.events.emit('vibrate', { pattern: [30, 20, 60] });
    this.playing = true;
    this.offT = 0;
  }

  private flipFx(side: 'left' | 'right'): void {
    this.sound.flipper(0.6);
    this.ctx.events.emit('pinball.flip', { side, swat: false });
  }

  // ─────────────────────────────── TableHost ───────────────────────────────
  hit(t: Table, kind: HitKind, ball: Ball | null, i: number, pos: THREE.Vector3): void {
    const ctx = this.ctx;
    const C = PINBALL;
    const mine = !!ball && ball.player;
    const mult = this.mult();
    const board = t.board;
    switch (kind) {
      case 'flip': {
        this.sound.flipper(1);
        ctx.events.emit('pinball.flip', { side: i === 0 ? 'left' : 'right', swat: true });
        this.add(10);
        if (mine) {
          ctx.cameraRig.shake(0.35, 0.3);
          if (this.slowCd <= 0) {
            this.slowCd = C.flipper.slowCooldown;
            this.slowT = C.flipper.slowS;
            ctx.game.holdTimeScale('pinball', C.flipper.slowK);
            if (this.camMode === 'chase') this.camT = C.flipper.slowS + 0.5;
          }
        }
        break;
      }
      case 'bumper':
        this.sound.bumper();
        this.add(C.bumper.points * mult);
        this.pulse = 2.2;
        ctx.features.shockwave?.spawn({ position: pos.clone(), tier: 'small', reach: 40, strength: 0.25, damage: false, source: 'pinball.bumper' });
        ctx.fx.flash?.(pos.x, pos.y + 4, pos.z, 3, 0.2, 60);
        ctx.events.emit('pinball.bumper', { position: pos });
        if (mine) ctx.cameraRig.shake(0.2, 0.25);
        break;
      case 'sling':
        this.sound.sling();
        this.add(C.sling.points * mult);
        ctx.fx.sparks(pos, UP, 1);
        break;
      case 'target':
        this.sound.target();
        this.add(C.target.points * mult);
        ctx.fx.sparks(pos, UP, 1.4);
        board?.play('msg', 'TARGET', `${5 - t.targetUp.filter((u) => u).length} OF 5`, 1.2);
        break;
      case 'bank':
        board?.play('msg', 'JACKPOT LIT', 'SHOOT A RAMP', 2.4);
        this.sound.saved();
        break;
      case 'spinner':
        this.sound.spinner();
        this.add(C.spinner.points * mult);
        break;
      case 'ramp':
        this.sound.ramp();
        if (t.jackpotLit) {
          t.jackpotLit = false;
          this.jackpots++;
          const pts = C.target.jackpot * this.jackpots * mult;
          this.add(pts);
          board?.play('jackpot', String(pts), '', 3.2);
          this.sound.jackpot();
          this.pulse = 3;
          ctx.events.emit('pinball.jackpot', { score: this._score, jackpots: this.jackpots });
          // fireworks over the backbox (no damage)
          t.toWorld(0, 120, 1500, _p);
          ctx.fx.blast?.({ position: _p.clone(), tier: 'medium', style: 'neon', damage: false, legacy: false, shock: false, chunks: false, fires: false, camera: false, source: 'pinball.jackpot' });
          t.resetTargets();
        } else {
          this.add(C.ramp.points * mult);
          board?.play('msg', 'RAMP', String(C.ramp.points * mult), 1.4);
        }
        break;
      case 'loop':
        this.sound.loop();
        this.add(C.loop.points * mult);
        board?.play('msg', 'LOOP!', String(C.loop.points * mult), 1.6);
        break;
      case 'lane':
        if (i >= 0) {
          this.sound.target();
          this.add(C.lanes.points * mult);
          if (board && !board.busy) board.play('msg', 'LANE', `${t.lanesLit.filter((l) => l).length} OF 3`, 0.9);
        } else this.add(C.lanes.points * 0.2 * mult);
        break;
      case 'lanes': {
        this.bonusX = Math.min(C.lanes.maxX, this.bonusX + 1);
        this.add(C.lanes.bonus * mult);
        board?.play('msg', 'LANES', `BONUS X${this.bonusX}`, 2);
        this.sound.saved();
        this.pulse = 2.6;
        ctx.fx.flash?.(pos.x, pos.y + 6, pos.z, 4, 0.3, 120);
        break;
      }
      case 'plunger':
        break;
      case 'drain':
        this.drain(t, ball, pos);
        break;
    }
  }

  private drain(t: Table, ball: Ball | null, pos: THREE.Vector3): void {
    if (!ball) return;
    const ctx = this.ctx;
    if (!ball.player) {
      // a multiball car is gone with a puff
      ctx.fx.dust(pos, 2.2, 0xffb38a);
      ctx.fx.smoke(pos, 1);
      ball.fleet?.despawn();
      const k = this.multi.indexOf(ball);
      if (k >= 0) this.multi.splice(k, 1);
      return;
    }
    // ball saver: CFG.saver throws per minute, else DRAIN (game over) and a fresh ball anyway
    const now = this.clock;
    while (this.saves.length && now - this.saves[0] > 60) this.saves.shift();
    const saved = this.saves.length < PINBALL.saver;
    if (saved) {
      this.saves.push(now);
      t.board?.play('saved', '', '', 2);
      this.sound.saved();
    } else {
      t.board?.play('drain', fmtScore(this._score), '', 2.6);
      this.sound.drain();
      this.endGame();
    }
    ctx.events.emit('pinball.drain', { saved, score: this._score });
    // the kicker throws the car back into the plunger lane
    const b = ball.body;
    t.throwTo(pos, PINBALL.drain.flightS, _v);
    b.setLinvel(_v, true);
    b.setAngvel({ x: 0.6, y: 0.2, z: 0 }, true);
    ctx.fx.dust(pos, 1.6, 0xd9d2c5);
    ctx.cameraRig.shake(0.3, 0.4);
  }

  broke(t: Table, what: string, pos: THREE.Vector3): void {
    this.add(5000);
    t.board?.play('boom', '', '', 1.6);
    this.ctx.events.emit('toast', { text: `🎱 Pinball ${what} destroyed` });
    void pos;
  }

  collapsed(t: Table, phase: 'start' | 'snap' | 'land' | 'done'): void {
    const ctx = this.ctx;
    if (phase === 'start') {
      t.board?.play('tilt', '', '', 8);
      this.sound.tilt();
      this.sound.groan(1);
      const C = PINBALL.collapse;
      this.slowT = C.slowS;
      ctx.game.holdTimeScale('pinball', C.slowK);
      ctx.ui.setCinematic('pinball', true);
      this.cineT = 6;
      t.toWorld(0, 0, 500, _p);
      // our own wide side shot of the sliding table (the director's automatic takes wait meanwhile)
      ctx.director?.suspend?.('pinball', true);
      this.tiltCamT = 8;
      this.tiltTable = t;
      this.camInit = false;
      this.camYield = 0;
      ctx.events.emit('pinball.tilt', { position: _p.clone() });
      this.endGame();
    } else if (phase === 'snap') this.sound.groan(0.7);
    else if (phase === 'land') {
      this.sound.crash();
      this.sound.groan(0.8);
    }
  }

  private mult(): number {
    let m = 1;
    if (this.ctx.vehicle.state.airborne && this.player.on) m++;
    if (this.multi.length > 0) m++;
    return m + this.bonusX - 1;
  }

  private add(n: number): void {
    if (!this.player.on && !this.playing) return;
    this._score += Math.round(n);
    this.playing = true;
  }

  private endGame(): void {
    if (this._score > 0) {
      const name = this.initials();
      const score = this._score;
      this.save.update((d) => {
        d.high.push({ name, score });
        d.high.sort((a, b) => b.score - a.score);
        d.high.length = Math.min(d.high.length, 5);
      });
    }
    this._score = 0;
    this.jackpots = 0;
    this.bonusX = 1;
    this.playing = false;
  }

  /** Three letters from what you drive: CAR, BUS, VAN, UFO… */
  private initials(): string {
    const id = this.ctx.control.active?.id ?? 'car';
    const last = id.split('.').pop() ?? 'car';
    const letters = last.replace(/[^a-z]/gi, '').toUpperCase();
    return (letters + 'XXX').slice(0, 3);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const rdt = ctx.engine.realDt;
    this.clock += rdt;
    // lazy main table: built within 4.5 km, dropped beyond 7 km
    const mf = this.mainFrame;
    if (mf) {
      const pos = this.focus(_p2);
      const off = ctx.origin.offset;
      const dx = pos.x + off.x - mf.ax, dz = pos.z + off.z - mf.az;
      const d2 = dx * dx + dz * dz;
      const main = this.slots[0];
      if (!main && d2 < 4500 * 4500) this.spawnTable(0, mf);
      else if (main && d2 > 7000 * 7000 && main.collapseT < 0) this.remove(0);
      // N06-b: beyond the build radius the surveyed table still stands in the landscape as its far LOD
      const fk = PINBALL.lod.farMainKm * 1000;
      const wantFar = !this.slots[0] && d2 < fk * fk;
      if (wantFar && !this.farMain && !this.farMainQueued) {
        this.farMainQueued = true;
        ctx.tasks.enqueue('pinball.far', () => {
          if (!this.farMain && this.mainFrame) {
            this.farMain = new FarLod(ctx, this.mainFrame);
            ctx.engine.scene.add(this.farMain.root);
          }
          return true;
        });
      }
      if (this.farMain) this.farMain.visible = wantFar;
      if (!this.prewarmed && d2 < 3000 * 3000) {
        this.prewarmed = true;
        ctx.events.emit('perf.prewarm', { key: 'pinball' });
      }
    }
    for (const t of this.slots) if (t) t.update(dt, rdt);
    if (this.pendingLane > 0) {
      this.pendingLane -= rdt;
      const t = this.activeTable();
      if (t && t.built && ctx.game.state === 'driving' && ctx.vehicle.active) {
        this.pendingLane = 0;
        this.toLane(t);
      }
    }
    this.gameplay(dt, rdt);
    // slow-mo + cinematic holds (real time)
    if (this.slowCd > 0) this.slowCd -= rdt;
    if (this.slowT > 0) {
      this.slowT -= rdt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('pinball', null);
    }
    if (this.cineT > 0) {
      this.cineT -= rdt;
      if (this.cineT <= 0) ctx.ui.setCinematic('pinball', false);
    }
    if (this.tiltCamT > 0) {
      this.tiltCamT -= rdt;
      if (this.tiltCamT <= 0) {
        this.tiltTable = null;
        ctx.director?.suspend?.('pinball', false);
      }
    }
    if (this.camYield > 0) this.camYield -= rdt;
    // neon pulse
    this.pulse += (1 - this.pulse) * Math.min(1, rdt * 3);
    setNeonPulse(this.pulse * (0.92 + Math.sin(this.clock * 2.4) * 0.08));
    setGlow(this.pulse * (0.9 + Math.sin(this.clock * 1.7) * 0.1));
    // C (the core camera cycle) while on the table: chase → table → flipper, in step with the rig's 3 views
    const rig = ctx.cameraRig.mode;
    if (rig !== this.lastRig) {
      if (this.lastRig && this.player.on && ctx.game.mode === 'car') {
        this.cycleCam();
        if (this.camMode === 'chase' && rig !== 'chase') ctx.cameraRig.setMode('chase');
      }
      this.lastRig = ctx.cameraRig.mode;
    }
    // camera
    if (this.camT > 0) this.camT -= rdt;
    const tiltCam = this.tiltCamT > 0 && this.tiltTable !== null && this.slots.includes(this.tiltTable);
    const wantCam = this.camYield <= 0 && (tiltCam || (this.player.on !== null && (this.camMode !== 'chase' || this.camT > 0) && ctx.game.mode === 'car'));
    if (wantCam && !this.camOn) {
      this.camOn = true;
      this.camInit = false;
      ctx.cameraRig.setOverride?.(this.override);
    } else if (!wantCam && this.camOn) {
      this.camOn = false;
      ctx.cameraRig.setOverride?.(null);
    }
    // board
    const info = this.info;
    info.playing = this.playing && this.player.on !== null;
    info.score = this._score;
    info.mult = this.mult();
    info.savers = Math.max(0, PINBALL.saver - this.saves.length);
    info.high = this.save.data.high;
    for (const t of this.slots) {
      if (!t || !t.board || t.farOn) continue;
      info.jackpotLit = t.jackpotLit;
      info.broken = t.dead[19] === 1;
      t.board.update(rdt, info, PINBALL.boardHz);
    }
    this.updateChrome(dt);
    // chip
    this.chipAcc += rdt;
    if (this.chipAcc > 0.2 && this.chip) {
      this.chipAcc = 0;
      const txt = `${fmtScore(this._score)}${info.mult > 1 ? ` ×${info.mult}` : ''}`;
      if (txt !== this.chipText) {
        this.chipText = txt;
        this.chip.setLabel(txt);
      }
    }
  }

  private gameplay(dt: number, rdt: number): void {
    const ctx = this.ctx;
    const P = this.player;
    const T = P.on;
    // nudge
    if (ctx.input.pressed('pinball.nudge')) this.nudge();
    if (!T) {
      if (this.playing) {
        this.offT += rdt;
        if (this.offT > 12) this.endGame();
      }
      this.airT = 0;
    } else {
      this.offT = 0;
      this.lastOn = T;
      this.lastOnT = this.clock;
      const s = ctx.vehicle.state;
      if (s.airborne) this.airT += dt;
      else {
        if (this.airT > 1.6 && T.board) {
          T.board.play('air', `${this.airT.toFixed(1)} S`, '', 2.4);
          this.add(Math.round(this.airT * 1000));
        }
        this.airT = 0;
      }
      if (s.upsideDown && !this.wasUpside) T.board?.play('flip', this.initials(), '', 2);
      this.wasUpside = s.upsideDown;
    }
    const ex = ctx.vehicle.state.exploded;
    if (ex && !this.wasExploded && T) {
      T.board?.play('boom', '', '', 2);
      this.endGame();
    }
    this.wasExploded = ex;
    // multiball: drained / fallen / far cars go; ball vs ball crashes score
    for (let i = this.multi.length - 1; i >= 0; i--) {
      const b = this.multi[i];
      if (b.on) continue;
      const h = b.fleet;
      if (!h || !h.alive) {
        this.multi.splice(i, 1);
        continue;
      }
      const t = this.queueTable;
      if (!t) continue;
      t.toDeck(h.position, _v);
      if (_v.y < -80 || Math.abs(_v.x) > 900 || _v.z < -400 || _v.z > 2200) {
        h.despawn();
        this.multi.splice(i, 1);
      }
    }
    if (this.crashCd > 0) this.crashCd -= rdt;
    this.crashAcc += rdt;
    if (this.crashAcc > 0.1 && this.multi.length && T) {
      this.crashAcc = 0;
      const all = this.balls;
      for (let i = 0; i < all.length && this.crashCd <= 0; i++) {
        const a = all[i];
        if (a.on !== T) continue;
        for (let j = i + 1; j < all.length; j++) {
          const b = all[j];
          if (b.on !== T) continue;
          const dx = a.d.x - b.d.x, dy = a.d.y - b.d.y, dz = a.d.z - b.d.z;
          if (dx * dx + dy * dy + dz * dz > 64) continue;
          const vx = a.dv.x - b.dv.x, vy = a.dv.y - b.dv.y, vz = a.dv.z - b.dv.z;
          if (vx * vx + vy * vy + vz * vz < 144) continue;
          this.crashCd = 1;
          this.add(2000 * this.mult());
          T.board?.play('msg', 'CRASH', `X${this.mult()}`, 1.2);
          this.sound.crash();
          break;
        }
      }
    }
  }

  // ─────────────────────────────── actions ───────────────────────────────
  nudge(): void {
    const t = this.activeTable();
    if (!t || !t.standing) return;
    t.nudge(this.balls, 1);
    this.sound.nudge();
    this.ctx.cameraRig.shake(0.4, 0.35);
    const now = this.clock;
    this.nudges.push(now);
    const N = PINBALL.nudge;
    while (this.nudges.length && now - this.nudges[0] > N.tiltWindowS) this.nudges.shift();
    const recent = this.nudges.filter((x) => now - x <= N.windowS).length;
    if (this.nudges.length >= N.tilt) {
      this.nudges.length = 0;
      t.startCollapse();
    } else if (recent >= N.warn) t.board?.play('warning', `${N.tilt - this.nudges.length} MORE = TILT`, '', 1.8);
  }

  tilt(): string {
    const t = this.activeTable() ?? this.slots[0] ?? this.slots[1];
    if (!t) return 'pinball: no table nearby (pinball go / pinball here)';
    if (!t.built) this.finish(t);
    if (!t.standing) return 'pinball: that table is already down (pinball restore)';
    t.startCollapse();
    return 'pinball: TILT! the table is coming off its legs';
  }

  restore(): string;
  restore(t: Table): void;
  restore(t?: Table): string | void {
    if (t) return this.restoreTable(t);
    let n = 0;
    for (const s of this.slots) {
      if (!s) continue;
      this.spawnTable(s.slot, s.f);
      n++;
    }
    return n ? `pinball: ${n} table${n > 1 ? 's' : ''} rebuilt` : 'pinball: no table to restore';
  }

  private restoreTable(t: Table): void {
    if (!t.collapsed && t.collapseT < 0 && !t.dead.some((d) => d === 1)) return;
    const slot = t.slot, f = t.f;
    window.setTimeout(() => {
      if (this.slots[slot] === t) this.spawnTable(slot, f);
    }, 0);
  }

  flip(side: 'left' | 'right' | 'both', on: boolean, holdS = 0.4): void {
    const t = this.activeTable();
    if (!t) return;
    if (side !== 'right') t.setFlip('left', false, on ? holdS : 0);
    if (side !== 'left') t.setFlip('right', false, on ? holdS : 0);
    if (on) this.sound.flipper(0.6);
  }

  plunger(power: number): string {
    const t = this.activeTable();
    if (this.player.on && this.player.laneT > 0) {
      this.pendingLaunch = Math.max(0, Math.min(1, power));
      return `pinball: LAUNCH at ${Math.round(PINBALL.plunger.minKmh + (PINBALL.plunger.maxKmh - PINBALL.plunger.minKmh) * this.pendingLaunch)} km/h`;
    }
    if (!t) return 'pinball: no table nearby (pinball go)';
    this.go();
    this.pendingLaunch = Math.max(0, Math.min(1, power));
    return 'pinball: to the plunger lane first, then LAUNCH';
  }

  multiball(n = PINBALL.multiball.count): string {
    const t = this.activeTable() ?? this.slots[0] ?? this.slots[1];
    if (!t || !t.built) return 'pinball: no table nearby (pinball go)';
    if (!this.ctx.fleet) return 'pinball: no fleet (V01 off)';
    this.queueTable = t;
    const room = Math.max(0, PINBALL.multiball.max - this.multi.length - this.queue);
    const k = Math.min(Math.max(1, Math.round(n)), room);
    this.queue += k;
    this.queueT = 0;
    t.board?.play('multiball', '', '', 2.6);
    this.sound.jackpot();
    return `pinball: MULTIBALL, ${k} cars out of the chute`;
  }

  private dropBall(): void {
    const t = this.queueTable;
    const fleet = this.ctx.fleet;
    if (!t || !t.built || !fleet) return;
    const n = this.multi.length;
    let id = MULTI_DEFS[n % MULTI_DEFS.length];
    if (!fleet.def(id)) id = 'sedan';
    t.chutePoint(_p, 120);
    t.dirToWorld(_v.set(0, -2, -10), _v);
    const h = fleet.spawn(id, { position: { x: _p.x, y: _p.y, z: _p.z }, yaw: t.f.yaw + Math.PI + (Math.random() - 0.5) * 1.2 }, { ai: 'none', velocity: _v.clone() });
    if (!h) return;
    this.multi.push(newBall((h.body ?? null) as unknown as RAPIER.RigidBody, false, h, h.def.mass));
    this.ctx.fx.dust(_p, 1.2, 0xfff4e0);
  }

  private clearMulti(): void {
    for (const b of this.multi) b.fleet?.despawn();
    this.multi.length = 0;
    this.queue = 0;
  }

  /** Into the plunger lane of the nearest table (the main one, built if needed). */
  go(): string {
    const ctx = this.ctx;
    let t = this.activeTable();
    if (!t) {
      const f = this.ensureSurvey();
      if (!f) return 'pinball: the survey found no hillside';
      t = this.slots[0] ?? this.spawnTable(0, f);
    }
    this.finish(t);
    if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused') {
      this.wantGo = true;
      return 'pinball: going to the plunger lane as soon as the drive starts';
    }
    const target = t;
    const doIt = () => {
      if (!ctx.vehicle.active) return;
      t!.plungerPose(_p);
      const far = ctx.vehicle.state.position.distanceToSquared(_p) > 600 * 600;
      if (far) {
        ctx.game.teleportCar({ position: { x: _p.x, y: _p.y, z: _p.z }, yaw: target.f.yaw });
        this.pendingLane = 6;
      } else this.toLane(target);
    };
    if (ctx.game.mode !== 'car') {
      void ctx.control.become('car').then(doIt, doIt);
    } else doIt();
    return 'pinball: to the plunger lane of Pinball Valley (hold Space = plunger, Q / E = flippers)';
  }

  /** Put the player car in the lane, nose up the table. */
  private toLane(t: Table): void {
    const v = this.ctx.vehicle;
    if (!v.active || !v.chassis) return;
    t.plungerPose(_p);
    v.reset({ position: { x: _p.x, y: _p.y, z: _p.z }, yaw: t.f.yaw });
    const b = v.chassis;
    if (!b) return;
    this.player.body = b;
    t.holdInLane(this.player, 0, 2.2);
    this.lastOn = t;
    this.lastOnT = this.clock;
    try {
      this.ctx.cameraRig.setMode('chase');
      this.ctx.cameraRig.snap();
    } catch {
      /* camera */
    }
  }

  private onCarReset(): void {
    // R on a table (on it within the last 2 s), or a teleport under / next to one: back to its plunger lane
    const last = this.lastOn;
    if (last && last.standing && this.slots.includes(last) && this.clock - this.lastOnT < 2) {
      this.toLane(last);
      return;
    }
    const p = this.ctx.vehicle.state.position;
    for (const t of this.slots) {
      if (!t || !t.standing) continue;
      if (!t.footprint(p, 120)) continue;
      if (!t.built) this.finish(t);
      this.toLane(t);
      return;
    }
    // a teleport to the Pinball Valley place before the table was built: build it now (behind the fade)
    const f = this.mainFrame;
    if (f && !this.slots[0]) {
      const off = this.ctx.origin.offset;
      const dx = p.x + off.x - f.ax, dz = p.z + off.z - f.az;
      if (dx * dx + dz * dz < 400 * 400) {
        const t = this.spawnTable(0, f);
        this.finish(t);
        if (t.footprint(p, 120)) this.toLane(t);
      }
    }
  }

  setBall(size: BallSize): string {
    const ctx = this.ctx;
    const id = size === 'bus' ? 'fleet.bus' : size === 'monster' ? 'fleet.monster' : size === 'chrome' ? 'pinball.car' : 'car';
    const done = () => {
      const t = this.activeTable();
      if (t) this.toLane(t);
    };
    void ctx.control.become(id).then(done, done);
    return `pinball: the ball is now ${size === 'chrome' ? 'a chrome ball car' : `a ${size}`}`;
  }

  cycleCam(): void {
    this.setCam(this.camMode === 'chase' ? 'table' : this.camMode === 'table' ? 'flipper' : 'chase');
  }

  setCam(m: CamMode): void {
    this.camMode = m;
    this.camT = 0;
    this.camInit = false;
    this.ctx.events.emit('toast', { text: `🎱 ${m} cam` });
  }

  private camPose(dt: number, out: CameraOverridePose): boolean {
    const tt = this.tiltTable;
    if (this.tiltCamT > 0 && tt && this.slots.includes(tt)) {
      // wide from the player's right, high: the whole table comes apart in frame
      tt.toWorld(-820, 330, 260, _p);
      tt.focusPoint(_p2);
      out.fov = 55;
      const k = this.camInit ? 1 - Math.exp(-dt * 2) : 1;
      this.camInit = true;
      this.camPos.lerp(_p, k);
      this.camLook.lerp(_p2, k);
      out.pos.copy(this.camPos);
      _m.lookAt(this.camPos, this.camLook, UP);
      out.quat.setFromRotationMatrix(_m);
      return true;
    }
    const t = this.player.on;
    if (!t || !this.player.body) return false;
    const mode: CamMode = this.camT > 0 ? 'flipper' : this.camMode;
    if (mode === 'chase') return false;
    const d = this.player.d;
    if (mode === 'table') {
      t.toWorld(d.x * 0.55, 170, Math.max(-260, d.z - 360), _p);
      t.toWorld(d.x * 0.8, 0, d.z + 120, _p2);
      out.fov = PINBALL.camFov;
    } else {
      t.toWorld(d.x * 0.3, 24, Math.min(d.z - 60, -40), _p);
      t.toWorld(d.x * 0.6, 4, Math.max(d.z + 40, 260), _p2);
      out.fov = 64;
    }
    const k = this.camInit ? 1 - Math.exp(-dt * 4) : 1;
    this.camInit = true;
    this.camPos.lerp(_p, k);
    this.camLook.lerp(_p2, k);
    out.pos.copy(this.camPos);
    _m.lookAt(this.camPos, this.camLook, UP);
    out.quat.setFromRotationMatrix(_m);
    return true;
  }

  // ─────────────────────────────── chrome ball skin ───────────────────────────────
  chromeOn(on: boolean): void {
    this.chromeWanted = on;
    if (!on && this.chrome) this.chrome.removeFromParent();
  }

  private updateChrome(dt: number): void {
    if (!this.chromeWanted) return;
    const obj = this.ctx.vehicle.object;
    if (!obj) return;
    if (!this.chrome) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(2.35, 28, 18), chromeMat());
      m.name = 'pinball.chromeball';
      m.userData.owner = 'pinball';
      m.castShadow = true;
      this.chrome = m;
    }
    if (this.chrome.parent !== obj) {
      obj.add(this.chrome);
      this.chrome.position.set(0, 0.95, 0);
    }
    this.chromeSpin += (this.ctx.vehicle.state.speed / 2.35) * dt;
    this.chrome.rotation.x = this.chromeSpin;
  }

  // ─────────────────────────────── agent ───────────────────────────────
  command(args: string[]): string {
    const a = (args[0] ?? 'status').toLowerCase();
    const n = Number(args[1]);
    switch (a) {
      case 'go':
        return this.go();
      case 'here': {
        const s = this.ctx.vehicle.state;
        const pos = this.focus(_p);
        const f = s.forward;
        const yaw = this.ctx.game.mode === 'car' ? Math.atan2(f.x, f.z) : Math.atan2(-this.ctx.engine.camera.matrixWorld.elements[8], -this.ctx.engine.camera.matrixWorld.elements[10]);
        const off = this.ctx.origin.offset;
        const ax = pos.x + off.x + Math.sin(yaw) * 140, az = pos.z + off.z + Math.cos(yaw) * 140;
        return this.build(ax, az, yaw);
      }
      case 'flip': {
        const side = (args[1] ?? 'both').toLowerCase();
        const hi = args.indexOf('hold');
        const hold = hi >= 0 ? Math.max(0.05, Number(args[hi + 1]) || 0.4) : 0.4;
        const sd = side === 'left' || side === 'l' ? 'left' : side === 'right' || side === 'r' ? 'right' : 'both';
        if (!this.activeTable()) return 'pinball: no table nearby (pinball go)';
        this.flip(sd, true, hold);
        return `pinball: flip ${sd} (${hold} s)`;
      }
      case 'launch':
      case 'plunger':
        return this.plunger(Number.isFinite(n) ? n : 1);
      case 'multiball':
        return this.multiball(Number.isFinite(n) && n > 0 ? n : PINBALL.multiball.count);
      case 'nudge':
        this.nudge();
        return `pinball: nudge (${this.nudges.length} in a row)`;
      case 'tilt':
        return this.tilt();
      case 'restore':
        return this.restore();
      case 'ball': {
        const s = (args[1] ?? 'car').toLowerCase();
        if (s !== 'car' && s !== 'bus' && s !== 'monster' && s !== 'chrome') return 'usage: pinball ball car|bus|monster|chrome';
        return this.setBall(s);
      }
      case 'cam': {
        const m = (args[1] ?? '').toLowerCase();
        if (m !== 'table' && m !== 'flipper' && m !== 'chase') return 'usage: pinball cam table|flipper|chase';
        this.setCam(m);
        return `pinball: ${m} cam`;
      }
      case 'shot': {
        const k = (args[1] ?? 'loop').toLowerCase();
        if (k !== 'left' && k !== 'right' && k !== 'loop' && k !== 'lanes') return 'usage: pinball shot left|right|loop|lanes';
        const t = this.player.on ?? this.activeTable();
        if (!t || !t.built || !t.standing) return 'pinball: no standing table nearby (pinball go)';
        if (!this.player.on) {
          this.go();
          return 'pinball: to the table first (pinball go), then the shot';
        }
        t.shot(this.player, k);
        this.playing = true;
        return `pinball: rolling at the ${k === 'left' || k === 'right' ? `${k} ramp` : k}`;
      }
      case 'lanes': {
        const t = this.activeTable();
        if (!t) return 'pinball: no table nearby';
        return `pinball: lanes ${t.lanesLit.map((l) => (l ? '●' : '○')).join('')} · bonus ×${this.bonusX}`;
      }
      case 'remove':
        this.remove(1);
        return 'pinball: the extra table is gone';
      case 'status':
        return this.status();
      default:
        return PINBALL_DOC;
    }
  }

  private status(): string {
    const f = this.mainFrame;
    const parts = [
      `tables ${this.tables()}${f ? ` · Pinball Valley at ${Math.round(f.ax)} ${Math.round(f.az)} (${Math.round(f.ay)} m)` : ' · survey running'}`,
      `onTable ${this.player.on ? 'yes' : 'no'}${this.player.laneT > 0 ? ' (plunger lane)' : ''} · score ${this._score} ×${this.mult()} · jackpots ${this.jackpots}`,
      `lanes ${(this.activeTable()?.lanesLit ?? [false, false, false]).map((l) => (l ? '●' : '○')).join('')} · bonus ×${this.bonusX} · cam ${this.camMode} · far LOD ${this.slots.map((t) => (t ? (t.farOn ? 'far' : 'near') : '-')).join('/')}${this.farMain?.visible ? ' (+valley far)' : ''}`,
      `balls ${this.multi.length + (this.player.on ? 1 : 0)} (+${this.queue} queued) · tilted ${this.slots.some((t) => t && !t.standing)} · high ${this.save.data.high[0] ? `${this.save.data.high[0].name} ${this.save.data.high[0].score}` : '-'}`,
    ];
    return parts.join('\n');
  }

  get stateJson(): Record<string, unknown> {
    return {
      tables: this.tables(), onTable: this.player.on !== null, score: this._score, balls: this.multi.length + (this.player.on ? 1 : 0),
      jackpots: this.jackpots, tilted: this.slots.some((t) => t !== null && !t.standing), highScore: this.save.data.high[0]?.score ?? 0,
    };
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.ctx.tasks.cancel('pinball.survey');
    this.ctx.tasks.cancel('pinball.far');
    this.farMain?.dispose();
    this.farMain = null;
    this.clearMulti();
    for (let i = 0; i < this.slots.length; i++) this.remove(i);
    this.chrome?.removeFromParent();
    this.chrome?.geometry.dispose();
    this.ctx.game.holdTimeScale('pinball', null);
    this.ctx.ui.setCinematic('pinball', false);
    if (this.camOn) this.ctx.cameraRig.setOverride?.(null);
    if (this.tiltCamT > 0) this.ctx.director?.suspend?.('pinball', false);
    const pv = this.ctx.vehicle as unknown as { flipperOwner?: (() => boolean) | null };
    pv.flipperOwner = null;
  }
}

function chromeMat(): THREE.MeshStandardMaterial {
  return sharedStandard({ color: 0xe8eef2, roughness: 0.06, metalness: 1 });
}

function fmtScore(n: number): string {
  return Math.floor(n).toLocaleString('en-US');
}

void CANOPY;
void PLUNGER;
void Z0;
