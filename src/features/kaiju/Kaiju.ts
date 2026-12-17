import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { G, groups } from '../../core/Physics';
import { len2, len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { Breath } from './Breath';
import { KAIJU } from './config';
import { bindPivot, K_BONES, KB, KD, TAIL_N, tailPoint, updateKaijuGlow } from './KaijuMesh';
import type { KaijuSound } from './sound';

export interface KaijuAssets {
  hi: THREE.BufferGeometry;
  lo: THREE.BufferGeometry;
  mat: THREE.Material;
  sound: KaijuSound;
}

export type KaijuState = 'rise' | 'walk' | 'stagger' | 'fall' | 'down';
export type KaijuAction = 'none' | 'roar' | 'stomp' | 'tail' | 'grab' | 'breath' | 'swat' | 'catch';
type GoalMode = 'point' | 'me' | 'none';

interface Foot {
  plant: THREE.Vector3; // LOCAL on the ground
  from: THREE.Vector3;
  to: THREE.Vector3;
  cur: THREE.Vector3;
  t: number; // swing time, < 0 = planted
  dur: number;
  lift: number;
  stomp: boolean;
}

interface Cap {
  bone: number;
  half: number; // 0 = ball
  r: number;
  c: THREE.Vector3; // bone-space centre (bind orientation, relative to the pivot)
  q: THREE.Quaternion; // Y → axis
  core?: boolean;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _u = new THREE.Vector3();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _t = new THREE.Vector3();
const _h = new THREE.Vector3();
const _e2 = new THREE.Vector3();
const _pp = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qP = new THREE.Quaternion();
const _qS = new THREE.Quaternion();
const _qN = new THREE.Quaternion();
const _qH = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _mb = new THREE.Matrix4();
const _e = new THREE.Euler();
const _one = new THREE.Vector3(1, 1, 1);
const _tiny = new THREE.Vector3(1e-4, 1e-4, 1e-4);
const _b0 = new THREE.Vector3();
const _b1 = new THREE.Vector3();
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _zero3 = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rp = { x: 0, y: 0, z: 0 };
const _nUp = new THREE.Vector3(0, 1, 0);
const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const Z = new THREE.Vector3(0, 0, 1);
const UP = new THREE.Vector3(0, 1, 0);
const _list: DestructibleHandle[] = [];
const _cars: THREE.Vector3[] = [];
const _handoff: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const _pelv = new THREE.Vector3();
const _sp3P = new THREE.Vector3();
const _sp3Q = new THREE.Quaternion();

const smooth = (u: number) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/** Sources that are the player (aggro). */
function fromPlayer(src: string): boolean {
  return !(src.startsWith('kaiju') || src.startsWith('chaos') || src.startsWith('traffic') || src.startsWith('power') || src.startsWith('creatures') || src.startsWith('ufo') || src.startsWith('npc'));
}

/**
 * Y05 · BRINEHORN: a 150 m sea titan. One SkinnedMesh (30 bones, flat skeleton written in root space each fixed step:
 * spine / tail chains, two-bone IK for arms and legs), a biped gait whose every footfall is a slow earthquake (F02 ring,
 * D01 impact, D04 footprint, cars bounce, windows burst, camera shake by distance), an attack loop (tail sweep, double
 * stomp, grab & throw, Tide Breath, roar, swats, the jet throw-back), D01 health with a ×3 chest core and two breakable
 * horns, enrage at 50 %, and a directed rigid fall onto the tallest tower near its heading. Kinematic capsules (G.WORLD)
 * follow the bones so planes crash into it and cars bounce off. LOCAL coordinates, shifted on originShift.
 */
export class Kaiju {
  readonly root = new THREE.Group();
  private readonly bones: THREE.Bone[] = [];
  private readonly near: THREE.SkinnedMesh;
  private readonly far: THREE.SkinnedMesh;
  private readonly skeleton: THREE.Skeleton;
  private readonly sphere = new THREE.Sphere(new THREE.Vector3(0, 80, 0), 170);
  private readonly sphereLo = new THREE.Sphere(new THREE.Vector3(0, 80, 0), 170);
  readonly breath: Breath;

  state: KaijuState = 'rise';
  private stateT = 0;
  action: KaijuAction = 'none';
  private actT = 0;
  private actDur = 0;
  private actSide = 1;
  private actDone = 0; // bit flags of one-shot beats inside an action
  actName = '';
  private readonly actTarget = new THREE.Vector3();
  private actTrackMe = false;
  private nextAct = 8;
  private lastAct: KaijuAction = 'none';
  private breathCd = 0;
  private roarAgo = 0;

  /** LOCAL ground position under the pelvis, heading (yaw 0 = +Z). */
  px: number;
  pz: number;
  yaw: number;
  private wantYaw: number;
  private baseY: number;
  private move = 0;
  private riseOff = -160;
  readonly fromWater: boolean;

  goalMode: GoalMode = 'none';
  readonly goal = new THREE.Vector3();
  goalName = '';
  private goalT = 0;
  private roamT = 0;

  hp: number;
  readonly hpMax: number;
  enraged = false;
  readonly hornAlive = [true, true];
  private hornPending = 0;
  private aggroT = -1e9;
  private hitFlash = 0;
  private convulseT = 0;
  private swatCd = 4;
  private catchCd = 0;

  // springs
  private swayX = 0;
  private swayZ = 0;
  private swayVX = 0;
  private swayVZ = 0;
  private headJ = 0;
  private headJV = 0;
  private roll = 0;
  private lookYaw = 0;
  private lookPitch = 0;
  private fissK = 1;

  // gait
  private readonly feet: Foot[] = [];
  private stepT = 1;
  private stepN = 0;
  private walkHitT = 0;

  // grab / throw
  private heldH = -1;
  private heldKind: 'car' | 'traffic' | 'plane' | '' = '';
  private thrownH = -1;
  private thrownT = 0;
  private thrownV = 0;
  private thrownIsPlayer = false;
  private ejectPending = false;

  // fall
  private fallX = 0;
  private fallZ = 1;
  private fallWX = 0;
  private fallWZ = 1;
  private theta = 0;
  private readonly pivot = new THREE.Vector3();
  private readonly topple = new THREE.Matrix4();
  private fallTarget: DestructibleHandle | null = null;
  fallName = '';

  // colliders / D01
  private readonly caps: Cap[] = [];
  private readonly bodies: RAPIER.RigidBody[] = [];
  private readonly colliders: number[] = [];
  private bodyH: DestructibleHandle | null = null;
  private coreH: DestructibleHandle | null = null;
  private readonly hornH: (DestructibleHandle | null)[] = [null, null];
  private seqId = -1;
  private seqBody = 0;
  private seqCore = 0;
  private seqSrc = '';

  /** LOCAL chest core (aim point, D01 core, director subject). */
  readonly center = new THREE.Vector3();
  readonly head = new THREE.Vector3();
  readonly mouth = new THREE.Vector3();
  private readonly handL = new THREE.Vector3();
  private readonly handR = new THREE.Vector3();
  private readonly handWant = [new THREE.Vector3(), new THREE.Vector3()];
  private readonly handCur = [new THREE.Vector3(), new THREE.Vector3()];
  private handInit = false;
  private readonly footsRoot = [new THREE.Vector3(), new THREE.Vector3()];

  clock = 0;
  dist = 0;
  disposed = false;
  private slowT = 0;

  // ── T8-N01 Atlas wrestling seams: grappled (locked, facing the hero, pushing back), dazed (stunned, grabbable),
  // carried (a rigid LOCAL transform over the whole body: the suplex arc), relocate (moved by the throw) ──
  grip = false;
  readonly gripAt = new THREE.Vector3();
  /** Seconds of a non-lethal stagger left (Atlas punches / the suplex): no actions, no walking, sways. */
  dazeT = 0;
  private carryOn = false;
  private readonly carryM = new THREE.Matrix4();
  private readonly rootInv = new THREE.Matrix4();

  constructor(private readonly ctx: GameContext, private readonly as: KaijuAssets, x: number, z: number, yaw: number, fromWater: boolean) {
    this.px = x;
    this.pz = z;
    this.yaw = this.wantYaw = yaw;
    this.fromWater = fromWater;
    this.hp = this.hpMax = KAIJU.hp;
    for (let i = 0; i < K_BONES; i++) {
      const b = new THREE.Bone();
      b.matrixAutoUpdate = false;
      bindPivot(i, _v);
      b.position.copy(_v);
      b.matrix.makeTranslation(_v.x, _v.y, _v.z);
      this.bones.push(b);
      this.root.add(b);
    }
    this.root.updateMatrixWorld(true);
    this.skeleton = new THREE.Skeleton(this.bones);
    this.near = new THREE.SkinnedMesh(as.hi, as.mat);
    this.far = new THREE.SkinnedMesh(as.lo, as.mat);
    for (const m of [this.near, this.far]) {
      this.root.add(m);
      m.bind(this.skeleton, new THREE.Matrix4());
      m.userData.owner = 'kaiju';
    }
    this.near.boundingSphere = this.sphere;
    this.far.boundingSphere = this.sphereLo;
    this.far.visible = false;
    this.root.userData.noOriginShift = true;
    this.root.userData.owner = 'kaiju';
    ctx.engine.scene.add(this.root);
    // feet at their rest spots
    const c = Math.cos(yaw), s = Math.sin(yaw);
    let gy = 0;
    for (let i = 0; i < 2; i++) {
      const hx = KD.hip[i][0];
      const wx = x + hx * c, wz = z - hx * s;
      const y = ctx.world.groundHeightAt(wx, wz);
      gy += y;
      const p = new THREE.Vector3(wx, y, wz);
      this.feet.push({ plant: p, from: p.clone(), to: p.clone(), cur: p.clone(), t: -1, dur: 1, lift: 10, stomp: false });
    }
    this.baseY = gy / 2;
    this.buildCaps();
    this.breath = new Breath(ctx, this);
    this.pose();
    this.registerDamage();
  }

  get hpFrac(): number {
    return Math.max(0, this.hp / this.hpMax);
  }

  get alive(): boolean {
    return this.state !== 'fall' && this.state !== 'down' && !this.disposed;
  }

  // ─────────────────────────────── commands ───────────────────────────────
  setGoal(mode: GoalMode, x = 0, z = 0, name = ''): void {
    this.goalMode = mode;
    if (mode === 'point') this.goal.set(x, 0, z);
    this.goalName = name;
    this.goalT = 0;
  }

  /** Force an action now (commands). target LOCAL or null = its own pick; me = track the player. */
  forceAction(a: KaijuAction, target: THREE.Vector3 | null, me = false, name = ''): string {
    if (!this.alive) return 'error: Brinehorn is down';
    if (this.state === 'rise') this.finishRise();
    this.endAction();
    if (a === 'grab' && me) {
      // too far to reach you: stride over first (the grab fires once you are within reach)
      this.playerPos(_v);
      const d = len2(_v.x - this.px, _v.z - this.pz);
      if (d > 90) {
        this.grabQueued = true;
        this.setGoal('me', 0, 0, 'you');
        return `kaiju: striding toward you (${Math.round(d)} m) to grab you`;
      }
    }
    return this.startAction(a, target, me, name);
  }

  /** `kaiju grab me` from afar: grab once within reach. */
  private grabQueued = false;

  /** T8-N01: locked in a grapple with the giant hero at LOCAL `at` (stops, faces him, arms on his shoulders). */
  grappled(on: boolean, at?: THREE.Vector3): void {
    if (on && !this.alive) return;
    if (on) {
      if (this.state === 'rise') this.finishRise();
      this.endAction();
      this.grabQueued = false;
      if (at) this.gripAt.copy(at);
    }
    this.grip = on;
  }

  /** T8-N01: a non-lethal stagger of `sec` s (the Atlas suplex: 6); roars and sways. */
  stagger(sec: number): void {
    if (!this.alive) return;
    if (this.state === 'rise') this.finishRise();
    this.endAction();
    this.dazeT = Math.max(this.dazeT, sec);
    this.headJV -= 2.5;
    this.as.sound.roar(this.soundGain(9000), this.dist / 343, 2.2, 0.7);
  }

  /** Grabbable by the Atlas hero: dazed / staggering, or locked in a grapple. */
  get stunned(): boolean {
    return this.alive && (this.dazeT > 0 || this.state === 'stagger');
  }

  /** T8-N01: an extra LOCAL rigid transform of the whole body (the suplex arc); null = none. */
  carry(m: THREE.Matrix4 | null): void {
    this.carryOn = !!m;
    if (m) this.carryM.copy(m);
  }

  /** T8-N01: move it (shoves, the landing spot of a throw): pelvis + feet by (dx, dz) LOCAL. */
  relocate(dx: number, dz: number): void {
    this.px += dx;
    this.pz += dz;
    for (const f of this.feet) for (const v of [f.plant, f.from, f.to, f.cur]) {
      v.x += dx;
      v.z += dz;
    }
  }

  /** Ground height under the pelvis (LOCAL y). */
  get groundY(): number {
    return this.baseY;
  }

  hurtPercent(pct: number): void {
    this.hurt(this.hpMax * clamp(pct, 0, 100) / 100, false, 'agent');
  }

  /** Defeat now (stagger, then the fall). */
  down(): void {
    if (!this.alive) return;
    if (this.state === 'rise') this.finishRise();
    this.hp = 0;
    this.startStagger();
  }

  // ─────────────────────────────── damage ───────────────────────────────
  private registerDamage(): void {
    const D = this.ctx.damage;
    if (!D) return;
    _v.set(this.px, this.baseY + 75, this.pz);
    this.bodyH = D.register({
      kind: 'creature', material: 'stone', center: _v, half: new THREE.Vector3(30, 75, 30), yaw: this.yaw, hp: Infinity, owner: this,
      noTarget: true, resist: { shake: 0, flood: 0 }, height: 150,
      onHit: (_h, hit) => this.onHit(hit, false),
    });
    this.coreH = D.register({
      kind: 'creature', material: 'stone', center: this.center, radius: KAIJU.coreR + 3, hp: Infinity, owner: this,
      noTarget: false, resist: { shake: 0, flood: 0, crush: 0 },
      onHit: (_h, hit) => this.onHit(hit, true),
    });
    for (let i = 0; i < 2; i++) {
      const bit = 1 << i;
      this.hornPos(i, _v);
      this.hornH[i] = D.register({
        kind: 'misc', material: 'bone', center: _v, radius: 8, hp: KAIJU.horns, owner: this, noTarget: true,
        resist: { shake: 0, flood: 0, crush: 0 },
        onHit: () => {
          this.hitFlash = Math.max(this.hitFlash, 0.5);
        },
        onDestroyed: () => {
          this.hornPending |= bit;
        },
      });
    }
    for (let i = 0; i < this.colliders.length; i++) this.bindCollider(i);
  }

  private bindCollider(i: number): void {
    const h = this.colliders[i];
    if (this.caps[i].core) this.coreH?.bindCollider(h);
    else this.bodyH?.bindCollider(h);
  }

  private onHit(hit: DamageHit, core: boolean): void {
    const src = hit.input.source ?? '';
    if (src.startsWith('kaiju')) return;
    if (hit.input.kind === 'electric') this.convulseT = Math.max(this.convulseT, 2);
    if (hit.seq !== this.seqId) {
      this.flushHits();
      this.seqId = hit.seq;
      this.seqSrc = src;
    }
    if (core) this.seqCore = Math.max(this.seqCore, hit.amount);
    else this.seqBody = Math.max(this.seqBody, hit.amount);
  }

  /** One apply() may reach both the body box and the core: the core share counts ×3, never twice. */
  private flushHits(): void {
    if (this.seqId < 0) return;
    const dmg = this.seqCore > 0 ? Math.max(this.seqCore * KAIJU.core, this.seqBody) : this.seqBody;
    const core = this.seqCore > 0;
    const src = this.seqSrc;
    this.seqId = -1;
    this.seqBody = this.seqCore = 0;
    if (dmg > 0) this.hurt(dmg, core, src);
  }

  /** Lose `points` of health (core = it went into the chest). */
  hurt(points: number, core: boolean, src = ''): void {
    if (!this.alive || !(points > 0)) return;
    this.hp = Math.max(0, this.hp - points);
    this.hitFlash = Math.min(1, this.hitFlash + (core ? 0.8 : 0.35));
    if (fromPlayer(src)) this.aggroT = this.clock;
    if (points > 400) {
      this.headJV -= Math.min(2.5, points / 1500);
      this.kick(Math.random() - 0.5, Math.random() - 0.5, Math.min(4, points / 800));
    }
    if (!this.enraged && this.hp < this.hpMax * 0.5 && this.hp > 0) this.enrage();
    if (this.hp <= 0) this.startStagger();
  }

  reel(dx: number, dz: number): void {
    this.kick(dx, dz, 6);
    this.headJV -= 2;
    this.as.sound.roar(this.soundGain(5000), this.dist / 343, 1.6, 0.75);
  }

  private enrage(): void {
    this.enraged = true;
    this.breathCd = 4;
    this.ctx.events.emit('toast', { text: '🔥 Brinehorn is ENRAGED', ms: 2400 });
    this.ctx.events.emit('kaiju', { state: 'enraged', position: this.center });
    if (this.action === 'none' && this.state === 'walk') this.startAction('roar', null, false, '');
  }

  // ─────────────────────────────── colliders ───────────────────────────────
  private buildCaps(): void {
    const cap = (bone: number, half: number, r: number, cx: number, cy: number, cz: number, axis: THREE.Vector3, core = false) => {
      this.caps.push({ bone, half, r, c: new THREE.Vector3(cx, cy, cz), q: new THREE.Quaternion().setFromUnitVectors(Y, axis.clone().normalize()), core });
    };
    cap(KB.PELVIS, 8, 16, 0, 0, -2, X);
    cap(KB.SP1, 6, 21, 0, 2, 1, Y);
    cap(KB.SP3, 10, 16, 0, -4, 0, X);
    cap(KB.SP2, 0, KAIJU.coreR, KD.core[0] - KD.spine[2][0], KD.core[1] - KD.spine[2][1], KD.core[2] - KD.spine[2][2], Y, true);
    cap(KB.NECK, 6, 11, 0, 1.5, 2, new THREE.Vector3(0, 0.7, 0.7));
    cap(KB.HEAD, 8, 10, 0, 1.5, 11, Z);
    for (const [a, f] of [[KB.ARM_L, KB.FORE_L], [KB.ARM_R, KB.FORE_R]]) {
      cap(a, 10, 8, 0, -15, 0, Y);
      cap(f, 9, 6.5, 0, -14, 0, Y);
    }
    for (const [t, s] of [[KB.THIGH_L, KB.SHIN_L], [KB.THIGH_R, KB.SHIN_R]]) {
      cap(t, 10, 12, 0, -15, 1, Y);
      cap(s, 9, 8.5, 0, -13.5, 0, Y);
    }
    for (const i of [1, 4]) {
      tailPoint(i, _b0);
      tailPoint(i + 1, _b1);
      _v.subVectors(_b1, _b0);
      const L = _v.length();
      cap(KB.TAIL0 + i, L / 2, i === 1 ? 12 : 7.5, _v.x / 2, _v.y / 2, _v.z / 2, _v);
    }
  }

  get hasColliders(): boolean {
    return this.bodies.length > 0;
  }

  private buildColliders(): void {
    if (this.bodies.length || this.disposed) return;
    const world = this.ctx.physics.world;
    for (let i = 0; i < this.caps.length; i++) {
      const c = this.caps[i];
      this.capPose(c);
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(_rt.x, _rt.y, _rt.z).setRotation(_rq));
      const desc = (c.half > 0 ? RAPIER.ColliderDesc.capsule(c.half, c.r) : RAPIER.ColliderDesc.ball(c.r)).setCollisionGroups(groups(G.WORLD)).setFriction(0.9);
      const col = world.createCollider(desc, body);
      this.ctx.physics.tag(col, { kind: 'building', material: 'rock', id: 0, data: { kaiju: 1, core: !!c.core } });
      this.bodies.push(body);
      this.colliders.push(col.handle);
      this.bindCollider(i);
    }
  }

  private removeColliders(): void {
    for (const b of this.bodies) this.ctx.physics.removeBody(b);
    this.bodies.length = 0;
    this.colliders.length = 0;
  }

  private driveColliders(teleport: boolean): void {
    for (let i = 0; i < this.bodies.length; i++) {
      const b = this.bodies[i];
      this.capPose(this.caps[i]);
      if (teleport) {
        b.setTranslation(_rt, false);
        b.setRotation(_rq, false);
      } else {
        b.setNextKinematicTranslation(_rt);
        b.setNextKinematicRotation(_rq);
      }
    }
  }

  private capPose(c: Cap): void {
    this.boneWorld(c.bone, _m);
    _m2.compose(c.c, c.q, _one);
    _m.multiply(_m2);
    _m.decompose(_p, _q, _s);
    _rt.x = _p.x;
    _rt.y = _p.y;
    _rt.z = _p.z;
    _rq.x = _q.x;
    _rq.y = _q.y;
    _rq.z = _q.z;
    _rq.w = _q.w;
  }

  /** LOCAL world matrix of bone i. */
  boneWorld(i: number, out: THREE.Matrix4): THREE.Matrix4 {
    return out.multiplyMatrices(this.root.matrix, this.bones[i].matrix);
  }

  /** LOCAL point of a bind-space position bound to bone i. */
  private bonePoint(i: number, bx: number, by: number, bz: number, out: THREE.Vector3): THREE.Vector3 {
    bindPivot(i, _b0);
    this.boneWorld(i, _mb);
    return out.set(bx - _b0.x, by - _b0.y, bz - _b0.z).applyMatrix4(_mb);
  }

  private hornPos(i: number, out: THREE.Vector3): THREE.Vector3 {
    const s = i === 0 ? 1 : -1;
    return this.bonePoint(i === 0 ? KB.HORN_L : KB.HORN_R, s * 15, 146, 12, out);
  }

  // ─────────────────────────────── fixed step ───────────────────────────────
  step(dt: number): void {
    if (this.disposed) return;
    this.clock += dt;
    this.stateT += dt;
    this.flushHits();
    if (this.hornPending) this.breakHorns();
    this.springs(dt);
    this.hitFlash = Math.max(0, this.hitFlash - dt * 2.5);
    this.swatCd -= dt;
    this.catchCd -= dt;
    this.roarAgo += dt;
    if (this.convulseT > 0) this.convulse(dt);
    switch (this.state) {
      case 'rise':
        this.stepRise(dt);
        break;
      case 'walk':
        if (this.carryOn) break; // T8-N01: in the hero's hands (the suplex arc): nothing of its own
        if (this.dazeT > 0) {
          this.dazeT = Math.max(0, this.dazeT - dt);
          if ((this.dazeT * 2.5) % 1 < dt * 2.5) this.kick(Math.random() - 0.5, Math.random() - 0.5, 2.5);
        } else if (!this.grip) {
          this.think(dt);
          this.stepAction(dt);
        }
        this.locomote(dt);
        break;
      case 'stagger':
        this.locomote(dt);
        if ((this.stateT * 3) % 1 < dt * 3) this.kick(Math.random() - 0.5, Math.random() - 0.5, 3);
        if (this.stateT >= KAIJU.fall.stagger) this.startFall();
        break;
      case 'fall':
        this.stepFall(dt);
        break;
      case 'down':
        this.fissK = Math.max(0.08, this.fissK - dt * 0.08);
        break;
    }
    this.stepHeld(dt);
    this.stepThrown(dt);
    // fissure glow target: charge / breath glow hot, else idle 1 (enraged 1.4)
    if (this.state !== 'down') {
      const want = this.action === 'breath' ? (this.actT < KAIJU.attacks.breath.charge ? 1 + 2.5 * (this.actT / KAIJU.attacks.breath.charge) : 3.5) : this.enraged ? 1.5 : 1;
      this.fissK += (want - this.fissK) * Math.min(1, dt * 3);
    }
    if (this.state !== 'down' || this.stateT < 0.5) this.pose();
    if (this.state !== 'down') this.driveColliders(false);
    else if (this.stateT < 0.1) this.driveColliders(true);
    // breath beam (origin = the mouth)
    const B = this.breath;
    _w.set(0, 0, 0);
    if (this.action === 'breath' && this.actT >= KAIJU.attacks.breath.charge) this.breathAim(_w);
    B.step(dt, this.mouth, _w.lengthSq() > 0 ? _w : B.dir);
    B.charge = this.action === 'breath' ? clamp(this.actT / KAIJU.attacks.breath.charge, 0, 1) : 0;
  }

  private springs(dt: number): void {
    const k = 1.4, damp = 1.1;
    this.swayVX += (-k * this.swayX - damp * this.swayVX) * dt;
    this.swayVZ += (-k * this.swayZ - damp * this.swayVZ) * dt;
    this.swayX += this.swayVX * dt;
    this.swayZ += this.swayVZ * dt;
    this.headJV += (-5 * this.headJ - 2.6 * this.headJV) * dt;
    this.headJ += this.headJV * dt;
  }

  /** Push the body sway along a WORLD direction. */
  private kick(dx: number, dz: number, v: number): void {
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    this.swayVX += (dx * c - dz * s) * v;
    this.swayVZ += (dx * s + dz * c) * v;
  }

  // ── rise ──
  private stepRise(dt: number): void {
    const R = KAIJU.riseS;
    const boil = 2.5;
    const t = this.stateT;
    const ctx = this.ctx;
    if (t < boil) {
      this.riseOff = -160;
      if ((t * 4) % 1 < dt * 4 && this.dist < 6000) this.surfaceFx(rnd(10, 50), false);
      return;
    }
    const u = clamp((t - boil) / R, 0, 1);
    this.riseOff = -160 * (1 - smooth(u)) * (1 - 0.05 * Math.sin(u * 20) * (1 - u));
    if (!(this.actDone & 1)) {
      this.actDone |= 1;
      this.surfaceFx(0, true);
      _v.set(this.px, this.baseY, this.pz);
      ctx.events.emit('bigMoment', { position: _v.clone(), score: 2.6, kind: 'kaiju.rise', radius: 140 });
      this.shake(_v, 1.0, 3, 6000);
    }
    if ((t * 0.9) % 1 < dt * 0.9 && this.dist < 6000) this.surfaceFx(rnd(20, 60), false);
    if (u > 0.55 && !(this.actDone & 2)) {
      this.actDone |= 2;
      this.as.sound.roar(this.soundGain(9000), this.dist / 343, 3.6, 0.9);
    }
    if (u >= 1) this.finishRise();
  }

  private finishRise(): void {
    this.riseOff = 0;
    this.state = 'walk';
    this.stateT = 0;
    this.actDone = 0;
    this.nextAct = rnd(3, 6);
    this.ctx.events.emit('kaiju', { state: 'walk', position: this.center });
    try {
      this.ctx.npcs.film?.(this.center, true, 150, 1800, 0.55);
    } catch {
      /* optional */
    }
  }

  /** The water boils / the ground splits where it rises: `r` m from the centre (0 = the big one). */
  private surfaceFx(r: number, big: boolean): void {
    const ctx = this.ctx;
    const a = Math.random() * Math.PI * 2;
    _v.set(this.px + Math.cos(a) * r, this.baseY, this.pz + Math.sin(a) * r);
    if (this.fromWater) {
      const wy = ctx.terrain.waterAt(_v.x, _v.z);
      if (big) {
        ctx.fx.waterImpact?.({ position: _v, velocity: _w.set(0, -70, 0), size: 130, cls: 'cataclysm', source: 'kaiju.rise', moment: false });
        if (wy !== null) for (let i = 0; i < 3; i++) ctx.fx.waterRing?.({ x: _v.x, z: _v.z, waterY: wy, amp: 5 - i, width: 16, speed: 18 + i * 4, life: 14, r0: 30, delay: i * 1.2 });
      } else {
        ctx.fx.waterImpact?.({ position: _v, velocity: _w.set(0, -35, 0), size: 26, cls: 'big', hot: true, source: 'kaiju.rise', events: false });
      }
    } else {
      _v.y = ctx.world.groundHeightAt(_v.x, _v.z);
      ctx.fx.dust(_v, big ? 12 : 5, 0x9c8a70);
      if (big) {
        ctx.features.craters?.add({ position: _w.set(this.px, this.baseY, this.pz), radius: 40, kind: 'crater', depth: 6, rim: 5, source: 'kaiju.rise', cut: false });
        ctx.features.shockwave?.spawn({ position: _w, tier: 'huge', reach: 400, source: 'kaiju.rise', strength: 0.7 });
        ctx.damage?.apply({ position: _w, radius: 45, impulse: 60, damage: 8000, kind: 'impact', source: 'kaiju.rise', sourceRef: this, falloff: 'smooth' });
      }
    }
  }

  // ── thinking ──
  private playerPos(out: THREE.Vector3): THREE.Vector3 {
    this.ctx.control.handoff(_handoff);
    return out.copy(_handoff.position);
  }

  private think(dt: number): void {
    const ctx = this.ctx;
    // goal: follow the player, wander round the reached point
    this.goalT -= dt;
    if (this.goalMode === 'me' && this.goalT <= 0) {
      this.goalT = 1.5;
      this.playerPos(_v);
      this.goal.set(_v.x, 0, _v.z);
    }
    if (this.grabQueued && this.action === 'none') {
      this.playerPos(_v);
      if (len2(_v.x - this.px, _v.z - this.pz) < 85) {
        this.grabQueued = false;
        if (this.startAction('grab', null, true, 'you').startsWith('error')) this.startAction('stomp', null, false, '');
        return;
      }
    }
    // the player's jet: catch it near the head, swat it near the body
    if (this.action === 'none' && ctx.game.mode === 'plane' && ctx.planes.active && !ctx.planes.crashed) {
      const pp = ctx.planes.state.position;
      const dh = len3(pp.x - this.head.x, pp.y - this.head.y, pp.z - this.head.z);
      if (dh < KAIJU.attacks.catchHead && this.catchCd <= 0) {
        this.startAction('catch', pp, true, 'your jet');
        return;
      }
      const dc = len3(pp.x - this.center.x, pp.y - this.center.y, pp.z - this.center.z);
      if (dc < KAIJU.attacks.swat.reach && this.swatCd <= 0) {
        this.startAction('swat', pp, true, 'your jet');
        return;
      }
    }
    // enraged: Tide Breath every 15 s
    if (this.enraged && this.action === 'none') {
      this.breathCd -= dt;
      if (this.breathCd <= 0) {
        this.breathCd = KAIJU.attacks.breath.enragedEvery;
        if (this.startAction('breath', null, false, '').startsWith('kaiju')) return;
      }
    }
    if (this.action !== 'none') return;
    this.nextAct -= dt;
    if (this.nextAct <= 0) this.chooseAction();
  }

  private chooseAction(): void {
    const ctx = this.ctx;
    const A = KAIJU.attacks;
    const ev = this.enraged ? A.everyEnraged : A.every;
    this.nextAct = rnd(ev[0], ev[1]);
    // what is near
    let builds = 0;
    const D = ctx.damage;
    if (D) {
      _v.set(this.px, this.baseY, this.pz);
      builds = D.query(_v, A.tail.radius, _list, ['building', 'structure']);
      _list.length = 0;
    }
    let cars = 0;
    const tr = ctx.features.traffic;
    if (tr) {
      cars = tr.queryNear(this.center, A.grab.seek, _cars);
      _cars.length = 0;
    }
    this.playerPos(_p);
    const pd = len2(_p.x - this.px, _p.z - this.pz);
    const playerCar = ctx.game.mode === 'car' && pd < A.grab.seek;
    const aggro = this.clock - this.aggroT < 10;
    const w = {
      tail: builds > 0 ? 3 : 0.5,
      grab: (cars > 0 ? 2 : 0) + (playerCar ? 2.5 : 0),
      breath: 2 + (aggro ? 2 : 0),
      stomp: 1.2 + (pd < 300 ? 1.5 : 0),
      roar: 0.9 + (this.roarAgo > 40 ? 1 : 0),
    };
    const last = this.lastAct as string;
    if (last in w) (w as Record<string, number>)[last] *= 0.25;
    const sum = w.tail + w.grab + w.breath + w.stomp + w.roar;
    let r = Math.random() * sum;
    let pick: KaijuAction = 'roar';
    for (const k of ['tail', 'grab', 'breath', 'stomp', 'roar'] as const) {
      r -= w[k];
      if (r <= 0) {
        pick = k;
        break;
      }
    }
    if (pick === 'grab' && playerCar && (cars === 0 || Math.random() < 0.5)) {
      this.startAction('grab', null, true, 'you');
      return;
    }
    const res = this.startAction(pick, null, pick === 'breath' && aggro, '');
    if (res.startsWith('error')) this.startAction('stomp', null, false, '');
  }

  // ─────────────────────────────── actions ───────────────────────────────
  /** Start an action; returns a report (error: … when it cannot). */
  private startAction(a: KaijuAction, target: THREE.Vector3 | null, me: boolean, name: string): string {
    const ctx = this.ctx;
    const A = KAIJU.attacks;
    this.actT = 0;
    this.actDone = 0;
    this.actTrackMe = me;
    this.actName = name;
    if (target) this.actTarget.copy(target);
    else if (me) this.playerPos(this.actTarget);
    switch (a) {
      case 'roar':
        this.actDur = A.roar.seconds;
        break;
      case 'stomp':
        this.actDur = 3.8;
        break;
      case 'tail': {
        this.actDur = A.tail.seconds;
        // sweep toward the side with buildings (or the target)
        if (!target && ctx.damage) {
          _v.set(this.px, this.baseY, this.pz);
          const n = ctx.damage.query(_v, A.tail.radius, _list, ['building', 'structure']);
          let side = 0;
          const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
          for (let i = 0; i < n; i++) {
            const h = _list[i];
            const dx = h.spec.center.x - this.px, dz = h.spec.center.z - this.pz;
            side += dx * c - dz * s; // + = left (+X in root space)
          }
          _list.length = 0;
          this.actSide = side >= 0 ? 1 : -1;
        } else this.actSide = Math.random() < 0.5 ? 1 : -1;
        break;
      }
      case 'grab': {
        const ok = this.pickGrab(target, me);
        if (!ok) return 'error: nothing to grab within reach';
        this.actDur = 1.4 + A.grab.hold + 1.1;
        break;
      }
      case 'catch': {
        const snap = ctx.planes.flightSnapshot?.();
        if (!snap) return 'error: you are not flying';
        this.heldH = -1;
        this.thrownH = -1;
        this.heldKind = 'plane';
        this.grabCandidate = snap.body.handle;
        this.actSide = this.sideOf(this.actTarget);
        this.actDur = 0.6 + 1.5 + 0.9;
        this.catchCd = A.catchCooldown;
        break;
      }
      case 'swat':
        this.actSide = this.sideOf(this.actTarget);
        this.actDur = 1.7;
        this.swatCd = A.swat.cooldown;
        break;
      case 'breath': {
        if (!target && !me) {
          const t = this.tallestNear(this.px, this.pz, A.breath.range * 0.9, true);
          if (t) {
            this.actTarget.copy(t.p);
            this.actName = t.name;
          } else {
            this.playerPos(this.actTarget);
            this.actTrackMe = true;
            this.actName = 'you';
          }
        }
        this.actDur = A.breath.charge + A.breath.seconds;
        this.as.sound.breath(this.soundGain(6000), this.dist / 343, A.breath.charge, A.breath.seconds);
        break;
      }
      default:
        return 'error: unknown action';
    }
    this.action = a;
    this.lastAct = a;
    this.ctx.events.emit('kaiju', { state: `action:${a}`, position: this.center });
    return `kaiju ${a}${this.actName ? ` → ${this.actName}` : ''}`;
  }

  private grabCandidate = -1;

  private sideOf(p: THREE.Vector3): number {
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    return (p.x - this.px) * c - (p.z - this.pz) * s >= 0 ? 1 : -1;
  }

  /** Find something to grab: the player's car / plane, else the nearest traffic car. */
  private pickGrab(target: THREE.Vector3 | null, me: boolean): boolean {
    const ctx = this.ctx;
    const A = KAIJU.attacks.grab;
    this.grabCandidate = -1;
    this.heldKind = '';
    if (me) {
      if (ctx.game.mode === 'car' && ctx.vehicle.chassis) {
        this.grabCandidate = ctx.vehicle.chassis.handle;
        this.heldKind = 'car';
        this.playerPos(this.actTarget);
      } else if (ctx.game.mode === 'plane') {
        const snap = ctx.planes.flightSnapshot?.();
        if (snap) {
          this.grabCandidate = snap.body.handle;
          this.heldKind = 'plane';
          this.playerPos(this.actTarget);
        }
      }
      if (this.grabCandidate !== -1) {
        this.actSide = this.sideOf(this.actTarget);
        this.actName = 'you';
        return true;
      }
    }
    // the nearest traffic car to the hands (or to the given point)
    const tr = ctx.features.traffic;
    if (!tr) return false;
    const from = target ?? this.center;
    const n = tr.queryNear(from, target ? 120 : A.seek, _cars);
    let best = -1, bd = Infinity;
    for (let i = 0; i < n; i++) {
      const d = len2(_cars[i].x - from.x, _cars[i].z - from.z);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0) {
      _cars.length = 0;
      return false;
    }
    _p.copy(_cars[best]);
    _cars.length = 0;
    // find its collider: a short ray down onto the roof
    _v.set(_p.x, _p.y + 8, _p.z);
    const hit = ctx.physics.raycast(_v, _w.set(0, -1, 0), 14, groups(G.ALL, G.ALL & ~G.WORLD));
    if (!hit) return false;
    if (!tr.wake(hit.collider.handle)) return false;
    const body = hit.collider.parent();
    if (!body) return false;
    this.grabCandidate = body.handle;
    this.heldKind = 'traffic';
    this.actTarget.copy(_p);
    this.actSide = this.sideOf(_p);
    this.actName = this.actName || 'a car';
    return true;
  }

  private endAction(): void {
    if (this.action === 'breath') this.breath.stop();
    if (this.heldH !== -1 || this.grabCandidate !== -1) this.release(null);
    this.action = 'none';
    this.actT = 0;
    this.actName = '';
  }

  private stepAction(dt: number): void {
    if (this.action === 'none') return;
    const ctx = this.ctx;
    const A = KAIJU.attacks;
    const t0 = this.actT;
    this.actT += dt;
    const t = this.actT;
    const cross = (at: number) => t0 < at && t >= at;
    if (this.actTrackMe) {
      if (this.action === 'catch' || this.action === 'swat') {
        if (ctx.game.mode === 'plane') this.actTarget.copy(ctx.planes.state.position);
      } else this.playerPos(this.actTarget);
    }
    switch (this.action) {
      case 'roar':
        if (cross(0.55)) this.doRoar();
        break;
      case 'stomp':
        if (cross(0.05)) this.liftFoot(1, true);
        if (cross(1.9)) this.liftFoot(0, true);
        break;
      case 'tail':
        if (t > A.tail.seconds * 0.25 && t < A.tail.seconds * 0.72) this.tailHits(dt);
        if (cross(A.tail.seconds * 0.3)) this.as.sound.roar(this.soundGain(4000), this.dist / 343, 1.2, 1.25);
        break;
      case 'grab': {
        if (cross(1.4)) this.attach();
        if (cross(1.4 + A.grab.hold + 0.55)) this.throwHeld();
        break;
      }
      case 'catch': {
        if (cross(0.6)) {
          this.attach();
          if (this.heldH !== -1) {
            ctx.features.director?.take?.('witness', this.handOf(this.actSide), 1.6, 50);
            _v.copy(this.handOf(this.actSide));
            ctx.events.emit('bigMoment', { position: _v.clone(), score: 2.8, kind: 'kaiju.catch', radius: 40 });
            ctx.events.emit('toast', { text: '🦖 CAUGHT! Brinehorn has your jet', ms: 1800 });
          } else this.actDur = Math.min(this.actDur, 1.2);
        }
        if (cross(0.6 + 1.5)) this.throwHeld();
        break;
      }
      case 'swat': {
        if (cross(0.75)) {
          const hp = this.handOf(this.actSide);
          if (ctx.game.mode === 'plane' && ctx.planes.active && !ctx.planes.crashed) {
            const pp = ctx.planes.state.position;
            const d = len3(pp.x - hp.x, pp.y - hp.y, pp.z - hp.z);
            if (d < A.swat.hit) {
              ctx.damage?.apply({ position: hp, radius: A.swat.hit, impulse: 120, damage: 20000, kind: 'impact', source: 'kaiju.swat', sourceRef: this, velocity: _v.set(Math.sin(this.yaw) * 40, -10, Math.cos(this.yaw) * 40) });
              ctx.planes.explodeMiddle();
              ctx.events.emit('bigMoment', { position: hp.clone(), score: 2.4, kind: 'kaiju.swat', radius: 40 });
            } else ctx.cameraRig.shake(0.25, 0.5);
          }
          this.as.sound.roar(this.soundGain(3000), this.dist / 343, 0.9, 1.3);
        }
        break;
      }
      case 'breath': {
        if (cross(A.breath.charge)) {
          this.breath.fire(A.breath.seconds);
          ctx.events.emit('bigMoment', { position: this.mouth.clone(), score: 2.2, kind: 'kaiju.breath', radius: 80 });
        }
        if (t >= A.breath.charge && !this.breath.active && t < this.actDur - 0.2) this.actT = Math.max(this.actT, this.actDur - 0.2);
        break;
      }
    }
    if (this.actT >= this.actDur && !(this.action === 'breath' && this.breath.active)) {
      this.endAction();
      this.ctx.events.emit('kaiju', { state: 'walk', position: this.center });
    }
  }

  /** The aim of the breath (unit, LOCAL): toward the target, sweeping ±sweep/2 across it over the burn. */
  private breathAim(out: THREE.Vector3): void {
    const A = KAIJU.attacks.breath;
    const u = clamp((this.actT - A.charge) / A.seconds, 0, 1);
    out.subVectors(this.actTarget, this.mouth);
    const d = out.length();
    if (d < 1) return;
    out.multiplyScalar(1 / d);
    const sw = THREE.MathUtils.degToRad(A.sweep) * (u - 0.5) * this.actSide;
    out.applyAxisAngle(UP, sw);
  }

  private handOf(side: number): THREE.Vector3 {
    return side > 0 ? this.handL : this.handR;
  }

  private doRoar(): void {
    const ctx = this.ctx;
    const A = KAIJU.attacks.roar;
    this.roarAgo = 0;
    this.as.sound.roar(this.soundGain(9000), this.dist / 343, 3.2, 1);
    this.shake(this.head, 0.9, 2.6, 4000);
    _v.set(this.px, this.baseY, this.pz);
    try {
      ctx.features.crowds2?.panic(_v, A.flee);
      ctx.npcs.scare?.(_v, A.flee);
    } catch {
      /* optional */
    }
    ctx.features.traffic?.panic(_v, A.flee);
    ctx.features.glass?.shatterSphere(this.head, A.glass);
    ctx.events.emit('bigMoment', { position: this.head.clone(), score: 1.4, kind: 'kaiju.roar', radius: 80 });
  }

  // ── tail sweep: D01 along the tail every tick ──
  private tailTick = 0;
  private tailHits(dt: number): void {
    this.tailTick -= dt;
    if (this.tailTick > 0) return;
    const A = KAIJU.attacks.tail;
    this.tailTick = A.tick;
    const ctx = this.ctx;
    const D = ctx.damage;
    // tangent of the sweep (the tail moves sideways)
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const vx = -this.actSide * c, vz = this.actSide * s; // root -X / +X → world
    for (let i = 3; i <= TAIL_N; i += 2) {
      const bi = Math.min(TAIL_N - 1, i);
      tailPoint(i, _b1);
      this.bonePoint(KB.TAIL0 + bi, _b1.x, _b1.y, _b1.z, _v);
      D?.apply({ position: _v, radius: 16 + (TAIL_N - i) * 1.5, impulse: 70, damage: A.damage / 4, kind: 'impact', source: 'kaiju.tail', sourceRef: this, falloff: 'smooth', velocity: _w.set(vx * 35, 6, vz * 35) });
      const g = ctx.world.groundHeightAt(_v.x, _v.z);
      if (_v.y - g < 25 && Math.random() < 0.35) ctx.fx.dust(_w.set(_v.x, g + 2, _v.z), 5, 0xb9a98a);
    }
  }

  // ── grab / hold / throw ──
  private attach(): void {
    const h = this.grabCandidate;
    this.grabCandidate = -1;
    if (h === -1) return;
    const body = this.ctx.physics.world.getRigidBody(h);
    if (!body) return;
    const hand = this.handOf(this.actSide);
    const p = body.translation(_rp as RAPIER.Vector);
    const reach = this.heldKind === 'plane' ? KAIJU.attacks.catchHead * 1.6 : KAIJU.attacks.grab.reach;
    if (len3(p.x - hand.x, p.y - hand.y, p.z - hand.z) > reach + 30) return;
    this.heldH = h;
    this.heldT = 0;
    this.heldFrom.set(p.x, p.y, p.z);
    this.thrownIsPlayer = this.heldKind === 'car' || this.heldKind === 'plane';
    if (this.action === 'grab') {
      this.ctx.events.emit('bigMoment', { position: hand.clone(), score: 2, kind: 'kaiju.grab', radius: 40 });
      this.as.sound.roar(this.soundGain(3000), this.dist / 343, 1.1, 1.2);
    }
  }

  private heldT = 0;
  private readonly heldFrom = new THREE.Vector3();

  private stepHeld(dt: number): void {
    if (this.heldH === -1) return;
    const body = this.ctx.physics.world.getRigidBody(this.heldH);
    if (!body) {
      this.heldH = -1;
      return;
    }
    // scooped up into the claw over 0.35 s, then held there
    this.heldT += dt;
    const k = smooth(this.heldT / 0.35);
    const hand = this.handOf(this.actSide);
    _rt.x = this.heldFrom.x + (hand.x - this.heldFrom.x) * k;
    _rt.y = this.heldFrom.y + (hand.y - 4 - this.heldFrom.y) * k;
    _rt.z = this.heldFrom.z + (hand.z - this.heldFrom.z) * k;
    body.setTranslation(_rt, true);
    body.setLinvel(_zero3, true);
    _lv.x = 0.6;
    _lv.y = 0.3;
    _lv.z = 0.2;
    body.setAngvel(_lv, true);
  }

  private throwHeld(): void {
    const ctx = this.ctx;
    const A = KAIJU.attacks.grab;
    const h = this.heldH;
    this.heldH = -1;
    if (h === -1) return;
    const body = ctx.physics.world.getRigidBody(h);
    if (!body) return;
    const hand = this.handOf(this.actSide);
    // target: the player (when it is not the player it holds), else the tallest tower near, else ahead
    let tx: number, ty: number, tz: number;
    const tower = this.tallestNear(this.px, this.pz, 450, false);
    if (!this.thrownIsPlayer && this.action === 'grab' && Math.random() < 0.6) {
      this.playerPos(_t);
      tx = _t.x;
      ty = _t.y + 2;
      tz = _t.z;
    } else if (tower) {
      tx = tower.p.x;
      ty = tower.p.y;
      tz = tower.p.z;
    } else {
      tx = this.px + Math.sin(this.yaw) * 300;
      tz = this.pz + Math.cos(this.yaw) * 300;
      ty = ctx.world.groundHeightAt(tx, tz) + 10;
    }
    _v.set(tx - hand.x, ty - hand.y, tz - hand.z);
    const d = _v.length() || 1;
    _v.multiplyScalar(1 / d);
    const sp = A.speed;
    // a little loft so it arcs into the target
    const tof = d / sp;
    _lv.x = _v.x * sp;
    _lv.y = _v.y * sp + 4.9 * Math.min(4, tof);
    _lv.z = _v.z * sp;
    body.setLinvel(_lv, true);
    _lv.x = rnd(-2, 2);
    _lv.y = rnd(-1.5, 1.5);
    _lv.z = rnd(-2, 2);
    body.setAngvel(_lv, true);
    this.thrownH = h;
    this.thrownT = 0;
    this.thrownV = sp;
    this.as.sound.roar(this.soundGain(4000), this.dist / 343, 1.4, 1.1);
    ctx.cameraRig.shake(0.2, 0.4);
    // the throw-back: you bail out of your jet mid-throw
    if (this.heldKind === 'plane') {
      this.ejectPending = true;
      _t.copy(hand);
      _t.y += 20;
      _u.set(-_v.x * 12, 28, -_v.z * 12);
      try {
        const sky = ctx.features.skydive;
        if (sky?.ejectTo) sky.ejectTo(_t, _u, Math.atan2(-_v.x, -_v.z));
      } catch {
        /* optional */
      }
      this.ejectPending = false;
      ctx.events.emit('toast', { text: '🪂 Thrown! You bail out', ms: 1800 });
    }
    this.heldKind = '';
  }

  /** Drop whatever it holds (death, dismiss). */
  private release(_why: string | null): void {
    const h = this.heldH;
    this.heldH = -1;
    this.grabCandidate = -1;
    this.heldKind = '';
    if (h === -1) return;
    const body = this.ctx.physics.world.getRigidBody(h);
    if (body) {
      _lv.x = 0;
      _lv.y = -4;
      _lv.z = 0;
      body.setLinvel(_lv, true);
    }
  }

  /** A thrown body: when it stops short (an impact) or after 4 s, a D01 impact + a blast where it is. */
  private stepThrown(dt: number): void {
    if (this.thrownH === -1) return;
    const ctx = this.ctx;
    this.thrownT += dt;
    const body = ctx.physics.world.getRigidBody(this.thrownH);
    if (!body) {
      this.thrownH = -1;
      return;
    }
    const v = body.linvel(_rv as RAPIER.Vector);
    const sp = len3(v.x, v.y, v.z);
    if ((this.thrownT > 0.3 && sp < this.thrownV * 0.45) || this.thrownT > 4) {
      const p = body.translation(_rp as RAPIER.Vector);
      _v.set(p.x, p.y, p.z);
      ctx.damage?.apply({ position: _v, radius: 20, impulse: 60, damage: KAIJU.attacks.grab.hitDamage, kind: 'impact', source: 'kaiju.throw', sourceRef: this, falloff: 'smooth' });
      if (!this.thrownIsPlayer || this.thrownT > 0.3) ctx.fx.blast?.({ position: _v, tier: 'medium', radius: 18, source: 'kaiju.throw', sourceRef: this });
      ctx.events.emit('bigMoment', { position: _v.clone(), score: 1.8, kind: 'kaiju.throw', radius: 40 });
      this.thrownH = -1;
    }
    this.thrownV = Math.max(this.thrownV * 0.995, 10);
  }

  // ── horns ──
  private breakHorns(): void {
    const ctx = this.ctx;
    for (let i = 0; i < 2; i++) {
      if (!(this.hornPending & (1 << i)) || !this.hornAlive[i]) continue;
      this.hornAlive[i] = false;
      this.hornPos(i, _v);
      const D = ctx.damage;
      const s = i === 0 ? 1 : -1;
      _w.set(Math.cos(this.yaw) * s * 10, 6, -Math.sin(this.yaw) * s * 10);
      this.boneWorld(KB.HEAD, _m).decompose(_p, _q, _s);
      D?.debris.spawn({
        position: _v.clone(), quaternion: _q.clone(), half: new THREE.Vector3(2.6, 13, 2.6), shape: 'cylinder', look: 'bone', color: 0xeee2c6,
        velocity: _w.clone(), angular: new THREE.Vector3(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)), mass: 9000, life: 180, settle: 'rubble',
      });
      D?.debris.burst(_v, { count: 8, size: 1.2, look: 'bone', color: 0xeee2c6, velocity: _w, speed: 10 });
      ctx.fx.sparks(_v, _nUp, 1);
      this.headJV -= 3;
      this.as.sound.roar(this.soundGain(6000), this.dist / 343, 1.8, 1.35);
      ctx.events.emit('toast', { text: '💥 A horn breaks off!', ms: 1800 });
      ctx.events.emit('bigMoment', { position: _v.clone(), score: 1.8, kind: 'kaiju.horn', radius: 30 });
      this.hurt(KAIJU.hp * 0.04, false, 'player');
    }
    this.hornPending = 0;
  }

  // ── power lines: it convulses with sparks ──
  private convulse(dt: number): void {
    this.convulseT -= dt;
    this.swayVX += (Math.random() - 0.5) * 30 * dt;
    this.headJV += (Math.random() - 0.5) * 20 * dt;
    if (Math.random() < dt * 14 && this.caps.length) {
      const c = this.caps[Math.floor(Math.random() * this.caps.length)];
      this.boneWorld(c.bone, _m);
      _v.copy(c.c).applyMatrix4(_m);
      _w.set(Math.random() - 0.5, Math.random(), Math.random() - 0.5).normalize();
      this.ctx.fx.sparks(_v, _w, 1);
      this.ctx.fx.flash?.(_v.x, _v.y, _v.z, 900, 8, 120);
    }
  }

  // ─────────────────────────────── locomotion ───────────────────────────────
  private locomote(dt: number): void {
    const enr = this.enraged || this.grabQueued;
    const speed = enr ? KAIJU.speedEnraged : KAIJU.speed;
    const stepEvery = enr ? KAIJU.stepEveryEnraged : KAIJU.stepEvery;
    let wantMove = 0;
    if (this.state === 'walk') {
      if (this.action === 'none' || this.action === 'roar') {
        if (this.goalMode !== 'none') {
          const dx = this.goal.x - this.px, dz = this.goal.z - this.pz;
          const d = len2(dx, dz);
          if (d > KAIJU.arrive) {
            this.wantYaw = Math.atan2(dx, dz);
            wantMove = this.action === 'roar' ? 0 : 1;
          } else {
            // arrived: wander round the goal (a new point every ~20 s)
            this.roamT -= dt;
            if (this.roamT <= 0 && this.goalMode === 'point') {
              this.roamT = 20;
              const a = Math.random() * Math.PI * 2;
              this.goal.x += Math.cos(a) * 160;
              this.goal.z += Math.sin(a) * 160;
            }
          }
        }
      } else {
        // face the action's target
        const dx = this.actTarget.x - this.px, dz = this.actTarget.z - this.pz;
        if (this.action !== 'tail' && len2(dx, dz) > 30) this.wantYaw = Math.atan2(dx, dz);
      }
    }
    if (this.grip || this.dazeT > 0) {
      // T8-N01: locked with the giant hero (face him) / dazed: no walking
      wantMove = 0;
      this.move = Math.min(this.move, 0.2);
      if (this.grip) {
        const dx = this.gripAt.x - this.px, dz = this.gripAt.z - this.pz;
        if (len2(dx, dz) > 4) this.wantYaw = Math.atan2(dx, dz);
      }
    }
    this.move += (wantMove - this.move) * Math.min(1, dt * 0.7);
    // heading
    const dy = wrap(this.wantYaw - this.yaw);
    const tr = KAIJU.turnRate * dt * (0.5 + this.move);
    this.yaw += dy > tr ? tr : dy < -tr ? -tr : dy;
    const sp = speed * this.move * dt;
    this.px += Math.sin(this.yaw) * sp;
    this.pz += Math.cos(this.yaw) * sp;
    // gait
    this.stepT -= dt;
    if (this.stepT <= 0) {
      this.stepT = this.move > 0.15 ? stepEvery : 1.1;
      const f0 = this.feet[0], f1 = this.feet[1];
      const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
      // the foot further behind goes first
      const a0 = (f0.plant.x - this.px) * fx + (f0.plant.z - this.pz) * fz;
      const a1 = (f1.plant.x - this.px) * fx + (f1.plant.z - this.pz) * fz;
      if (f0.t >= 0 || f1.t >= 0) this.stepT = 0.1; // one foot at a time
      else this.liftFoot(a0 <= a1 ? 0 : 1, false);
    }
    for (let i = 0; i < 2; i++) {
      const f = this.feet[i];
      if (f.t < 0) continue;
      f.t += dt;
      const u = Math.min(1, f.t / f.dur);
      // stomps: up fast, hang, slam
      const e = f.stomp ? (u < 0.55 ? smooth(u / 0.55) : 1) : smooth(u);
      f.cur.lerpVectors(f.from, f.to, e);
      const arc = f.stomp ? (u < 0.55 ? smooth(u / 0.55) : u < 0.75 ? 1 : 1 - Math.pow((u - 0.75) / 0.25, 2)) : Math.sin(u * Math.PI);
      f.cur.y += arc * f.lift;
      if (u >= 1) this.plant(f);
    }
    // the body follows the feet
    let gy = 0;
    for (const f of this.feet) gy += f.t >= 0 ? f.from.y + (f.to.y - f.from.y) * smooth(f.t / f.dur) : f.plant.y;
    gy /= 2;
    this.baseY += (gy - this.baseY) * Math.min(1, dt * 0.9);
    // legs push through what they walk into (buildings in the path fall)
    this.walkHitT -= dt;
    if (this.walkHitT <= 0 && this.move > 0.2 && this.dist < 3000) {
      this.walkHitT = 0.5;
      const D = this.ctx.damage;
      if (D) {
        const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
        _v.set(this.px + fx * 16, this.baseY + 30, this.pz + fz * 16);
        D.apply({ position: _v, radius: 26, impulse: 40, damage: 5000, kind: 'impact', source: 'kaiju.walk', sourceRef: this, falloff: 'smooth', velocity: _w.set(fx * 8, 0, fz * 8) });
        _v.set(this.px + fx * 22, this.baseY + 95, this.pz + fz * 22);
        D.apply({ position: _v, radius: 30, impulse: 40, damage: 6000, kind: 'impact', source: 'kaiju.walk', sourceRef: this, falloff: 'smooth', velocity: _w });
      }
    }
  }

  /** Start a foot swing (a stomp: high, on the spot, slammed). */
  private liftFoot(i: number, stomp: boolean): void {
    const f = this.feet[i];
    if (f.t >= 0 && !stomp) return;
    const enr = this.enraged || this.grabQueued;
    const speed = enr ? KAIJU.speedEnraged : KAIJU.speed;
    const stepEvery = enr ? KAIJU.stepEveryEnraged : KAIJU.stepEvery;
    const swing = stepEvery * KAIJU.swing;
    const stance = 2 * stepEvery - swing;
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const hx = KD.hip[i][0];
    const ahead = stomp ? 6 : speed * this.move * (swing + stance / 2);
    const wx = this.px + hx * c + s * ahead;
    const wz = this.pz - hx * s + c * ahead;
    if (!stomp && len2(wx - f.plant.x, wz - f.plant.z) < 5) return;
    if (f.t >= 0) f.plant.copy(f.cur);
    f.from.copy(f.plant);
    f.to.set(wx, this.ctx.world.groundHeightAt(wx, wz), wz);
    f.t = 0;
    f.stomp = stomp;
    if (stomp) {
      f.dur = 1.5;
      f.lift = 34;
    } else {
      const k = Math.min(1, this.move * 1.2 + 0.2);
      f.dur = this.move > 0.15 ? swing : 1.0;
      f.lift = 6 + 10 * k;
    }
  }

  private plant(f: Foot): void {
    f.t = -1;
    f.plant.copy(f.to);
    f.cur.copy(f.to);
    this.stepN++;
    if (this.state === 'rise') return;
    if (f.stomp) {
      f.stomp = false;
      this.stompFx(f.plant);
    } else this.footstep(f.plant, 0.45 + 0.55 * Math.min(1, this.move * 1.3));
    // roll toward the planted side
    this.roll = (f === this.feet[0] ? 1 : -1) * 0.035;
  }

  /** A footfall: F02 ring, D01 impact, D04 footprint, cars bounce, windows burst, dust or spray, camera shake. */
  private footstep(p: THREE.Vector3, k: number): void {
    const ctx = this.ctx;
    const S = KAIJU.step;
    const cam = ctx.engine.camera.position;
    const d = len3(cam.x - p.x, cam.y - p.y, cam.z - p.z);
    const wy = ctx.terrain.waterAt(p.x, p.z);
    const water = wy !== null && wy > p.y + 0.5;
    ctx.events.emit('kaijuStep', { position: p.clone(), strength: k, water });
    if (d < S.shakeFar) {
      const a = Math.min(1.3, S.shakeAt100 * Math.pow(100 / Math.max(25, d), 0.9));
      ctx.cameraRig.shake(a * k, 0.7 + 0.6 * Math.min(1, a));
    }
    if (d > S.dustIn) return;
    ctx.features.shockwave?.spawn({ position: p, tier: 'medium', reach: S.reach, source: 'kaiju.step', strength: 0.55 * k, damage: false });
    if (water) {
      ctx.fx.waterImpact?.({ position: p, velocity: _w.set(Math.sin(this.yaw) * 10, -26, Math.cos(this.yaw) * 10), size: 18, cls: 'big', source: 'kaiju.step', events: d < 1500 });
      // ring waves pushed ahead of it
      const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
      ctx.fx.waterRing?.({ x: p.x + fx * 20, z: p.z + fz * 20, waterY: wy!, amp: 2.6 * k, width: 9, speed: 15, life: 9, r0: 12 });
    } else {
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2 + this.stepN;
        ctx.fx.dust(_w.set(p.x + Math.cos(a) * 9, p.y + 2, p.z + Math.sin(a) * 9), 4 * k, 0xc4b493);
      }
    }
    if (d < 2600) {
      ctx.damage?.apply({ position: p, radius: S.radius, impulse: S.impulse * k, damage: S.damage * k, kind: 'impact', source: 'kaiju.step', sourceRef: this, falloff: 'smooth', velocity: _w.set(0, -14, 0) });
      ctx.terrain.breakAt?.(p, S.radius * 1.4, 'impact', 45);
      ctx.features.traffic?.blast(p, S.carBounce, 0.25 * k);
      ctx.physics.applyRadialImpulse(p, S.carBounce, 3.2 * k, G.PROP | G.PARKED | G.PLAYER | G.DEBRIS | G.NPC, 1.2);
      ctx.features.glass?.shatterSphere(p, 55 * k);
    }
    if (water) return;
    if (d < S.craterIn) ctx.features.craters?.add({ position: p, radius: S.crater, kind: 'crater', depth: 2.4, rim: 1.4, source: 'kaiju.step', cut: false });
    else ctx.features.craters?.mark(p, S.crater, 'dirt', 300);
  }

  /** A stomp: F02 huge (reach 300), a deep crater, cars flung, windows gone. */
  private stompFx(p: THREE.Vector3): void {
    const ctx = this.ctx;
    const S = KAIJU.attacks.stomp;
    this.footstep(p, 1);
    ctx.features.shockwave?.spawn({ position: p, tier: 'huge', reach: S.reach, source: 'kaiju.stomp', strength: 0.9 });
    ctx.damage?.apply({ position: p, radius: S.radius, impulse: 90, damage: S.damage, kind: 'impact', source: 'kaiju.stomp', sourceRef: this, falloff: 'smooth', velocity: _w.set(0, -20, 0) });
    ctx.features.traffic?.blast(p, 120, 0.8);
    ctx.physics.applyRadialImpulse(p, 120, 9, G.PROP | G.PARKED | G.PLAYER | G.DEBRIS | G.NPC, 1.5);
    ctx.features.glass?.shatterSphere(p, 160);
    if (this.dist < KAIJU.step.craterIn) ctx.features.craters?.add({ position: p, radius: S.crater, kind: 'crater', depth: 5, rim: 3, source: 'kaiju.stomp', cut: false });
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      ctx.fx.dust(_w.set(p.x + Math.cos(a) * 22, p.y + 3, p.z + Math.sin(a) * 22), 8, 0xc4b493);
    }
    this.shake(p, 1.1, 2.2, 5000);
    ctx.events.emit('bigMoment', { position: p.clone(), score: 1.6, kind: 'kaiju.stomp', radius: 60 });
  }

  /** Camera shake by distance (strong near, 10 % at `far`). */
  private shake(p: THREE.Vector3, strong: number, seconds: number, far: number): void {
    const cam = this.ctx.engine.camera.position;
    const d = len3(cam.x - p.x, cam.y - p.y, cam.z - p.z);
    if (d > far) return;
    const near = 250;
    const k = d < near ? 1 : Math.pow(1 - (d - near) / Math.max(1, far - near), 2) * 0.9 + 0.1;
    this.ctx.cameraRig.shake(strong * k, seconds);
  }

  soundGain(far: number): number {
    return this.dist > far ? 0 : Math.pow(1 - this.dist / far, 1.5) * 0.9 + 0.1;
  }

  // ─────────────────────────────── defeat ───────────────────────────────
  private startStagger(): void {
    if (this.state === 'stagger' || this.state === 'fall' || this.state === 'down') return;
    this.endAction();
    this.state = 'stagger';
    this.stateT = 0;
    this.goalMode = 'none';
    this.as.sound.roar(this.soundGain(9000), this.dist / 343, 3, 0.7);
    this.headJV -= 3;
    this.ctx.events.emit('kaiju', { state: 'stagger', position: this.center });
    this.ctx.events.emit('toast', { text: '🦖 Brinehorn staggers…', ms: 2200 });
  }

  /** Choose the fall: the tallest building within 200 m of its heading, else straight ahead. */
  private startFall(): void {
    const ctx = this.ctx;
    this.state = 'fall';
    this.stateT = 0;
    this.theta = 0;
    let dx = Math.sin(this.yaw), dz = Math.cos(this.yaw);
    this.fallTarget = null;
    this.fallName = 'the ground';
    const D = ctx.damage;
    if (D) {
      _v.set(this.px + dx * 110, this.baseY, this.pz + dz * 110);
      const n = D.query(_v, KAIJU.fall.search, _list, ['building', 'structure', 'wonder']);
      let best: DestructibleHandle | null = null, bh = 0;
      for (let i = 0; i < n; i++) {
        const h = _list[i];
        if (h.dead || h.spec.owner === this) continue;
        const ex = h.spec.center.x - this.px, ez = h.spec.center.z - this.pz;
        const el = len2(ex, ez);
        if (el < 30 || el > 190) continue;
        if ((ex * dx + ez * dz) / el < 0.25) continue; // within ±75° of the heading
        const H = h.spec.height ?? (h.spec.half ? h.spec.half.y * 2 : (h.spec.radius ?? 10) * 2);
        if (H > bh) {
          bh = H;
          best = h;
        }
      }
      _list.length = 0;
      if (best) {
        const ex = best.spec.center.x - this.px, ez = best.spec.center.z - this.pz;
        const el = len2(ex, ez);
        dx = ex / el;
        dz = ez / el;
        this.fallTarget = best;
        this.fallName = `a ${Math.round(bh)} m tower`;
      }
    }
    this.fallWX = dx;
    this.fallWZ = dz;
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    this.fallX = dx * c - dz * s;
    this.fallZ = dx * s + dz * c;
    this.pivot.set(this.fallX * 24, this.baseY, this.fallZ * 24);
    for (const f of this.feet) if (f.t >= 0) {
      f.t = -1;
      f.plant.copy(f.to);
      f.cur.copy(f.to);
    }
    this.as.sound.roar(this.soundGain(12000), this.dist / 343, 4.5, 0.6);
    _v.set(this.px, this.baseY, this.pz);
    ctx.events.emit('giantFall', { id: 'kaiju', kind: 'kaiju', position: _v.clone(), height: 150, dirX: dx, dirZ: dz });
    ctx.events.emit('kaiju', { state: 'fall', position: this.center });
    ctx.events.emit('bigMoment', { position: this.center.clone(), score: 2.5, kind: 'kaiju.fall', radius: 160, predictedAt: KAIJU.fall.seconds });
  }

  private stepFall(_dt: number): void {
    const F = KAIJU.fall;
    const u = Math.min(1, this.stateT / F.seconds);
    const wob = 0.04 * Math.sin(u * Math.PI * 6) * (1 - u) * (1 - u);
    this.theta = F.tilt * Math.pow(u, 2.3) + wob;
    if (u >= 1) this.land();
  }

  /** The body hits the ground: crush along its length, the tower under it falls, F02 huge, a dust wall, slow-mo. */
  private land(): void {
    const ctx = this.ctx;
    const F = KAIJU.fall;
    this.state = 'down';
    this.stateT = 0;
    this.pose();
    const D = ctx.damage;
    const dx = this.fallWX, dz = this.fallWZ;
    const bx = this.px + this.fallWX * 24, bz = this.pz + this.fallWZ * 24;
    let water = false;
    for (let i = 0; i < 6; i++) {
      const s = 15 + i * 26;
      const x = bx + dx * s, z = bz + dz * s;
      const g = ctx.world.groundHeightAt(x, z);
      _v.set(x, g + 8, z);
      D?.apply({ position: _v, radius: F.radius, impulse: 160, damage: F.damage, kind: 'crush', source: 'kaiju.fall', sourceRef: this, falloff: 'smooth', velocity: _w.set(dx * 20, -40, dz * 20) });
      const wy = ctx.terrain.waterAt(x, z);
      if (wy !== null && wy > g + 2) {
        water = true;
        ctx.fx.waterImpact?.({ position: _v, velocity: _w.set(dx * 25, -45, dz * 25), size: 70, cls: i === 2 ? 'cataclysm' : 'huge', source: 'kaiju.fall', events: i === 2 });
      } else {
        ctx.fx.dust(_v, 14, 0xc9b896);
        if (i % 2 === 0) ctx.features.craters?.add({ position: _v.set(x, g, z), radius: 26, kind: 'crater', depth: 4, rim: 3, source: 'kaiju.fall', cut: false });
      }
    }
    const tgt = this.fallTarget;
    if (tgt && !tgt.dead) D?.apply({ position: tgt.spec.center, radius: 30, impulse: 200, damage: 1e7, kind: 'crush', target: tgt, source: 'kaiju.fall', sourceRef: this, velocity: _w.set(dx * 20, -30, dz * 20) });
    this.fallTarget = null;
    const mid = _p.set(bx + dx * 80, 0, bz + dz * 80);
    mid.y = ctx.world.groundHeightAt(mid.x, mid.z);
    ctx.features.shockwave?.spawn({ position: mid, tier: 'huge', reach: F.ring, source: 'kaiju.fall', strength: 1 });
    ctx.fx.plume?.({ position: mid, kind: 'dust', height: 320, width: 460, life: 120, source: 'kaiju' });
    if (!water) ctx.fx.plume?.({ position: _w.set(bx + dx * 140, mid.y, bz + dz * 140), kind: 'dust', height: 200, width: 300, life: 90, source: 'kaiju' });
    ctx.features.glass?.shatterSphere(mid, 400);
    ctx.features.traffic?.blast(mid, 160, 1);
    ctx.physics.applyRadialImpulse(mid, 160, 10, G.PROP | G.PARKED | G.PLAYER | G.DEBRIS | G.NPC, 1.5);
    this.shake(mid, 1.6, 3.5, 12000);
    ctx.game.holdTimeScale('kaiju', 0.3);
    this.slowT = 1.6;
    ctx.events.emit('giantImpact', { position: mid.clone(), length: 160, energy: 3e11 });
    ctx.events.emit('bigMoment', { position: mid.clone(), score: 3, kind: 'kaiju.down', radius: 220 });
    ctx.events.emit('kaiju', { state: 'down', position: this.center });
    ctx.events.emit('kaiju.down', { position: mid.clone(), onto: this.fallName });
    ctx.events.emit('toast', { text: `🦖 BRINEHORN IS DOWN · onto ${this.fallName}`, ms: 3200 });
    // the body: no more targets (weapons skip a corpse), the capsules stay where it lies
    this.bodyH?.unregister();
    this.coreH?.unregister();
    for (let i = 0; i < 2; i++) this.hornH[i]?.unregister();
    this.bodyH = this.coreH = null;
    this.hornH[0] = this.hornH[1] = null;
  }

  // ─────────────────────────────── pose ───────────────────────────────
  /** Root-space FK + IK → bone matrices (× the fall rotation), root transform; then centre / head / hands / mouth. */
  private pose(): void {
    const t = this.clock;
    const A = KAIJU.attacks;
    this.root.position.set(this.px, this.riseOff, this.pz);
    this.root.rotation.set(0, this.yaw, 0);
    this.root.updateMatrix();
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const toppling = this.theta !== 0 || this.carryOn;
    if (this.carryOn) {
      // T8-N01: the LOCAL carry transform expressed in root space: root⁻¹ · M · root
      this.rootInv.copy(this.root.matrix).invert();
      this.topple.multiplyMatrices(this.rootInv, this.carryM).multiply(this.root.matrix);
    } else if (toppling) {
      _v.set(this.fallZ, 0, -this.fallX).normalize();
      this.topple.makeTranslation(this.pivot.x, this.pivot.y, this.pivot.z)
        .multiply(_m.makeRotationAxis(_v, this.theta))
        .multiply(_m2.makeTranslation(-this.pivot.x, -this.pivot.y, -this.pivot.z));
    }
    // feet in root space
    for (let i = 0; i < 2; i++) {
      const f = this.feet[i];
      const p = f.t >= 0 ? f.cur : f.plant;
      const dx = p.x - this.px, dz = p.z - this.pz;
      this.footsRoot[i].set(dx * c - dz * s, p.y, dx * s + dz * c);
    }
    // ── action shaping ──
    const act = this.action;
    const at = this.actT;
    let lean = 0.1 * this.move, twist = 0, headPitch = 0, neckPitch = 0, jaw = 0.04 + 0.03 * Math.sin(t * 0.7), tailSweep = 0, tailLift = 0.06;
    let armUp = 0; // 0..1 arms raised / spread
    let crouch = 0;
    if (this.state === 'rise') {
      const u = clamp((this.stateT - 2.5) / KAIJU.riseS, 0, 1);
      lean = 0.35 * (1 - u);
      headPitch = -0.3 * Math.sin(u * Math.PI);
      jaw = u > 0.55 && u < 0.95 ? 0.7 : 0.1;
      armUp = 0.6 * Math.sin(u * Math.PI);
    }
    if (act === 'roar') {
      const k = smooth(at / 0.5) * (1 - smooth((at - A.roar.seconds + 0.6) / 0.6));
      lean -= 0.14 * k;
      neckPitch = -0.3 * k;
      headPitch = -0.55 * k + 0.04 * Math.sin(t * 31) * k;
      jaw = 0.04 + 0.75 * k;
      armUp = 0.85 * k;
    } else if (act === 'stomp') {
      const up = this.feet[0].stomp || this.feet[1].stomp ? 1 : 0;
      lean -= 0.08 * up;
      armUp = 0.5 * up;
      jaw = 0.3 * up;
      crouch = 3 * up;
    } else if (act === 'tail') {
      const D = A.tail.seconds;
      const A0 = THREE.MathUtils.degToRad(A.tail.arc / 2);
      let ang: number;
      const u = at / D;
      if (u < 0.25) ang = -A0 * smooth(u / 0.25);
      else if (u < 0.7) ang = -A0 + 2 * A0 * smooth((u - 0.25) / 0.45);
      else ang = A0 * (1 - smooth((u - 0.7) / 0.3));
      ang *= this.actSide;
      twist = -ang * 0.28;
      tailSweep = ang * 0.72;
      tailLift = 0.06 + 0.22 * Math.sin(clamp(u, 0, 1) * Math.PI);
      jaw = 0.25;
      lean += 0.08;
    } else if (act === 'breath') {
      const C = A.breath.charge;
      if (at < C) {
        const k = smooth(at / C);
        lean -= 0.12 * k;
        neckPitch = -0.25 * k;
        headPitch = -0.35 * k;
        jaw = 0.05 + 0.25 * k;
        armUp = 0.3 * k;
      } else {
        lean += 0.08;
        jaw = 0.8;
        armUp = 0.2;
      }
    } else if (act === 'grab') {
      // bend down to scoop it up, straighten while it holds it
      const k = smooth(at / 0.9) * (1 - smooth((at - 1.4) / 0.7));
      jaw = 0.3;
      lean += 0.05 + 0.55 * k;
      crouch = 12 * k;
    } else if (act === 'catch') {
      jaw = 0.3;
      lean += 0.05;
    } else if (act === 'swat') {
      jaw = 0.45;
    }
    if (this.state === 'stagger') {
      lean = 0.1 + 0.1 * Math.sin(t * 2.3);
      headPitch = 0.25 * Math.sin(t * 3.1);
      jaw = 0.5;
      armUp = 0.4 + 0.3 * Math.sin(t * 4);
    }
    if (this.state === 'fall' || this.state === 'down') {
      const u = this.state === 'down' ? 1 : clamp(this.stateT / KAIJU.fall.seconds, 0, 1);
      armUp = 0.9 * Math.sin(Math.min(1, u * 1.3) * Math.PI * 0.5);
      jaw = this.state === 'down' ? 0.35 : 0.6;
      headPitch = -0.3 * u;
    }
    if (this.convulseT > 0) {
      twist += 0.08 * Math.sin(t * 47);
      jaw = 0.6;
    }
    if (this.grip || this.carryOn) {
      // T8-N01: locked with the giant: leaning in, jaw open, arms forward onto his shoulders
      lean = 0.28 + 0.04 * Math.sin(t * 5);
      jaw = 0.55;
      armUp = 0;
    } else if (this.dazeT > 0) {
      lean = 0.05 + 0.12 * Math.sin(t * 2.1);
      headPitch = 0.3 * Math.sin(t * 2.9);
      jaw = 0.45;
    }
    // look at the action target (head yaw / pitch, root-relative)
    let wantLY = Math.sin(t * 0.21) * 0.25, wantLP = 0;
    if (act !== 'none' && act !== 'tail' && act !== 'roar') {
      const dx = this.actTarget.x - this.head.x, dz = this.actTarget.z - this.head.z;
      const rx = dx * c - dz * s, rz = dx * s + dz * c;
      wantLY = clamp(Math.atan2(rx, rz), -0.9, 0.9);
      wantLP = clamp(Math.atan2(-(this.actTarget.y - this.head.y), Math.max(1, len2(dx, dz))), -0.7, 0.8);
      if (act === 'breath' && at < A.breath.charge) wantLP = -0.3;
    }
    this.lookYaw += (wantLY - this.lookYaw) * 0.08;
    this.lookPitch += (wantLP - this.lookPitch) * 0.08;
    // ── pelvis ──
    const stepEvery = this.enraged ? KAIJU.stepEveryEnraged : KAIJU.stepEvery;
    const bob = -2.4 * Math.abs(Math.sin((this.stepT / stepEvery) * Math.PI)) * this.move;
    const breathe = Math.sin(t * 0.5) * 0.8;
    let gy = (this.footsRoot[0].y + this.footsRoot[1].y) / 2;
    gy = gy * 0.5 + this.baseY * 0.5;
    _pelv.set(this.swayX, gy + 54 + bob + breathe - crouch, this.swayZ);
    _qP.setFromEuler(_e.set(lean + this.swayZ * 0.004, twist, this.roll + this.swayX * -0.004, 'YXZ'));
    this.setBone(KB.PELVIS, _pelv, _qP, toppling);
    // ── spine chain ──
    _qS.copy(_qP);
    _p.copy(_pelv);
    let prev: number = KB.PELVIS;
    for (let i = 0; i < 4; i++) {
      const b = KB.SP0 + i;
      bindPivot(b, _b1);
      bindPivot(prev, _b0);
      _p.add(_v.subVectors(_b1, _b0).applyQuaternion(_qS));
      _qS.multiply(_q2.setFromAxisAngle(Y, -twist * 0.18)).multiply(_q2.setFromAxisAngle(X, lean * -0.1 + (i === 3 ? -0.04 : 0) + this.headJ * 0.03));
      this.setBone(b, _p, _qS, toppling);
      prev = b;
    }
    _sp3P.copy(_p);
    _sp3Q.copy(_qS);
    // ── neck + head + jaw + horns ──
    bindPivot(KB.NECK, _b1);
    bindPivot(KB.SP3, _b0);
    _p.add(_v.subVectors(_b1, _b0).applyQuaternion(_qS));
    _qN.copy(_qS).multiply(_q2.setFromAxisAngle(Y, this.lookYaw * 0.45 + twist * 0.3)).multiply(_q2.setFromAxisAngle(X, neckPitch + this.lookPitch * 0.4 + this.headJ * 0.2));
    this.setBone(KB.NECK, _p, _qN, toppling);
    bindPivot(KB.HEAD, _b1);
    bindPivot(KB.NECK, _b0);
    _p.add(_v.subVectors(_b1, _b0).applyQuaternion(_qN));
    _qH.copy(_qN).multiply(_q2.setFromAxisAngle(Y, this.lookYaw * 0.55)).multiply(_q2.setFromAxisAngle(X, headPitch + this.lookPitch * 0.6 - this.headJ * 0.25));
    this.setBone(KB.HEAD, _p, _qH, toppling);
    _h.copy(_p); // head pivot (root space)
    bindPivot(KB.JAW, _b1);
    bindPivot(KB.HEAD, _b0);
    _t.copy(_h).add(_v.subVectors(_b1, _b0).applyQuaternion(_qH));
    _q.copy(_qH).multiply(_q2.setFromAxisAngle(X, jaw));
    this.setBone(KB.JAW, _t, _q, toppling);
    for (let i = 0; i < 2; i++) {
      const hb = i === 0 ? KB.HORN_L : KB.HORN_R;
      bindPivot(hb, _b1);
      _t.copy(_h).add(_v.subVectors(_b1, _b0).applyQuaternion(_qH));
      this.setBone(hb, _t, _qH, toppling, !this.hornAlive[i]);
    }
    // ── arms (two-bone IK to hand targets) ──
    for (let side = 0; side < 2; side++) {
      const sg = side === 0 ? 1 : -1;
      const ab = side === 0 ? KB.ARM_L : KB.ARM_R;
      bindPivot(ab, _b1);
      bindPivot(KB.SP3, _b0);
      // shoulder (root space, un-toppled frame) from the SP3 transform
      _q.copy(_sp3Q);
      _s.copy(_sp3P).add(_v.subVectors(_b1, _b0).applyQuaternion(_q));
      // hand target (root space)
      const want = this.handWant[side];
      this.handTarget(side, sg, _s, _q, armUp, want);
      const cur = this.handCur[side];
      if (!this.handInit) cur.copy(want);
      else cur.lerp(want, act === 'swat' || act === 'grab' || act === 'catch' ? 0.25 : 0.1);
      this.solveArm(side, sg, _s, _q, cur, toppling);
    }
    this.handInit = true;
    // ── legs (two-bone IK to the feet) ──
    for (let side = 0; side < 2; side++) {
      const th = side === 0 ? KB.THIGH_L : KB.THIGH_R;
      bindPivot(th, _b1);
      bindPivot(KB.PELVIS, _b0);
      _s.copy(_pelv).add(_v.subVectors(_b1, _b0).applyQuaternion(_qP)); // hip
      _t.copy(this.footsRoot[side]);
      _t.y += 3;
      const f = this.feet[side];
      const swing = f.t >= 0 ? Math.sin(Math.min(1, f.t / f.dur) * Math.PI) : 0;
      // knee pole: forward + a little outward
      _pp.set((side === 0 ? 1 : -1) * 0.25, 0, 1).applyQuaternion(_q2.setFromAxisAngle(Y, twist * 0.5));
      this.solveLimb(th, side === 0 ? KB.SHIN_L : KB.SHIN_R, _s, _t, KD.thigh, KD.shin, _pp, true, toppling, _e2);
      // foot: flat, along the heading (toes up mid-swing)
      _q.setFromAxisAngle(Y, twist * 0.3).multiply(_q2.setFromAxisAngle(X, -0.35 * swing));
      this.setBone(side === 0 ? KB.FOOT_L : KB.FOOT_R, _e2, _q, toppling);
    }
    // ── tail chain ──
    tailPoint(0, _b1);
    bindPivot(KB.PELVIS, _b0);
    _p.copy(_pelv).add(_v.subVectors(_b1, _b0).applyQuaternion(_qP));
    _q.copy(_qP).multiply(_q2.setFromAxisAngle(X, tailLift));
    for (let i = 0; i < TAIL_N; i++) {
      const wave = Math.sin(t * 0.9 - i * 0.6) * 0.045 * (1 + i * 0.35) * (this.state === 'down' ? 0 : 1);
      _q.multiply(_q2.setFromAxisAngle(Y, wave + tailSweep / TAIL_N - (i === 0 ? twist * 0.6 : 0)));
      if (i > 0) _q.multiply(_q2.setFromAxisAngle(X, 0.006 * i)); // the tip curls up a little
      this.setBone(KB.TAIL0 + i, _p, _q, toppling);
      tailPoint(i, _b0);
      tailPoint(i + 1, _b1);
      _p.add(_v.subVectors(_b1, _b0).applyQuaternion(_q));
    }
    // ── derived points (LOCAL) ──
    this.bonePoint(KB.SP2, KD.core[0], KD.core[1], KD.core[2], this.center);
    this.bonePoint(KB.HEAD, 0, 127, 32, this.head);
    this.bonePoint(KB.HEAD, KD.mouth[0], KD.mouth[1], KD.mouth[2], this.mouth);
    this.bonePoint(KB.HAND_L, KD.shoulder[0][0], KD.shoulder[0][1] - KD.upperArm - KD.foreArm - 6, KD.shoulder[0][2] + 1, this.handL);
    this.bonePoint(KB.HAND_R, KD.shoulder[1][0], KD.shoulder[1][1] - KD.upperArm - KD.foreArm - 6, KD.shoulder[1][2] + 1, this.handR);
    // culling spheres (root space) around the body (and its fall)
    this.bones[KB.SP1].matrix.decompose(_v, _q, _s);
    this.sphere.center.set(_v.x, _v.y - 10, _v.z);
    this.sphereLo.center.copy(this.sphere.center);
  }

  /** Root-space hand target for an arm: idle swing, raised (roar), reaching (grab), striking (swat), held aloft. */
  private handTarget(side: number, sg: number, shoulder: THREE.Vector3, chestQ: THREE.Quaternion, armUp: number, out: THREE.Vector3): void {
    const act = this.action;
    const at = this.actT;
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    // idle: hanging a little forward, swinging opposite to the legs
    const ph = (this.stepT / (this.enraged ? KAIJU.stepEveryEnraged : KAIJU.stepEvery)) * Math.PI;
    const sw = Math.sin(ph + side * Math.PI) * 6 * this.move;
    out.set(sg * 6, -46, 12 + sw).applyQuaternion(chestQ).add(shoulder);
    if (this.grip || this.carryOn) {
      // T8-N01: hands forward and down onto the giant hero's shoulders
      out.set(sg * 12, -34, 48).applyQuaternion(chestQ).add(shoulder);
      return;
    }
    if (armUp > 0) {
      _v.set(sg * 34, 14, 14).applyQuaternion(chestQ).add(shoulder);
      out.lerp(_v, armUp);
    }
    const mine = (act === 'grab' || act === 'catch' || act === 'swat') && sg === this.actSide;
    if (!mine) return;
    // target in root space
    const dx = this.actTarget.x - this.px, dz = this.actTarget.z - this.pz;
    _w.set(dx * c - dz * s, this.actTarget.y, dx * s + dz * c);
    // keep the reach within the arm (58 m) + a lean
    _v.subVectors(_w, shoulder);
    const L = _v.length();
    if (L > 56) _w.copy(shoulder).addScaledVector(_v, 56 / L);
    if (act === 'grab') {
      const H = KAIJU.attacks.grab.hold;
      if (at < 1.4) out.lerp(_w, smooth(at / 1.2));
      else if (at < 1.4 + H) {
        // hold it up beside the head, turning it to look at it
        _v.set(sg * 26, 22, 30).applyQuaternion(chestQ).add(shoulder);
        out.copy(_w).lerp(_v, smooth((at - 1.4) / 0.8));
      } else {
        // wind back, then throw forward
        const u = (at - 1.4 - H) / 1.1;
        _v.set(sg * 20, 26, -18).applyQuaternion(chestQ).add(shoulder);
        _u.set(sg * 8, 0, 54).applyQuaternion(chestQ).add(shoulder);
        if (u < 0.5) out.copy(_v);
        else out.lerpVectors(_v, _u, smooth((u - 0.5) / 0.3));
      }
    } else if (act === 'catch') {
      if (at < 0.6) out.lerp(_w, smooth(at / 0.4));
      else if (at < 2.1) {
        _v.set(sg * 22, 30, 32).applyQuaternion(chestQ).add(shoulder);
        out.copy(_v);
      } else {
        const u = (at - 2.1) / 0.9;
        _v.set(sg * 22, 30, -14).applyQuaternion(chestQ).add(shoulder);
        _u.set(sg * 6, 10, 56).applyQuaternion(chestQ).add(shoulder);
        out.lerpVectors(_v, _u, smooth(u * 2));
      }
    } else {
      // swat: wind up high and out, then sweep across the front through the target
      const u = at / 1.7;
      _v.set(sg * 40, 26, -6).applyQuaternion(chestQ).add(shoulder);
      _u.set(-sg * 24, 6, 48).applyQuaternion(chestQ).add(shoulder);
      if (u < 0.35) out.lerp(_v, smooth(u / 0.35));
      else if (u < 0.55) {
        out.lerpVectors(_v, _w, smooth((u - 0.35) / 0.2));
      } else out.lerpVectors(_w, _u, smooth((u - 0.55) / 0.3));
    }
  }

  private solveArm(side: number, sg: number, shoulder: THREE.Vector3, chestQ: THREE.Quaternion, hand: THREE.Vector3, toppling: boolean): void {
    // elbow pole: backward + outward + down
    _pp.set(sg * 0.6, -0.3, -1).applyQuaternion(chestQ);
    const ab = side === 0 ? KB.ARM_L : KB.ARM_R;
    const fb = side === 0 ? KB.FORE_L : KB.FORE_R;
    this.solveLimb(ab, fb, shoulder, hand, KD.upperArm, KD.foreArm, _pp, false, toppling, _e2);
    // the hand continues the forearm (its un-toppled IK rotation)
    this.setBone(side === 0 ? KB.HAND_L : KB.HAND_R, _e2, this.lastLimbQ, toppling);
  }

  private readonly lastLimbQ = new THREE.Quaternion();

  /**
   * Two-bone IK from `root` to `target` (root space). Bind limbs hang along −Y; `pole` (unit-ish) bends the middle
   * joint toward it (+Z of the bones faces the pole when poleFront, else away). Writes the end point into `end`.
   */
  private solveLimb(b1: number, b2: number, root: THREE.Vector3, target: THREE.Vector3, L1: number, L2: number, pole: THREE.Vector3, poleFront: boolean, toppling: boolean, end: THREE.Vector3): void {
    _v.subVectors(target, root);
    const d = _v.length() || 1;
    _v.multiplyScalar(1 / d);
    const dc = clamp(d, Math.abs(L1 - L2) + 2, L1 + L2 - 0.4);
    const ca = clamp((L1 * L1 + dc * dc - L2 * L2) / (2 * L1 * dc), -1, 1);
    const sa = Math.sqrt(Math.max(0, 1 - ca * ca));
    _u.copy(pole).addScaledVector(_v, -pole.dot(_v));
    if (_u.lengthSq() < 1e-6) _u.set(0, 0, 1);
    _u.normalize();
    // mid joint
    _w.copy(root).addScaledVector(_v, L1 * ca).addScaledVector(_u, L1 * sa);
    // upper bone
    _t.subVectors(_w, root).multiplyScalar(1 / L1);
    this.limbQ(_t, _u, poleFront, _q);
    this.setBone(b1, root, _q, toppling);
    // lower bone
    end.copy(root).addScaledVector(_v, dc);
    _t.subVectors(end, _w).normalize();
    this.limbQ(_t, _u, poleFront, _q);
    this.lastLimbQ.copy(_q);
    this.setBone(b2, _w, _q, toppling);
  }

  /** Rotation taking a bind limb (along −Y, front +Z) to direction `dir` with its front toward / away from `pole`. */
  private limbQ(dir: THREE.Vector3, pole: THREE.Vector3, front: boolean, out: THREE.Quaternion): void {
    _y.copy(dir).negate();
    _z.copy(pole).addScaledVector(_y, -pole.dot(_y));
    if (_z.lengthSq() < 1e-6) _z.set(0, 0, 1);
    _z.normalize();
    if (!front) _z.negate();
    _x.crossVectors(_y, _z);
    _m2.makeBasis(_x, _y, _z);
    out.setFromRotationMatrix(_m2);
  }

  private setBone(i: number, p: THREE.Vector3, q: THREE.Quaternion, toppling: boolean, hidden = false): void {
    const b = this.bones[i].matrix;
    b.compose(p, q, hidden ? _tiny : _one);
    if (toppling) b.premultiply(this.topple);
  }

  /** The tallest building / structure near a LOCAL point (aim point ~55 % up), or null. */
  tallestNear(lx: number, lz: number, r: number, aim: boolean): { p: THREE.Vector3; name: string } | null {
    const D = this.ctx.damage;
    if (!D) return null;
    _v.set(lx, this.baseY, lz);
    const n = D.query(_v, r, _list, ['building', 'structure', 'wonder']);
    let best: DestructibleHandle | null = null, bh = 0;
    for (let i = 0; i < n; i++) {
      const h = _list[i];
      if (h.dead || h.spec.owner === this) continue;
      const H = h.spec.height ?? (h.spec.half ? h.spec.half.y * 2 : (h.spec.radius ?? 10) * 2);
      if (len2(h.spec.center.x - this.px, h.spec.center.z - this.pz) < 40) continue;
      if (H > bh) {
        bh = H;
        best = h;
      }
    }
    _list.length = 0;
    if (!best) return null;
    const cc = best.spec.center;
    const base = cc.y - (best.spec.half ? best.spec.half.y : bh / 2);
    return { p: new THREE.Vector3(cc.x, base + bh * (aim ? 0.55 : 0.5), cc.z), name: `a ${Math.round(bh)} m ${best.spec.kind}` };
  }

  // ─────────────────────────────── frame ───────────────────────────────
  frame(_dt: number, cam: THREE.Vector3): void {
    const ctx = this.ctx;
    const q = ctx.quality.current;
    this.dist = len3(cam.x - this.center.x, cam.y - this.center.y, cam.z - this.center.z);
    const lod = KAIJU.lod[ctx.quality.level] ?? 2600;
    const vis = this.dist < KAIJU.maxDist;
    this.root.visible = vis;
    const nearOk = ctx.quality.level !== 'low' || this.dist < 600;
    this.near.visible = vis && this.dist < lod && nearOk;
    this.far.visible = vis && !this.near.visible;
    this.near.castShadow = q.shadows && this.dist < 3000;
    this.far.castShadow = q.shadows && this.dist < 3000;
    // colliders near the player (a corpse keeps them)
    const cIn = KAIJU.colliderIn;
    if (this.dist < cIn && !this.hasColliders) {
      this.buildColliders();
      if (this.state === 'down') this.driveColliders(true);
    } else if (this.dist > cIn * 1.2 && this.hasColliders) this.removeColliders();
    // D01 poses
    if (this.bodyH) {
      _v.set(this.px, this.baseY + this.riseOff + 75, this.pz);
      this.bodyH.setPose(_v, this.yaw);
    }
    this.coreH?.setPose(this.center);
    for (let i = 0; i < 2; i++) {
      const h = this.hornH[i];
      if (h && this.hornAlive[i]) h.setPose(this.hornPos(i, _v));
    }
    // glow: the core brightens as it weakens
    const coreK = 1 + (1 - this.hpFrac) * 2.2 + this.hitFlash * 1.5;
    const eye = this.state === 'down' ? Math.max(0, 1 - this.stateT / 6) : 1 + (this.enraged ? 0.6 : 0);
    updateKaijuGlow(this.clock, this.fissK, this.state === 'down' ? 0.15 : coreK, eye, this.hitFlash, ctx.quality.level !== 'low');
    this.breath.frame();
    // slow-mo after the landing (real time)
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('kaiju', null);
    }
  }

  shift(dx: number, dz: number): void {
    this.px -= dx;
    this.pz -= dz;
    for (const f of this.feet) for (const v of [f.plant, f.from, f.to, f.cur]) {
      v.x -= dx;
      v.z -= dz;
    }
    for (const v of [this.goal, this.actTarget, this.center, this.head, this.mouth, this.handL, this.handR, this.heldFrom, this.gripAt]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.breath.shift(dx, dz);
    this.root.position.x -= dx;
    this.root.position.z -= dz;
    this.root.updateMatrix();
  }

  /** Aim point for homing / weapons: the chest core (LOCAL). */
  aimPoint(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.center);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.release(null);
    if (this.slowT > 0) this.ctx.game.holdTimeScale('kaiju', null);
    this.breath.dispose();
    this.removeColliders();
    this.bodyH?.unregister();
    this.coreH?.unregister();
    for (const h of this.hornH) h?.unregister();
    this.bodyH = this.coreH = null;
    this.root.removeFromParent();
    this.skeleton.dispose();
  }
}
