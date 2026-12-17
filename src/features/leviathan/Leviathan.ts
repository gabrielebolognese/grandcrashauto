import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { RAPIER, G, groups } from '../../core/Physics';
import type { FireHandle, GameContext } from '../../game/contracts';
import { newWaterInfo, waterInfoAbs, type WaterInfo } from '../../terrain/gen/water';
import type { DestructibleHandle } from '../damage/types';
import { selfSkip, type Ashore } from './Ashore';
import { LCFG } from './config';
import type { Foam } from './Foam';
import { buildLeviathan, DIMS, type LevModel } from './model';
import { Pieces } from './Pieces';
import type { Wake } from './Wake';
import { WigSim, type WigControl, type WigEvent, type WigSampler } from './Wig';

/**
 * T7-N07 · one Leviathan (the player's or an AI patrol): the airframe model, a KINEMATIC body driven by the WigSim
 * (position based: it shoves every loose body it meets, 500 t of hull, and never jams on static buildings: the slide
 * is ours), the surface sampler, its D01 destructible (shot down = cartwheel), the spray / foam emitters, the 10 Hz
 * wake / blast / slide sweeps and the breakup pieces. LOCAL coordinates; the sim is shifted by the owner on
 * originShift (the body is shifted by core).
 */

const DEG = Math.PI / 180;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _u = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _rq: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const _rv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const PROBE = groups(G.ALL, G.WORLD);
const HARD = new Set(['asphalt', 'concrete', 'metal', 'rock', 'glass', 'gravel']);

export interface CraftHost {
  readonly ctx: GameContext;
  readonly foam: Foam;
  readonly ashore: Ashore;
  readonly wake: Wake;
  readonly mobile: boolean;
  shake?(k: number): void;
  /** a craft event after the craft's own fx (player extras: slow-mo, toasts, sound, camera) */
  event(c: Craft, e: WigEvent): void;
}

/** Surface sampler: the water level cached at 4 Hz around the hull, ground per sample, waves from env. */
class Sampler implements WigSampler {
  wet = false;
  hard = false;
  sea = 0;
  level = NaN;
  private lx = 1e9;
  private lz = 1e9;
  private t = 0;
  private readonly wi: WaterInfo = newWaterInfo();

  constructor(private ctx: GameContext) {}

  refresh(x: number, z: number, dt: number): void {
    this.t -= dt;
    const dx = x - this.lx, dz = z - this.lz;
    if (this.t > 0 && dx * dx + dz * dz < 1600) return;
    this.t = 0.25;
    this.lx = x;
    this.lz = z;
    const T = this.ctx.terrain as { waterInfo?: (x: number, z: number, out?: WaterInfo) => WaterInfo } | undefined;
    let I: WaterInfo;
    if (T?.waterInfo) I = T.waterInfo(x, z, this.wi);
    else {
      const o = this.ctx.origin.offset;
      I = waterInfoAbs(x + o.x, z + o.z, this.wi);
    }
    // the sea, lakes and rivers all carry it (a river is narrow: the hull grounds on its banks)
    this.level = I.kind !== 'none' && I.level === I.level ? I.level : NaN;
    const w = this.ctx.env.weather;
    this.sea = w ? Math.min(1, w.storm * 0.8 + Math.max(0, (w.windSpeed + w.gust - 8) / 20)) : 0;
  }

  invalidate(): void {
    this.t = 0;
    this.lx = 1e9;
  }

  surface(x: number, z: number): number {
    let g: number;
    try {
      g = this.ctx.world.groundHeightAt(x, z);
    } catch {
      g = -50;
    }
    if (!(g === g)) g = -50;
    const L = this.level;
    if (L === L && g < L) {
      this.wet = true;
      const env = this.ctx.env as unknown as { waveHeightAt?: (x: number, z: number, l?: number) => number };
      return L + (env.waveHeightAt ? env.waveHeightAt(x, z, L) : 0);
    }
    this.wet = false;
    return g;
  }
}

let SEQ = 0;

