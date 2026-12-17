import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext, HudButtonHandle } from '../../../game/contracts';
import type { PlaneTypeId } from '../../../plane/types';
import type { SkyPlane } from '../../../missiles/AirTraffic';
import type { SkyCtrl } from '../../../missiles/skyTraffic';
import { libMaterial } from '../../../core/materials';
import { len2, len3 } from '../../../core/math';
import { naturalSurfaceAbs, surfaceAt } from '../../airstrikes/util';
import { SCFG } from '../config';
import { SmokeRibbons } from '../SmokeRibbons';
import { Pyro } from './Pyro';
import { buildProgram, MAN_LABEL, MAN_NAMES, rolePose, SMOKE_COLORS, smokeOf, type Frame, type Manoeuvre, type ManName } from './Program';

/**
 * Y14 · AIR SHOW TEAMS. "Daisy Chain" (5 prop trainers) and "Sunburst Nine" (9 Viper jets) fly the display program
 * (Program.ts) in a show frame over a show centre (ABSOLUTE): passes, a formation loop and barrel roll, a smoke heart
 * threaded by an arrow, a vertical bomb-burst, mirror and opposition passes, a finale over a wall of fire. Members are
 * P04 sky planes (adopt + pin + control): every fixed step this system evaluates each role's pose for the END of the
 * step and the control callback moves the body exactly there (velocity = Δ / dt, attitude from the path frame), so the
 * slot error is ~0. Between manoeuvres a two-part Hermite connector (with a teardrop turn away from the crowd for
 * reversals) flies them from where they really are to the next start. A member hit (RAM, missile, a balloon…) is no
 * longer driven (the breakup takes it down); the rest BREAK AWAY (bomb-burst escape), then re-form without it.
 * JOIN: hold behind the lead for 3 s (or the JOIN chip / `airshow join`): your plane is held in the left-wing slot,
 * smoke on, until you move the stick hard.
 */

export type TeamKind = 'daisy' | 'sunburst';
export const TEAM_LABEL: Record<TeamKind, string> = { daisy: 'Daisy Chain', sunburst: 'Sunburst Nine' };

interface Member {
  i: number;
  role: number;
  id: number;
  type: PlaneTypeId;
  lost: boolean;
  ribbon: number;
  ctrl: SkyCtrl;
  /** World pose for the end of this fixed step (LOCAL). */
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  ok: boolean;
  smoke: number;
  /** Last step's target (the slot error = how far the body is from it a step later). */
  last: THREE.Vector3;
  hasLast: boolean;
}

type Seg = 'man' | 'conn' | 'escape';

export interface Team {
  id: number;
  kind: TeamKind;
  name: string;
  /** Show centre (ABSOLUTE) + its ground; axis A along the crowd line, S toward the crowd (A × up). */
  cx: number;
  cz: number;
  gy: number;
  ax: number;
  az: number;
  sx: number;
  sz: number;
  v: number;
  members: Member[];
  prog: Manoeuvre[];
  mi: number;
  seg: Seg;
  segT: number;
  segD: number;
  /** Connector (per member, show frame): p0, v0, pm, vm, p1, v1 (xyz each) + the two durations. */
  c: Float64Array;
  D1: number;
  D2: number;
  /** `show <name>`: fly only this one (repeat), null = the whole program. */
  only: ManName | null;
  queue: ManName | null;
  t: number;
  groundT: number;
  pinT: number;
  spot: number;
  /** Y14-b: C04 stadium crowd area on the grandstand (-1 = none). */
  area: number;
  stand: THREE.Mesh | null;
  lostN: number;
  breaks: number;
  breakT: number;
  reformedIn: number;
  pyroDone: boolean;
  threaded: number;
  over: boolean;
}

const _f: Frame = { P: new THREE.Vector3(), F: new THREE.Vector3(), U: new THREE.Vector3(), R: new THREE.Vector3() };
const _h0 = new THREE.Vector3();
const _h1 = new THREE.Vector3();
const _h2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _l = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _g = new THREE.Vector3(0, 9.81, 0);
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rq: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const _z: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
/** Per-connector scratch (show frame). */
const _p0 = new THREE.Vector3();
const _v0 = new THREE.Vector3();
const _pm = new THREE.Vector3();
const _vm = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _cen = new THREE.Vector3();

const C_STRIDE = 18;

export class AirShows {
  readonly teams: Team[] = [];
  smoke: SmokeRibbons | null = null;
  readonly pyro: Pyro;
  private seq = 0;
  private offs: (() => void)[] = [];
  private chip: HudButtonHandle | null = null;
  /** JOIN state: the team you fly with, hold blend 0..1, time behind the lead, the ribbon of your smoke. */
  joined: Team | null = null;
  private joinW = 0;
  private joinT = 0;
  private joinGrace = 0;
  private nearT = 0;
  private nearTeam: Team | null = null;
  private playerRibbon = -1;
  private ribbonUsed: Uint8Array;
  private clock = 0;
  /** Planes adopted / lost since boot (agent state). */
  adopted = 0;
  downed = 0;
  /** Last measured worst slot error (m) of a formation role (the program target vs where the plane is). */
  slotErr = 0;

