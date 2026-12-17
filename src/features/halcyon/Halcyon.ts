import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { BodyInterpolator, G, RAPIER, groups } from '../../core/Physics';
import type { TrailHandle } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import '../damage/types';
import { skyGround, skySurface } from '../../missiles/ground';
import { len2 } from '../../core/math';
import { impLightMaterial } from './ImpLights';
import { HCFG } from './config';
import { DECK_Y, ISLAND, PODS, deckHalfW } from './model';
import { Deck } from './Deck';
import type { HalcyonSystem } from './System';

/**
 * T7-N02 · one Halcyon: a single Rapier dynamic body (62 000 t shown, `massScale` of it in Rapier, forces scaled to
 * match), a compound collider (deck slab, hull, island, six pod balls; member WORLD so wheels, walkers and rays stand on
 * it), six pods (HP, fire, spool, tear-off) and a slow, ponderous flight model:
 *  - lift = what the alive fans can give (each pod ≤ fanMax × weight / 6) against what the climb controller wants;
 *    vertical drag makes a lift deficit a steady sink (sinkAtFull at zero lift),
 *  - attitude = PD toward a target that the dead pods set (one pod: 8° list toward it, two on a side: 25°, ≥ 3 dead:
 *    it falls nose-down toward the lost end); the controller's authority fades with the fans still turning,
 *  - heading / speed = thrusters (yaw-rate command ≤ 3°/s, speed 30–90 m/s, side slip killed).
 * The fall (≥ fallPods dead or `abandon`) ends on the ground / water in Fall.ts (five sections plough on).
 */

export interface Pod {
  hp: number;
  burning: boolean;
  lost: boolean;
  /** Fans failed without fire (abandon sequence). */
  off: boolean;
  spool: number;
  /** Abandon: seconds until this pod's fans fail (-1 = not scheduled). */
  failT: number;
  trail: TrailHandle | null;
  /** Fire / smoke anchor (child of the ship root at the pod). */
  readonly proxy: THREE.Object3D;
  /** Fan rotor angles (fore, aft). */
  spinA: number;
}

const _t: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _r: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const _lv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _av: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _F = { x: 0, y: 0, z: 0 };
const _T = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _fw = new THREE.Vector3();
const _lf = new THREE.Vector3();
const _up = new THREE.Vector3();
const _I = new THREE.Vector3();
const UPV = new THREE.Vector3(0, 1, 0);
const DEG = Math.PI / 180;
const KEEL: readonly [number, number][] = [
  [0, 190],
  [0, 0],
  [0, -195],
  [30, 0],
  [-30, 0],
];

export class Halcyon {
  readonly id: number;
  static nextId = 1;
  readonly root = new THREE.Group();
  body: RAPIER_T.RigidBody | null = null;
  readonly colliders: number[] = [];
  readonly interp = new BodyInterpolator();
  readonly pods: Pod[] = [];
  readonly deck: Deck;
  readonly intactMesh: THREE.Mesh;
  readonly lightsMesh: THREE.Mesh;
  /** The far stand-in (1 draw), drawn by the system when the real model is out of range. */
  readonly impostor: THREE.Mesh;
  readonly impMat: THREE.MeshLambertMaterial;
  /** N02-b: night light dots on the impostor (child of it) + their pod mask (1 = lit). */
  readonly impLights: THREE.Points;
  readonly impPod: number[];
  dmg: DestructibleHandle | null = null;
  pilot: 'player' | 'ai' = 'ai';
  hostile = false;
  falling = false;
  fallWhy = '';
  fallT = 0;
  /** Split into sections (Fall owns the pieces now; this ship has no body). */
  split = false;
  dead = false;
  /** The real model is shown (else the impostor / nothing). */
  real = false;
  /** Seconds since spawn (game time). */
  age = 0;
  /** Player inputs (generic block). */
  readonly input = { pitch: 0, yaw: 0, up: 0, down: 0, boost: false };
  speedCmd: number;
  /** AI: ABSOLUTE racetrack ends + the current one. */
  readonly route = { ax: 0, az: 0, bx: 0, bz: 0, leg: 0 };
  /** Doomed target (ABSOLUTE) or null: it flies there, fails over it and the fall steers onto it. */
  doom: { ax: number; az: number; name: string } | null = null;
  /** Hold station (a player trapped on the deck / walking it). */
  heaveTo = false;
  altHold = 0;
  readonly vel = new THREE.Vector3();
  readonly angVel = new THREE.Vector3();
  heading = 0;
  pitch = 0;
  roll = 0;
  tilt = 0;
  speed = 0;
  ground = 0;
  agl = 900;
  private groundT = 0;
  /** Lift fraction available (alive spools / 6 × fanMax). */
  liftFrac = 1;
  lastHit = '';
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  readonly stats = { hits: 0, podsLost: 0, cuts: 0 };