export class Craft {
  readonly id: number;
  readonly sim = new WigSim();
  readonly ctl: WigControl = { throttle: 0, turn: 0, climb: 0, dive: 0, blow: false, hHold: NaN };
  readonly model: LevModel;
  readonly sampler: Sampler;
  readonly pieces: Pieces;
  body: RAPIER_T.RigidBody | null = null;
  private colliders: number[] = [];
  dmg: DestructibleHandle | null = null;
  hp: number;
  readonly hpMax: number;
  /** root-space key points (shared refs) */
  readonly tipL = DIMS.tipL;
  readonly tipR = DIMS.tipR;
  readonly wingRootL = new THREE.Vector3(4.6, -1, 0);
  readonly wingRootR = new THREE.Vector3(-4.6, -1, 0);
  readonly noseKeel = DIMS.noseKeel;
  readonly noseTip = DIMS.nose;
  /** a hard knock while sliding (player: camera shake) */
  bump(k: number): void {
    if (this.player) this.host.shake?.(k * 0.6);
  }
  readonly step = DIMS.step;
  readonly skipSelf: (h: DestructibleHandle) => boolean;
  /** a snapped wing (1 = left, −1 = right) */
  wingGone: 0 | 1 | -1 = 0;
  readonly lastTrench = new THREE.Vector3(NaN, 0, 0);
  hardGround = false;
  tick = 0;
  /** turret aim (root space, rad) */
  turretYaw = Math.PI;
  turretPitch = 0.15;
  removed = false;
  private t10 = 0;
  private t30 = 0;
  private matT = 0;
  private fires: FireHandle[] = [];
  private readonly lastRoot = [new THREE.Vector3(NaN, 0, 0), new THREE.Vector3(NaN, 0, 0)];
  private readonly lastTip = [new THREE.Vector3(NaN, 0, 0), new THREE.Vector3(NaN, 0, 0)];
  private readonly lastStep = new THREE.Vector3(NaN, 0, 0);
  /** where the current slide started (LOCAL, shifted) and the last toast's metres */
  readonly slideFrom = new THREE.Vector3();
  wreckWhy = '';

  constructor(private host: CraftHost, readonly player: boolean) {
    const ctx = host.ctx;
    this.id = ++SEQ;
    this.sampler = new Sampler(ctx);
    this.model = buildLeviathan(ctx, 'leviathan');
    ctx.engine.scene.add(this.model.root);
    this.pieces = new Pieces(ctx, this.sampler, 'leviathan');
    this.skipSelf = selfSkip(this);
    this.hpMax = player ? LCFG.playerHp : LCFG.aiHp;
    this.hp = this.hpMax;
  }

  get ctx(): GameContext {
    return this.host.ctx;
  }

  get wrecked(): boolean {
    return this.sim.state === 'wreck';
  }

  /** Put it at a LOCAL point (y = the surface there + its trim), heading yaw, speed m/s. */
  place(x: number, z: number, yaw: number, speed: number): void {
    const s = this.sim;
    this.sampler.invalidate();
    this.sampler.refresh(x, z, 0);
    const sy = this.sampler.surface(x, z);
    const wet = this.sampler.wet;
    // floating: the keel at the rest draft; flying: in the cushion (floats ~3 m up)
    const y = speed > 40 ? sy + 3 - DIMS.tipL.y : sy - LCFG.draft - DIMS.step.y;
    s.place(x, y, z, yaw, speed);
    if (!wet && speed < 40) s.state = 'beached';
    s.spool = speed > 40 ? 0.85 : 0;
    this.ctl.throttle = speed > 40 ? 0.85 : 0;
    this.wingGone = 0;
    this.hp = this.hpMax;
    this.lastTrench.set(NaN, 0, 0);
    for (const v of this.lastRoot) v.x = NaN;
    for (const v of this.lastTip) v.x = NaN;
    this.lastStep.x = NaN;
    this.stopFires();
    this.model.root.visible = true;
    this.model.root.position.copy(s.pos);
    this.model.root.quaternion.copy(s.curQ);
    this.model.root.updateMatrixWorld();
    this.makeBody();
    this.register();
  }

  private makeBody(): void {
    const ctx = this.ctx;
    const s = this.sim;
    if (this.body) {
      this.body.setTranslation(s.pos, true);
      this.body.setRotation(s.curQ, true);
      return;
    }
    const W = ctx.physics.world;
    const body = W.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(s.pos.x, s.pos.y, s.pos.z).setRotation(s.curQ));
    const grp = groups(G.PLANE, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
    const add = (d: RAPIER_T.ColliderDesc, part: string) => {
      const c = W.createCollider(d.setFriction(0.6).setRestitution(0.1).setCollisionGroups(grp), body);
      ctx.physics.tag(c, { kind: 'misc', material: 'metal', id: this.id, data: { leviathan: this.id, part } });
      this.colliders.push(c.handle);
    };
    add(RAPIER.ColliderDesc.cuboid(5, 4.6, 44).setTranslation(0, 0.8, 0), 'hull');
    add(RAPIER.ColliderDesc.cuboid(17.5, 1.1, 10).setTranslation(13, -1.6, -1), 'wingL');
    add(RAPIER.ColliderDesc.cuboid(17.5, 1.1, 10).setTranslation(-13, -1.6, -1), 'wingR');
    add(RAPIER.ColliderDesc.cuboid(0.7, 7, 5).setTranslation(0, 12, -41), 'tail');
    add(RAPIER.ColliderDesc.cuboid(6.5, 1.5, 4).setTranslation(11, 3.6, 22), 'nacL');
    add(RAPIER.ColliderDesc.cuboid(6.5, 1.5, 4).setTranslation(-11, 3.6, 22), 'nacR');
    this.body = body;
  }