  constructor(private ctx: GameContext) {
    this.pyro = new Pyro(ctx);
    this.ribbonUsed = new Uint8Array(24);
    this.chip = ctx.ui.addButton({
      id: 'skyshow.join', slot: 'chip', label: 'JOIN', icon: '🛩', modes: ['plane'], priority: 6,
      visible: () => !!this.nearTeam && !this.joined, onPress: () => this.report(this.join()),
    });
  }

  init(): void {
    const S = SCFG.smoke;
    const low = (this.ctx.quality.level as string) === 'low';
    this.smoke = new SmokeRibbons(this.ctx, 20, low ? S.pointsLow : S.points);
    this.offs.push(
      this.ctx.events.on('qualityChanged', () => {
        if (this.smoke) this.smoke.limit = (this.ctx.quality.level as string) === 'low' ? SCFG.smoke.pointsLow : SCFG.smoke.points;
      }),
    );
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.leave(true);
    for (const t of this.teams.slice()) this.remove(t);
    this.smoke?.dispose();
    this.smoke = null;
    this.chip?.remove();
    this.chip = null;
  }

  report(r: string): void {
    this.ctx.events.emit('toast', { text: r.startsWith('error') ? `⚠ ${r.slice(7)}` : r.split(' · ')[0], ms: 2200 });
  }

  // ───────────────────────────── creating ─────────────────────────────
  /** A team over (cx, cz) ABSOLUTE; S = unit (x, z) toward the crowd. */
  create(kind: TeamKind, cx: number, cz: number, sx: number, sz: number, name?: string, only: ManName | null = null): Team | string {
    const sky = this.ctx.skyTraffic;
    if (!sky) return 'error: sky traffic is off (the team is made of P04 sky planes)';
    if (this.teams.length >= 2) this.remove(this.teams[0]);
    const A = SCFG.airshow;
    const n = kind === 'daisy' ? 5 : 9;
    const type: PlaneTypeId = kind === 'daisy' ? 'prop' : 'viper';
    const sl = len2(sx, sz) || 1;
    sx /= sl;
    sz /= sl;
    const t: Team = {
      id: ++this.seq, kind, name: name ?? TEAM_LABEL[kind], cx, cz, gy: this.ground(cx, cz),
      // A = up × S (so that A × up = S: the program's right-handed frame)
      ax: sz, az: -sx, sx, sz,
      v: kind === 'daisy' ? A.propSpeed : A.jetSpeed, members: [], prog: [], mi: 0, seg: 'man', segT: -7, segD: 0,
      c: new Float64Array(n * C_STRIDE), D1: 0, D2: 0, only, queue: null, t: 0, groundT: 0, pinT: 30, spot: -1, area: -1, stand: null,
      lostN: 0, breaks: 0, breakT: -1, reformedIn: -1, pyroDone: false, threaded: 0, over: false,
    };
    for (let i = 0; i < n; i++) {
      const m: Member = {
        i, role: i, id: -1, type, lost: false, ribbon: this.takeRibbon(), ctrl: null as unknown as SkyCtrl,
        pos: new THREE.Vector3(), quat: new THREE.Quaternion(), ok: false, smoke: -1, last: new THREE.Vector3(), hasLast: false,
      };
      m.ctrl = (p, b, dt) => this.drive(t, m, p, b, dt);
      t.members.push(m);
    }
    this.rebuild(t);
    if (only) t.mi = Math.max(0, t.prog.findIndex((q) => q.name === only));
    t.segD = t.prog[t.mi].T;
    this.crowd(t);
    this.teams.push(t);
    // adopt one plane per ctx.tasks slice (nine builds in one frame = a hitch)
    let k = 0;
    this.ctx.tasks.enqueue('skyshow', () => {
      if (t.over) return true;
      const m = t.members[k++];
      if (!m) return true;
      this.adopt(t, m);
      return k >= t.members.length;
    });
    this.ctx.events.emit('airshowCue', { name: 'start', team: t.name });
    return t;
  }

  private takeRibbon(): number {
    for (let r = 0; r < this.ribbonUsed.length; r++) {
      if (this.ribbonUsed[r]) continue;
      if (this.smoke && r >= this.smoke.cap) break;
      this.ribbonUsed[r] = 1;
      return r;
    }
    return -1;
  }

  private freeRibbon(r: number): void {
    if (r < 0) return;
    this.smoke?.cut(r, this.clock);
    this.ribbonUsed[r] = 0;
  }

  private ground(ax: number, az: number): number {
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const lx = ax - off.x, lz = az - off.z;
    if (len2(lx - cam.x, lz - cam.z) < 2500) {
      const g = surfaceAt(this.ctx, lx, lz);
      if (Number.isFinite(g)) return g;
    }
    return naturalSurfaceAbs(ax, az);
  }

  /** Roles = order among the members still flying; the program for that many. */
  private rebuild(t: Team): void {
    let r = 0;
    for (const m of t.members) if (!m.lost) m.role = r++;
    const A = SCFG.airshow;
    t.prog = buildProgram({ n: Math.max(1, r), v: t.v, halfLen: A.halfLen, crowdW: A.crowdW, lat: A.lat, depth: A.depth });
    if (t.mi >= t.prog.length) t.mi = 0;
  }

