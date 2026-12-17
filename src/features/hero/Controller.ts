import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { HIP_H } from '../../npc/rig';
import { len2, len3 } from '../../npc/nogc';
import { HERO } from './config';
import { gravityDir } from '../../fx/gravityDir';
import type { HeroState } from './types';
import { VOID_HOOK } from '../god-void/hook'; // T2 hook (T2-N16-b)

/** Kestrel's body scale (heroic build): the pelvis rides HIP above the feet. */
export const KESTREL_SCALE = 1.08;
export const HIP = HIP_H * KESTREL_SCALE;
const UP = new THREE.Vector3(0, 1, 0);
const DEG = Math.PI / 180;
const GRAV = 24; // m/s² on foot (snappy hero jumps)

const _d = new THREE.Vector3();
const _u = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _disp = new THREE.Vector3();
const _n = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _pos = { x: 0, y: 0, z: 0 };
const _vel = { x: 0, y: 0, z: 0 };
const _carry = { y: 0, vx: 0, vz: 0 };
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
/** ASK-T2-mxrcnaro: the planet probe (its own ray: _ray's direction stays straight down). */
const _pray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
const _pm = new THREE.Matrix4();

/** What the player (or the autopilot) asks for this step. */
export interface HeroIntent {
  moveX: number;
  moveY: number;
  up: number;
  down: number;
  boost: boolean;
  /** Space pressed this step (edge) / held. */
  jumpPress: boolean;
  jumpHeld: boolean;
}

/** Autopilot (agent commands, lunges): fly along a direction or to a point. */
export interface Autopilot {
  on: boolean;
  /** Desired unit direction (when no target). */
  readonly dir: THREE.Vector3;
  speed: number;
  /** LOCAL point to reach (hover there), or none. */
  hasTarget: boolean;
  readonly target: THREE.Vector3;
  /** Hold this agl (m) while cruising toward the target / along dir (-1 = keep the height of the dir). */
  agl: number;
  /** Dive straight down and land. */
  land: boolean;
  /** Called once when the target is reached (lunge → punch). */
  onArrive: (() => void) | null;
  /** Stop within this distance of the target (m). */
  arriveR: number;
  /** Brake to arrive (false = full speed into it: H05 chasing a moving plane). */
  brake?: boolean;
}

/** Contact the step ended in (landing / smash), for the system's effects. */
export interface StepEvents {
  /** A landing happened at landAt with this impact speed (into the surface). */
  landed: boolean;
  landSpeed: number;
  readonly landAt: THREE.Vector3;
  readonly landNormal: THREE.Vector3;
  /** Smashes this step (each: point + normal + collider). */
  smashes: number;
  readonly smashAt: THREE.Vector3[];
  readonly smashN: THREE.Vector3[];
  readonly smashCol: number[];
  /** Took off from the ground this step (feet point: takeoffAt). */
  tookOff: boolean;
  readonly takeoffAt: THREE.Vector3;
  /** Bumped into something slowly (a wall): impact speed into it. */
  bump: number;
  /** Over water: surface height (NaN otherwise). */
  water: number;
}

/**
 * H01 · the hero's kinematic controller (one fixed step at a time). Ground: walk / run / jump, support from the
 * analytic ground + one ray down (roofs, decks). Air: hover / cruise / boost / dash toward the look direction (or
 * the autopilot), turn rate limited at speed. Per step ONE ball sweep (Rapier castShape r 0.45, a second / third
 * only after a slide or a smash): slow = slide along, fast = smash THROUGH (the system applies D01) keeping 70 %.
 * Analytic ground samples every 8 m along the step: the hero can never tunnel into terrain, even at 1500 m/s.
 */
