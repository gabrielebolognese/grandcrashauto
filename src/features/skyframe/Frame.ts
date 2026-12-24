import * as THREE from 'three';
import { camGround, noise1, smooth01, smoothDamp, smoothDampAngle, type SpringState } from '../../camera/camMath';
import { CONFIG } from '../../config';
import { len2, len3, wrapAngle } from '../../core/math';
import type { CameraOverride, CameraOverridePose, GameContext, SkyPlaneInfo } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import type { PlaneTypeId, PlaneVisual } from '../../plane/types';
import { SF } from './config';

/**
 * FR-0016 · FORMATION FRAMING. A camera that keeps a group of aircraft at a chosen share of the frame while they fly:
 *  - ride angles (side, left, chase, below, front, above): the camera travels with the group and picks the DISTANCE at
 *    which its silhouette (nose, tail, wing tips, fin of every plane) takes exactly `fill` of the frame;
 *  - `zoom`: the camera stays where it is and the LENS does it (a long lens on the ground as they come in).
 * Members are eased in and out by weight, so a jet shot out of the formation never makes the picture jump. When all of
 * them are gone it stays where they were and takes the next group a scene sends (1 → 5 → 15 jets in one command).
 * Sky planes = P04 `ctx.skyTraffic` (pinned, so they are real models), id −1 = the plane you fly. LOCAL coordinates.
 */

export type FrameAngle = 'side' | 'left' | 'chase' | 'below' | 'front' | 'above' | 'zoom';
export const FRAME_ANGLES: readonly FrameAngle[] = ['side', 'left', 'chase', 'below', 'front', 'above', 'zoom'];

export interface FrameWant {
  /** Which aircraft count: fighter jets, everything that flies, the newest formation, one type, or exact ids. */
  what: 'jets' | 'planes' | 'formation' | 'type' | 'ids';
  type?: PlaneTypeId;
  ids?: number[];
  /** How many (nearest first); 0 = the whole group. */
  n: number;
  /** 'only' = the plane you fly and nothing else (FR-0024); 'with' = you and the planes flying with you. */
  me?: 'only' | 'with';
}

export interface FrameShot {
  angle?: FrameAngle;
  fill?: number;
  fov?: number;
  /** Degrees: elevation and azimuth instead of the angle's own; `spin` = orbit speed (deg/s). */
  up?: number;
  az?: number;
  spin?: number;
  /** Ease there over this many seconds (0 = cut). */
  over?: number;
}

interface Member {
  id: number;
  /** Weight in the picture 0..1, and where it goes. */
  w: number;
  out: boolean;
  hitT: number;
  gone: boolean;
  readonly pos: THREE.Vector3;
  readonly vel: THREE.Vector3;
  readonly quat: THREE.Quaternion;
  len: number;
  span: number;
  hgt: number;
}

const ME = -1;
const MAX = 48;
const FIGHTERS = new Set<string>(['viper', 'hammerhead', 'wraith']);
const RAD = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
/** Silhouette points in units of (span, height, length): wing tips, nose, tail, fin top, belly. */
const PTS = [0.5, 0, -0.08, -0.5, 0, -0.08, 0, 0, 0.5, 0, 0, -0.5, 0, 0.6, -0.42, 0, -0.35, 0];
const _m = new THREE.Matrix4();
const _d = new THREE.Vector3();
const _r = new THREE.Vector3();
const _u = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _aim = new THREE.Vector3();

export class SkyFrame implements CameraOverride {
  readonly owner = 'skyframe';
  blendIn = 0;
  blendOut = 0;
  readonly cancellable = true;
  readonly rawFov = true;
  active = false;
  angle: FrameAngle = 'side';
  want: FrameWant = { what: 'jets', n: 0 };