  private adopt(t: Team, m: Member): void {
    const sky = this.ctx.skyTraffic;
    if (!sky || m.lost) return;
    // where its program puts it now
    this.evalPose(t, m, t.segT);
    _v.copy(_f.F);
    this.toWorldDir(t, _v).multiplyScalar(t.v);
    let id = -1;
    try {
      id = sky.adopt({ type: m.type, pos: m.pos, quat: m.quat, vel: _v });
    } catch (err) {
      console.error('[skyshow] adopt failed', err);
    }
    if (id < 0 || !sky.control(id, m.ctrl)) {
      m.lost = true;
      return;
    }
    m.id = id;
    this.adopted++;
    sky.pin(id, 900);
    const p = sky.byId(id);
    if (p) {
      p.name = `${t.name} ${m.i === 0 ? 'Lead' : m.i + 1} · air show`;
      p.speed = t.v;
      try {
        p.visual.setLights({ nav: true, strobe: true, beacon: false, landing: false });
      } catch {
        /* disposed */
      }
    }
  }

  /** Spectators along the crowd line + a grandstand (one merged mesh). */
  private crowd(t: Team): void {
    const { ctx } = this;
    const off = ctx.origin.offset;
    const W = SCFG.airshow.crowdW * (t.v / 140) + 30;
    const lx = t.cx + t.sx * W - off.x, lz = t.cz + t.sz * W - off.z;
    const gy = this.ground(lx + off.x, lz + off.z);
    try {
      t.spot = ctx.npcs.addAmbientSpot?.({ position: new THREE.Vector3(lx, gy, lz), radius: 55, count: SCFG.airshow.spectators }) ?? -1;
    } catch {
      t.spot = -1;
    }
    // grandstand: 4 tiers, 48 m long, facing the show line (−S), striped awning
    const parts: THREE.BufferGeometry[] = [];
    const tier = (w: number, h: number, d: number, x: number, y: number, z: number, c: number) => {
      const g = new THREE.BoxGeometry(w, h, d);
      g.translate(x, y, z);
      const n = g.getAttribute('position').count;
      const col = new Float32Array(n * 3);
      const cc = new THREE.Color(c);
      for (let i = 0; i < n; i++) col.set([cc.r, cc.g, cc.b], i * 3);
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      parts.push(g);
    };
    for (let k = 0; k < 4; k++) tier(48, 0.8 + k * 0.9, 2.2, 0, (0.8 + k * 0.9) / 2, k * 2.2, k % 2 ? 0xd9d2c5 : 0xbfb6a6);
    for (let k = 0; k < 8; k++) tier(6, 0.25, 4, -21 + k * 6, 6.2, 4.4, k % 2 ? 0xff7a6b : 0xfff4e0);
    for (const x of [-23, 23]) tier(0.3, 6, 0.3, x, 3, 8.4, 0x9aa0a8);
    const geo = mergeGeometries(parts, false)!;
    for (const p of parts) p.dispose();
    const mesh = new THREE.Mesh(geo, libMaterial('vc.flat', ctx));
    mesh.name = 'skyshow-grandstand';
    mesh.userData.owner = 'skyshow';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    // local z = back of the stand = away from the show (+S)
    mesh.position.set(lx + t.sx * 6, gy, lz + t.sz * 6);
    mesh.rotation.y = Math.atan2(t.sx, t.sz);
    ctx.engine.scene.add(mesh);
    t.stand = mesh;
    // Y14-b: a packed crowd on the 4 tiers (C04 stadium area: rows rising away from the show, the wave on flyovers)
    if (ctx.npcs.addCrowdArea) {
      try {
        const mid = 6 + 3.3; // stand offset + the tiers' middle (rows at 0 / 2.2 / 4.4 / 6.6 m, 2.2 m deep)
        t.area = ctx.npcs.addCrowdArea({
          shape: { kind: 'rect', x: lx + t.sx * mid, z: lz + t.sz * mid, hw: 23, hd: 4.4, yaw: mesh.rotation.y },
          y: gy + 0.8, density: 0.9, kind: 'stadium', facing: { x: t.cx - off.x, z: t.cz - off.z }, tiers: { rows: 4, depth: 2.2, rise: 0.9 },
        });
      } catch {
        t.area = -1;
      }
    }
  }

  remove(t: Team): void {
    const i = this.teams.indexOf(t);
    if (i >= 0) this.teams.splice(i, 1);
    if (this.joined === t) this.leave(true);
    t.over = true;
    const sky = this.ctx.skyTraffic;
    for (const m of t.members) {
      this.freeRibbon(m.ribbon);
      m.ribbon = -1;
      if (m.id < 0 || m.lost || !sky) continue;
      const p = sky.byId(m.id);
      if (p && !p.hit) {
        sky.control(m.id, null);
        sky.remove(m.id);
      }
    }
    if (t.spot >= 0) this.ctx.npcs.removeAmbientSpot?.(t.spot);
    if (t.area >= 0) this.ctx.npcs.removeCrowdArea?.(t.area);
    t.area = -1;
    if (t.stand) {
      t.stand.removeFromParent();
      t.stand.geometry.dispose();
      t.stand = null;
    }
  }