  constructor(readonly sys: HalcyonSystem, pos: THREE.Vector3, yaw: number, speed: number) {
    this.id = Halcyon.nextId++;
    const K = sys.kit();
    this.speedCmd = speed;
    this.root.name = `halcyon-${this.id}`;
    this.root.userData.owner = 'halcyon';
    this.intactMesh = new THREE.Mesh(K.intact, sys.hullMat);
    this.intactMesh.castShadow = true;
    this.intactMesh.receiveShadow = true;
    this.root.add(this.intactMesh);
    this.lightsMesh = new THREE.Mesh(K.lightsIntact, sys.lightMat);
    this.root.add(this.lightsMesh);
    for (let i = 0; i < 6; i++) {
      const proxy = new THREE.Object3D();
      proxy.position.copy(PODS[i]);
      this.root.add(proxy);
      this.pods.push({ hp: HCFG.podHp, burning: false, lost: false, off: false, spool: 1, failT: -1, trail: null, proxy, spinA: i * 0.7 });
    }
    this.impMat = new THREE.MeshLambertMaterial({ vertexColors: true, fog: false });
    this.impostor = new THREE.Mesh(K.impostor, this.impMat);
    this.impostor.name = `halcyon-impostor-${this.id}`;
    this.impostor.userData.owner = 'halcyon';
    this.impostor.userData.noOriginShift = true; // placed from the root every frame
    this.impostor.frustumCulled = false;
    this.impostor.visible = false;
    const lm = impLightMaterial(3.2 * Math.min(2, sys.ctx.engine.renderer.getPixelRatio()));
    this.impPod = lm.uniforms.uPod.value as number[];
    this.impLights = new THREE.Points(sys.impLightGeo!, lm);
    this.impLights.name = `halcyon-implights-${this.id}`;
    this.impLights.frustumCulled = false;
    this.impLights.visible = false;
    this.impostor.add(this.impLights);
    sys.ctx.engine.scene.add(this.root);
    sys.ctx.engine.scene.add(this.impostor);
    this.deck = new Deck(this);
    this.makeBody(pos, yaw, speed);
    this.registerDamage();
  }

  get ctx() {
    return this.sys.ctx;
  }

  /** Real mass in Rapier (kg). */
  get mass(): number {
    return HCFG.massT * 1000 * HCFG.massScale;
  }

  private inertia(out: THREE.Vector3): THREE.Vector3 {
    const m = this.mass;
    // a 430 × 40 × 96 m box + the outriggers (pods add to roll / yaw)
    return out.set((m / 12) * (40 * 40 + 430 * 430), (m / 12) * (150 * 150 + 430 * 430), (m / 12) * (150 * 150 + 40 * 40));
  }