export class HeroController {
  readonly state: HeroState = {
    mode: 'ground',
    position: new THREE.Vector3(),
    velocity: new THREE.Vector3(),
    yaw: 0,
    pitch: 0,
    speed: 0,
    agl: 0,
    boosting: false,
    dash: 0,
    form: 'base',
    charging: false,
    grabbing: false,
    landT: 9,
    supersonic: false,
  };
  /** Interpolation samples (LOCAL). */
  readonly prev = new THREE.Vector3();
  readonly curr = new THREE.Vector3();
  readonly ap: Autopilot = {
    on: false, dir: new THREE.Vector3(0, 0, 1), speed: 0, hasTarget: false, target: new THREE.Vector3(), agl: -1,
    land: false, onArrive: null, arriveR: 6,
  };
  readonly ev: StepEvents = {
    landed: false, landSpeed: 0, landAt: new THREE.Vector3(), landNormal: new THREE.Vector3(0, 1, 0), smashes: 0,
    smashAt: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()],
    smashN: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()],
    smashCol: [-1, -1, -1, -1], tookOff: false, takeoffAt: new THREE.Vector3(), bump: 0, water: NaN,
  };
  grounded = false;
  /** T8-N07-b: a moving surface (the Human Tide's pile): raises the support, its flow drags him (IHero.carrier). */
  carrier: ((x: number, z: number, y: number, out: { y: number; vx: number; vz: number }) => boolean) | null = null;
  /** Carried at the last ground step (and the flow it gave, m/s LOCAL). */
  carried = false;
  private carryHit = false;
  private carVX = 0;
  private carVZ = 0;
  /** Feet support height under the hero (last ground step). */
  support = 0;
  /** Seconds Space has been held since the jump (take-off charge). */
  private holdUp = 0;
  private jumped = false;
  private probeN = 0;
  private probeAgl = Infinity;
  /** DOWN held this air step (a slide onto a flat surface lands on it). */
  private downHeld = false;
  /** A take-off happened since the last step's events (set between steps by dashes / commands too). */
  private toPending = false;
  /** Tumble (knocked by a blast) seconds left: input off, the body flails. */
  tumble = 0;
  /** H02: an extra velocity added to the displacement while set (beam recoil), never to the velocity (no braking fight). */
  readonly drift = new THREE.Vector3();
  /** Facing yaw of the body (ground: toward the move; air: toward the flight). */
  bodyYaw = 0;
  /** Seconds of free fall on foot (catch yourself after a while). */
  private fallT = 0;
  /** Recently smashed colliders (handles) and their seconds left: ignored by the sweep while the ball is inside. */
  private thru = new Float64Array(8).fill(-1); // T1 hook (HEALTH-257): Rapier handles are bit-cast f64s (Int32Array = 0)
  private thruT = new Float32Array(8);
  private ball: RAPIER_T.Ball | null = null;
  private readonly sweepGroups = groups(G.PLAYER, G.WORLD | G.PARKED | G.PLAYER | G.PLANE);
  private readonly rayGroups = groups(G.PLAYER, G.WORLD);
  /** Sweeps this step (perf / status). */
  casts = 0;
  /** H05: flight speed (m/s) / turn rate (deg/s) caps while carrying a plane (Infinity = none). */
  limitSpeed = Infinity;
  limitTurn = Infinity;
  /** H05: a power moves the hero (riding a plane): step() only rolls the interpolation. */
  external = false;
  /** H05: this sky plane's colliders are ignored by the sweeps (carried / ridden / just left), -1 = none. */
  ignoreSky = -1;
  /** H05 slice D: this ship's colliders are ignored by the sweeps (held over his head / just thrown), '' = none. */
  ignoreShip = '';
  /**
   * H08 super-speed dash (overdrive): while `on`, the air step flies level along the look yaw toward `speed` m/s
   * (accel m/s², turn ≤ `turn` deg/s), hugging the floor `agl` m under the feet (look-ahead), and ground contact
   * skims instead of landing. A ground hero takes off on the next step.
   */
  readonly od = { on: false, speed: 340, accel: 280, turn: 60, agl: 4 };
  private readonly keep = (col: RAPIER_T.Collider): boolean => {
    const h = col.handle;
    for (let i = 0; i < 8; i++) if (this.thru[i] === h) return false;
    if (VOID_HOOK.n > 0 && VOID_HOOK.erased(col, this.state.position.x, this.state.position.z)) return false; // T2 hook (T2-N16-b): erased ground
    const t = this.ctx.physics.tagOf(h);
    if (!t) return true;
    const k = t.kind;
    if (k === 'plane' && this.ignoreSky >= 0 && (t.data as { sky?: number } | undefined)?.sky === this.ignoreSky) return false;
    if (this.ignoreShip && String((t.data as { ship?: unknown } | undefined)?.ship ?? '') === this.ignoreShip) return false;
    return k !== 'water' && k !== 'npc' && k !== 'debris' && k !== 'prop';
  };

  // ───────────── ASK-T2-mxrcnaro (T2-N14 pocket planets): radial up ─────────────
  /** Walking / flying around a sphere: the frame (fxV, upV, fzV) follows the radial up (parallel transported). */
  upOn = false;
  readonly upV = new THREE.Vector3(0, 1, 0);
  readonly fzV = new THREE.Vector3(0, 0, 1);
  readonly fxV = new THREE.Vector3(1, 0, 0);
  /** Frame → world rotation (columns fx, up, fz) and its inverse. */
  readonly frameQ = new THREE.Quaternion();
  private readonly frameQi = new THREE.Quaternion();
  /** The look relative to the frame while upOn (state.yaw / pitch keep the WORLD angles of the same look). */
  fyaw = 0;
  fpitch = 0;
  private wYaw = NaN;
  private upGK = 1;
  private wPitch = NaN;
  /** The frame-local view of the state (velocity / yaw / pitch in the frame) for the body + camera. */
  private readonly lv: HeroState = {
    mode: 'ground', position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, speed: 0, agl: 0,
    boosting: false, dash: 0, form: 'base', charging: false, grabbing: false, landT: 9, supersonic: false,
  };

  constructor(private ctx: GameContext) {}

  /** Radial up (null = world up). Called every frame by a spherical world; cheap. */
  setUp(up: THREE.Vector3 | null, g?: number): void {
    // the pull there relative to Earth's (Twin's moon ≈ 0.6: floaty hero hops), 1 = his own snappy gravity
    this.upGK = up && g !== undefined && g > 0.05 && Number.isFinite(g) ? Math.min(3, g / 9.81) : 1;
    if (!up) {
      if (!this.upOn) return;
      this.bodyYaw = this.worldYawOf(this.bodyYaw);
      this.upOn = false;
      this.upV.set(0, 1, 0);
      this.frameQ.identity();
      const s = this.state;
      s.pitch = Math.max(-1.25, Math.min(1.25, s.pitch));
      return;
    }
    const l = up.length();
    if (!(l > 1e-6)) return;
    this.upV.copy(up).divideScalar(l);
    if (!this.upOn) {
      this.upOn = true;
      this.fzV.set(0, 0, 1);
      this.transport();
      this.wYaw = NaN; // adopt the world look
      this.syncAim();
      this.bodyYaw = this.frameYawOf(this.bodyYaw);
    }
  }

  /** Keep the frame tangent (projection = parallel transport for small steps). */
  transport(): void {
    const u = this.upV, f = this.fzV;
    f.addScaledVector(u, -f.dot(u));
    if (f.lengthSq() < 1e-8) {
      f.set(0, 0, 1).addScaledVector(u, -u.z);
      if (f.lengthSq() < 1e-8) f.set(1, 0, 0).addScaledVector(u, -u.x);
    }
    f.normalize();
    this.fxV.crossVectors(u, f);
    this.frameQ.setFromRotationMatrix(_pm.makeBasis(this.fxV, u, f));
    this.frameQi.copy(this.frameQ).invert();
  }

  /** World yaw → the frame yaw of that horizontal direction (on the tangent plane). */
  frameYawOf(yaw: number): number {
    if (!this.upOn) return yaw;
    const dx = Math.sin(yaw), dz = Math.cos(yaw);
    const a = dx * this.fxV.x + dz * this.fxV.z, b = dx * this.fzV.x + dz * this.fzV.z;
    return a * a + b * b > 1e-8 ? Math.atan2(a, b) : yaw;
  }

  /** Frame yaw → world yaw of that tangent direction. */
  private worldYawOf(yaw: number): number {
    const sn = Math.sin(yaw), c = Math.cos(yaw);
    const x = this.fxV.x * sn + this.fzV.x * c, z = this.fxV.z * sn + this.fzV.z * c;
    return x * x + z * z > 1e-6 ? Math.atan2(x, z) : yaw;
  }

  /** Adopt a world aim someone wrote into state.yaw / pitch (Become, the autopilot ease, a power), then rewrite it. */
  syncAim(): void {
    if (!this.upOn) return;
    const s = this.state;
    if (s.yaw !== this.wYaw || s.pitch !== this.wPitch) {
      const cp = Math.cos(s.pitch);
      _q.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
      const a = _q.dot(this.fxV), b = _q.dot(this.fzV);
      this.fpitch = Math.asin(THREE.MathUtils.clamp(_q.dot(this.upV), -1, 1));
      if (a * a + b * b > 1e-8) this.fyaw = Math.atan2(a, b);
    }
    this.writeAim();
  }

  /** The frame look → state.yaw / pitch (world angles of the same direction). */
  writeAim(): void {
    const s = this.state;
    const cp = Math.cos(this.fpitch);
    _q.copy(this.fxV).multiplyScalar(Math.sin(this.fyaw) * cp).addScaledVector(this.fzV, Math.cos(this.fyaw) * cp).addScaledVector(this.upV, Math.sin(this.fpitch));
    s.pitch = Math.asin(THREE.MathUtils.clamp(_q.y, -1, 1));
    if (_q.x * _q.x + _q.z * _q.z > 1e-10) s.yaw = Math.atan2(_q.x, _q.z);
    this.wYaw = s.yaw;
    this.wPitch = s.pitch;
  }

  /** The state seen from the frame (velocity rotated in, yaw / pitch = the frame look): for the body and the camera. */
  localView(): Readonly<HeroState> {
    const s = this.state, o = this.lv;
    o.mode = s.mode;
    o.position.copy(s.position);
    o.velocity.copy(s.velocity).applyQuaternion(this.frameQi);
    o.yaw = this.fyaw;
    o.pitch = this.fpitch;
    o.speed = s.speed;
    o.agl = s.agl;
    o.boosting = s.boosting;
    o.dash = s.dash;
    o.form = s.form;
    o.charging = s.charging;
    o.grabbing = s.grabbing;
    o.landT = s.landT;
    o.supersonic = s.supersonic;
    return o;
  }

  /** Metres from the feet down to the surface along -up (negative = under it), Infinity = nothing within reach. */
  private planetFeet(lift: number, reach: number): number {
    const world = this.ctx.physics.world;
    if (!world) return Infinity;
    const p = this.state.position, u = this.upV;
    const k = lift - HIP;
    _pray.origin.x = p.x + u.x * k;
    _pray.origin.y = p.y + u.y * k;
    _pray.origin.z = p.z + u.z * k;
    _pray.dir.x = -u.x;
    _pray.dir.y = -u.y;
    _pray.dir.z = -u.z;
    try {
      const hit = world.castRay(_pray, lift + reach, true, undefined, this.rayGroups, undefined, undefined, this.keep);
      return hit ? hit.timeOfImpact - lift : Infinity;
    } catch {
      return Infinity;
    }
  }

  /** ASK-T2-mxrcnaro: on foot on a sphere (walk / run / jump / take-off along up, gravity = -up). */
  private stepPlanetGround(dt: number, it: HeroIntent, scale: number): void {
    const s = this.state;
    const v = s.velocity;
    const u = this.upV;
    const live = this.tumble <= 0;
    const fx = Math.sin(this.fyaw), fz = Math.cos(this.fyaw);
    let mx = 0, mz = 0;
    if (live) {
      mx = fx * it.moveY - fz * it.moveX;
      mz = fz * it.moveY + fx * it.moveX;
    }
    const ml = len2(mx, mz);
    if (ml > 1) {
      mx /= ml;
      mz /= ml;
    }
    const top = (it.boost ? HERO.run : HERO.walk) * Math.max(1, Math.sqrt(scale));
    let vx = v.dot(this.fxV), vz = v.dot(this.fzV), vn = v.dot(u);
    const a = HERO.groundAccel * dt * (this.grounded ? 1 : 0.35);
    vx += clampAbs(mx * top - vx, a);
    vz += clampAbs(mz * top - vz, a);
    if (ml > 0.1) this.bodyYaw = turnToward(this.bodyYaw, Math.atan2(mx, mz), 12 * dt);
    if (live && it.jumpPress && this.grounded) {
      vn = HERO.jump;
      this.grounded = false;
      this.jumped = true;
      this.holdUp = 0;
    }
    v.copy(this.fxV).multiplyScalar(vx).addScaledVector(this.fzV, vz).addScaledVector(u, vn);
    if (it.jumpHeld && this.jumped) {
      this.holdUp += dt;
      if (this.holdUp >= HERO.takeoffHold) {
        this.takeOff(HERO.takeoffSpeed);
        return;
      }
    } else this.jumped = false;
    if (!this.grounded) v.addScaledVector(u, -GRAV * this.upGK * dt);
    _disp.copy(v).multiplyScalar(dt);
    this.sweep(_disp, false);
    const h = this.planetFeet(1.4, 3.2 + Math.max(0, -v.dot(u)) * dt);
    vn = v.dot(u);
    if (h <= 0.05 && vn <= 0.5) {
      if (h < -0.75) {
        // a step too tall to climb: a wall, back out along the surface
        s.position.copy(this.prev);
        v.set(0, 0, 0);
      } else {
        s.position.addScaledVector(u, -h);
        v.addScaledVector(u, -vn);
        if (!this.grounded && -vn > 2) this.touch(-vn, _p.copy(s.position).addScaledVector(u, -HIP), u);
        this.grounded = true;
        this.fallT = 0;
      }
    } else if (this.grounded && h < 0.45 && vn <= 0.5) {
      s.position.addScaledVector(u, -h); // glued down the curve / a slope
      v.addScaledVector(u, -vn);
    } else {
      this.grounded = false;
      this.fallT += dt;
    }
    this.support = 0;
    s.agl = Math.min(9999, Math.max(0, h));
    if (!this.grounded && this.fallT > 1.1 && it.down < 0.5 && -v.dot(u) < HERO.landSpeed) this.toAir();
  }

  /** ASK-T2-mxrcnaro: flying around a sphere: the look / up / down are the frame's, no analytic floor (the sweeps land). */
  private stepPlanetAir(dt: number, it: HeroIntent, scale: number): void {
    const s = this.state;
    const v = s.velocity;
    const u = this.upV;
    const ap = this.ap;
    if (s.dash > 0) s.dash = Math.max(0, s.dash - dt);
    let want = 0;
    _d.set(0, 0, 0);
    const cp = Math.cos(this.fpitch);
    _f.copy(this.fxV).multiplyScalar(Math.sin(this.fyaw) * cp).addScaledVector(this.fzV, Math.cos(this.fyaw) * cp).addScaledVector(u, Math.sin(this.fpitch));
    if (this.tumble > 0) v.addScaledVector(u, -9.81 * dt * 0.5);
    else if (ap.on) want = this.autopilot(dt, _d);
    else if (this.od.on) {
      // H08 on a sphere: level along the look, hugging the surface od.agl m under the feet
      _d.copy(this.fxV).multiplyScalar(Math.sin(this.fyaw)).addScaledVector(this.fzV, Math.cos(this.fyaw));
      _d.addScaledVector(u, clampAbs((this.od.agl - s.agl) * 0.08, 0.6)).normalize();
      want = Math.min(this.od.speed, this.limitSpeed);
    } else {
      _r.copy(this.fxV).multiplyScalar(-Math.cos(this.fyaw)).addScaledVector(this.fzV, Math.sin(this.fyaw));
      _d.addScaledVector(_f, it.moveY).addScaledVector(_r, it.moveX).addScaledVector(u, it.up - it.down);
      const l = _d.length();
      if (l > 1e-3) {
        _d.multiplyScalar(1 / l);
        want = (s.dash > 0 ? HERO.dash : it.boost ? HERO.boost : HERO.cruise) * scale * Math.min(1, l);
      }
      if (s.dash > 0 && l <= 1e-3) {
        _d.copy(_f);
        want = HERO.dash * scale;
      }
      if (it.down > 0.5 && it.moveY <= 0 && s.dash <= 0 && s.agl < 30) want = Math.min(want, 5 + s.agl * 1.1);
    }
    s.boosting = want > HERO.cruise * scale * 1.05 || (this.od.on && !ap.on);
    this.downHeld = it.down > 0.5 && this.tumble <= 0;
    if (this.tumble <= 0) this.steer(dt, _d, want, scale);
    _disp.copy(v).add(this.drift).multiplyScalar(dt);
    this.sweep(_disp, true);
    if (s.mode !== 'air') return; // the sweep landed him
    // height over the sphere: every 6th step when slow, every 2nd when fast (the sweeps catch the ground anyway)
    if (--this.probeN <= 0) {
      this.probeN = s.speed < 60 ? 6 : 2;
      this.probeAgl = this.planetFeet(0.5, 400);
    }
    s.agl = Math.min(9999, Math.max(0, this.probeAgl));
    if (s.agl < 2.2 && (it.down > 0.5 || (ap.on && ap.land)) && s.speed < HERO.landSpeed + 5) {
      this.land(_p.copy(s.position).addScaledVector(u, -HIP - s.agl), u, Math.max(0, -v.dot(u)));
    }
  }

  /** Place the hero (LOCAL centre) and reset the interpolation. */
  place(pos: THREE.Vector3, vel: THREE.Vector3 | null, air: boolean): void {
    const s = this.state;
    s.position.copy(pos);
    s.velocity.copy(vel ?? _d.set(0, 0, 0));
    s.mode = air ? 'air' : 'ground';
    this.grounded = !air && !this.upOn; // ASK-T2-mxrcnaro: on a planet the next step settles the feet along up
    this.prev.copy(pos);
    this.curr.copy(pos);
    this.holdUp = 0;
    this.jumped = false;
    this.tumble = 0;
    this.fallT = 0;
    this.thru.fill(-1);
    s.dash = 0;
    s.speed = s.velocity.length();
    if (!air && !this.upOn) {
      const g = this.supportAt(pos.x, pos.y - HIP, pos.z);
      this.support = g;
      s.position.y = g + HIP;
      this.prev.y = this.curr.y = s.position.y;
    }
  }

  shift(dx: number, dz: number): void {
    const s = this.state;
    s.position.x -= dx;
    s.position.z -= dz;
    this.prev.x -= dx;
    this.prev.z -= dz;
    this.curr.x -= dx;
    this.curr.z -= dz;
    this.ap.target.x -= dx;
    this.ap.target.z -= dz;
    this.ev.landAt.x -= dx;
    this.ev.landAt.z -= dz;
    this.ev.takeoffAt.x -= dx;
    this.ev.takeoffAt.z -= dz;
  }

  /** Analytic ground (city / terrain / decks) + water: the floor the hero can stand / land on (feet height). */
  floorAt(x: number, z: number, nearY?: number): number {
    const w = this.ctx.world;
    let g = 0;
    try {
      g = nearY !== undefined && w.groundHeightNear ? w.groundHeightNear(x, nearY, z) : w.groundHeightAt(x, z);
    } catch {
      g = 0;
    }
    if (!Number.isFinite(g)) g = 0;
    return VOID_HOOK.ground(g, x, z); // T2 hook (T2-N16-b): no floor inside a void
  }

  /** Water surface at x/z (NaN = no water). */
  waterAt(x: number, z: number): number {
    if (VOID_HOOK.n > 0 && VOID_HOOK.insideLocal(x, z)) return NaN; // T2 hook (T2-N16-b)
    try {
      const w = this.ctx.terrain?.waterAt?.(x, z);
      return w === null || w === undefined || !Number.isFinite(w) ? NaN : w;
    } catch {
      return NaN;
    }
  }

  /** Metres from the feet down to the first collider (roof, deck) within max, Infinity = none. */
  private probeDown(max: number): number {
    const world = this.ctx.physics.world;
    if (!world) return Infinity;
    const p = this.state.position;
    _ray.origin.x = p.x;
    _ray.origin.y = p.y - HIP;
    _ray.origin.z = p.z;
    try {
      const hit = world.castRay(_ray, max, true, undefined, this.rayGroups, undefined, undefined, this.keep);
      return hit ? hit.timeOfImpact : Infinity;
    } catch {
      return Infinity;
    }
  }

  /** Feet support: the analytic ground, raised by a collider (roof, deck, car) found by one ray down. */
  supportAt(x: number, feetY: number, z: number): number {
    let g = this.floorAt(x, z, feetY);
    const world = this.ctx.physics.world;
    if (world) {
      _ray.origin.x = x;
      _ray.origin.y = feetY + 1.4;
      _ray.origin.z = z;
      try {
        const hit = world.castRay(_ray, 3.2, true, undefined, this.rayGroups, undefined, undefined, this.keep);
        if (hit) {
          const y = feetY + 1.4 - hit.timeOfImpact;
          if (y > g) g = y;
        }
      } catch {
        /* world rebuilt */
      }
    }
    const w = this.waterAt(x, z);
    if (w === w && w > g) g = w;
    // T8-N07-b: the tide's pile holds him up (people lift you onto the hands from within the pile)
    const cr = this.carrier;
    if (cr && this.tumble <= 0 && cr(x, z, feetY, _carry) && _carry.y > g - 0.05 && feetY < _carry.y + 1.2) {
      g = _carry.y;
      this.carryHit = true;
      this.carVX = _carry.vx;
      this.carVZ = _carry.vz;
    }
    return g;
  }

  /** One fixed step. `intent` is ignored while the autopilot flies or a tumble runs. */
  step(dt: number, intent: HeroIntent, scale: number): void {
    const s = this.state;
    const ev = this.ev;
    ev.landed = false;
    ev.smashes = 0;
    ev.tookOff = false;
    ev.bump = 0;
    ev.water = NaN;
    this.casts = 0;
    for (let i = 0; i < 8; i++) {
      if (this.thru[i] < 0) continue;
      this.thruT[i] -= dt;
      if (this.thruT[i] <= 0) this.thru[i] = -1;
    }
    this.prev.copy(s.position);
    if (s.landT < 9) s.landT += dt;
    if (this.tumble > 0) this.tumble = Math.max(0, this.tumble - dt);
    if (this.external) {
      this.carried = false;
      // H05 riding: the power writes the pose after the physics step (setPose); keep the flags coherent
      s.speed = s.velocity.length();
      s.supersonic = s.speed > 343;
      s.dash = 0;
      this.curr.copy(s.position);
      ev.tookOff = false;
      this.toPending = false;
      return;
    }
    if (this.od.on && s.mode === 'ground' && this.tumble <= 0) this.takeOff(4);
    if (this.upOn) {
      // ASK-T2-mxrcnaro: on a pocket planet (no analytic ground, no ceiling: orbits are allowed)
      this.carried = false;
      this.transport();
      this.syncAim();
      if (s.mode === 'ground') this.stepPlanetGround(dt, intent, scale);
      else this.stepPlanetAir(dt, intent, scale);
    } else if (s.mode === 'ground') this.stepGround(dt, intent, scale);
    else {
      this.carried = false;
      this.stepAir(dt, intent, scale);
    }
    // ceiling (absolute y = local y: the origin never shifts vertically)
    if (!this.upOn && s.position.y > HERO.ceiling) {
      s.position.y = HERO.ceiling;
      if (s.velocity.y > 0) s.velocity.y = 0;
    }
    s.speed = s.velocity.length();
    s.supersonic = s.speed > 343;
    this.curr.copy(s.position);
    ev.tookOff = this.toPending;
    this.toPending = false;
  }

  // ───────────────────────────── on foot ─────────────────────────────
  private stepGround(dt: number, it: HeroIntent, scale: number): void {
    const s = this.state;
    const v = s.velocity;
    const live = this.tumble <= 0;
    // move relative to the look yaw
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    let mx = 0, mz = 0;
    if (live) {
      mx = fx * it.moveY - fz * it.moveX;
      mz = fz * it.moveY + fx * it.moveX;
    }
    const ml = len2(mx, mz);
    if (ml > 1) {
      mx /= ml;
      mz /= ml;
    }
    const top = (it.boost ? HERO.run : HERO.walk) * Math.max(1, Math.sqrt(scale));
    const tx = mx * top, tz = mz * top;
    const a = HERO.groundAccel * dt * (this.grounded ? 1 : 0.35);
    v.x += clampAbs(tx - v.x, a);
    v.z += clampAbs(tz - v.z, a);
    if (ml > 0.1) this.bodyYaw = turnToward(this.bodyYaw, Math.atan2(mx, mz), 12 * dt);
    // jump / take-off
    if (live && it.jumpPress && this.grounded) {
      v.y = HERO.jump;
      this.grounded = false;
      this.jumped = true;
      this.holdUp = 0;
    }
    if (it.jumpHeld && this.jumped) {
      this.holdUp += dt;
      if (this.holdUp >= HERO.takeoffHold) {
        this.takeOff(HERO.takeoffSpeed);
        return;
      }
    } else this.jumped = false;
    // ASK-T2 (world tilt): gravity along CONFIG.physics.gravityDir. Kestrel's footing holds against a tilt his ground
    // accel can fight; past ~78° (or upside down) his feet lose the ground: he skids / falls "up", then hovers (fallT).
    const gd = gravityDir();
    const unglue = gd.y > -0.2;
    if (unglue) this.grounded = false;
    if (!this.grounded) {
      v.x += GRAV * gd.x * dt;
      v.y += GRAV * gd.y * dt;
      v.z += GRAV * gd.z * dt;
    } else if (gd.y > -0.99999) {
      v.x += GRAV * gd.x * dt;
      v.z += GRAV * gd.z * dt;
    }
    // move (sweep: walls slide), then find the support under the feet
    _disp.copy(v).multiplyScalar(dt);
    if (this.carried) {
      // T8-N07-b: riding the tide: the hands under him carry him along with the crowd's flow
      _disp.x += this.carVX * dt;
      _disp.z += this.carVZ * dt;
    }
    this.sweep(_disp, false);
    const feet = s.position.y - HIP;
    this.carryHit = false;
    let sup = this.supportAt(s.position.x, feet, s.position.z);
    this.carried = this.carryHit;
    // lifted up onto the pile at ≤ 6 m/s (not a snap)
    if (this.carried && sup - feet > 0.3) sup = feet + Math.min(sup - feet, 6 * dt);
    this.support = sup;
    if (feet <= sup + 0.05 && v.y <= 0.5) {
      if (sup - feet > 0.75 && !this.carried) {
        // a step too tall to climb up from the move: it is a wall, back out horizontally
        s.position.x = this.prev.x;
        s.position.z = this.prev.z;
        v.x = v.z = 0;
      } else {
        const impact = -v.y;
        s.position.y = sup + HIP;
        if (!this.grounded && impact > 2) this.touch(impact, s.position, UP);
        v.y = 0;
        if (unglue) this.fallT += dt; // skidding along the tilted ground
        else {
          this.grounded = true;
          this.fallT = 0;
        }
      }
    } else if (this.grounded && feet - sup < 0.45 && v.y <= 0.5) {
      // walking down a slope / off a kerb: stay glued
      s.position.y = sup + HIP;
      v.y = 0;
    } else {
      this.grounded = false;
      this.fallT += dt;
    }
    s.agl = Math.max(0, s.position.y - HIP - sup);
    // a long fall on foot: Kestrel catches himself (hover) unless he wants the landing (down held)
    if (!this.grounded && this.fallT > 1.1 && it.down < 0.5 && -v.y < HERO.landSpeed) this.toAir();
  }

  /** From the ground into the sky with a crack (dust ring: the system reads ev.tookOff). */
  takeOff(up: number): void {
    const s = this.state;
    s.mode = 'air';
    this.grounded = false;
    this.jumped = false;
    this.holdUp = 0;
    this.toPending = true;
    if (this.upOn) {
      // ASK-T2-mxrcnaro: off the sphere along its up
      const u = this.upV, vn = s.velocity.dot(u);
      if (vn < up) s.velocity.addScaledVector(u, up - vn);
      this.ev.takeoffAt.copy(s.position).addScaledVector(u, -HIP);
      return;
    }
    s.velocity.y = Math.max(s.velocity.y, up);
    this.ev.takeoffAt.set(s.position.x, this.support, s.position.z);
  }

  toAir(): void {
    this.state.mode = 'air';
    this.grounded = false;
    this.jumped = false;
  }

  toGround(): void {
    const s = this.state;
    s.mode = 'ground';
    this.fallT = 0;
    s.dash = 0;
  }

  // ───────────────────────────── flying ─────────────────────────────
  private stepAir(dt: number, it: HeroIntent, scale: number): void {
    const s = this.state;
    const v = s.velocity;
    const ap = this.ap;
    if (s.dash > 0) s.dash = Math.max(0, s.dash - dt);
    // desired direction + speed
    let want = 0;
    _d.set(0, 0, 0);
    if (this.tumble > 0) {
      v.y -= 9.81 * dt * 0.5;
    } else if (ap.on) {
      want = this.autopilot(dt, _d);
    } else {
      const cp = Math.cos(s.pitch);
      _f.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
      _r.set(-Math.cos(s.yaw), 0, Math.sin(s.yaw));
      _d.addScaledVector(_f, it.moveY).addScaledVector(_r, it.moveX);
      _d.y += it.up - it.down;
      const l = _d.length();
      if (l > 1e-3) {
        _d.multiplyScalar(1 / l);
        want = (s.dash > 0 ? HERO.dash : it.boost ? HERO.boost : HERO.cruise) * scale * Math.min(1, l);
      }
      if (s.dash > 0 && l <= 1e-3) {
        // a dash with no stick goes where you look
        _d.copy(_f);
        want = HERO.dash * scale;
      }
      // Ctrl / DOWN near the ground eases you down onto it (dives with W or Q make the craters)
      if (it.down > 0.5 && it.moveY <= 0 && s.dash <= 0 && s.agl < 30) want = Math.min(want, 5 + s.agl * 1.1);
    }
    s.boosting = want > HERO.cruise * scale * 1.05;
    this.downHeld = it.down > 0.5 && this.tumble <= 0;
    if (this.od.on && this.tumble <= 0 && !ap.on) this.overdrive(dt);
    else if (this.tumble <= 0) this.steer(dt, _d, want, scale);
    // over water: a hover floor (no swimming); landing on ground happens in the sweep / samples
    _disp.copy(v).add(this.drift).multiplyScalar(dt);
    this.sweep(_disp, true);
    this.groundSamples(dt);
    // soft landing: Ctrl / DOWN near the ground (or the autopilot's land) with little speed
    const floor = this.floorUnder();
    s.agl = Math.max(0, s.position.y - HIP - floor);
    // roofs / decks / bridges under a slow hero (10 Hz probe, 200 m): the height over what he would land on
    if (s.speed < 60) {
      if (--this.probeN <= 0) {
        this.probeN = 6;
        this.probeAgl = this.probeDown(200);
      }
      if (this.probeAgl < s.agl) s.agl = this.probeAgl;
    } else this.probeN = 0;
    if (s.mode === 'air' && s.agl < 2.2 && (it.down > 0.5 || (ap.on && ap.land)) && s.speed < HERO.landSpeed + 5 && this.ev.water !== this.ev.water) {
      this.land(_p.set(s.position.x, s.position.y - HIP - s.agl, s.position.z), UP, Math.max(0, -v.y));
    }
  }

  /** Rotate the velocity toward d (turn-rate limited at speed), speed toward want (accel / brake). */
  private steer(dt: number, d: THREE.Vector3, want: number, scale: number): void {
    const v = this.state.velocity;
    const sp = v.length();
    if (want > this.limitSpeed) want = this.limitSpeed;
    const up = want > sp;
    const acc = (up ? HERO.accel * (this.state.dash > 0 ? 5 : this.state.boosting ? 1.6 : 1) : HERO.brake) * Math.max(1, scale);
    const nsp = sp + clampAbs(want - sp, acc * dt);
    if (want <= 0.01 || d.lengthSq() < 0.5) {
      if (sp > 1e-3) v.multiplyScalar(Math.max(0, nsp) / sp);
      else v.set(0, 0, 0);
      return;
    }
    if (sp < 3) {
      v.copy(d).multiplyScalar(Math.max(nsp, 0));
      return;
    }
    _u.copy(v).multiplyScalar(1 / sp);
    const k = smooth01((sp - 120) / 80);
    const rate = Math.min(HERO.turnSlow + (HERO.turnFast - HERO.turnSlow) * k, this.limitTurn) * DEG;
    rotateToward(_u, d, rate * dt);
    v.copy(_u).multiplyScalar(nsp);
  }

  /** H08 overdrive: level flight along the look yaw (turn-limited), speed toward od.speed, the height glued to the floor. */
  private overdrive(dt: number): void {
    const s = this.state;
    const v = s.velocity;
    const od = this.od;
    const p = s.position;
    const hs = len2(v.x, v.z);
    let hd = hs > 3 ? Math.atan2(v.x, v.z) : s.yaw;
    let dy = s.yaw - hd;
    while (dy > Math.PI) dy -= Math.PI * 2;
    while (dy < -Math.PI) dy += Math.PI * 2;
    const mt = Math.min(od.turn, this.limitTurn) * DEG * dt;
    hd += dy > mt ? mt : dy < -mt ? -mt : dy;
    const top = Math.min(od.speed, this.limitSpeed);
    const nsp = Math.max(0, hs + clampAbs(top - hs, (top > hs ? od.accel : HERO.brake * 2) * dt));
    const sx = Math.sin(hd), sz = Math.cos(hd);
    v.x = sx * nsp;
    v.z = sz * nsp;
    // follow the floor: the higher of here and 0.15 s ahead (hills come at you fast), water counts
    const la = Math.max(6, nsp * 0.15);
    let g = this.floorAt(p.x, p.z);
    const ga = this.floorAt(p.x + sx * la, p.z + sz * la);
    if (ga > g) g = ga;
    const w = this.waterAt(p.x, p.z);
    if (w === w && w > g) g = w;
    const ty = g + Math.max(1, od.agl) + HIP;
    const lim = 10 + nsp * 0.45;
    const vy = (ty - p.y) * 7;
    v.y = vy > lim ? lim : vy < -lim ? -lim : vy;
    s.boosting = true;
  }

  /** Autopilot desired direction (out) and speed. */
  private autopilot(dt: number, out: THREE.Vector3): number {
    const s = this.state;
    const ap = this.ap;
    if (ap.land) {
      if (this.upOn) out.copy(this.upV).negate();
      else out.set(0, -1, 0);
      return ap.speed;
    }
    if (ap.hasTarget) {
      _q.subVectors(ap.target, s.position);
      if (ap.agl >= 0 && !this.upOn) {
        // cruise at a height over the ground under you, dive at the end
        const horiz = len2(_q.x, _q.z);
        const gy = this.floorAt(s.position.x, s.position.z) + ap.agl + HIP;
        const end = Math.max(ap.arriveR * 2, s.speed * 1.2);
        if (horiz > end) _q.y = (gy - s.position.y) * 2 + 0.0001;
      }
      const dist = _q.length();
      if (dist < ap.arriveR) {
        const cb = ap.onArrive;
        ap.on = false;
        ap.onArrive = null;
        cb?.();
        out.set(0, 0, 0);
        return 0;
      }
      out.copy(_q).multiplyScalar(1 / dist);
      if (ap.brake === false) return ap.speed;
      // brake to arrive: v² = 2 a d
      const brakeV = Math.sqrt(2 * HERO.brake * 1.5 * Math.max(0, dist - ap.arriveR * 0.5));
      return Math.min(ap.speed, Math.max(8, brakeV));
    }
    out.copy(ap.dir);
    if (this.upOn) {
      // ASK-T2-mxrcnaro: a heading on a sphere = a great circle (the direction kept tangent), holding the agl asked
      const u = this.upV;
      out.addScaledVector(u, -out.dot(u));
      if (out.lengthSq() < 1e-6) out.copy(this.fzV);
      out.normalize();
      ap.dir.copy(out);
      if (ap.agl >= 0) out.addScaledVector(u, clampAbs((ap.agl - s.agl) / Math.max(20, s.speed * 1.5), 0.6)).normalize();
      return ap.speed;
    }
    if (ap.agl >= 0 && !this.upOn) {
      const gy = this.floorAt(s.position.x, s.position.z) + ap.agl + HIP;
      out.y = clampAbs((gy - s.position.y) / Math.max(20, s.speed * 1.5), 0.6);
      out.normalize();
    }
    void dt;
    return ap.speed;
  }

  /** The floor (feet) under the hero now: analytic ground or water. */
  floorUnder(): number {
    const p = this.state.position;
    const g = this.floorAt(p.x, p.z, p.y - HIP);
    const w = this.waterAt(p.x, p.z);
    this.ev.water = w === w && w > g ? w : NaN;
    return w === w && w > g ? w : g;
  }

  /**
   * Analytic anti-tunnelling: the ground / water under every 8 m of this step's path. Below it: a landing when the
   * hero dives into it faster than landSpeed (crater), else he rides over it (skims hills, never sinks).
   */
  private groundSamples(dt: number): void {
    const s = this.state;
    if (s.mode !== 'air') return;
    const p = s.position;
    const v = s.velocity;
    const dist = s.speed * dt;
    const n = Math.min(8, Math.max(1, Math.ceil(dist / 8)));
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      // samples between the previous and the new position (the sweep already moved p)
      const x = this.prev.x + (p.x - this.prev.x) * t;
      const y = this.prev.y + (p.y - this.prev.y) * t;
      const z = this.prev.z + (p.z - this.prev.z) * t;
      let g = this.floorAt(x, z);
      const w = this.waterAt(x, z);
      const water = w === w && w > g;
      if (water) g = w;
      const feet = y - HIP * 0.6;
      if (feet >= g) continue;
      // contact: surface normal from two more height samples
      if (water) _n.set(0, 1, 0);
      else {
        const gx = this.floorAt(x + 1.5, z), gz = this.floorAt(x, z + 1.5);
        _n.set(-(gx - g) / 1.5, 1, -(gz - g) / 1.5).normalize();
      }
      const into = -(v.x * _n.x + v.y * _n.y + v.z * _n.z);
      p.set(x, g + HIP * 0.6 + 0.02, z);
      if (water) {
        this.ev.water = w;
        if (into > HERO.landSpeed && !this.od.on) {
          // a splash-down: stop on the surface and hover (no swimming)
          this.ev.landed = true;
          this.ev.landSpeed = into;
          this.ev.landAt.set(x, w, z);
          this.ev.landNormal.set(0, 1, 0);
          v.multiplyScalar(0.15);
          v.y = Math.max(v.y, 2);
        } else if (v.y < 0) v.y = 0;
        p.y = w + HIP + 0.4;
        return;
      }
      if (into > HERO.landSpeed && !this.od.on) {
        this.land(_p.set(x, g, z), _n, into);
        return;
      }
      // skim: slide along the slope
      if (into > 0) v.addScaledVector(_n, into);
      return;
    }
  }

  /** Touch down: feet at `at`, velocity gone, mode ground. ev carries the impact for the effects. */
  land(at: THREE.Vector3, n: THREE.Vector3, speed: number): void {
    const s = this.state;
    if (this.upOn) s.position.copy(at).addScaledVector(this.upV, HIP); // ASK-T2-mxrcnaro
    else s.position.set(at.x, at.y + HIP, at.z);
    s.velocity.set(0, 0, 0);
    s.dash = 0;
    this.toGround();
    this.grounded = true;
    this.support = at.y;
    this.ap.on = false;
    this.ap.land = false;
    this.touch(speed, at, n);
  }

  private touch(speed: number, at: THREE.Vector3, n: THREE.Vector3): void {
    const ev = this.ev;
    ev.landed = true;
    ev.landSpeed = speed;
    ev.landAt.copy(at);
    if (!this.upOn && Math.abs(ev.landAt.y - (this.state.position.y - HIP)) > 2) ev.landAt.y = this.state.position.y - HIP;
    ev.landNormal.copy(n);
    if (speed > HERO.landSpeed) this.state.landT = 0;
  }

  /**
   * Move by disp with up to 3 ball sweeps. air: fast hits on anything but the ground smash through (recorded in ev,
   * 70 % speed kept, the collider ignored while inside it); ground-ish hits faster than landSpeed land; the rest
   * slides along the surface.
   */
  private sweep(disp: THREE.Vector3, air: boolean): void {
    const s = this.state;
    const p = s.position;
    const v = s.velocity;
    const world = this.ctx.physics.world;
    const len = disp.length();
    if (!world || len < 1e-5) {
      p.add(disp);
      return;
    }
    const r = HERO.radius;
    if (!this.ball) this.ball = new RAPIER.Ball(r);
    else if (this.ball.radius !== r) this.ball.radius = r;
    let remaining = 1;
    for (let iter = 0; iter < 3 && remaining > 1e-4; iter++) {
      _pos.x = p.x;
      _pos.y = p.y;
      _pos.z = p.z;
      _vel.x = disp.x * remaining;
      _vel.y = disp.y * remaining;
      _vel.z = disp.z * remaining;
      let hit: RAPIER_T.ColliderShapeCastHit | null = null;
      this.casts++;
      try {
        hit = world.castShape(_pos, _rot, _vel, this.ball, 0, 1, false, undefined, this.sweepGroups, undefined, undefined, this.keep);
      } catch {
        hit = null;
      }
      if (!hit) {
        p.x += _vel.x;
        p.y += _vel.y;
        p.z += _vel.z;
        return;
      }
      const toi = Math.max(0, Math.min(1, hit.time_of_impact));
      const nn = hit.normal1;
      const nl = len3(nn.x, nn.y, nn.z);
      if (!(nl > 1e-4)) {
        p.x += _vel.x;
        p.y += _vel.y;
        p.z += _vel.z;
        return;
      }
      _n.set(nn.x / nl, nn.y / nl, nn.z / nl);
      const handle = hit.collider.handle;
      const tag = this.ctx.physics.tagOf(handle);
      const kind = tag?.kind;
      const ny = this.upOn ? _n.dot(this.upV) : _n.y; // ASK-T2-mxrcnaro: "up-facing" on a sphere = along its up
      const groundish = kind === 'ground' || kind === 'road' || (ny > 0.75 && kind !== 'parkedCar' && kind !== 'plane' && kind !== 'wreck');
      const speed = v.length();
      const into = -(v.x * _n.x + v.y * _n.y + v.z * _n.z);
      // move to the contact (a hair before it)
      const adv = Math.max(0, toi - 0.02 / Math.max(1e-3, len * remaining));
      p.x += _vel.x * adv;
      p.y += _vel.y * adv;
      p.z += _vel.z * adv;
      remaining *= 1 - toi;
      if (air && !groundish && speed >= HERO.smashSpeed) {
        // SMASH THROUGH: record it, keep 70 %, ignore this collider while the ball is inside
        const k = this.ev.smashes;
        if (k < 4) {
          this.ev.smashAt[k].set(hit.witness1.x, hit.witness1.y, hit.witness1.z);
          this.ev.smashN[k].copy(_n);
          this.ev.smashCol[k] = handle;
          this.ev.smashes = k + 1;
        }
        this.addThrough(handle);
        v.multiplyScalar(HERO.keepSpeed);
        disp.multiplyScalar(HERO.keepSpeed);
        continue;
      }
      if (air && groundish && into > HERO.landSpeed) {
        this.land(_p.set(hit.witness1.x, hit.witness1.y, hit.witness1.z), _n, into);
        return;
      }
      // slide: drop the motion into the surface
      if (into > 0) {
        v.addScaledVector(_n, into);
        if (into > 4) this.ev.bump = Math.max(this.ev.bump, into);
      }
      const dn = disp.x * _n.x + disp.y * _n.y + disp.z * _n.z;
      if (dn < 0) disp.addScaledVector(_n, -dn);
      // a hair of separation along the normal (never sticks)
      p.addScaledVector(_n, 0.005);
      // easing down onto a roof / deck / road (Ctrl held, or the autopilot's land): stand on it
      if (air && groundish && ny > 0.75 && speed < HERO.landSpeed + 5 && (this.downHeld || (this.ap.on && this.ap.land))) {
        this.land(_p.set(hit.witness1.x, hit.witness1.y, hit.witness1.z), _n, into);
        return;
      }
    }
  }

  private addThrough(h: number): void {
    let slot = 0;
    let best = Infinity;
    for (let i = 0; i < 8; i++) {
      if (this.thru[i] === h || this.thru[i] < 0) {
        slot = i;
        break;
      }
      if (this.thruT[i] < best) {
        best = this.thruT[i];
        slot = i;
      }
    }
    this.thru[slot] = h;
    this.thruT[slot] = HERO.throughS;
  }
}