  /** R: every team back to the start of its program (lost members come back). */
  resetAll(): void {
    this.leave(true);
    this.pyro.clear();
    for (const t of this.teams.slice()) {
      const { kind, cx, cz, sx, sz, name, only } = t;
      this.remove(t);
      this.create(kind, cx, cz, sx, sz, name, only);
    }
  }

  // ───────────────────────────── show frame ↔ world ─────────────────────────────
  /** Show-frame point (u, h, w) → LOCAL world into out. */
  private toWorld(t: Team, p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const off = this.ctx.origin.offset;
    const u = p.x, h = Math.max(18, p.y), w = p.z;
    return out.set(t.cx - off.x + t.ax * u + t.sx * w, t.gy + h, t.cz - off.z + t.az * u + t.sz * w);
  }

  private toWorldDir(t: Team, d: THREE.Vector3): THREE.Vector3 {
    const u = d.x, h = d.y, w = d.z;
    return d.set(t.ax * u + t.sx * w, h, t.az * u + t.sz * w);
  }

  /** LOCAL world → show frame. */
  private toShow(t: Team, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const off = this.ctx.origin.offset;
    const dx = x + off.x - t.cx, dz = z + off.z - t.cz;
    return out.set(dx * t.ax + dz * t.az, y - t.gy, dx * t.sx + dz * t.sz);
  }

