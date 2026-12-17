import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { PlaneTypeId } from '../../plane/types';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import { naturalHeightAbs, skyGround } from '../../missiles/ground';
import { playerAt, surfaceAt } from '../airstrikes/util';
import { len2, len3 } from '../../core/math';
import { FCFG } from './config';
import { formationSlots, slotExtent, type FormationShape, type Slot } from './shapes';
import { followCtrl, PoseHistory, type Follower } from './Follower';

/**
 * Y11 · JUMBO FORMATION. N sky planes (P04 `skyTraffic.adopt` + `pin` + `control`) hold the slots of a shape around a
 * VIRTUAL leader this system flies itself (ABSOLUTE state, stepped in fixedUpdate BEFORE AirTraffic's loop, so every
 * follower reads this step's pose). The leader jet is just the follower of slot 0: shoot it down and the formation flies
 * on. `breakDist` m from the target the formation BREAKS: every plane gets its own aim point over the target footprint
 * (topology kept: no crossing paths) and an impact time (leader first, `gapS` apart) and dives at it; the impact = a
 * total breakup within the crash budget (the `full` nearest the camera get fullCap wreck bodies, the rest cheapCap).
 * Flyby: no dives, it passes `flybyH` m over the target and leaves. LEAD IT: you board the leader, the wingmen hold
 * their slots around YOUR plane (lagged `leadLag` s). Domino: fireballs inside the formation damage the neighbours.
 */

export type FormationType = 'jumbo' | 'airliner' | 'mix' | 'jets';
export type FPhase = 'inbound' | 'dive' | 'flyby' | 'lead' | 'leave' | 'done';

export interface FormationOpts {
  /** ABSOLUTE target point + its display name. */
  tx: number;
  tz: number;
  name: string;
  n?: number;
  type?: FormationType;
  shape?: FormationShape;
  /** Aim height (absolute y) when known (a tower roof), else the tallest of aimAt / the surface. */
  ty?: number | null;
  /** Target footprint radius (m). */
  radius?: number;
  /** The target is you (live: the aim follows you until the break). */
  me?: boolean;
  inS?: number;
  alt?: 'low' | 'high' | 'normal';
  /** Compass heading of the formation's flight (deg, 0 = north); null = the bearing with the lowest terrain. */
  heading?: number | null;
  flyby?: boolean;
}

/** Member states: 0 waiting for its adopt slice · 1 in formation · 2 diving · 3 done (impact, shot down, gone). */
interface Member {
  i: number;
  id: number;
  type: PlaneTypeId;
  slot: Slot;
  f: Follower;
  dive: SkyCtrl;
  state: 0 | 1 | 2 | 3;
  rank: number;
  aimAx: number;
  aimAy: number;
  aimAz: number;
  tImp: number;
  /** The dive reached its aim / the ground: the crash runs in update (never inside AirTraffic's fixed loop). */
  due: boolean;
  checkT: number;
  /** Wreck body cap given to the breakup (fullCap / cheapCap). */
  cap: number;
  /** Mid-formation hit: its own fireball at this formation time (domino), −1 = none. */
  boomAt: number;
}

export interface Formation {
  id: number;
  name: string;
  n: number;
  type: FormationType;
  shape: FormationShape;
  tx: number;
  tz: number;
  ty: number;
  tr: number;
  me: boolean;
  flyby: boolean;
  /** Unit flight direction (x, z) and its compass heading (deg). */
  hx: number;
  hz: number;
  heading: number;
  speed: number;
  cruiseY: number;
  passY: number;
  /** Virtual leader: ABSOLUTE x / z, y, yaw, bank, vy; terrain floor (refreshed 4 Hz). */
  lx: number;
  ly: number;
  lz: number;
  yaw: number;
  bank: number;
  vy: number;
  floorY: number;
  floorT: number;
  /** The leader pose the followers read (LOCAL, rewritten every fixed step). */
  readonly pose: { pos: THREE.Vector3; quat: THREE.Quaternion; vel: THREE.Vector3 };
  phase: FPhase;
  t: number;
  tBreak: number;
  tFirstImpact: number;
  tLastImpact: number;
  /** Planned impact of the leader (formation time), for the cameras. */
  tPlan: number;
  members: Member[];
  extent: { r: number; b: number; u: number };
  /** Impacts on the target + their distances from its centre (m); members lost otherwise (shot / domino). */
  impacts: number;
  dist: number[];
  lost: number;
  fullUsed: number;
  /** Lead mode: the worst slot error of the last 10 s (m) and the history of your plane. */
  leadErr: number;
  leadErrT: number;
  hist: PoseHistory | null;
  /** Flyby: closest pass over the target (m above it, horizontal miss of the leader), passed yet. */
  passMinH: number;
  passed: boolean;
  leaveT: number;
  budgetT: number;
  over: boolean;
}

/** Wing spans (m) for the slot spacing (CONFIG.planes has no span: the models' dims, rounded). */
const SPAN: Partial<Record<PlaneTypeId, number>> = { jumbo: 65, airliner: 36, viper: 11, hammerhead: 13, wraith: 14 };

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Vector3();
const _me = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _t: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _z: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const DEG = Math.PI / 180;
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