// ───────────────────────────── math helpers (allocation-free) ─────────────────────────────
export function clampAbs(x: number, m: number): number {
  return x > m ? m : x < -m ? -m : x;
}

export function smooth01(x: number): number {
  const t = x < 0 ? 0 : x > 1 ? 1 : x;
  return t * t * (3 - 2 * t);
}

/** Shortest-way yaw approach by at most `step` rad. */
export function turnToward(a: number, b: number, step: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  if (Math.abs(d) <= step) return b;
  return a + Math.sign(d) * step;
}

/** Rotate unit vector u toward unit vector d by at most `max` rad (in place). */
export function rotateToward(u: THREE.Vector3, d: THREE.Vector3, max: number): void {
  const c = THREE.MathUtils.clamp(u.dot(d), -1, 1);
  const ang = Math.acos(c);
  if (ang <= max || ang < 1e-5) {
    u.copy(d);
    return;
  }
  _ax.crossVectors(u, d);
  let al = _ax.length();
  if (al < 1e-6) {
    // opposite: turn about up (or x when flying vertically)
    _ax.set(0, 1, 0);
    if (Math.abs(u.y) > 0.9) _ax.set(1, 0, 0);
    _ax.crossVectors(u, _ax);
    al = _ax.length();
  }
  _ax.multiplyScalar(1 / al);
  u.applyAxisAngle(_ax, max).normalize();
}

/** The gravity the arcade world uses (for falling things the hero throws). */
export const worldGravity = (): number => CONFIG.physics.gravity;