  private readonly members: Member[] = [];
  private readonly pool: Member[] = [];
  private readonly anchor = new THREE.Vector3();
  private readonly flow = new THREE.Vector3();
  private readonly eye = new THREE.Vector3();
  /** Shot parameters (rad): now, tween start, tween goal. */
  private readonly cur = { az: 0, el: 0, fill: 0.5, fov: 40 };
  private readonly from = { az: 0, el: 0, fill: 0.5, fov: 40 };
  private readonly to = { az: 0, el: 0, fill: 0.5, fov: 40 };
  private twT = -1;
  private twDur = 0;
  private spin = 0;
  private hdg = 0;
  private readonly hdgV: SpringState = { v: 0 };
  private dist = 0;
  private readonly distV: SpringState = { v: 0 };
  private cx = 0;
  private readonly cxV: SpringState = { v: 0 };
  private cy = 0;
  private readonly cyV: SpringState = { v: 0 };
  private lens = 40;
  private readonly lensV: SpringState = { v: 0 };
  private elMin = -1.5;
  private readonly elV: SpringState = { v: 0 };
  private t = 0;
  private settle = 0;
  private refreshT = 0;
  private pinT = 0;
  /** Seconds without a flying member. */
  private emptyT = 0;
  /** Share of the frame the group / one plane takes right now. */
  shownFill = 0;
  shownEach = 0;

  constructor(private readonly ctx: GameContext) {}

  /** Blast shake is an angle: on a very long lens it would throw the group out of the frame. */
  get shake(): boolean {
    return this.angle !== 'zoom';
  }

  /** Flying members in the picture. */
  get count(): number {
    let n = 0;
    for (const m of this.members) if (!m.out && !m.gone && m.hitT <= 0) n++;
    return n;
  }
  /** Only the plane you fly is in the picture. */
  get mine(): boolean {
    let own = false;
    for (const m of this.members) {
      if (m.id === ME) own = true;
      else if (!m.out && !m.gone) return false;
    }
    return own;
  }
  get distance(): number {
    return this.angle === 'zoom' ? this.eye.distanceTo(this.anchor) : this.dist;
  }
  get lensDeg(): number {
    return this.angle === 'zoom' ? this.lens : this.cur.fov;
  }
  get goalFill(): number {
    return this.to.fill;
  }
  /** Widest distance between a member and the middle of the group (m). */
  get radius(): number {
    let r = 0;
    for (const m of this.members) if (!m.out) r = Math.max(r, m.pos.distanceTo(this.anchor) + m.span * 0.5);
    return r;
  }