interface Boom {
  x: number;
  y: number;
  z: number;
  r: number;
}

export class JumboFormations {
  readonly list: Formation[] = [];
  last: Formation | null = null;
  private seq = 0;
  /** Formations called / planes crashed since boot (agent state). */
  called = 0;
  crashed = 0;
  private booms: Boom[] = [];
  private offs: (() => void)[] = [];
  /** Formation events for the camera. */
  onEvent: ((kind: 'start' | 'break' | 'impact' | 'pass' | 'lead' | 'end', f: Formation) => void) | null = null;

  constructor(private ctx: GameContext) {}

  init(): void {
    this.offs.push(
      // domino: fireballs near a formation (queued: never damage inside the breakup's own emit)
      this.ctx.events.on('planeExplosion', (e) => {
        if (!this.list.length || e.replay || this.booms.length >= 16) return;
        const off = this.ctx.origin.offset;
        this.booms.push({ x: e.position.x + off.x, y: e.position.y, z: e.position.z + off.z, r: e.radius });
      }),
    );
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.cancel(true);
  }

  get active(): number {
    return this.list.length;
  }

  // ───────────────────────────── calling one ─────────────────────────────
  call(o: FormationOpts): string {
    const { ctx } = this;
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: sky traffic is off (the formation is made of P04 sky planes)';
    if (this.list.length >= FCFG.maxActive) return `error: ${FCFG.maxActive} formations are already in the air (formation cancel)`;
    const q = ctx.quality.level as string;
    const qn = q === 'low' ? FCFG.count.low : q === 'medium' ? FCFG.count.medium : FCFG.count.high;
    const n = THREE.MathUtils.clamp(Math.round(o.n ?? qn), 1, FCFG.count.max);
    const type = o.type ?? 'jumbo';
    const shape = o.shape ?? 'wall';
    const jets = type === 'jets';
    const off = ctx.origin.offset;
    // the target: ground / tower roof
    const tlx = o.tx - off.x, tlz = o.tz - off.z;
    const ground = surfaceAt(ctx, tlx, tlz);
    const roof = ctx.commands.aimAt?.(o.tx, o.tz) ?? null;
    const ty = o.ty ?? Math.max(ground, roof ?? ground);
    const tr = Math.max(FCFG.minR, o.radius ?? FCFG.minR);
    // speed + distance from the arrival time
    const inS = THREE.MathUtils.clamp(o.inS ?? FCFG.inS, 10, 120);
    const vMax = jets ? FCFG.jetSpeed : FCFG.maxSpeed;
    const speed = THREE.MathUtils.clamp(FCFG.spawnDist / inS, FCFG.minSpeed, vMax);
    const D = THREE.MathUtils.clamp(speed * inS, FCFG.minDist, FCFG.maxDist);
    // the heading: given, else the bearing with the lowest terrain (a little preference for coming from in front of
    // the camera: you see them arrive)
    let hdg: number;
    if (o.heading != null && Number.isFinite(o.heading)) hdg = ((o.heading % 360) + 360) % 360;
    else hdg = this.bestHeading(o.tx, o.tz, D);
    const hx = Math.sin(hdg * DEG), hz = -Math.cos(hdg * DEG);
    const agl = o.alt === 'low' ? FCFG.aglLow : o.alt === 'high' ? FCFG.aglHigh : FCFG.agl;
    const cruiseY = ty + agl;
    let passY = ty + FCFG.flybyH;
    if (o.me && playerAt(ctx, _me)) passY = _me.y + FCFG.flybyMe;
    // slots
    const lead: PlaneTypeId = jets ? 'viper' : type === 'airliner' ? 'airliner' : 'jumbo';
    const lat = (SPAN[lead] ?? 40) * FCFG.spanK;
    const slots = formationSlots(shape, n, lat, lat * FCFG.depthK, jets ? FCFG.rise * 0.3 : FCFG.rise);
    const sx = o.tx - hx * D, sz = o.tz - hz * D;
    const f: Formation = {
      id: ++this.seq, name: o.name, n, type, shape, tx: o.tx, tz: o.tz, ty, tr, me: !!o.me, flyby: !!o.flyby,
      hx, hz, heading: hdg, speed, cruiseY, passY,
      lx: sx, ly: cruiseY, lz: sz, yaw: Math.atan2(hx, hz), bank: 0, vy: 0, floorY: -1e9, floorT: 0,
      pose: { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), vel: new THREE.Vector3() },
      phase: o.flyby ? 'flyby' : 'inbound', t: 0, tBreak: -1, tFirstImpact: -1, tLastImpact: -1, tPlan: (D - FCFG.breakDist) / speed + FCFG.breakDist / (speed * 1.15),
      members: [], extent: slotExtent(slots), impacts: 0, dist: [], lost: 0, fullUsed: 0, leadErr: 0, leadErrT: 0, hist: null,
      passMinH: 1e9, passed: false, leaveT: 0, budgetT: 0, over: false,
    };
    // never start under the hills: the floor along the way
    f.floorY = this.floorAhead(f);
    f.ly = Math.max(f.cruiseY, f.floorY);
    this.writePose(f);
    for (let i = 0; i < slots.length; i++) {
      const mt: PlaneTypeId = jets ? 'viper' : type === 'mix' ? (i % 2 ? 'airliner' : 'jumbo') : lead;
      const m: Member = {
        i, id: -1, type: mt, slot: slots[i], f: followCtrl(() => (f.over ? null : f.pose), slots[i]), dive: null as unknown as SkyCtrl,
        state: 0, rank: i, aimAx: o.tx, aimAy: ty, aimAz: o.tz, tImp: 0, due: false, checkT: Math.random() * 0.25, cap: FCFG.cheapCap, boomAt: -1,
      };
      m.dive = (p, b, dt) => this.diveStep(f, m, p, b, dt);
      f.members.push(m);
    }
    this.list.push(f);
    this.last = f;
    this.called++;
    this.spawn(f);
    this.onEvent?.('start', f);
    const label = jets ? 'fighter jets' : type === 'mix' ? 'jumbos and airliners' : type === 'airliner' ? 'airliners' : 'jumbo jets';
    ctx.events.emit('toast', { text: `✈ ${n} ${label} inbound in ${shape === 'v' ? 'a giant V' : shape === 'line' ? 'line abreast' : `a ${shape}`} · ${o.flyby ? 'flyby over' : 'target:'} ${o.name}`, ms: 2800 });
    ctx.events.emit('formation.start', { id: f.id, n, name: o.name, flyby: f.flyby });
    const eta = o.flyby ? D / speed : f.tPlan;
    return `✈ formation #${f.id}: ${n} ${label} in ${shape} at ${o.name} · ${Math.round(D / 1000 * 10) / 10} km out on heading ${Math.round(hdg)}°, ${Math.round(speed * 3.6)} km/h, ${Math.round(f.ly - ty)} m over the target · ${o.flyby ? `passes ${Math.round(f.passY - ty)} m over it in ≈ ${Math.round(eta)} s` : `breaks ${FCFG.breakDist} m out, first impact in ≈ ${Math.round(eta)} s, one every ${FCFG.gapS} s`}`;
  }

  /** Compass heading (deg) of the approach with the lowest terrain along the last D m (12 bearings). */
  private bestHeading(tx: number, tz: number, D: number): number {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_d);
    const ch = len2(_d.x, _d.z) || 1;
    let best = 0, bestS = Infinity;
    for (let k = 0; k < 12; k++) {
      const hdg = k * 30;
      const hx = Math.sin(hdg * DEG), hz = -Math.cos(hdg * DEG);
      let m = 0;
      for (let s = 1; s <= 8; s++) {
        const d = (D * s) / 8;
        m = Math.max(m, naturalHeightAbs(tx - hx * d, tz - hz * d));
      }
      // coming toward the camera = flying against its look direction
      const facing = -(hx * _d.x + hz * _d.z) / ch;
      const score = m + 60 * (1 - facing);
      if (score < bestS) {
        bestS = score;
        best = hdg;
      }
    }
    return best;
  }

  /** Highest natural ground ahead of the virtual leader (+ clearance), absolute y. */
  private floorAhead(f: Formation): number {
    let m = 0;
    const L = FCFG.lookAhead;
    const hx = Math.sin(f.yaw), hz = Math.cos(f.yaw);
    for (let s = 0; s <= 5; s++) {
      const d = (L * s) / 5;
      m = Math.max(m, naturalHeightAbs(f.lx + hx * d, f.lz + hz * d));
    }
    return m + FCFG.clearance + f.extent.u;
  }

  /** One adopt per ctx.tasks slice (20 plane builds in one frame = a hitch). */
  private spawn(f: Formation): void {
    const sky = this.ctx.skyTraffic;
    if (!sky) return;
    let k = 0;
    this.ctx.tasks.enqueue('formation', () => {
      if (f.over) return true;
      const m = f.members[k++];
      if (!m) return true;
      if (f.phase === 'inbound' || f.phase === 'flyby') this.adopt(f, m);
      else m.state = 3;
      return k >= f.members.length;
    });
  }

  private adopt(f: Formation, m: Member): void {
    const sky = this.ctx.skyTraffic!;
    const P = f.pose;
    _p.set(-m.slot.r, m.slot.u, -m.slot.b).applyQuaternion(P.quat).add(P.pos);
    let id = -1;
    try {
      id = sky.adopt({ type: m.type, pos: _p, quat: P.quat, vel: P.vel });
    } catch (err) {
      console.error('[formation] adopt failed', err);
    }
    if (id < 0) {
      m.state = 3;
      f.lost++;
      return;
    }
    m.id = id;
    sky.pin(id, 900);
    if (!sky.control(id, m.f.fn)) {
      m.state = 3;
      f.lost++;
      return;
    }
    m.state = 1;
    const sp = sky.byId(id);
    if (sp) {
      sp.name = `${m.i === 0 ? 'Lead' : `#${m.i + 1}`} · formation on ${f.name}`;
      sp.yaw = f.yaw;
      sp.speed = f.speed;
      // landing lights blazing: the wall of lights you see first
      try {
        sp.visual.setLights({ nav: true, strobe: true, beacon: true, landing: m.type !== 'viper' });
      } catch {
        /* disposed */
      }
    }
  }

  // ───────────────────────────── fixed step (before AirTraffic) ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.list.length) return;
    for (const f of this.list) {
      if (f.over) continue;
      if (f.phase === 'lead') this.leadStep(f, dt);
      else this.leaderStep(f, dt);
    }
  }

  /** The virtual leader: toward the target (inbound / flyby before the pass), straight after it. */
  private leaderStep(f: Formation, dt: number): void {
    const dxT = f.tx - f.lx, dzT = f.tz - f.lz;
    const dist = len2(dxT, dzT);
    const along = (f.lx - f.tx) * f.hx + (f.lz - f.tz) * f.hz;
    let turn = 0;
    const homing = (f.phase === 'inbound' || f.phase === 'flyby') && along < -300;
    if (homing) {
      const err = wrap(Math.atan2(dxT, dzT) - f.yaw);
      const lim = FCFG.turnDeg * DEG;
      turn = THREE.MathUtils.clamp(err * 0.6, -lim, lim);
    }
    f.yaw += turn * dt;
    f.floorT -= dt;
    if (f.floorT <= 0) {
      f.floorT = 0.25;
      f.floorY = this.floorAhead(f);
    }
    let wantY = f.cruiseY;
    if (f.phase === 'leave') wantY = Math.max(f.ly, f.floorY);
    else if (f.flyby) {
      // down to the pass height over the last 3 km, climbing away 2 km after it
      const k = THREE.MathUtils.clamp(1 - (dist - 600) / 3000, 0, 1);
      wantY = THREE.MathUtils.lerp(f.cruiseY, f.passY, along < 0 ? k : 1);
      if (along > 2000) wantY = f.passY + Math.min(600, (along - 2000) * 0.2);
      if (along < -3200 || along > 2000) wantY = Math.max(wantY, f.floorY);
    } else if (dist > FCFG.breakDist) wantY = Math.max(wantY, f.floorY);
    const v = f.speed;
    f.vy = THREE.MathUtils.clamp((wantY - f.ly) * 0.4, -FCFG.climbMax, FCFG.climbMax);
    f.ly += f.vy * dt;
    f.lx += Math.sin(f.yaw) * v * dt;
    f.lz += Math.cos(f.yaw) * v * dt;
    const bankT = -Math.atan((turn * v) / 9.81);
    f.bank += (bankT - f.bank) * Math.min(1, dt * 1.2);
    this.writePose(f);
  }

  /** LEAD IT: the wingmen's leader = your plane, `leadLag` s ago, carried forward along its velocity then. */
  private leadStep(f: Formation, dt: number): void {
    const { ctx } = this;
    const P = ctx.planes;
    const h = f.hist;
    const flying = ctx.game.mode === 'plane' && P.active && P.state.phase === 'flying' && !P.state.damage.split;
    if (!h || !flying) return;
    const s = P.state;
    h.push(dt, s.position, s.quaternion, s.velocity);
    const lag = FCFG.leadLag;
    const o = h.sample(lag);
    if (!o) return;
    f.pose.pos.copy(o.pos).addScaledVector(o.vel, lag);
    f.pose.quat.copy(o.quat);
    f.pose.vel.copy(o.vel);
    // keep the virtual leader on you (a crash / exit hands the formation back to it)
    const off = ctx.origin.offset;
    f.lx = f.pose.pos.x + off.x;
    f.ly = f.pose.pos.y;
    f.lz = f.pose.pos.z + off.z;
    _d.set(0, 0, 1).applyQuaternion(o.quat);
    f.yaw = Math.atan2(_d.x, _d.z);
  }

  private writePose(f: Formation): void {
    const off = this.ctx.origin.offset;
    const v = f.speed;
    const pitch = Math.asin(THREE.MathUtils.clamp(f.vy / Math.max(30, v), -0.3, 0.3));
    _e.set(-pitch, f.yaw, f.bank);
    f.pose.quat.setFromEuler(_e);
    f.pose.pos.set(f.lx - off.x, f.ly, f.lz - off.z);
    f.pose.vel.set(Math.sin(f.yaw) * v, f.vy, Math.cos(f.yaw) * v);
  }

  /** One fixed step of a diving member: turn (rate-limited) onto its aim, speed for its impact time. */
  private diveStep(f: Formation, m: Member, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    const off = this.ctx.origin.offset;
    const tr = b.translation(_t);
    const ax = m.aimAx - off.x, ay = m.aimAy, az = m.aimAz - off.z;
    _d.set(ax - tr.x, ay - tr.y, az - tr.z);
    const dist = _d.length() || 1;
    _d.divideScalar(dist);
    const tRem = m.tImp - f.t;
    const v0 = f.speed;
    const sp = THREE.MathUtils.clamp(dist / Math.max(0.25, tRem), 0.6 * v0, 1.6 * v0);
    // current direction
    const vl = p.vel.length();
    if (vl > 1) _c.copy(p.vel).divideScalar(vl);
    else _c.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
    const dot = THREE.MathUtils.clamp(_c.dot(_d), -1, 1);
    const ang = Math.acos(dot);
    const rate = dist < 700 ? 1.4 : 0.5;
    const k = ang > 1e-4 ? Math.min(1, (rate * dt) / ang) : 1;
    _c.lerp(_d, k).normalize();
    _v.copy(_c).multiplyScalar(sp);
    const yaw = Math.atan2(_c.x, _c.z);
    const turn = dt > 0 ? wrap(yaw - p.yaw) / dt : 0;
    const bankT = THREE.MathUtils.clamp(-Math.atan((turn * sp) / 9.81), -1, 1);
    p.bank += (bankT - p.bank) * Math.min(1, dt * 2);
    const pitch = Math.asin(THREE.MathUtils.clamp(_c.y, -1, 1));
    _e.set(-pitch, yaw, p.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    b.setAngvel(_z, true);
    b.setLinvel(_v, true);
    p.yaw = yaw;
    p.turn = turn;
    p.speed = sp;
    p.vel.copy(_v);
    if (m.due) return;
    // there: within 14 m, or flying past it, or into the ground on the way
    if (dist < 14 || (dot < 0 && dist < 250)) m.due = true;
    else {
      m.checkT -= dt;
      if (m.checkT <= 0) {
        m.checkT = tr.y - ay < 250 ? 0.05 : 0.25;
        if (tr.y < skyGround(this.ctx, tr.x, tr.z) + 3) m.due = true;
      }
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    if (!this.list.length) {
      this.booms.length = 0;
      return;
    }
    const sky = this.ctx.skyTraffic;
    if (this.booms.length) this.domino();
    for (let k = this.list.length - 1; k >= 0; k--) {
      const f = this.list[k];
      f.t += dt;
      if (sky && !f.over) this.tick(f, dt);
      if (f.over) {
        this.list.splice(k, 1);
        if (this.last === f) this.last = this.list[this.list.length - 1] ?? null;
      }
    }
  }

  private tick(f: Formation, dt: number): void {
    const { ctx } = this;
    const sky = ctx.skyTraffic!;
    const off = ctx.origin.offset;
    // 'me': the target follows you until the break
    if (f.me && (f.phase === 'inbound' || f.phase === 'flyby') && playerAt(ctx, _me)) {
      f.tx = _me.x + off.x;
      f.tz = _me.z + off.z;
      if (f.phase === 'inbound') f.ty = _me.y;
    }
    // members: hits, crashes, domino fuses, lead-mode floor
    let alive = 0;
    let errMax = 0;
    for (const m of f.members) {
      if (m.state === 0) {
        alive++;
        continue;
      }
      if (m.state === 3) continue;
      const p = sky.byId(m.id);
      if (!p || p.gone) {
        m.state = 3;
        f.lost++;
        continue;
      }
      if (m.due && !p.hit) {
        this.crash(f, m, p);
        continue;
      }
      if (p.hit) {
        // brought down another way (a missile, a neighbour's fireball, a building on the way down)
        if (m.state === 2) this.impact(f, m, p);
        else {
          f.lost++;
          if (Math.random() < FCFG.dominoChance) m.boomAt = f.t + 0.35 + Math.random() * 0.65;
          ctx.events.emit('formation.down', { id: f.id, member: m.i });
        }
        m.state = 3;
        continue;
      }
      alive++;
      if (m.state === 1) {
        // terrain floor for the wingmen (4 Hz, natural height: pure), and in lead mode the ground ends them
        m.checkT -= dt;
        if (m.checkT <= 0) {
          m.checkT = 0.25;
          const g = naturalHeightAbs(p.pos.x + off.x, p.pos.z + off.z);
          m.f.floorY = f.phase === 'lead' ? -Infinity : g + 40;
          if (f.phase === 'lead' && p.pos.y < skyGround(ctx, p.pos.x, p.pos.z) + 4) m.due = true;
        }
        if (f.phase === 'lead') errMax = Math.max(errMax, m.f.err);
      }
    }
    // mid-air fireballs of members already falling (domino)
    for (const m of f.members) {
      if (m.boomAt < 0 || f.t < m.boomAt) continue;
      m.boomAt = -1;
      const p = sky.byId(m.id);
      if (p && !p.gone && !p.down) {
        p.down = true;
        this.explode(p, m.cap);
      }
    }
    // crash budget: the nearest to the camera get the full breakup (4 Hz)
    f.budgetT -= dt;
    if (f.budgetT <= 0) {
      f.budgetT = 0.25;
      this.budget(f);
    }
    // phases
    const dxT = f.tx - f.lx, dzT = f.tz - f.lz;
    const dist = len2(dxT, dzT);
    if (f.phase === 'inbound' && dist < FCFG.breakDist) this.breakAll(f, false);
    else if (f.phase === 'flyby') {
      const along = (f.lx - f.tx) * f.hx + (f.lz - f.tz) * f.hz;
      if (Math.abs(along) < 400) f.passMinH = Math.min(f.passMinH, f.ly - (f.me && playerAt(ctx, _me) ? _me.y : f.ty));
      if (!f.passed && along > 0) {
        f.passed = true;
        this.onEvent?.('pass', f);
        ctx.events.emit('formation.pass', { id: f.id, h: Math.round(f.passMinH) });
      }
      if (along > FCFG.flybyOn) this.end(f, true);
    } else if (f.phase === 'lead') {
      f.leadErrT += dt;
      if (f.leadErrT > 10) {
        f.leadErrT = 0;
        f.leadErr = errMax;
      } else f.leadErr = Math.max(f.leadErr, errMax);
      const P = ctx.planes;
      const s = P.state;
      if (!(ctx.game.mode === 'plane' && P.active) || s.phase === 'crashed' || s.phase === 'destroyed' || s.damage.split) {
        // you went down: they follow you in. You left the plane: they fly on and leave.
        if (s.phase === 'crashed' || s.phase === 'destroyed' || s.damage.split) {
          f.tx = s.position.x + off.x;
          f.tz = s.position.z + off.z;
          f.ty = surfaceAt(ctx, s.position.x, s.position.z);
          f.tr = Math.max(f.tr, 90);
          this.breakAll(f, true);
        } else {
          f.phase = 'leave';
          f.leaveT = f.t;
          f.speed = Math.max(FCFG.minSpeed, len2(f.pose.vel.x, f.pose.vel.z));
          f.vy = 0;
          f.bank = 0;
        }
      }
    } else if (f.phase === 'leave' && f.t - f.leaveT > 25) this.end(f, true);
    // the end: everyone down (dive) / gone
    let fuses = 0;
    for (const m of f.members) if (m.boomAt >= 0) fuses++;
    if (alive === 0 && fuses === 0 && f.phase !== 'flyby' && f.t > 2) {
      if (f.tLastImpact < 0 || f.t > f.tLastImpact + 6) this.end(f, false);
    }
    if (f.t > 400) this.end(f, true);
  }

  /** BREAK: aims over the footprint (topology kept), impact times leader first, every member dives. */
  private breakAll(f: Formation, quick: boolean): void {
    const { ctx } = this;
    const sky = ctx.skyTraffic!;
    const off = ctx.origin.offset;
    f.phase = 'dive';
    f.tBreak = f.t;
    const R = Math.max(FCFG.minR, f.tr);
    const E = f.extent;
    // the target frame: the formation's flight direction now
    const fx = Math.sin(f.yaw), fz = Math.cos(f.yaw);
    const rx = -fz, rz = fx;
    const live: Member[] = [];
    for (const m of f.members) {
      if (m.state === 0) m.state = 3; // never adopted: never will be
      if (m.state !== 1) continue;
      const p = sky.byId(m.id);
      if (!p || p.gone || p.hit) continue;
      let ar = E.r > 1 ? (m.slot.r / E.r) * R : 0;
      let af = E.b > 1 ? (m.slot.b / E.b - 0.5) * 1.2 * R : 0;
      const L = len2(ar, af);
      if (L > R * 1.1) {
        ar *= (R * 1.1) / L;
        af *= (R * 1.1) / L;
      }
      m.aimAx = f.tx + rx * ar + fx * af;
      m.aimAz = f.tz + rz * ar + fz * af;
      const roof = ctx.commands.aimAt?.(m.aimAx, m.aimAz) ?? null;
      const g = surfaceAt(ctx, m.aimAx - off.x, m.aimAz - off.z);
      m.aimAy = Math.max(g, roof ?? g, f.ty - 40);
      if (len2(ar, af) < 1) m.aimAy = f.ty;
      live.push(m);
    }
    // ranks: the leader first, then by distance to the aim
    const dOf = (m: Member) => {
      const p = sky.byId(m.id);
      return p ? len3(p.pos.x + off.x - m.aimAx, p.pos.y - m.aimAy, p.pos.z + off.z - m.aimAz) : 1e9;
    };
    live.sort((a, b) => (a.i === 0 ? -1 : b.i === 0 ? 1 : dOf(a) - dOf(b)));
    const vd = f.speed * 1.15;
    const d0 = live.length ? dOf(live[0]) : FCFG.breakDist;
    const T0 = f.t + Math.max(quick ? 1.5 : 3, d0 / vd);
    for (let r = 0; r < live.length; r++) {
      const m = live[r];
      m.rank = r;
      m.tImp = Math.max(T0 + FCFG.gapS * r, f.t + dOf(m) / (1.6 * f.speed));
      m.state = 2;
      m.checkT = 0.25;
      sky.control(m.id, m.dive);
    }
    f.tPlan = T0;
    this.onEvent?.('break', f);
    ctx.events.emit('toast', { text: quick ? '✈ They follow you in…' : `✈ BREAK · BREAK · ${live.length} jets diving on ${f.name}`, ms: 2000 });
    ctx.events.emit('formation.break', { id: f.id, n: live.length });
  }

  /** The dive is over: total breakup within the budget, on the spot (no 250 m/s pieces skidding 2 km). */
  private crash(f: Formation, m: Member, p: SkyPlane): void {
    const b = p.tracked.body;
    if (b) {
      try {
        _v.copy(p.vel).multiplyScalar(0.12);
        _v.y = Math.max(_v.y, -6) + 4;
        b.setLinvel(_v, true);
      } catch {
        /* removed */
      }
    }
    this.ctx.skyTraffic?.markHit(p);
    p.down = true;
    this.explode(p, m.cap);
    this.impact(f, m, p);
    m.state = 3;
  }

  private explode(p: SkyPlane, cap: number): void {
    try {
      this.ctx.breakup.explodeTotal(p.tracked, { maxBodies: cap });
    } catch (err) {
      console.error('[formation] explodeTotal failed', err);
    }
  }

  private impact(f: Formation, m: Member, p: SkyPlane): void {
    const off = this.ctx.origin.offset;
    const d = Math.round(len2(p.pos.x + off.x - f.tx, p.pos.z + off.z - f.tz));
    if (m.cap === this.caps().full) f.fullUsed++;
    f.impacts++;
    this.crashed++;
    if (f.dist.length < 32) f.dist.push(d);
    if (f.tFirstImpact < 0) f.tFirstImpact = f.t;
    f.tLastImpact = f.t;
    this.onEvent?.('impact', f);
    this.ctx.events.emit('formation.impact', { id: f.id, member: m.i, dist: d });
  }

  private caps(): { n: number; full: number; cheap: number } {
    const low = (this.ctx.quality.level as string) === 'low';
    return low ? { n: FCFG.lowFull, full: FCFG.lowFullCap, cheap: FCFG.lowCheapCap } : { n: FCFG.full, full: FCFG.fullCap, cheap: FCFG.cheapCap };
  }

  /** The `full` live members nearest the camera get fullCap bodies, the rest cheapCap (written on their tracked). */
  private budget(f: Formation): void {
    const sky = this.ctx.skyTraffic!;
    const cam = this.ctx.engine.camera.position;
    const C = this.caps();
    let left = Math.max(0, C.n - f.fullUsed);
    for (const m of f.members) m.cap = -1;
    // selection without sorting / allocating: pick the nearest `left` times
    while (left > 0) {
      let best: Member | null = null;
      let bd = Infinity;
      for (const m of f.members) {
        if (m.cap !== -1 || (m.state !== 1 && m.state !== 2)) continue;
        const p = sky.byId(m.id);
        if (!p || p.hit) continue;
        const d = len3(p.pos.x - cam.x, p.pos.y - cam.y, p.pos.z - cam.z);
        if (d < bd) {
          bd = d;
          best = m;
        }
      }
      if (!best) break;
      best.cap = C.full;
      left--;
    }
    for (const m of f.members) {
      if (m.state === 3) {
        if (m.cap === -1) m.cap = C.cheap;
        continue;
      }
      if (m.cap === -1) m.cap = C.cheap;
      const p = m.id >= 0 ? sky.byId(m.id) : null;
      if (p && !p.hit) p.tracked.maxBodies = m.cap;
    }
  }

  /** Fireballs near a formation: the members within reach take damage on the wing facing it. */
  private domino(): void {
    const sky = this.ctx.skyTraffic;
    const off = this.ctx.origin.offset;
    for (const bm of this.booms) {
      if (!sky) break;
      const R = bm.r * FCFG.dominoR;
      for (const f of this.list) {
        for (const m of f.members) {
          if (m.state !== 1 && m.state !== 2) continue;
          const p = sky.byId(m.id);
          if (!p || p.hit || p.gone) continue;
          const px = p.pos.x + off.x, pz = p.pos.z + off.z;
          const d = len3(px - bm.x, p.pos.y - bm.y, pz - bm.z);
          if (d > R || d < 4) continue;
          // diving at the ground: the target's own fireballs don't count (the next one is 0.4 s behind)
          if (m.state === 2 && p.pos.y - m.aimAy < 150) continue;
          // the wing facing the blast (body +X = left wing)
          _p.set(bm.x - off.x - p.pos.x, bm.y - p.pos.y, bm.z - off.z - p.pos.z);
          _q.copy(p.visual.root.quaternion).invert();
          _p.applyQuaternion(_q);
          const vis = p.visual.partByName;
          const part = _p.x > 0 ? (vis.wingL1 ? 'wingL1' : 'fuselageCenter') : vis.wingR1 ? 'wingR1' : 'fuselageCenter';
          sky.damage(m.id, part, FCFG.dominoEnergy * (1 - d / R), 'explosion');
        }
      }
    }
    this.booms.length = 0;
  }

  // ───────────────────────────── LEAD IT ─────────────────────────────
  /** Board the leader of the newest formation still in formation: you fly it, the rest follow you. */
  lead(): string {
    const { ctx } = this;
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: sky traffic is off';
    let f: Formation | null = null;
    for (let k = this.list.length - 1; k >= 0 && !f; k--) {
      const q = this.list[k];
      if (q.phase === 'inbound' || q.phase === 'flyby' || q.phase === 'leave') f = q;
    }
    if (!f) return 'error: no formation in formation (formation 12 jumbo wall at downtown, then formation lead)';
    // the leader jet, else the nearest live member to the leader's slot
    let m: Member | null = null;
    for (const q of f.members) {
      if (q.state !== 1) continue;
      const p = sky.byId(q.id);
      if (!p || p.hit) continue;
      if (!m || len3(q.slot.r, q.slot.u, q.slot.b) < len3(m.slot.r, m.slot.u, m.slot.b)) m = q;
    }
    if (!m) return 'error: the formation has no flying jet left';
    // the others keep their slot relative to the one you take
    const s0 = m.slot;
    const r0 = s0.r, u0 = s0.u, b0 = s0.b;
    const res = sky.board(m.id);
    if (res.startsWith('error')) return res;
    m.state = 3;
    for (const q of f.members) {
      q.slot.r -= r0;
      q.slot.u -= u0;
      q.slot.b -= b0;
    }
    f.phase = 'lead';
    f.flyby = false;
    f.hist ??= new PoseHistory(ctx);
    f.hist.clear();
    f.leadErr = 0;
    f.leadErrT = 0;
    this.onEvent?.('lead', f);
    let n = 0;
    for (const q of f.members) if (q.state === 1) n++;
    ctx.events.emit('toast', { text: `✈ You lead the formation · ${n} wingmen on you`, ms: 2400 });
    ctx.events.emit('formation.lead', { id: f.id, n });
    return `${res} · you lead formation #${f.id}: ${n} wingmen hold their slots on you (lagged ${FCFG.leadLag} s); dive and they dive, crash and they follow you in`;
  }

  /** The formation you can lead right now (LEAD IT button), or null. */
  leadable(): Formation | null {
    for (let k = this.list.length - 1; k >= 0; k--) {
      const q = this.list[k];
      if ((q.phase === 'inbound' || q.phase === 'flyby') && q.members.some((m) => m.state === 1)) return q;
    }
    return null;
  }

  // ───────────────────────────── ending ─────────────────────────────
  /** Cancel every formation: the planes still flying leave the sky now (wreck pieces stay). */
  cancel(remove = true): number {
    const n = this.list.length;
    for (const f of this.list) this.end(f, remove);
    this.list.length = 0;
    this.last = null;
    return n;
  }

  cancelOne(f: Formation): void {
    const i = this.list.indexOf(f);
    if (i >= 0) this.list.splice(i, 1);
    if (this.last === f) this.last = this.list[this.list.length - 1] ?? null;
    this.end(f, true);
  }

  private end(f: Formation, remove: boolean): void {
    if (f.over) return;
    f.over = true;
    const sky = this.ctx.skyTraffic;
    if (sky) {
      for (const m of f.members) {
        if (m.id < 0 || m.state === 3) continue;
        const p = sky.byId(m.id);
        if (!p || p.hit) continue;
        sky.control(m.id, null);
        if (remove) sky.remove(m.id);
        else sky.pin(m.id, 10);
        m.state = 3;
      }
    }
    // (its pending adopt slices see f.over and stop: other formations' keep running)
    f.phase = 'done';
    this.onEvent?.('end', f);
    this.ctx.events.emit('formation.end', { id: f.id, impacts: f.impacts });
  }

  // ───────────────────────────── readers ─────────────────────────────
  /** A live member's plane (LOCAL pose via SkyPlane.pos), or null. */
  plane(f: Formation, i: number): SkyPlane | null {
    const m = f.members[i];
    if (!m || m.id < 0) return null;
    const p = this.ctx.skyTraffic?.byId(m.id) ?? null;
    return p && !p.gone ? p : null;
  }

  /** The leader jet if it flies (slot 0), else the first member flying. */
  leadPlane(f: Formation): SkyPlane | null {
    for (const m of f.members) {
      if (m.state !== 1 && m.state !== 2) continue;
      const p = this.plane(f, m.i);
      if (p && !p.hit) return p;
    }
    return null;
  }

  /** Members still flying (in formation or diving). */
  flying(f: Formation): number {
    let n = 0;
    for (const m of f.members) if (m.state === 1 || m.state === 2 || m.state === 0) n++;
    return n;
  }

  /** Impacts within 150 m of the centre. */
  near(f: Formation): number {
    let n = 0;
    for (const d of f.dist) if (d <= 150) n++;
    return n;
  }

  /** The target (LOCAL) into out. */
  target(f: Formation, out: THREE.Vector3): THREE.Vector3 {
    const off = this.ctx.origin.offset;
    return out.set(f.tx - off.x, f.ty, f.tz - off.z);
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** Y11: a formation was called / broke into dives / a jet hit the target / one went down in formation / LEAD IT /
     * a flyby passed (h = m over the target) / it ended (impacts on the target). */
    'formation.start': { id: number; n: number; name: string; flyby: boolean };
    'formation.break': { id: number; n: number };
    'formation.impact': { id: number; member: number; dist: number };
    'formation.down': { id: number; member: number };
    'formation.lead': { id: number; n: number };
    'formation.pass': { id: number; h: number };
    'formation.end': { id: number; impacts: number };
  }
}