  private toShowDir(t: Team, x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x * t.ax + z * t.az, y, x * t.sx + z * t.sz);
  }

  // ───────────────────────────── poses ─────────────────────────────
  /** Show-frame frame of a member at segment time τ into _f; world pose into m.pos / m.quat. */
  private evalPose(t: Team, m: Member, tau: number): void {
    if (t.seg === 'man') rolePose(t.prog[t.mi], m.role, tau, t.v, _f);
    else this.connFrame(t, m, tau);
    this.toWorld(t, _f.P, m.pos);
    // body basis: x = left (U × F), y = up, z = nose
    _h0.copy(_f.F);
    this.toWorldDir(t, _h0);
    _h1.copy(_f.U);
    this.toWorldDir(t, _h1);
    _h2.crossVectors(_h1, _h0);
    _m.makeBasis(_h2, _h1, _h0);
    m.quat.setFromRotationMatrix(_m);
    m.ok = true;
  }

  /** Connector position at τ (show frame), 2 Hermite parts: p0 → pm (D1), pm → p1 (D2). */
  private connAt(t: Team, m: Member, tau: number, out: THREE.Vector3): THREE.Vector3 {
    const c = t.c, o = m.i * C_STRIDE;
    let a0: number, a1: number, D: number, s: number;
    if (tau <= t.D1 || t.D2 <= 0) {
      a0 = o;
      a1 = o + 6;
      D = t.D1;
      s = tau / Math.max(0.01, t.D1);
    } else {
      a0 = o + 6;
      a1 = o + 12;
      D = t.D2;
      s = (tau - t.D1) / Math.max(0.01, t.D2);
    }
    if (s < 0 || s > 1) {
      // extrapolate along the end tangent
      const base = s < 0 ? a0 : a1;
      const dt = s < 0 ? s * D : (s - 1) * D;
      return out.set(c[base] + c[base + 3] * dt, c[base + 1] + c[base + 4] * dt, c[base + 2] + c[base + 5] * dt);
    }
    const s2 = s * s, s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    return out.set(
      h00 * c[a0] + h10 * D * c[a0 + 3] + h01 * c[a1] + h11 * D * c[a1 + 3],
      h00 * c[a0 + 1] + h10 * D * c[a0 + 4] + h01 * c[a1 + 1] + h11 * D * c[a1 + 4],
      h00 * c[a0 + 2] + h10 * D * c[a0 + 5] + h01 * c[a1 + 2] + h11 * D * c[a1 + 5],
    );
  }

  private connFrame(t: Team, m: Member, tau: number): void {
    const h = 0.12;
    this.connAt(t, m, tau - h, _h0);
    this.connAt(t, m, tau, _f.P);
    this.connAt(t, m, tau + h, _h2);
    _f.F.subVectors(_h2, _h0);
    const fl = _f.F.length();
    if (fl < 1e-6) _f.F.set(1, 0, 0);
    else _f.F.divideScalar(fl);
    _h1.copy(_h0).addScaledVector(_f.P, -2).add(_h2).divideScalar(h * h).add(_g);
    _h1.addScaledVector(_f.F, -_h1.dot(_f.F));
    if (_h1.lengthSq() < 1e-4) _h1.set(0, 1, 0).addScaledVector(_f.F, -_f.F.y);
    _f.U.copy(_h1).normalize();
    _f.R.crossVectors(_f.F, _f.U);
  }

  /** Build a connector for every flying member: from where it really is to the start of manoeuvre `next`. */
  private connect(t: Team, next: number, escape: boolean): void {
    const sky = this.ctx.skyTraffic;
    const k = t.v / 140;
    const R = 340 * k;
    // the centroid (escape directions)
    _cen.set(0, 0, 0);
    let nAlive = 0;
    for (const m of t.members) {
      if (m.lost || m.id < 0) continue;
      const p = sky?.byId(m.id);
      if (!p) continue;
      this.toShow(t, p.pos.x, p.pos.y, p.pos.z, _p0);
      _cen.add(_p0);
      nAlive++;
    }
    if (nAlive) _cen.divideScalar(nAlive);
    let d1 = 0, d2 = 0;
    for (const m of t.members) {
      const o = m.i * C_STRIDE;
      const p = m.lost || m.id < 0 ? null : sky?.byId(m.id) ?? null;
      if (p) {
        this.toShow(t, p.pos.x, p.pos.y, p.pos.z, _p0);
        this.toShowDir(t, p.vel.x, p.vel.y, p.vel.z, _v0);
      } else if (m.ok) {
        this.toShow(t, m.pos.x, m.pos.y, m.pos.z, _p0);
        _v0.set(t.v, 0, 0);
      } else continue;
      if (_v0.lengthSq() < 25) _v0.set(t.v, 0, 0);
      if (escape) {
        // break away: out from the centroid and up, then the re-form connector brings them back
        _w.subVectors(_p0, _cen);
        _w.y = 0;
        if (_w.lengthSq() < 1) _w.set(Math.cos(m.i * 2.4), 0, Math.sin(m.i * 2.4));
        _w.normalize();
        _w.y = 0.45;
        _w.normalize();
        const D = 9;
        _p1.copy(_p0).addScaledVector(_w, t.v * D * 0.75);
        _p1.y = Math.max(_p1.y, 160 * k + 60);
        _v1.copy(_w).multiplyScalar(t.v);
        // one Hermite part: p0 → p1 (stored as the turn point)
        _pm.copy(_p1);
        _vm.copy(_v1);
        d1 = Math.max(d1, D);
      } else {
        rolePose(t.prog[next], m.role, 0, t.v, _f);
        _p1.copy(_f.P);
        _v1.copy(_f.F).multiplyScalar(t.v);
        const sp0 = _v0.length();
        _h0.copy(_v0).divideScalar(sp0);
        _h1.copy(_f.F);
        const rev = THREE.MathUtils.clamp((1 - _h0.dot(_h1)) / 2, 0, 1);
        // the turn point: between the two; a reversal = a wingover (up and over, banked away from the crowd)
        _pm.copy(_p0).add(_p1).multiplyScalar(0.5).addScaledVector(_h0, R * 0.4).addScaledVector(_h1, -R * 0.4);
        _pm.y += R * 0.9 * rev;
        _pm.z -= R * 0.6 * rev;
        _pm.y = Math.max(_pm.y, 90 * k + 40);
        _vm.subVectors(_p1, _p0);
        if (_vm.lengthSq() < 1) _vm.copy(_h1);
        else _vm.normalize();
        _vm.lerp(_h1, rev);
        if (_vm.lengthSq() < 1e-4) _vm.copy(_h1);
        _vm.normalize().multiplyScalar(t.v);
        d1 = Math.max(d1, (_pm.distanceTo(_p0) / t.v) * 1.15 + 1);
        d2 = Math.max(d2, (_p1.distanceTo(_pm) / t.v) * 1.15 + 1);
      }
      const c = t.c;
      c[o] = _p0.x; c[o + 1] = _p0.y; c[o + 2] = _p0.z;
      c[o + 3] = _v0.x; c[o + 4] = _v0.y; c[o + 5] = _v0.z;
      c[o + 6] = _pm.x; c[o + 7] = _pm.y; c[o + 8] = _pm.z;
      c[o + 9] = _vm.x; c[o + 10] = _vm.y; c[o + 11] = _vm.z;
      c[o + 12] = _p1.x; c[o + 13] = _p1.y; c[o + 14] = _p1.z;
      c[o + 15] = _v1.x; c[o + 16] = _v1.y; c[o + 17] = _v1.z;
    }
    if (escape) {
      t.D1 = d1;
      t.D2 = 0;
    } else {
      t.D1 = Math.min(28, d1);
      t.D2 = Math.min(28, d2);
    }
    t.seg = escape ? 'escape' : 'conn';
    t.segT = 0;
    t.segD = t.D1 + t.D2;
  }

  // ───────────────────────────── fixed step ─────────────────────────────
  fixedUpdate(dt: number): void {
    this.clock += dt;
    for (const t of this.teams) {
      if (t.over) continue;
      t.segT += dt;
      t.t += dt;
      if (t.segT >= t.segD) this.advance(t);
      // finale pyro cue
      if (t.seg === 'man') {
        const M = t.prog[t.mi];
        if (M.pyroAt >= 0 && !t.pyroDone && t.segT >= M.pyroAt) {
          t.pyroDone = true;
          this.firePyro(t, M);
        }
      }
      // every member's pose for the end of this step (the ctrl and JOIN read it)
      for (const m of t.members) if (!m.lost) this.evalPose(t, m, t.segT);
    }
    this.holdPlayer(dt);
  }

  private advance(t: Team): void {
    if (t.seg === 'man') {
      const next = this.nextIndex(t);
      this.connect(t, next, false);
      t.mi = next;
    } else if (t.seg === 'escape') {
      // re-form without the lost ones
      this.rebuild(t);
      const next = this.nextIndex(t);
      this.connect(t, next, false);
      t.mi = next;
    } else {
      t.seg = 'man';
      t.segT = 0;
      t.segD = t.prog[t.mi].T;
      t.pyroDone = false;
      if (t.breakT >= 0) {
        t.reformedIn = Math.round(t.t - t.breakT);
        t.breakT = -1;
        this.ctx.events.emit('airshowCue', { name: 'reformed', team: t.name });
      }
      this.ctx.events.emit('airshowCue', { name: t.prog[t.mi].name, team: t.name });
    }
  }

  private nextIndex(t: Team): number {
    if (t.queue) {
      const q = t.prog.findIndex((m) => m.name === t.queue);
      t.queue = null;
      if (q >= 0) return q;
    }
    if (t.only) {
      const q = t.prog.findIndex((m) => m.name === t.only);
      if (q >= 0) return q;
    }
    return (t.mi + 1) % t.prog.length;
  }

  private firePyro(t: Team, M: Manoeuvre): void {
    const k = t.v / 140;
    const len = SCFG.airshow.pyroLen;
    const u0 = (M.wallU0 / 400) * len, u1 = (M.wallU1 / 400) * len;
    const w = M.wallW;
    this.pyro.wall(t.cx + t.ax * u0 + t.sx * w, t.cz + t.az * u0 + t.sz * w, t.cx + t.ax * u1 + t.sx * w, t.cz + t.az * u1 + t.sz * w, 0.2 * k);
    this.ctx.events.emit('airshowCue', { name: 'pyro', team: t.name });
  }

  /** The control callback: exactly onto this step's pose. */
  private drive(t: Team, m: Member, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    if (t.over || m.lost || !m.ok) return;
    const tr = b.translation(_rt);
    const id = Math.max(1e-3, dt);
    _v.set((m.pos.x - tr.x) / id, (m.pos.y - tr.y) / id, (m.pos.z - tr.z) / id);
    const cap = t.v * 2.5;
    if (_v.lengthSq() > cap * cap) _v.setLength(cap);
    // slot error: where the body is vs where the last step put it (formation flying, not the connectors)
    if (m.hasLast && t.seg === 'man') {
      const err = len3(tr.x - m.last.x, tr.y - m.last.y, tr.z - m.last.z);
      this.slotErr = Math.max(this.slotErr * 0.995, err);
    }
    m.last.copy(m.pos);
    m.hasLast = true;
    b.setLinvel(_v, true);
    b.setRotation(m.quat, true);
    b.setAngvel(_z, true);
    _w.set(0, 0, 1).applyQuaternion(m.quat);
    p.yaw = Math.atan2(_w.x, _w.z);
    _e.setFromQuaternion(m.quat, 'YXZ');
    p.bank = _e.z;
    p.turn = 0;
    p.vel.copy(_v);
    p.speed = _v.length();
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    this.pyro.update(dt);
    const sky = this.ctx.skyTraffic;
    const S = this.smoke;
    for (const t of this.teams) {
      if (t.over || !sky) continue;
      // losses → the rest break away (bomb-burst escape), re-form without them
      let lost = 0;
      for (const m of t.members) {
        if (m.lost || m.id < 0) continue;
        const p = sky.byId(m.id);
        if (!p || p.gone || p.hit) {
          m.lost = true;
          lost++;
          this.downed++;
          t.lostN++;
          if (p && !p.gone && !p.hit) sky.control(m.id, null);
          this.freeRibbon(m.ribbon);
          m.ribbon = -1;
        }
      }
      if (lost && t.seg !== 'escape') {
        let alive = 0;
        for (const m of t.members) if (!m.lost) alive++;
        if (alive > 0) {
          t.breaks++;
          t.breakT = t.t;
          this.connect(t, t.mi, true);
          this.ctx.events.emit('airshowCue', { name: 'breakaway', team: t.name });
          this.ctx.events.emit('toast', { text: `🛩 BREAK AWAY · ${t.name} scatters (${alive} left, re-forming in ${SCFG.airshow.reformS} s)`, ms: 2400 });
        } else {
          this.ctx.events.emit('toast', { text: `🛩 ${t.name}: the whole team is down`, ms: 2400 });
        }
      }
      // pins (stay real), show ground near the camera
      t.pinT -= dt;
      if (t.pinT <= 0) {
        t.pinT = 60;
        for (const m of t.members) if (!m.lost && m.id >= 0) sky.pin(m.id, 900);
      }
      t.groundT -= dt;
      if (t.groundT <= 0) {
        t.groundT = 3;
        const g = this.ground(t.cx, t.cz);
        if (Math.abs(g - t.gy) > 0.5) t.gy = g;
      }
      // smoke
      if (S) {
        const off = this.ctx.origin.offset;
        const M = t.seg === 'man' ? t.prog[t.mi] : null;
        for (const m of t.members) {
          if (m.lost || m.ribbon < 0 || m.id < 0) continue;
          const p = sky.byId(m.id);
          if (!p) continue;
          const sc = M ? smokeOf(M, m.role, t.segT) : -1;
          m.smoke = sc;
          // the nozzle: 0.6 length behind the centre of mass
          _l.set(0, 0, -0.45 * p.visual.dims.length).applyQuaternion(p.visual.root.quaternion).add(p.pos);
          S.feed(m.ribbon, _l.x + off.x, _l.y, _l.z + off.z, sc >= 0 ? SMOKE_COLORS[sc] : -1, this.clock);
        }
      }
      // threading the heart
      if (t.seg === 'man') this.threadCheck(t);
    }
    // your smoke while joined
    if (S && this.joined && this.playerRibbon >= 0) {
      const P = this.ctx.planes;
      const off = this.ctx.origin.offset;
      const lead = this.joined.members.find((m) => !m.lost);
      const s = P.state;
      _l.set(0, 0, -0.45 * (P.visual?.dims.length ?? 10)).applyQuaternion(s.quaternion).add(s.position);
      S.feed(this.playerRibbon, _l.x + off.x, _l.y, _l.z + off.z, lead && lead.smoke >= 0 ? SMOKE_COLORS[1] : -1, this.clock);
    }
    S?.draw(this.clock);
    this.joinWatch(dt);
  }

  uiUpdate(_realDt: number): void {
    /* the JOIN chip reads nearTeam (update) */
  }

  /** You fly through the heart (its plane, inside the outline) after it is drawn: a toast. */
  private threadCheck(t: Team): void {
    const M = t.prog[t.mi];
    const H = M.heart;
    if (!H || t.segT < H.from || t.segT > H.from + 30) return;
    const P = this.ctx.planes;
    if (this.ctx.game.mode !== 'plane' || !P.active) return;
    const s = P.state;
    this.toShow(t, s.position.x, s.position.y, s.position.z, _w);
    this.toShowDir(t, s.velocity.x, s.velocity.y, s.velocity.z, _v);
    // crossing w = 0 this frame (sign change against the velocity direction)
    const prevW = _w.z - _v.z * 0.0167;
    if (Math.sign(prevW) === Math.sign(_w.z) || Math.abs(_v.z) < 5) return;
    if (Math.abs(_w.x - H.u) < H.hu && Math.abs(_w.y - H.h) < H.hh && this.clock - t.threaded > 5) {
      t.threaded = this.clock;
      this.ctx.events.emit('toast', { text: '💘 THREADED THE HEART', ms: 2600 });
      this.ctx.events.emit('airshowCue', { name: 'threaded', team: t.name });
      this.ctx.events.emit('vibrate', { pattern: [30, 40, 60] });
    }
  }

  // ───────────────────────────── JOIN ─────────────────────────────
  /** The lead of a team (the first member flying). */
  private lead(t: Team): Member | null {
    for (const m of t.members) if (!m.lost && m.id >= 0 && m.ok) return m;
    return null;
  }

  /** Auto-JOIN: within joinDist behind the lead on its heading for joinS s. Also finds the team for the JOIN chip. */
  private joinWatch(dt: number): void {
    const { ctx } = this;
    const P = ctx.planes;
    const flying = ctx.game.mode === 'plane' && P.active && P.state.phase === 'flying' && !P.crashed;
    this.nearT -= dt;
    if (!flying) {
      this.nearTeam = null;
      this.joinT = 0;
      if (this.joined) this.leave(false);
      return;
    }
    const s = P.state;
    if (this.joined) {
      this.joinGrace -= dt;
      const L = this.lead(this.joined);
      if (!L || this.joined.over) this.leave(false, 'the lead is gone');
      else if (this.joinGrace <= 0 && (P.pilotInput ?? 0) > SCFG.airshow.leaveInput) this.leave(false, 'you broke formation');
      return;
    }
    if (this.nearT > 0) return;
    this.nearT = 0.2;
    const A = SCFG.airshow;
    let best: Team | null = null;
    let behind = false;
    for (const t of this.teams) {
      const L = this.lead(t);
      if (!L || t.seg === 'escape') continue;
      const d = len3(L.pos.x - s.position.x, L.pos.y - s.position.y, L.pos.z - s.position.z);
      if (d > 1500) continue;
      best = t;
      // in the lead's frame: behind it, near its line, on its heading
      _qa.copy(L.quat).invert();
      _w.subVectors(s.position, L.pos).applyQuaternion(_qa);
      _v.set(0, 0, 1).applyQuaternion(L.quat);
      _l.copy(s.forward);
      const hdg = Math.acos(THREE.MathUtils.clamp(_v.dot(_l), -1, 1));
      if (_w.z < -8 && _w.z > -A.joinDist && Math.abs(_w.x) < 70 && Math.abs(_w.y) < 50 && hdg < (A.joinDeg * Math.PI) / 180) behind = true;
    }
    this.nearTeam = best;
    if (behind) {
      this.joinT += 0.2;
      if (this.joinT >= A.joinS && best) this.report(this.join(best));
    } else this.joinT = 0;
  }

  /** Join the nearest team (or `t`): your plane is held in the left-wing slot, smoke on. */
  join(t?: Team | null): string {
    const { ctx } = this;
    const P = ctx.planes;
    if (ctx.game.mode !== 'plane' || !P.active || P.crashed) return 'error: fly a plane first (fly viper here, then airshow join)';
    if (!t) {
      let bd = Infinity;
      for (const q of this.teams) {
        const L = this.lead(q);
        if (!L) continue;
        const d = L.pos.distanceTo(P.state.position);
        if (d < bd) {
          bd = d;
          t = q;
        }
      }
    }
    if (!t) return 'error: no air show team flying (airshow daisy here)';
    this.joined = t;
    this.joinW = 0;
    this.joinT = 0;
    this.joinGrace = 1.2;
    this.playerRibbon = this.takeRibbon();
    ctx.events.emit('airshowCue', { name: 'join', team: t.name });
    return `🛩 JOINED ${t.name} · left-wing slot, smoke on · move the stick hard to leave`;
  }

  leave(quiet: boolean, why = 'you left'): void {
    if (!this.joined) return;
    const t = this.joined;
    this.joined = null;
    this.joinW = 0;
    this.freeRibbon(this.playerRibbon);
    this.playerRibbon = -1;
    if (!quiet) {
      this.ctx.events.emit('toast', { text: `🛩 Left ${t.name} · ${why}`, ms: 1800 });
      this.ctx.events.emit('airshowCue', { name: 'leave', team: t.name });
    }
  }

  /** The left-wing slot: one slot spacing outside the widest member, a little back. */
  private holdPlayer(dt: number): void {
    const t = this.joined;
    if (!t) return;
    const P = this.ctx.planes;
    const body = P.currentTracked?.body ?? null;
    const L = this.lead(t);
    if (!body || !L) return;
    let ext = 0;
    const M = t.seg === 'man' ? t.prog[t.mi] : null;
    if (M) for (let r = 0; r < M.slots.length; r++) if (!M.own[r]) ext = Math.max(ext, Math.abs(M.slots[r].r));
    const lat = SCFG.airshow.lat * (P.visual ? Math.max(1, P.visual.dims.span / 14) : 1);
    // slot in the lead's body frame: x = left, z = nose
    _w.set(ext + lat, 0, -lat * 0.6).applyQuaternion(L.quat).add(L.pos);
    this.joinW = Math.min(1, this.joinW + dt / 2.5);
    const k = this.joinW;
    const tr = body.translation(_rt);
    const lv = body.linvel(_rv);
    const id = Math.max(1e-3, dt);
    // exact onto the slot once blended in; on the way, a capped spring
    _v.set((_w.x - tr.x) / id, (_w.y - tr.y) / id, (_w.z - tr.z) / id);
    const cap = t.v * 1.6 + 30;
    if (_v.lengthSq() > cap * cap) _v.setLength(cap);
    _v.set(lv.x + (_v.x - lv.x) * k, lv.y + (_v.y - lv.y) * k, lv.z + (_v.z - lv.z) * k);
    body.setLinvel(_v, true);
    const rq = body.rotation(_rq);
    _q.set(rq.x, rq.y, rq.z, rq.w).slerp(L.quat, Math.min(1, k * 1.2));
    body.setRotation(_q, true);
    body.setAngvel(_z, true);
  }

  // ───────────────────────────── readers ─────────────────────────────
  manName(t: Team): string {
    if (t.seg === 'escape') return 'break away';
    if (t.seg === 'conn') return `repositioning → ${MAN_LABEL[t.prog[t.mi].name]}`;
    return MAN_LABEL[t.prog[t.mi].name];
  }

  flying(t: Team): number {
    let n = 0;
    for (const m of t.members) if (!m.lost) n++;
    return n;
  }

  /** The team a sky plane flies in (map card JOIN), or null. */
  teamOfPlane(id: number): Team | null {
    for (const t of this.teams) for (const m of t.members) if (m.id === id && !m.lost) return t;
    return null;
  }

  leadId(t: Team): number {
    return this.lead(t)?.id ?? -1;
  }

  /** Queue a manoeuvre next (or 'all': the whole program again). */
  show(t: Team, name: ManName | 'all'): void {
    if (name === 'all') {
      t.only = null;
      t.queue = null;
      return;
    }
    t.only = name;
    t.queue = name;
    // flying a manoeuvre: cut it short into the connector
    if (t.seg === 'man') t.segD = Math.min(t.segD, t.segT + 0.01);
  }

  nearest(): Team | null {
    const cam = this.ctx.engine.camera.position;
    let best: Team | null = null, bd = Infinity;
    for (const t of this.teams) {
      const off = this.ctx.origin.offset;
      const d = len2(t.cx - off.x - cam.x, t.cz - off.z - cam.z);
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    return best;
  }

  state(): unknown {
    return {
      teams: this.teams.map((t) => ({
        id: t.id, name: t.name, kind: t.kind, flying: this.flying(t), lost: t.lostN, segment: t.seg, manoeuvre: t.prog[t.mi]?.name ?? null,
        t: Math.round(t.t), breaks: t.breaks, reformedIn: t.reformedIn, lead: this.leadId(t),
      })),
      joined: this.joined?.name ?? null, slotErr: Math.round(this.slotErr * 10) / 10, smokePoints: this.smoke?.points ?? 0, pyro: this.pyro.fired, adopted: this.adopted, downed: this.downed,
    };
  }
}

export { MAN_NAMES };

declare module '../../../core/events' {
  interface GameEvents {
    /** Y14: an air show moment (start, a manoeuvre name, pyro, breakaway, reformed, join, leave, threaded). */
    airshowCue: { name: string; team: string };
  }
}