  private dropBody(): void {
    if (!this.body) return;
    try {
      this.ctx.physics.removeBody(this.body);
    } catch {
      /* gone */
    }
    this.body = null;
    this.colliders.length = 0;
  }

  private register(): void {
    const d = this.ctx.damage;
    if (!d || this.dmg) {
      this.dmg?.restore();
      return;
    }
    const s = this.sim;
    this.dmg = d.register({
      kind: 'vehicle', material: 'metal', center: s.pos.clone(), half: new THREE.Vector3(22, 7, 46), yaw: s.yaw, hp: Infinity, owner: this,
      colliders: this.colliders.slice(), minAmount: 15,
      onHit: (_h, hit) => this.onHit(hit.amount, hit.input.source ?? ''),
    });
  }

  private onHit(amount: number, source: string): void {
    if (this.wrecked || source.startsWith('leviathan.')) return;
    this.hp -= amount;
    if (this.hp <= 0) this.sim.breakUp(this.player ? 'shot down' : 'shot down');
    else if (this.hp < this.hpMax * 0.5 && !this.fires.length) {
      // an engine row on fire
      try {
        const f = this.ctx.fx.attachFire(this.model.nacL, _v.set(11, 1, -2), 1.4);
        if (f) this.fires.push(f);
      } catch {
        /* fx off */
      }
    }
  }

  // ─────────────────────────────── per step / frame ───────────────────────────────
  fixed(dt: number): void {
    if (this.removed) return;
    const s = this.sim;
    if (s.state === 'wreck') return;
    this.sampler.refresh(s.pos.x, s.pos.z, dt);
    if (s.state === 'slide') {
      this.matT -= dt;
      if (this.matT <= 0) {
        this.matT = 0.2;
        try {
          this.hardGround = HARD.has(this.ctx.world.surfaceAt(s.pos.x, s.pos.z));
        } catch {
          this.hardGround = true;
        }
        this.sampler.hard = this.hardGround;
      }
    }
    s.step(dt, this.ctl, this.sampler);
    const b = this.body;
    if (b && !this.wrecked) {
      b.setNextKinematicTranslation(s.pos);
      b.setNextKinematicRotation(s.curQ);
    }
  }

  /** Per frame (GAME dt, render alpha). */
  update(dt: number, alpha: number): void {
    if (this.removed) return;
    const s = this.sim;
    const m = this.model;
    if (s.state !== 'wreck') {
      s.lerp(alpha, m.root.position, m.root.quaternion);
      const tilt = -s.blow * LCFG.blowDeg * DEG;
      m.nacL.rotation.x = tilt;
      m.nacR.rotation.x = tilt;
      m.turret.rotation.set(-this.turretPitch, this.turretYaw, 0, 'YXZ');
      this.dmg?.setPose(m.root.position, s.yaw);
    }
    // events from the fixed steps
    for (let i = 0; i < s.events.length; i++) {
      const e = s.events[i];
      this.onEvent(e);
      this.host.event(this, e);
    }
    s.events.length = 0;
    if (dt > 0 && !this.wrecked) {
      this.t30 -= dt;
      const t30 = this.t30 <= 0;
      if (t30) {
        this.t30 += 1 / LCFG.sprayHz;
        if (this.t30 < 0) this.t30 = 1 / LCFG.sprayHz;
        this.tick++;
      }
      if (s.state === 'slide') this.host.ashore.fx(this, t30);
      else if (t30) this.emit();
      this.t10 -= dt;
      if (this.t10 <= 0) {
        this.t10 = 1 / LCFG.wakeHz;
        try {
          this.host.wake.walls(this);
          this.host.wake.blast(this);
          if (s.state === 'slide') this.host.ashore.sweep(this);
          else if (s.state === 'cushion' || s.state === 'air' || s.state === 'skip') this.probe();
        } catch {
          /* a query failed */
        }
      }
    }
    this.pieces.update(dt);
  }