  private makeBody(pos: THREE.Vector3, yaw: number, speed: number): void {
    const { ctx } = this.sys;
    _q.setFromAxisAngle(UPV, yaw);
    const I = this.inertia(_v);
    const gScale = 9.81 / Math.abs(ctx.physics.world.gravity.y || 9.81);
    const body = ctx.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(pos.x, pos.y, pos.z)
        .setRotation(_q)
        .setLinvel(Math.sin(yaw) * speed, 0, Math.cos(yaw) * speed)
        .setCanSleep(false)
        .setGravityScale(gScale)
        .setLinearDamping(0)
        .setAngularDamping(0.02)
        .setAdditionalMassProperties(this.mass, { x: 0, y: 0, z: 0 }, { x: I.x, y: I.y, z: I.z }, { x: 0, y: 0, z: 0, w: 1 }),
    );
    const grp = groups(G.WORLD, G.PLAYER | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE);
    const W = ctx.physics.world;
    const add = (d: RAPIER_T.ColliderDesc, part: string, pod = -1) => {
      const c = W.createCollider(d.setDensity(0).setFriction(0.9).setRestitution(0.05).setCollisionGroups(grp), body);
      ctx.physics.tag(c, { kind: 'misc', material: 'metal', id: this.id, data: { ship: `halcyon:${this.id}`, part, halcyon: this.id, pod } });
      this.colliders.push(c.handle);
    };
    add(RAPIER.ColliderDesc.cuboid(46, 1.6, 180).setTranslation(0, DECK_Y - 1.6, -32), 'deck');
    add(RAPIER.ColliderDesc.cuboid(30, 1.6, 33).setTranslation(0, DECK_Y - 1.6, 181), 'deck');
    add(RAPIER.ColliderDesc.cuboid(30, 11, 195).setTranslation(0, -8, -4), 'hull');
    add(RAPIER.ColliderDesc.cuboid((ISLAND.x1 - ISLAND.x0) / 2, (ISLAND.top - DECK_Y) / 2, (ISLAND.z1 - ISLAND.z0) / 2).setTranslation((ISLAND.x0 + ISLAND.x1) / 2, (ISLAND.top + DECK_Y) / 2, 0), 'island');
    for (let i = 0; i < 6; i++) add(RAPIER.ColliderDesc.ball(15).setTranslation(PODS[i].x, PODS[i].y, PODS[i].z), `pod${i + 1}`, i);
    this.body = body;
    this.interp.reset(body);
    this.root.position.copy(pos);
    this.root.quaternion.copy(_q);
    this.heading = yaw;
    try {
      ctx.physicsBudget.track(body, { owner: 'halcyon', priority: Infinity });
    } catch {
      /* budget off */
    }
  }

  private registerDamage(): void {
    const d = this.ctx.damage;
    if (!d) return;
    const parts = [];
    for (let i = 0; i < 6; i++) parts.push({ offset: PODS[i].clone(), half: new THREE.Vector3(14, 8, 30), hp: Infinity, material: 'metal' as const });
    parts.push({ offset: new THREE.Vector3((ISLAND.x0 + ISLAND.x1) / 2, 30, 0), half: new THREE.Vector3(7, 22, 30), hp: Infinity, material: 'metal' as const });
    parts.push({ offset: new THREE.Vector3(0, -6, 0), half: new THREE.Vector3(48, 16, 212), hp: Infinity, material: 'metal' as const });
    this.dmg = d.register({
      kind: 'vehicle', material: 'metal', center: this.root.position, half: new THREE.Vector3(90, 40, 215), yaw: this.heading,
      hp: Infinity, parts, colliders: this.colliders.slice(), owner: this, height: 70, resist: { bullet: 1, explosion: 1 },
      onHit: (_h, hit) => this.onHit(hit),
    });
  }

  private onHit(hit: DamageHit): void {
    if (this.split || this.dead) return;
    const src = hit.input.source ?? '';
    if (hit.input.sourceRef === this || src.startsWith('halcyon')) return;
    let i = hit.part >= 0 && hit.part < 6 ? hit.part : -1;
    let k = 1;
    if (i < 0) {
      // the hull / island: the nearest pod within 45 m feels a quarter of it
      i = this.podNear(hit.point, 45);
      k = 0.25;
    }
    const explosive = hit.input.kind === 'explosion';
    const amt = hit.amount * k * (explosive ? HCFG.blastMul : 1);
    this.stats.hits++;
    if (this.pilot === 'ai' && !this.hostile && !src.startsWith('halcyon')) this.sys.setHostile(this);
    if (i < 0) return;
    this.lastHit = `pod${i + 1} −${Math.round(amt)} ${hit.input.kind}${src ? ` (${src})` : ''}`;
    this.hurtPod(i, amt, explosive || hit.input.kind === 'fire' || hit.input.kind === 'beam');
  }

  /** Nearest attached pod to a world point within r (-1 = none). */
  podNear(p: THREE.Vector3, r: number): number {
    let best = -1, bd = r * r;
    for (let i = 0; i < 6; i++) {
      if (this.pods[i].lost) continue;
      this.podWorld(i, _p);
      const d = _p.distanceToSquared(p);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }

  /** World (LOCAL coords) centre of pod i (attached), from the render pose. */
  podWorld(i: number, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(PODS[i]).applyQuaternion(this.root.quaternion).add(this.root.position);
  }

  /** Ship-frame point → world (render pose). */
  toWorld(local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(local).applyQuaternion(this.root.quaternion).add(this.root.position);
  }

  /** Damage pod i: below 55 % it burns and its fans spool down, at 0 it tears off its strut. */
  hurtPod(i: number, amount: number, hot: boolean): void {
    const P = this.pods[i];
    if (!P || P.lost || this.split) return;
    P.hp = Math.max(0, P.hp - amount);
    this.podWorld(i, _p);
    this.ctx.events.emit('halcyon.pod', { id: this.id, pod: i, what: 'hit', position: _p });
    if (!P.burning && (P.hp < HCFG.podHp * 0.55 || (hot && amount > HCFG.podHp * 0.3))) this.ignite(i);
    if (P.hp <= 0) this.tear(i);
  }

  /** Pod i catches fire: smoke + fire trail, the fans spool down with a dying whine. */
  ignite(i: number): void {
    const P = this.pods[i];
    if (P.burning || P.lost) return;
    P.burning = true;
    const { ctx } = this;
    this.podWorld(i, _p);
    ctx.fx.explosionEx?.({ position: _p, velocity: this.vel, radius: 16, kind: 'engine', nearSurface: null });
    if (!P.trail && ctx.fx.attachTrail) P.trail = ctx.fx.attachTrail(P.proxy, _v.set(0, 2, 0), { fire: 1, smoke: 1, size: 14, cap: 8 });
    this.sys.sound.whine(_p);
    this.sys.onPodFire(this, i);
    ctx.events.emit('halcyon.pod', { id: this.id, pod: i, what: 'fire', position: _p });
    this.checkFall();
  }

  /** Pod i tears off its strut: a falling piece with its fans winding down; a lurch toward that side. */
  tear(i: number): void {
    const P = this.pods[i];
    if (P.lost) return;
    P.lost = true;
    P.burning = true;
    P.spool = 0;
    P.trail?.stop();
    P.trail = null;
    this.stats.podsLost++;
    const { ctx } = this;
    this.podWorld(i, _p);
    // the strut root lets go: a blast where it meets the hull
    _w.set(Math.sign(PODS[i].x) * 34, 2, PODS[i].z + 10);
    this.toWorld(_w, _w);
    ctx.fx.blast?.({ position: _w, velocity: this.vel, tier: 'medium', radius: 18, fireball: 12, source: 'halcyon.strut', sourceRef: this });
    if (this.real) this.deck.blastCrew(_w, 45, 16); // N02-b: the strut blast throws the crew near it
    this.sys.pieces.podPiece(this, i);
    // lurch: the ship rolls toward the lost side, nose / tail by the pod's place
    const b = this.body;
    if (b) {
      const I = this.inertia(_v);
      _w.set(Math.sign(PODS[i].z) * 0.02 * I.x, 0, -Math.sign(PODS[i].x) * 0.035 * I.z).applyQuaternion(this.root.quaternion);
      b.applyTorqueImpulse({ x: _w.x, y: _w.y, z: _w.z }, true);
    }
    ctx.events.emit('halcyon.pod', { id: this.id, pod: i, what: 'lost', position: _p });
    this.sys.sound.tear(_p);
    this.checkFall();
  }

  /** `cut` (1–6 / command): first cut = the pod burns and spools down, a second one tears it off. */
  cutPod(i: number): void {
    const P = this.pods[i];
    if (!P || P.lost || this.split) return;
    this.stats.cuts++;
    this.podWorld(i, _p);
    this.ctx.fx.blast?.({ position: _p, velocity: this.vel, tier: 'medium', radius: 14, fireball: 10, damage: false, source: 'halcyon.cut', sourceRef: this });
    if (!P.burning) {
      P.hp = Math.min(P.hp, HCFG.podHp * 0.4);
      this.ignite(i);
    } else this.hurtPod(i, P.hp + 1, true);
  }

  /** Abandon / doom sequence running (fan timers set). */
  get abandoning(): boolean {
    for (const P of this.pods) if (P.failT >= 0) return true;
    return false;
  }

  dead1(i: number): boolean {
    const P = this.pods[i];
    return P.lost || P.burning || P.off;
  }

  deadCount(): number {
    let n = 0;
    for (let i = 0; i < 6; i++) if (this.dead1(i)) n++;
    return n;
  }

  private checkFall(): void {
    if (!this.falling && this.deadCount() >= HCFG.fallPods) this.startFall(this.fallWhy || 'pods');
  }

  /** Abandon ship: every aircraft launches, the fans fail one by one over abandonS (pods nearest the doom target last). */
  abandon(why = 'abandon'): void {
    if (this.split) return;
    this.fallWhy = why;
    this.deck.launchAll();
    const order = [0, 1, 2, 3, 4, 5].filter((i) => !this.dead1(i)).sort(() => Math.random() - 0.5);
    const step = HCFG.abandonS / Math.max(1, order.length);
    order.forEach((i, k) => (this.pods[i].failT = 1.5 + k * step));
    this.sys.sound.groan(this.root.position, 1);
    this.ctx.events.emit('toast', { text: '💥 ABANDON SHIP · every aircraft launches · the fans fail one by one', ms: 3200 });
  }

  startFall(why: string): void {
    if (this.falling || this.split) return;
    this.falling = true;
    this.fallT = 0;
    this.fallWhy = why;
    // the rest of the fans fail in turn
    let k = 0;
    for (let i = 0; i < 6; i++) if (!this.dead1(i) && this.pods[i].failT < 0) this.pods[i].failT = 2 + 2.5 * k++;
    this.ctx.events.emit('halcyon.fall', { id: this.id, why, position: this.root.position });
    this.sys.onFall(this);
  }

  /** Repair (R while flying it, `halcyon repair`): every pod back, fires out, deck re-stocked. */
  repair(): void {
    if (this.split) return;
    for (const P of this.pods) {
      P.trail?.stop();
      P.trail = null;
      P.hp = HCFG.podHp;
      P.burning = P.lost = P.off = false;
      P.failT = -1;
      P.spool = Math.max(P.spool, 0.6);
    }
    this.falling = false;
    this.fallT = 0;
    this.fallWhy = '';
    this.hostile = false;
    this.deck.restock();
  }

  // ─────────────────────────────── flight ───────────────────────────────

  fixedUpdate(dt: number): void {
    const body = this.body;
    if (!body || this.split || this.dead) return;
    const { ctx } = this;
    if (!ctx.physics.world.bodies.contains(body.handle)) {
      this.body = null;
      return;
    }
    this.age += dt;
    const C = HCFG;
    const t = body.translation(_t);
    const r = body.rotation(_r);
    const v = body.linvel(_lv);
    const w = body.angvel(_av);
    _q.set(r.x, r.y, r.z, r.w);
    _qi.copy(_q).invert();
    this.vel.set(v.x, v.y, v.z);
    this.angVel.set(w.x, w.y, w.z);
    _fw.set(0, 0, 1).applyQuaternion(_q);
    _lf.set(1, 0, 0).applyQuaternion(_q);
    _up.set(0, 1, 0).applyQuaternion(_q);
    if (Math.abs(_fw.y) < 0.995) this.heading = Math.atan2(_fw.x, _fw.z);
    this.pitch = Math.asin(THREE.MathUtils.clamp(_fw.y, -1, 1));
    this.roll = Math.asin(THREE.MathUtils.clamp(_lf.y, -1, 1));
    this.tilt = Math.acos(THREE.MathUtils.clamp(_up.y, -1, 1)) / DEG;
    this.speed = len2(v.x, v.z);
    // ground (10 Hz; every step while falling low)
    this.groundT -= dt;
    if (this.groundT <= 0) {
      this.groundT = 0.1;
      this.ground = skySurface(ctx, t.x, t.z);
      this.agl = t.y - 22 - this.ground;
    } else this.agl -= v.y * dt;
    // pods: abandon timers, spool
    let eff = 0;
    for (let i = 0; i < 6; i++) {
      const P = this.pods[i];
      if (P.failT > 0) {
        P.failT -= dt;
        if (P.failT <= 0 && !P.lost && !P.burning) {
          P.off = true;
          this.podWorld(i, _p);
          this.sys.sound.whine(_p);
          if (Math.random() < 0.5) this.ignite(i);
          this.checkFall();
        }
      }
      const want = P.lost || P.burning || P.off ? 0 : this.input.boost && this.pilot === 'player' ? C.boost : 1;
      const rate = want < P.spool ? 1 / C.spoolDownS : 0.4;
      P.spool += THREE.MathUtils.clamp(want - P.spool, -rate * dt, rate * dt);
      if (P.lost) P.spool = 0;
      eff += P.spool;
    }
    const M = this.mass;
    const g = 9.81;
    const Wt = M * g;
    const cap = (Wt * C.fanMax * eff) / 6;
    this.liftFrac = cap / Wt;
    const I = this.inertia(_I);
    // ── vertical ──
    const piloted = this.pilot === 'player' && !this.falling;
    const inp = this.input;
    let vzCmd: number;
    if (piloted) {
      vzCmd = (inp.up - inp.down) * C.climb - inp.pitch * C.climb * 0.4;
      if (this.agl > C.maxAgl) vzCmd = Math.min(vzCmd, -2);
      else if (this.agl < C.minAgl) vzCmd = Math.max(vzCmd, 2 + (C.minAgl - this.agl) * 0.02);
    } else {
      const want = this.altHold > 0 ? this.altHold : this.ground + 22 + C.patrolAgl;
      vzCmd = THREE.MathUtils.clamp((want - t.y) * 0.05, -C.climb, C.climb);
    }
    const aCmd = THREE.MathUtils.clamp(0.5 * (vzCmd - v.y), -3, 3);
    const lift = this.falling && this.deadCount() >= 6 ? 0 : THREE.MathUtils.clamp(M * (g + aCmd), 0, cap);
    const kv = Wt / (C.sinkAtFull * C.sinkAtFull);
    _F.x = 0;
    _F.y = lift - kv * v.y * Math.abs(v.y);
    _F.z = 0;
    // ── horizontal: thrusters along the heading, side slip killed ──
    const hx = Math.sin(this.heading), hz = Math.cos(this.heading);
    const vF = v.x * hx + v.z * hz;
    const vR = -v.x * hz + v.z * hx; // + = to the left (port)
    let spd = this.speedCmd;
    if (this.pilot === 'player') spd = THREE.MathUtils.clamp(spd, C.minSpeed, C.maxSpeed) * (inp.boost ? 1.3 : 1);
    if (this.heaveTo) spd = 0;
    let aF = THREE.MathUtils.clamp(0.2 * (spd - vF), this.heaveTo ? -3 : -1.5, 1.2);
    let aR = -0.35 * vR;
    if (this.falling && this.doom) {
      // guidance: put the impact point on the doomed spot (time to fall from the sink rate)
      const o = ctx.origin.offset;
      const dx = this.doom.ax - o.x - t.x, dz = this.doom.az - o.z - t.z;
      const tf = THREE.MathUtils.clamp(this.agl / Math.max(8, -v.y), 4, 60);
      const ax = THREE.MathUtils.clamp(0.25 * (dx / tf - v.x), -2.5, 2.5);
      const az = THREE.MathUtils.clamp(0.25 * (dz / tf - v.z), -2.5, 2.5);
      aF = ax * hx + az * hz;
      aR = -ax * hz + az * hx;
    }
    _F.x += M * (aF * hx - aR * hz);
    _F.z += M * (aF * hz + aR * hx);
    // ── attitude ──
    let deadPort = 0, deadStbd = 0, deadBow = 0, deadStern = 0;
    for (let i = 0; i < 6; i++) {
      if (!this.dead1(i)) continue;
      if (PODS[i].x > 0) deadPort++;
      else deadStbd++;
      if (PODS[i].z > 50) deadBow++;
      else if (PODS[i].z < -50) deadStern++;
    }
    const n = deadStbd - deadPort;
    let rollT = Math.sign(n) * C.list[Math.min(3, Math.abs(n))] * DEG;
    let pitchT = -(deadBow - deadStern) * C.pitchPerPod * DEG;
    let rCmd = 0;
    const turnMax = C.turnDeg * DEG;
    if (piloted) {
      pitchT += -inp.pitch * C.pitchDeg * DEG;
      rCmd = -inp.yaw * turnMax;
    } else if (!this.falling) rCmd = this.aiSteer(t.x, t.z, turnMax);
    rollT -= (rCmd / turnMax) * 3 * DEG;
    if (this.falling) {
      this.fallT += dt;
      const k = Math.min(1, this.fallT / 12);
      const nose = deadBow >= deadStern ? -1 : 1;
      pitchT = THREE.MathUtils.lerp(pitchT, nose * 20 * DEG, k);
      rollT = THREE.MathUtils.lerp(rollT, (n === 0 ? 0.3 : Math.sign(n)) * 28 * DEG, k);
    }
    _w.set(w.x, w.y, w.z).applyQuaternion(_qi);
    const kp = C.attW * C.attW, kd = 2 * C.attZeta * C.attW;
    const auth = Math.max(0.25, Math.min(1, eff / 4));
    const tx = -I.x * (kp * (pitchT - this.pitch) + kd * _w.x) * auth;
    const tz = I.z * (kp * (rollT - this.roll) - kd * _w.z) * auth;
    const ty = I.y * 1.2 * (rCmd - _w.y);
    _v.set(tx, ty, tz).applyQuaternion(_q);
    _T.x = _v.x;
    _T.y = _v.y;
    _T.z = _v.z;
    body.resetForces(true);
    body.resetTorques(true);
    body.addForce(_F, true);
    body.addTorque(_T, true);
    // ── contact: keel points under the ground / a building under the hull ──
    if (this.falling || this.agl < 60) this.contact(t, v, dt);
  }

  /** AI racetrack (or the doom run / hostile broadside): yaw-rate command. */
  private aiSteer(x: number, z: number, turnMax: number): number {
    const o = this.ctx.origin.offset;
    let tx: number, tz: number;
    const pl = this.sys.playerPos;
    if (this.doom) {
      tx = this.doom.ax - o.x;
      tz = this.doom.az - o.z;
    } else if (this.hostile && pl) {
      // broadside to the player: fly across the bearing at ~1.6 km
      const dx = pl.x - x, dz = pl.z - z;
      const d = Math.max(1, len2(dx, dz));
      const side = (-dx * Math.cos(this.heading) + dz * Math.sin(this.heading)) > 0 ? 1 : -1;
      const ox = (-dz / d) * side, oz = (dx / d) * side;
      const pull = THREE.MathUtils.clamp((d - 1600) / 1600, -0.6, 0.6);
      tx = x + (ox + (dx / d) * pull) * 1000;
      tz = z + (oz + (dz / d) * pull) * 1000;
    } else {
      const R = this.route;
      tx = (R.leg ? R.bx : R.ax) - o.x;
      tz = (R.leg ? R.bz : R.az) - o.z;
      if (len2(tx - x, tz - z) < 900) R.leg = 1 - R.leg;
    }
    const brg = Math.atan2(tx - x, tz - z);
    let e = brg - this.heading;
    e = Math.atan2(Math.sin(e), Math.cos(e));
    return THREE.MathUtils.clamp(e * 0.25, -turnMax, turnMax);
  }

  private contact(t: RAPIER_T.Vector, v: RAPIER_T.Vector, dt: number): void {
    const { ctx } = this;
    const W = ctx.physics.world;
    const reach = Math.max(3, -v.y * dt * 2 + 3);
    for (const [kx, kz] of KEEL) {
      _p.set(kx, -22, kz).applyQuaternion(_q).add(_v.set(t.x, t.y, t.z));
      let hit = false;
      const gy = skyGround(ctx, _p.x, _p.z);
      if (_p.y < gy + 1) hit = true;
      if (!hit) {
        const ray = this.ray;
        ray.origin.x = _p.x;
        ray.origin.y = _p.y;
        ray.origin.z = _p.z;
        const h = W.castRay(ray, reach, true, undefined, groups(G.ALL, G.WORLD), undefined, this.body ?? undefined);
        if (h) hit = true;
      }
      if (!hit) {
        const wy = skySurface(ctx, _p.x, _p.z);
        if (wy > gy + 0.5 && _p.y < wy + 2) hit = true;
      }
      if (hit) {
        this.sys.impact(this);
        return;
      }
    }
  }

  postStep(): void {
    if (this.body && !this.split && !this.dead) this.interp.capture(this.body);
  }

  update(dt: number, alpha: number): void {
    if (this.split || this.dead) return;
    if (this.body) {
      this.interp.apply(this.root, alpha);
      this.dmg?.setPose(this.root.position, this.heading);
    }
    for (const P of this.pods) P.spinA += P.spool * 7 * dt;
    this.deck.update(dt);
  }

  /** The ship hands over to the Fall: body gone, pieces take over. */
  removeBody(): void {
    this.dmg?.unregister();
    this.dmg = null;
    if (this.body) {
      try {
        this.ctx.physicsBudget.untrack(this.body);
      } catch {
        /* budget off */
      }
      this.ctx.physics.removeBody(this.body);
    }
    this.body = null;
    for (const P of this.pods) {
      P.trail?.stop();
      P.trail = null;
    }
  }

  dispose(): void {
    this.dead = true;
    this.removeBody();
    this.deck.dispose();
    this.root.removeFromParent();
    this.impostor.removeFromParent();
    this.impMat.dispose();
    (this.impLights.material as THREE.Material).dispose(); // the program stays alive: System keeps a warm copy
  }

  /** On the deck? (LOCAL point → ship frame; true when over the deck within `above` m of it). */
  onDeck(p: THREE.Vector3, above: number, out: THREE.Vector3): boolean {
    _qi.copy(this.root.quaternion).invert();
    out.copy(p).sub(this.root.position).applyQuaternion(_qi);
    return out.y > DECK_Y - 1.5 && out.y < DECK_Y + above && out.z > -212 && out.z < 216 && Math.abs(out.x) < deckHalfW(out.z);
  }
}