  /** Frame `want` (null = keep the group on screen). Returns an error line or null. */
  start(want: FrameWant | null, o: FrameShot): string | null {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return 'the framing camera needs the game running';
    const was = this.active;
    if (want || !was) {
      const w = want ?? this.want;
      const got = this.pick(w, false);
      if (!got.length) return this.nothing(w);
      this.want = w;
      this.take(got);
    }
    const S = SF;
    const angle = o.angle ?? (was ? this.angle : 'side');
    const turned = !was || angle !== this.angle || o.angle !== undefined;
    const over = Math.max(0, o.over ?? 0);
    const g = this.to;
    if (angle === 'zoom') {
      // the lens stays where the picture is now; from one of our own rides: beside you
      if (!was) this.eye.copy(ctx.engine.camera.position);
      else if (this.angle !== 'zoom') {
        this.eye.copy(playerPose(ctx).position);
        this.eye.y += 2.5;
      }
      this.eye.y = Math.max(this.eye.y, this.floor(this.eye.x, this.eye.z) + 1.5);
    } else if (turned) {
      const a = S.angles[angle] ?? S.angles.side;
      g.az = a[0] * RAD;
      g.el = a[1] * RAD;
      this.spin = 0;
    }
    if (!was) {
      g.fill = (ctx.engine.camera.aspect || 1) < 1 ? S.fillTall : S.fill;
      g.fov = S.fov;
    }
    const num = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v);
    if (num(o.fill)) g.fill = THREE.MathUtils.clamp(o.fill, S.fillMin, S.fillMax);
    if (num(o.fov)) g.fov = THREE.MathUtils.clamp(o.fov, 4, 110);
    if (num(o.up)) g.el = THREE.MathUtils.clamp(o.up, -80, 80) * RAD;
    if (num(o.az)) g.az = o.az * RAD;
    if (num(o.spin)) this.spin = THREE.MathUtils.clamp(o.spin, -90, 90) * RAD;
    const ease = was && over > 0 && (angle === 'zoom') === (this.angle === 'zoom');
    this.angle = angle;
    if (ease) {
      Object.assign(this.from, this.cur);
      this.twT = 0;
      this.twDur = over;
    } else {
      Object.assign(this.cur, g);
      this.twT = -1;
    }
    // a new group or a cut: no easing while it settles
    if (!ease) {
      this.settle = S.settleS;
      this.sample(0);
      this.gather(0);
      for (let i = 0; i < 3; i++) this.compose(0);
    }
    if (!was) {
      this.active = true;
      this.blendIn = over;
      ctx.cameraRig.setOverride?.(this);
    }
    return null;
  }

  private nothing(w: FrameWant): string {
    if (w.me) return 'you are not flying a plane (first: fly hammerhead agl 300, then camera frame jets me)';
    const what = w.what === 'jets' ? 'fighter jet' : w.what === 'type' ? w.type : w.what === 'formation' ? 'formation' : w.what === 'ids' ? 'plane with that number' : 'aircraft';
    return `no ${what} in the sky (send one first: formation 5 jets v at me flyby, then camera frame jets)`;
  }

  stop(): void {
    if (!this.active) return;
    this.release();
    const rig = this.ctx.cameraRig;
    // back home: a glide when it is near, else a cut
    if (rig.override === this) rig.setOverride?.(null, this.eye.distanceTo(playerPose(this.ctx).position) < 300 ? 0.7 : 0);
  }

  onEnd(): void {
    this.release();
  }

  private release(): void {
    if (!this.active) return;
    this.active = false;
    this.clear();
  }

  private clear(): void {
    for (const m of this.members) this.pool.push(m);
    this.members.length = 0;
  }

  // ───────────────────────────── the group ─────────────────────────────
  private fits(w: FrameWant, type: string): boolean {
    return w.what === 'jets' ? FIGHTERS.has(type) : w.what === 'type' ? type === w.type : true;
  }

  private myPlane(): PlaneVisual | null {
    const p = this.ctx.planes;
    return this.ctx.game.mode === 'plane' && p.active ? p.visual : null;
  }

  /** Your plane while it still flies (not its wreck). */
  private flying(): boolean {
    return !!this.myPlane() && !this.ctx.planes.crashed;
  }

  /** The aircraft this wish means now, nearest first (`staged` = only planes a scene put there). */
  private pick(w: FrameWant, staged: boolean): number[] {
    const { ctx } = this;
    const sky = ctx.skyTraffic;
    const list: readonly SkyPlaneInfo[] = ctx.missiles?.sky ?? [];
    // "me" is never anybody else's plane, however near
    if (w.me === 'only' && w.what !== 'ids') return this.myPlane() ? [ME] : [];
    if (w.me === 'with' && !this.myPlane()) return [];
    if (w.what === 'ids') {
      const own = (w.ids ?? []).filter((id) => sky?.info(id));
      if (w.me && this.myPlane()) own.push(ME);
      return own;
    }
    const off = ctx.origin.offset;
    const me = playerPose(ctx).position;
    const members = w.what === 'formation' ? new Set(ctx.features.formation?.flying() ?? []) : null;
    const c: { id: number; x: number; y: number; z: number; d: number }[] = [];
    for (const p of list) {
      if (p.hit || !this.fits(w, p.type) || (members && !members.has(p.id))) continue;
      if (p.phase === 'parked' || p.phase === 'landing') continue;
      const real = sky?.byId(p.id) ?? null;
      const ambient = !real || !!real.flight;
      if (staged && ambient) continue;
      const x = p.ax - off.x, z = p.az - off.z;
      c.push({ id: p.id, x, y: p.alt, z, d: len3(x - me.x, p.alt - me.y, z - me.z) + (ambient ? SF.ambientPenalty : 0) });
    }
    const own = this.myPlane();
    if (own && w.me) return this.wing(own.root.position, w.n, c);
    const ownFits = !!own && this.fits(w, own.type) && w.what !== 'formation';
    if (!c.length) return ownFits && !staged ? [ME] : [];
    c.sort((a, b) => a.d - b.d);
    const lead = c[0];
    // the jet you fly comes before airline traffic somewhere over the horizon
    if (ownFits && !w.n && lead.d > SF.ambientPenalty + SF.link) return [ME];
    const out: number[] = [];
    if (members) for (const p of c) out.push(p.id);
    else if (w.n > 0) {
      for (const p of c) p.d = len3(p.x - lead.x, p.y - lead.y, p.z - lead.z);
      c.sort((a, b) => a.d - b.d);
      for (const p of c) if (p.d < SF.groupR) out.push(p.id);
    } else {
      // everything chained to the first one by gaps under `link`
      const seen = new Set<number>([lead.id]);
      const grp = [lead];
      for (let i = 0; i < grp.length && grp.length < MAX; i++) {
        for (const p of c) {
          if (seen.has(p.id) || len3(p.x - grp[i].x, p.y - grp[i].y, p.z - grp[i].z) > SF.link) continue;
          seen.add(p.id);
          grp.push(p);
        }
      }
      for (const p of grp) out.push(p.id);
      if (ownFits && own && grp.some((p) => len3(p.x - own.root.position.x, p.y - own.root.position.y, p.z - own.root.position.z) < SF.link)) out.push(ME);
    }
    out.length = Math.min(out.length, w.n > 0 ? w.n : MAX - 1);
    return out;
  }

  /** You and the planes flying with you: chained to yours by gaps under `link`, or the `n` nearest within `groupR`. */
  private wing(at: THREE.Vector3, n: number, c: readonly { id: number; x: number; y: number; z: number }[]): number[] {
    const near = c.map((p) => ({ p, d: len3(p.x - at.x, p.y - at.y, p.z - at.z) })).filter((e) => e.d < SF.groupR).sort((a, b) => a.d - b.d);
    if (n > 0) return [ME, ...near.slice(0, n).map((e) => e.p.id)];
    const out = [ME];
    const grp: { x: number; y: number; z: number }[] = [at];
    for (let i = 0; i < grp.length && out.length < MAX; i++) {
      for (const { p } of near) {
        if (out.includes(p.id) || len3(p.x - grp[i].x, p.y - grp[i].y, p.z - grp[i].z) > SF.link) continue;
        out.push(p.id);
        grp.push(p);
      }
    }
    out.length = Math.min(out.length, MAX);
    return out;
  }

  private take(ids: number[]): void {
    this.clear();
    for (const id of ids) this.add(id, 1);
    this.emptyT = 0;
    this.pinT = 0;
    this.refreshT = SF.refreshS;
    this.hdgV.v = 0;
    this.settle = SF.settleS;
    this.sample(0);
    this.gather(0);
    if (len2(this.flow.x, this.flow.z) > 1) this.hdg = Math.atan2(this.flow.x, this.flow.z);
  }

  private add(id: number, w: number): void {
    if (this.members.length >= MAX) return;
    const m: Member = this.pool.pop() ?? { id, w, out: false, hitT: 0, gone: false, pos: new THREE.Vector3(), vel: new THREE.Vector3(), quat: new THREE.Quaternion(), len: 15, span: 11, hgt: 4 };
    m.id = id;
    m.w = w;
    m.out = m.gone = false;
    m.hitT = 0;
    m.pos.copy(this.anchor);
    m.vel.set(0, 0, 0);
    if (id !== ME) this.ctx.skyTraffic?.pin(id, 8);
    this.members.push(m);
  }

  /** Newcomers join, strays go, a fresh group replaces an empty one. */
  private refresh(): void {
    const w = this.want;
    const live = this.count;
    if (!live) {
      if (w.what === 'ids' || this.emptyT < SF.hitHoldS) return;
      let next = this.pick(w, true);
      // your plane went down: its wreck stays in the picture until you fly again
      if (!next.some((id) => id !== ME) || w.me) next = this.flying() && this.members.some((m) => m.id === ME) ? (w.me ? next : [ME]) : [];
      if (next.length) {
        this.take(next);
        for (let i = 0; i < 3; i++) this.compose(0);
      }
      return;
    }
    if (w.what === 'ids' || w.me === 'only') return;
    if (live > 2) {
      for (const m of this.members) if (!m.out && !m.gone && m.id !== ME && m.pos.distanceTo(this.anchor) > SF.strayR && w.what !== 'formation') m.out = true;
    }
    const cap = w.n > 0 ? w.n + (w.me ? 1 : 0) : 0; // "3 jets with me" = you and three
    if (cap && live >= cap) return;
    // those of the same kind flying with the ones in the picture
    const off = this.ctx.origin.offset;
    const wing = w.what === 'formation' && !w.me ? this.ctx.features.formation?.flying() ?? [] : null;
    let room = cap ? cap - live : MAX;
    const known = this.members.length;
    for (const p of this.ctx.missiles?.sky ?? []) {
      if (room <= 0) break;
      if (p.hit || !this.fits(w, p.type) || p.phase === 'parked' || p.phase === 'landing') continue;
      if (this.members.some((m) => m.id === p.id)) continue;
      const x = p.ax - off.x, z = p.az - off.z;
      let near = wing ? wing.includes(p.id) : false;
      for (let i = 0; !wing && !near && i < known; i++) {
        const m = this.members[i];
        near = !m.out && !m.gone && len3(x - m.pos.x, p.alt - m.pos.y, z - m.pos.z) < SF.link;
      }
      if (!near) continue;
      this.add(p.id, this.settle > 0 ? 1 : 0);
      room--;
    }
  }

  /** Where every member is this frame (the drawn, interpolated pose). */
  private sample(dt: number): void {
    const sky = this.ctx.skyTraffic;
    const off = this.ctx.origin.offset;
    const others = this.count > 0;
    let live = 0;
    for (const m of this.members) {
      let v: PlaneVisual | null = null;
      // hit: it keeps its slot while the others fly on (chasing the wreck would yank the camera back); the last one
      // is followed down
      const lost = m.hitT > 0;
      if (m.id === ME) {
        v = this.myPlane();
        if (v) {
          if (!lost) m.pos.copy(v.root.position);
          if (!lost) m.vel.copy(this.ctx.planes.state.velocity);
          else this.coast(m, dt, others, this.ctx.planes.state.velocity);
          if (this.ctx.planes.crashed) m.hitT += dt || 1e-3;
        }
      } else {
        const p = sky?.byId(m.id) ?? null;
        if (p && !p.gone && !p.down) {
          v = p.visual;
          // a plane made this very step has no drawn pose yet
          if (!lost) m.pos.copy(v.root.position.distanceToSquared(p.pos) < 1e4 ? v.root.position : p.pos);
          if (!lost) m.vel.copy(p.vel);
          else this.coast(m, dt, others, p.vel);
          if (p.hit) m.hitT += dt || 1e-3;
        } else if (!p && !m.gone) {
          const i = sky?.info(m.id) ?? null;
          if (i && !i.hit) {
            const yaw = Math.PI - i.heading * RAD;
            m.pos.set(i.ax - off.x, i.alt, i.az - off.z);
            m.vel.set(Math.sin(yaw) * i.speed, 0, Math.cos(yaw) * i.speed);
            m.quat.setFromAxisAngle(UP, yaw);
            live++;
            continue;
          }
        }
      }
      if (v) {
        const s = v.root.scale.x > 0 ? v.root.scale.x : 1;
        m.quat.copy(v.root.quaternion);
        m.len = v.dims.length * s;
        m.span = v.dims.span * s;
        m.hgt = v.dims.height * s;
        m.gone = false;
      } else {
        // blown up / down
        if (!m.gone) m.hitT = Math.max(m.hitT, 1e-3);
        m.gone = true;
        m.hitT += dt;
        this.coast(m, dt, others, null);
      }
      if (!m.gone && m.hitT <= 0 && !m.out) live++;
    }
    this.emptyT = live ? 0 : this.emptyT + dt;
    // weights: the hit ones leave the picture once somebody else is left to film
    const S = SF;
    for (let i = this.members.length - 1; i >= 0; i--) {
      const m = this.members[i];
      const leave = m.out || (live > 0 && m.hitT > S.hitHoldS);
      m.w = THREE.MathUtils.clamp(m.w + ((leave ? -1 : 1) * dt) / Math.max(0.05, S.easeS), 0, 1);
      if (leave && m.w <= 0 && this.members.length > 1) {
        this.members.splice(i, 1);
        this.pool.push(m);
      }
    }
  }

  /** A lost member: with the group while others fly, else after its wreck (`vel`), or drifting to a stop (null). */
  private coast(m: Member, dt: number, others: boolean, vel: THREE.Vector3 | null): void {
    if (others) m.vel.copy(this.flow);
    else if (vel) m.vel.lerp(vel, 1 - Math.exp(-dt / 0.3));
    else m.vel.multiplyScalar(Math.exp(-dt / 0.6));
    m.pos.addScaledVector(m.vel, dt);
  }

  /** Middle and common flight direction of the group. */
  private gather(dt: number): void {
    let sw = 0;
    _p.set(0, 0, 0);
    _q.set(0, 0, 0);
    for (const m of this.members) {
      const w = smooth01(m.w);
      sw += w;
      _p.addScaledVector(m.pos, w);
      _q.addScaledVector(m.vel, w);
    }
    if (sw < 1e-3) return;
    this.anchor.copy(_p).multiplyScalar(1 / sw);
    this.flow.copy(_q).multiplyScalar(1 / sw);
    if (dt > 0 && len2(this.flow.x, this.flow.z) > 12) {
      this.hdg = smoothDampAngle(this.hdg, Math.atan2(this.flow.x, this.flow.z), this.hdgV, SF.turn, dt);
    }
  }

  // ───────────────────────────── the picture ─────────────────────────────
  private floor(x: number, z: number): number {
    let g = 0;
    try {
      g = camGround(this.ctx, x, z);
    } catch {
      g = 0;
    }
    return Math.max(Number.isFinite(g) ? g : 0, CONFIG.world.waterLevel);
  }

  /** Camera axes for a lens in direction `_d` (unit, group → camera) into _r (right) and _u (up). */
  private axes(): void {
    const h = len2(_d.x, _d.z);
    if (h > 1e-3) _r.set(_d.z / h, 0, -_d.x / h);
    _u.crossVectors(_d, _r);
  }

  /** dt 0 = no easing (a cut). Writes eye, _aim, dist / lens. */
  private compose(dt: number): void {
    const S = SF;
    const c = this.cur;
    const snap = dt <= 0 || this.settle > 0;
    const aspect = this.ctx.engine.camera.aspect || 1;
    const zoom = this.angle === 'zoom';
    const st = S.smooth;
    let away = 1;
    if (zoom) {
      _d.subVectors(this.eye, this.anchor);
      away = Math.max(5, _d.length());
      _d.multiplyScalar(1 / away);
    } else {
      // never under the ground: a low formation is seen from as far below as there is air
      const f = this.floor(this.eye.x, this.eye.z) + S.clear;
      const el0 = this.dist > 1 ? Math.asin(THREE.MathUtils.clamp((f - this.anchor.y) / this.dist, -1, 0.95)) : -1.5;
      this.elMin = snap ? el0 : smoothDamp(this.elMin, el0, this.elV, 0.35, dt);
      const el = Math.max(c.el + noise1(this.t * 0.11, 7) * S.drift * RAD * 0.7, this.elMin);
      const az = this.hdg - (c.az + noise1(this.t * 0.13, 3) * S.drift * RAD);
      const ce = Math.cos(el);
      _d.set(Math.sin(az) * ce, Math.sin(el), Math.cos(az) * ce);
    }
    this.axes();
    const tv = Math.tan((c.fov * RAD) / 2) * c.fill;
    const th = tv * aspect;
    let x1 = -Infinity, x0 = Infinity, y1 = -Infinity, y0 = Infinity, z1 = -Infinity, size = 0;
    for (const m of this.members) {
      const w = smooth01(m.w);
      if (w <= 0) continue;
      size = Math.max(size, Math.max(m.span, m.len) * w);
      for (let k = 0; k < PTS.length; k += 3) {
        _p.set(PTS[k] * m.span, PTS[k + 1] * m.hgt, PTS[k + 2] * m.len).applyQuaternion(m.quat).add(m.pos).sub(this.anchor).multiplyScalar(w);
        const x = _p.dot(_r), y = _p.dot(_u), z = _p.dot(_d);
        if (zoom) {
          const q = 1 / Math.max(5, away - z);
          x1 = Math.max(x1, x * q);
          x0 = Math.min(x0, x * q);
          y1 = Math.max(y1, y * q);
          y0 = Math.min(y0, y * q);
        } else {
          // a point x to the side and z toward the lens is inside when |x − cx| ≤ t (D − z)
          x1 = Math.max(x1, x + th * z);
          x0 = Math.min(x0, x - th * z);
          y1 = Math.max(y1, y + tv * z);
          y0 = Math.min(y0, y - tv * z);
          z1 = Math.max(z1, z);
        }
      }
    }
    if (!Number.isFinite(x1)) return;
    const k = zoom ? away : 1;
    const cx = ((x1 + x0) / 2) * k, cy = ((y1 + y0) / 2) * k;
    this.cx = snap ? cx : smoothDamp(this.cx, cx, this.cxV, st, dt);
    this.cy = snap ? cy : smoothDamp(this.cy, cy, this.cyV, st, dt);
    let half: number;
    if (zoom) {
      const t = Math.max((y1 - y0) / 2, (x1 - x0) / 2 / aspect);
      const goal = THREE.MathUtils.clamp((2 * Math.atan(t / c.fill)) / RAD, S.zoomMin, S.zoomMax);
      this.lens = snap ? goal : smoothDamp(this.lens, goal, this.lensV, st * 0.6, dt);
      this.lens = THREE.MathUtils.clamp(this.lens, S.zoomMin, S.zoomMax);
      half = Math.tan((this.lens * RAD) / 2);
      this.shownFill = t / half;
    } else {
      const fit = Math.max((x1 - x0) / (2 * th), (y1 - y0) / (2 * tv));
      const goal = Math.max(fit, z1 + Math.max(12, size * 0.8));
      this.dist = snap ? goal : Math.max(z1 + 8, smoothDamp(this.dist, goal, this.distV, st, dt));
      away = this.dist;
      half = Math.tan((c.fov * RAD) / 2);
      this.shownFill = (c.fill * fit) / away;
    }
    this.shownEach = size / (2 * away * half * aspect);
    _aim.copy(this.anchor).addScaledVector(_r, this.cx).addScaledVector(_u, this.cy);
    if (!zoom) {
      this.eye.copy(_aim).addScaledVector(_d, this.dist);
      this.eye.y = Math.max(this.eye.y, this.floor(this.eye.x, this.eye.z) + S.clear * 0.6);
    }
    if (snap) this.distV.v = this.cxV.v = this.cyV.v = this.lensV.v = this.elV.v = 0;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    if (!this.active) return false;
    this.t += dt;
    this.settle -= dt;
    this.pinT -= dt;
    if (this.pinT <= 0) {
      this.pinT = 1.5;
      for (const m of this.members) if (m.id !== ME && !m.gone && !m.out) this.ctx.skyTraffic?.pin(m.id, 8);
    }
    this.sample(dt);
    this.refreshT -= dt;
    if (this.refreshT <= 0 || this.settle > 0) {
      this.refreshT = SF.refreshS;
      const n = this.members.length;
      this.refresh();
      if (this.members.length !== n) this.sample(0);
    }
    this.gather(dt);
    const c = this.cur, a = this.from, b = this.to;
    if (this.twT >= 0) {
      this.twT += dt;
      const s = smooth01(this.twT / Math.max(0.01, this.twDur));
      c.az = a.az + wrapAngle(b.az - a.az) * s;
      c.el = a.el + (b.el - a.el) * s;
      c.fill = a.fill + (b.fill - a.fill) * s;
      c.fov = a.fov + (b.fov - a.fov) * s;
      if (s >= 1) this.twT = -1;
    }
    if (this.spin) {
      // the goal turns along: an ease in progress lands on the moving orbit
      b.az += this.spin * dt;
      if (this.twT < 0) c.az = b.az;
    }
    this.compose(dt);
    out.pos.copy(this.eye);
    _m.lookAt(this.eye, _aim, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.lensDeg;
    return true;
  }

  /** Floating origin (called by the rig). */
  shift(dx: number, dz: number): void {
    for (const v of [this.anchor, this.eye, _aim]) {
      v.x -= dx;
      v.z -= dz;
    }
    for (const m of this.members) {
      m.pos.x -= dx;
      m.pos.z -= dz;
    }
  }
}