  /** 10 Hz while flying: a ray ahead of the nose (and each wingtip) for buildings / cliffs: flying into one = breakup. */
  private probe(): void {
    const s = this.sim;
    const V = s.speed;
    if (V < 20) return;
    _u.copy(s.vel).multiplyScalar(1 / V);
    const len = V * 0.12 + 6;
    for (let k = 0; k < 3; k++) {
      s.point(k === 0 ? DIMS.nose : k === 1 ? this.tipL : this.tipR, _v);
      if (k) _v.y += 2.5;
      let hit: ReturnType<GameContext['physics']['raycast']> = null;
      try {
        hit = this.ctx.physics.raycast(_v, _u, len, PROBE, this.body ?? undefined);
      } catch {
        hit = null;
      }
      if (!hit) continue;
      const kind = hit.tag?.kind;
      // buildings stop it dead; the ground only as a cliff (a beach lip, a promenade or a kerb is ploughed through)
      const hy = _v.y + _u.y * hit.toi;
      if (kind === 'building' || (kind === 'ground' && hy > s.surfY + 6)) {
        s.at.copy(_v).addScaledVector(_u, hit.toi);
        if (k) this.wingGone = k === 1 ? 1 : -1;
        s.breakUp(kind === 'building' ? (k ? 'caught a building with a wingtip' : 'flew into a building') : 'flew into the hillside');
        try {
          this.ctx.damage?.apply({ position: s.at.clone(), radius: 22, impulse: 40 * V, kind: 'impact', source: 'leviathan.crash', sourceRef: this, damage: 40 * V, velocity: s.vel.clone() });
        } catch {
          /* D01 off */
        }
        return;
      }
    }
  }

  /** The thrust-weighted nozzle of both rows (LOCAL) and the exhaust axis (unit). */
  nozzle(outP: THREE.Vector3, outAxis: THREE.Vector3): void {
    const th = this.sim.blow * LCFG.blowDeg * DEG;
    const sn = Math.sin(th), cs = Math.cos(th);
    // pivot + Rx(−θ)·(0, engY, engZ − len/2 − 1)
    const ly = DIMS.engY, lz = DIMS.engZ - DIMS.engLen / 2 - 1;
    _v.set(0, DIMS.pivotL.y + ly * cs + lz * sn, DIMS.pivotL.z - ly * sn + lz * cs);
    this.sim.point(_v, outP);
    outAxis.set(0, -sn, -cs).applyQuaternion(this.sim.curQ);
  }

  /** 30 Hz: spray tunnel, wingtip walls, hull spray + foam on the water. */
  private emit(): void {
    const s = this.sim;
    const ctx = this.ctx;
    const fx = ctx.fx;
    const foam = this.host.foam;
    if (!s.wet || !fx.spraySheet) {
      for (const v of this.lastRoot) v.x = NaN;
      for (const v of this.lastTip) v.x = NaN;
      this.lastStep.x = NaN;
      return;
    }
    const V = s.speed;
    const fy = s.surfY + 0.25;
    s.fwd(_u);
    // ── the spray tunnel (PAR blow / low and powered) ──
    const tunnel = (s.blow > 0.15 || (s.h < 3.5 && s.spool > 0.5)) && s.h < 9 && s.spool > 0.2;
    for (let i = 0; i < 2; i++) {
      const last = this.lastRoot[i];
      if (!tunnel) {
        last.x = NaN;
        continue;
      }
      s.point(i === 0 ? DIMS.rootL : DIMS.rootR, _v);
      _v.y = fy;
      const k = Math.min(1.8, 0.35 + 1.3 * s.blow * s.spool + 0.4 * s.spool * (1 - s.h / 9));
      _w.copy(_u).multiplyScalar(-Math.max(8, V * 0.35)).setY(6 + 12 * s.blow);
      fx.spraySheet(_v, _w, k);
      if (last.x === last.x) {
        const dx = _v.x - last.x, dz = _v.z - last.z;
        if (dx * dx + dz * dz > 9) {
          foam.quad(last.x, fy, last.z, _v.x, fy, _v.z, 3.5 + 4 * s.blow, 0.45 + 0.4 * s.blow);
          last.copy(_v);
        }
      } else last.copy(_v);
    }
    // ── the wingtip walls + vortex wash lines ──
    const wall = V > 40 && s.h < LCFG.wakeMaxH && s.state !== 'water';
    const kw = Math.min(1.6, (V / (LCFG.cruiseKmh / 3.6)) ** 2) * (1 - s.h / LCFG.wakeMaxH);
    const rx = -Math.cos(s.yaw), rz = Math.sin(s.yaw);
    for (let i = 0; i < 2; i++) {
      const last = this.lastTip[i];
      if (!wall || kw < 0.05) {
        last.x = NaN;
        continue;
      }
      const side = i === 0 ? 1 : -1;
      s.point(i === 0 ? this.tipL : this.tipR, _v);
      _v.y = fy;
      if (!this.host.mobile || (this.tick & 1) === 0) {
        _w.set(-rx * side * V * 0.1, 3 + 9 * kw, -rz * side * V * 0.1).addScaledVector(_u, -V * 0.15);
        fx.spraySheet(_v, _w, 0.3 + 1.2 * kw);
      }
      if (this.host.mobile) continue;
      if (last.x === last.x) {
        const dx = _v.x - last.x, dz = _v.z - last.z;
        if (dx * dx + dz * dz > 25) {
          foam.quad(last.x, fy, last.z, _v.x, fy, _v.z, 0.9 + 0.6 * kw, 0.55 + 0.35 * Math.min(1, kw));
          last.copy(_v);
        }
      } else last.copy(_v);
    }
    // ── the hull in the water: bow spray + a foam wake from the step ──
    if (s.clear < 0.6 && V > 3) {
      s.point(this.noseKeel, _v);
      _v.y = fy;
      _w.copy(_u).multiplyScalar(-V * 0.2).setY(2 + V * 0.12);
      fx.spraySheet(_v, _w, Math.min(1.6, V / 25));
      s.point(this.step, _v);
      _v.y = fy;
      const last = this.lastStep;
      if (last.x === last.x) {
        const dx = _v.x - last.x, dz = _v.z - last.z;
        if (dx * dx + dz * dz > 16) {
          foam.quad(last.x, fy, last.z, _v.x, fy, _v.z, 5 + Math.min(4, V * 0.1), Math.min(0.8, 0.25 + V / 40));
          last.copy(_v);
        }
      } else last.copy(_v);
    } else this.lastStep.x = NaN;
  }

  private onEvent(e: WigEvent): void {
    const s = this.sim;
    const ctx = this.ctx;
    const fx = ctx.fx;
    switch (e) {
      case 'skip': {
        _v.copy(s.at);
        _v.y = s.surfY;
        try {
          fx.waterImpact?.({ position: _v, velocity: _w.copy(s.vel).setY(-Math.abs(s.atVy) - 6), size: 30, cls: 'huge', source: 'leviathan.skip', events: s.skipN === 1 });
        } catch {
          /* fx off */
        }
        // a 60 m sheet of spray: a star of foam where the hull struck
        const fy = s.surfY + 0.25;
        for (let k = 0; k < 4; k++) {
          const a = s.yaw + (k / 4) * Math.PI;
          const l = k === 0 ? 30 : 14;
          this.host.foam.quad(_v.x - Math.sin(a) * l, fy, _v.z - Math.cos(a) * l, _v.x + Math.sin(a) * l, fy, _v.z + Math.cos(a) * l, k === 0 ? 9 : 6, 0.95);
        }
        ctx.events.emit('leviathan.skip', { position: _v, n: s.skipN, player: this.player });
        break;
      }
      case 'touch':
      case 'slam': {
        _v.copy(s.at);
        try {
          if (e === 'slam') fx.waterImpact?.({ position: _v, velocity: _w.copy(s.vel), size: 24, cls: 'big', source: 'leviathan.slam', events: false });
          else fx.splash?.({ position: _v, velocity: _w.copy(s.vel), size: 14 });
        } catch {
          /* fx off */
        }
        break;
      }
      case 'ashore': {
        this.slideFrom.copy(s.pos);
        this.lastTrench.set(NaN, 0, 0);
        this.host.ashore.reached = 0;
        s.point(this.noseKeel, _v);
        try {
          fx.dust(_v, 4, 0xe6d3a8);
          fx.spraySheet?.(_v, _w.copy(s.vel).multiplyScalar(0.3).setY(8), 2);
        } catch {
          /* fx off */
        }
        ctx.events.emit('leviathan.ashore', { position: _v, speed: s.speed, player: this.player });
        break;
      }
      case 'beached': {
        this.stopFires();
        // smouldering engines + a long groan (sound: the host)
        try {
          for (const nac of [this.model.nacL, this.model.nacR]) {
            const side = nac === this.model.nacL ? 1 : -1;
            const f = fx.attachFire(nac, _v.set(11 * side, 1.5, -3), 0.9);
            if (f) this.fires.push(f);
          }
        } catch {
          /* fx off */
        }
        ctx.events.emit('leviathan.beached', { position: s.pos, metres: s.slideM, player: this.player });
        break;
      }
      case 'cartwheel':
        this.wreck();
        break;
      default:
        break;
    }
  }

  /** A wing snapped off (a building at speed): it cartwheels. */
  snapWing(side: 1 | -1, why: string): void {
    if (this.wrecked) return;
    this.wingGone = side;
    this.sim.breakUp(why);
  }

  /** Break up now (the sim is already 'wreck'). */
  private wreck(): void {
    const s = this.sim;
    const ctx = this.ctx;
    const m = this.model;
    this.wreckWhy = s.why;
    m.root.updateMatrixWorld(true);
    // the tumble: nose-over for a dig-in, a roll for a wingtip / a snapped wing
    const V = s.speed;
    const ang = _w.set(0, s.yawRate, 0);
    const wingtip = this.wingGone !== 0 || s.why.includes('wingtip');
    if (wingtip) {
      const sign = this.wingGone !== 0 ? -this.wingGone : Math.sign(s.roll) || 1;
      s.fwd(_v);
      ang.addScaledVector(_v, sign * Math.min(1.3, V / 90));
      ang.y += sign * 0.5;
    } else {
      // nose-over: a positive turn about the root's +X (the left axis: cos yaw, 0, −sin yaw) pitches the nose down
      ang.x += Math.cos(s.yaw) * Math.min(1.1, V / 110);
      ang.z += -Math.sin(s.yaw) * Math.min(1.1, V / 110);
    }
    const snapped = this.wingGone === 1 ? 'wingL' : this.wingGone === -1 ? 'wingR' : null;
    this.pieces.breakUp(m, s.vel, ang, 1, snapped);
    m.root.visible = false;
    this.dropBody();
    this.dmg?.unregister();
    this.dmg = null;
    this.stopFires();
    const pos = _u.copy(m.root.position);
    try {
      ctx.fx.explosionEx?.({ position: pos, velocity: _v.copy(s.vel).multiplyScalar(0.5), radius: 34, kind: 'plane', nearSurface: s.wet ? 'water' : 'ground' });
      ctx.fx.flash?.(pos.x, pos.y, pos.z, 16, 2.5, 600);
      ctx.fx.fuelFire?.({ position: pos.clone(), velocity: _v.copy(s.vel).multiplyScalar(0.25), size: 26, duration: 70, onWater: s.wet });
      if (s.wet) ctx.fx.waterImpact?.({ position: pos, velocity: _v.copy(s.vel), size: 46, cls: 'huge', source: 'leviathan.wreck' });
      ctx.damage?.apply({ position: pos.clone(), radius: 30, impulse: 30000, kind: 'explosion', source: 'leviathan.wreck', sourceRef: this, damage: 1600 });
    } catch {
      /* fx / D01 off */
    }
    ctx.events.emit('leviathan.wreck', { position: pos, why: s.why, player: this.player });
  }

  stopFires(): void {
    for (const f of this.fires) {
      try {
        f.stop();
      } catch {
        /* gone */
      }
    }
    this.fires.length = 0;
  }

  /** Floating origin: the sim + cached points (the body / scene objects are shifted by core). */
  shift(dx: number, dz: number): void {
    this.sim.shift(dx, dz);
    this.sampler.invalidate();
    for (const v of [this.lastTrench, this.lastStep, this.slideFrom, ...this.lastRoot, ...this.lastTip]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  /** Velocity of the live craft (X01 host / handoff). */
  velocity(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.sim.vel);
  }

  /** World quaternion of the body (Rapier) → for consumers that want the physics pose. */
  bodyPose(outP: THREE.Vector3, outQ: THREE.Quaternion): boolean {
    const b = this.body;
    if (!b) return false;
    const t = b.translation(_rv);
    outP.set(t.x, t.y, t.z);
    const r = b.rotation(_rq);
    outQ.set(r.x, r.y, r.z, r.w);
    return true;
  }

  remove(): void {
    if (this.removed) return;
    this.removed = true;
    this.dropBody();
    this.dmg?.unregister();
    this.dmg = null;
    this.stopFires();
    this.pieces.clear();
    this.model.dispose();
  }
}

void _q;
