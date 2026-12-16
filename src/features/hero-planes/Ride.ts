import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { PlaneEngineInfo, WreckPiece } from '../../plane/types';
import { HIP } from '../hero/Controller';
import { skyPlanes } from '../hero/planeHit';
import type { HeroState, IHero } from '../hero/types';
import { bodyOf } from './Carry';
import { HP } from './config';
import { floorOf } from './crash';
import { deckAt, highestDeck, inboardJoints, jointsNear, onFrame, rayBoxes, type Deck } from './geo';

/**
 * H05 slice B · RIDE + PUNCHES (owner T8). Kestrel stands on a flying plane: his feet live in the plane's ROOT space
 * (walking on the tops of the wing / fuselage / tailplane boxes, fuselages rounded), the hero controller is external
 * (no sweeps) and every physics step ends with his pose written from the plane's body (feature postStep: the same
 * state the plane's interpolator captured, so both render in lock-step at 900 km/h). The body stands in the plane's
 * frame, leaning into the wind; Ctrl crouches, Space jumps clear, falling off an edge flies on. FIRE punches what he
 * faces: an engine within 6 m tears off its pylon (engine blast, he is blown off and recovers), a wing (root or
 * segment) breaks off and he keeps riding the falling wing piece, the fuselage = PUNCH THROUGH (joints within 5 m
 * break, panels / cushions / paper burst, passengers tumble out, he falls through and out below), the tailplane
 * snaps the tail. Allocation-free per step; punches are rare events.
 */

const OWNER = 'heroPlanes.ride';
const ONE = new THREE.Vector3(1, 1, 1);
const UP = new THREE.Vector3(0, 1, 0);

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _w = new THREE.Vector3();
const _f = new THREE.Vector3();

export type RideEnd = 'jump' | 'fell' | 'rolled' | 'blown' | 'through' | 'gone' | 'lift' | 'teleport' | 'reset';

export class Ride {
  active = false;
  plane: SkyPlane | null = null;
  id = -1;
  /** Riding a torn-off wreck piece (a falling wing) instead of the plane. */
  piece: WreckPiece | null = null;
  /** Root space → the piece body's space (fixed at the split). */
  private readonly rootInPiece = new THREE.Matrix4();
  /** Root-space feet position and the part under them. */
  readonly local = new THREE.Vector3();
  part = '';
  /** Body yaw inside the frame (rad, 0 = facing the nose), crouching, walk speed now (m/s). */
  yawRel = 0;
  crouch = false;
  walk = 0;
  age = 0;
  /** LOCAL pelvis placed by the last postStep (teleport detection, the camera). */
  readonly pelvis = new THREE.Vector3();
  /** The frame now (LOCAL root position + world rotation) and the point velocity under his feet. */
  readonly framePos = new THREE.Vector3();
  readonly frameQ = new THREE.Quaternion();
  readonly vel = new THREE.Vector3();
  private lastYaw = NaN;
  private upPrev = true;
  private pinT = 20;
  stats = { rides: 0, engines: 0, wings: 0, throughs: 0, tails: 0 };
  lastEnd: RideEnd | '' = '';

  private readonly rbT = { x: 0, y: 0, z: 0 };
  private readonly rbQ = { x: 0, y: 0, z: 0, w: 1 };
  private readonly rbV = { x: 0, y: 0, z: 0 };
  private readonly rbW = { x: 0, y: 0, z: 0 };
  private readonly deck: Deck = { y: NaN, part: '' };
  private readonly ray = { part: '', t: 0 };
  private readonly ids: string[] = [];

  constructor(
    private readonly ctx: GameContext,
    private readonly onStart: () => void,
    private readonly onEnd: (why: RideEnd, id: number) => void,
    /** Slow motion beats of the punches (scale, real seconds). */
    private readonly slowMo: (scale: number, seconds: number) => void,
  ) {}

  // ─────────────────────────────── getting on ───────────────────────────────
  /**
   * Touch-down check (each fixed step while flying free): a top surface under his feet he touches below touchSpeed
   * relative speed, or (eRange > 0: E pressed) one within eRange above. Returns true when he rides now.
   */
  tryLand(hero: IHero, dt: number, eRange: number, exclude = -1): boolean {
    const ctx = this.ctx;
    const s = hero.state;
    const hp = s.position;
    const list = skyPlanes(ctx);
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (p.gone || p.down || p.id === exclude) continue;
      const body = bodyOf(ctx, p);
      if (!body) continue;
      const t = body.translation(this.rbT);
      const lv = body.linvel(this.rbV);
      // the plane at the end of this step (the hero's position is)
      _p.set(t.x + lv.x * dt, t.y + lv.y * dt, t.z + lv.z * dt);
      const R = Math.max(p.visual.dims.span, p.visual.dims.length) * 0.6 + 10 + eRange;
      if (_p.distanceToSquared(hp) > R * R) continue;
      const r = body.rotation(this.rbQ);
      _q.set(r.x, r.y, r.z, r.w);
      _a.subVectors(hp, _p).applyQuaternion(_qi.copy(_q).invert());
      highestDeck(p.visual, p.visual.root, _a.x, _a.z, this.deck, eRange > 0 ? 1 : 0.3);
      if (this.deck.y !== this.deck.y) continue;
      const h = _a.y - HIP - this.deck.y;
      const rel = _b.set(s.velocity.x - lv.x, s.velocity.y - lv.y, s.velocity.z - lv.z).length();
      const touch = h > -1.3 && h < 0.5 && rel < HP.ride.touchSpeed;
      const reach = eRange > 0 && h > -1.3 && h < eRange;
      if (!touch && !reach) continue;
      _a.y = this.deck.y;
      this.enter(hero, p, _a, this.deck.part);
      return true;
    }
    return false;
  }

  /** Stand on plane p at root-space feet `local` (part under them). */
  enter(hero: IHero, p: SkyPlane, local: THREE.Vector3, part: string): void {
    this.active = true;
    this.plane = p;
    this.id = p.id;
    this.piece = null;
    this.local.copy(local);
    this.part = part;
    this.crouch = false;
    this.walk = 0;
    this.age = 0;
    this.lastYaw = NaN;
    this.upPrev = true; // Space held from the flight must be released first
    // face where he looks, inside the frame
    const body = bodyOf(this.ctx, p);
    if (body) {
      const r = body.rotation(this.rbQ);
      _q.set(r.x, r.y, r.z, r.w);
      const s = hero.state;
      _f.set(Math.sin(s.yaw), 0, Math.cos(s.yaw)).applyQuaternion(_qi.copy(_q).invert());
      this.yawRel = Math.atan2(_f.x, _f.z);
    }
    hero.external?.(OWNER, true);
    hero.ignoreSky?.(p.id);
    try {
      this.ctx.skyTraffic?.pin(p.id, 120);
    } catch {
      /* sky gone */
    }
    this.stats.rides++;
    this.onStart();
  }

  // ─────────────────────────────── per step ───────────────────────────────
  /** Fixed step (after the hero's external no-op step): walking input, decks, leaving. */
  step(hero: IHero, dt: number): void {
    if (!this.active) return;
    const ctx = this.ctx;
    const p = this.plane;
    if (!p || p.gone) {
      this.leave(hero, 'gone');
      return;
    }
    // someone else moved him (teleport, blink, reset)
    if (this.age > 0 && hero.state.position.distanceToSquared(this.pelvis) > 4) {
      this.leave(hero, 'teleport', false);
      return;
    }
    this.age += dt;
    if (!this.framePose(this.framePos, this.frameQ)) {
      // the plane split under him: ride the piece he stands on, else fall
      if (!this.toPiece()) {
        this.leave(hero, 'gone');
        return;
      }
      if (!this.framePose(this.framePos, this.frameQ)) {
        this.leave(hero, 'gone');
        return;
      }
    }
    // rolled past ~100°: thrown off
    _a.copy(UP).applyQuaternion(this.frameQ);
    if (_a.y < -0.15) {
      this.leave(hero, 'rolled');
      return;
    }
    const st = ctx.input.state;
    const enabled = ctx.input.enabled !== false;
    const up = enabled && st.up > 0.5;
    if (up && !this.upPrev) {
      this.leave(hero, 'jump');
      return;
    }
    this.upPrev = up;
    this.crouch = enabled && st.down > 0.5;
    // walking, relative to the look, in the frame
    const s = hero.state;
    const fy = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    const still = !enabled || s.charging; // H02 charging on the wing: a stance
    // keyboard without pointer lock: A / D turn his look (H01), they do not strafe
    const keyTurn = typeof document !== 'undefined' && !document.pointerLockElement && ctx.input.lastDevice === 'keyboard';
    const mx = still || keyTurn ? 0 : st.moveX, my = still ? 0 : st.moveY;
    _d.set(fy * my - fz * mx, 0, fz * my + fy * mx);
    const ml = Math.min(1, _d.length());
    _qi.copy(this.frameQ).invert();
    let speed = 0;
    if (ml > 0.08 && !this.crouch) {
      _d.applyQuaternion(_qi);
      _d.y = 0;
      const l = _d.length();
      if (l > 1e-4) {
        _d.multiplyScalar(ml / l);
        speed = (st.boost ? HP.ride.run : HP.ride.walk) * ml;
        const nx = this.local.x + _d.x * speed * dt, nz = this.local.z + _d.z * speed * dt;
        const frame = this.frameObj();
        deckAt(p.visual, frame, nx, nz, this.local.y, this.deck, 1.2, 0, this.piece ? this.piece.parts : null);
        if (this.deck.y !== this.deck.y) {
          // walked off the edge: he flies on from there
          this.local.x = nx;
          this.local.z = nz;
          this.leave(hero, 'fell');
          return;
        }
        this.local.set(nx, this.deck.y, nz);
        this.part = this.deck.part;
        this.yawRel = turn(this.yawRel, Math.atan2(_d.x, _d.z), 10 * dt);
      }
    } else {
      // standing: square up to the look
      _f.set(fy, 0, fz).applyQuaternion(_qi);
      if (_f.x * _f.x + _f.z * _f.z > 0.01) this.yawRel = turn(this.yawRel, Math.atan2(_f.x, _f.z), 6 * dt);
      // the deck may have lost a part (punched off): re-check under the feet
      deckAt(p.visual, this.frameObj(), this.local.x, this.local.z, this.local.y, this.deck, 1.2, 0.2, this.piece ? this.piece.parts : null);
      if (this.deck.y !== this.deck.y) {
        this.leave(hero, 'fell');
        return;
      }
      this.local.y = this.deck.y;
      this.part = this.deck.part;
    }
    this.walk = speed;
    // keep it real while he is on it
    this.pinT -= dt;
    if (!this.piece && this.pinT <= 0) {
      this.pinT = 20;
      try {
        ctx.skyTraffic?.pin(p.id, 60);
      } catch {
        /* sky gone */
      }
    }
  }

  /** Feature postStep (after the physics step): his pose from the body the plane's interpolator just captured. */
  place(hero: IHero): void {
    if (!this.active) return;
    if (!this.framePose(this.framePos, this.frameQ)) return; // the next step sorts it out
    // the crouch clip bends the knees itself: the pelvis stays at HIP (no sinking into the wing)
    const hip = HIP;
    _a.set(this.local.x, this.local.y + hip, this.local.z).applyQuaternion(this.frameQ).add(this.framePos);
    // the point velocity under his feet: v + ω × r
    const b = this.frameBody();
    if (b) {
      const lv = b.linvel(this.rbV);
      const av = b.angvel(this.rbW);
      const t = b.translation(this.rbT);
      _b.set(_a.x - t.x, _a.y - t.y, _a.z - t.z);
      this.vel.set(lv.x + av.y * _b.z - av.z * _b.y, lv.y + av.z * _b.x - av.x * _b.z, lv.z + av.x * _b.y - av.y * _b.x);
    }
    const f = floorOf(this.ctx, _a.x, _a.z);
    hero.setPose?.(_a, this.vel, Math.max(0, _a.y - hip - f.y));
    this.pelvis.copy(_a);
    // the body stands in the frame, leaning into the wind (harder crouched / at speed)
    const sp = this.vel.length();
    const lean = Math.min(0.42, 0.08 + sp / 900) * Math.cos(this.yawRel) * (this.crouch ? 0.6 : 1);
    hero.bodyFrame?.(this.frameQ, this.yawRel, lean);
    hero.pose?.(this.crouch ? 'charge' : this.walk > 6 ? 'run' : this.walk > 0.3 ? 'walk' : 'guard', false);
    // the look turns with the plane (a banking jumbo carries the camera along)
    _f.set(0, 0, 1).applyQuaternion(this.frameQ);
    const yaw = Math.atan2(_f.x, _f.z);
    if (this.lastYaw === this.lastYaw) {
      let dy = yaw - this.lastYaw;
      if (dy > Math.PI) dy -= Math.PI * 2;
      else if (dy < -Math.PI) dy += Math.PI * 2;
      (hero.state as HeroState).yaw += dy;
    }
    this.lastYaw = yaw;
  }

  /** Get off: the controller flies on from where he stands with the point velocity (+ kick). */
  leave(hero: IHero, why: RideEnd, keepVel = true, kick?: THREE.Vector3): void {
    if (!this.active) return;
    this.active = false;
    this.lastEnd = why;
    hero.external?.(OWNER, false);
    hero.bodyFrame?.(null);
    hero.pose?.(null);
    const s = hero.state;
    if (keepVel) {
      s.velocity.copy(this.vel);
      if (why === 'jump') s.velocity.addScaledVector(_a.copy(UP).applyQuaternion(this.frameQ), 10);
      if (kick) s.velocity.add(kick);
    }
    const id = this.id;
    this.plane = null;
    this.piece = null;
    this.id = -1;
    this.onEnd(why, id);
  }

  // ─────────────────────────────── punches ───────────────────────────────
  /** FIRE while riding: what he faces. Report text. */
  punch(hero: IHero): string {
    const p = this.plane;
    if (!this.active || !p) return 'error: not riding';
    if (this.piece) return this.kickOff(hero);
    const vis = p.visual;
    const frame = vis.root;
    const s = hero.state;
    // chest + look in root space
    const ch = _a.set(this.local.x, this.local.y + HIP + (this.crouch ? 0 : 0.45), this.local.z);
    const cp = Math.cos(s.pitch);
    const lr = _f.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp).applyQuaternion(_qi.copy(this.frameQ).invert());
    // 1. an engine within reach, roughly ahead
    let best: PlaneEngineInfo | null = null;
    let bs = Infinity;
    for (const e of vis.engines) {
      const info = vis.partByName[e.part];
      if (!info || !onFrame(info, frame)) continue;
      _d.subVectors(e.thrustPoint, ch);
      const d = _d.length();
      if (d > HP.ride.engineReach + e.radius) continue;
      const dot = d > 1e-3 ? _d.dot(lr) / d : 1;
      if (dot < 0.2 && d > 4) continue;
      const sc = d - 3 * dot;
      if (sc < bs) {
        bs = sc;
        best = e;
      }
    }
    if (best) return this.punchEngine(hero, best);
    // 2. the first part along the look
    if (rayBoxes(vis, frame, ch, lr, 9, this.ray)) {
      const part = this.ray.part;
      const info = vis.partByName[part];
      if (info?.kind === 'engine') {
        const e = vis.engines.find((x) => x.part === part);
        if (e) return this.punchEngine(hero, e);
      }
      _b.copy(ch).addScaledVector(lr, this.ray.t);
      if (info?.kind === 'wing') return this.punchWing(hero, part);
      if (info?.kind === 'tail') return this.punchTail(hero);
      if (info) return this.punchThrough(hero, _b);
    }
    // 3. the deck under his feet
    const info = vis.partByName[this.part];
    if (info?.kind === 'wing') return this.punchWing(hero, this.part);
    if (info?.kind === 'tail') return this.punchTail(hero);
    _b.copy(this.local);
    _b.y -= 0.3;
    return this.punchThrough(hero, _b);
  }

  /** `hero punch engine <n>` etc. (video maker). */
  punchNamed(hero: IHero, what: string, n: number): string {
    const p = this.plane;
    if (!this.active || !p) return 'error: not riding a plane (hero ride wing left)';
    const vis = p.visual;
    if (what === 'engine') {
      const e = vis.engines.find((x) => x.index === n) ?? null;
      if (!e) return `error: no engine ${n} (${vis.engines.length} engines)`;
      const info = vis.partByName[e.part];
      if (!info || info.object.parent !== vis.root) return `error: engine ${n} is gone already`;
      return this.punchEngine(hero, e);
    }
    if (what === 'wing left' || what === 'wing right') {
      const side = what === 'wing left' ? 'L' : 'R';
      const part = vis.partByName[`wing${side}1`] ? `wing${side}1` : '';
      if (!part) return 'error: no such wing';
      return this.punchWing(hero, part);
    }
    if (what === 'tail') return this.punchTail(hero);
    _b.copy(this.local);
    _b.y -= 0.3;
    return this.punchThrough(hero, _b);
  }

  private punchEngine(hero: IHero, e: PlaneEngineInfo): string {
    const ctx = this.ctx;
    const p = this.plane!;
    const vis = p.visual;
    const tracked = p.tracked;
    let joint = vis.breakModes.engineMount[e.index];
    if (!joint || tracked.brokenJoints.has(joint)) {
      joint = '';
      for (const j of vis.joints) if ((j.a === e.part || j.b === e.part) && !tracked.brokenJoints.has(j.id)) joint = j.id;
    }
    const W = _w.copy(e.thrustPoint).applyQuaternion(this.frameQ).add(this.framePos);
    const at = W.clone();
    // the pylon it hung from (fire trail there)
    let pylon = '';
    for (const j of vis.joints) {
      if (j.id !== joint) continue;
      pylon = j.a === e.part ? j.b : j.a;
    }
    let torn = 0;
    for (const x of vis.engines) {
      const info = vis.partByName[x.part];
      if (!info || info.object.parent !== vis.root || x === e) torn++;
    }
    const last = torn >= vis.engines.length;
    try {
      vis.setEngineDamaged(e.index, true);
      if (joint) ctx.breakup.breakJoints(tracked, [joint], { center: at, energy: 400, kind: 'engine' });
      ctx.fx.explosionEx?.({ position: at, velocity: this.vel.clone(), radius: Math.max(3, e.radius * 4), kind: 'engine', light: true });
      ctx.fx.debrisBurst?.({ position: at, velocity: this.vel.clone(), count: 18, size: Math.max(0.25, e.radius * 0.35), kind: 'metal' });
      const pi = pylon ? vis.partByName[pylon] : undefined;
      if (pi && pi.object.parent && ctx.fx.attachTrail) {
        const off = new THREE.Vector3().copy(e.thrustPoint).sub(pi.com).clampLength(0, 6);
        ctx.fx.attachTrail(pi.object, off, { fire: 1, smoke: 1, size: Math.max(0.8, e.radius * 1.2) });
        vis.setCharred(pylon, 0.7);
      }
      ctx.damage?.apply({ position: at, radius: 6, impulse: 10, kind: 'explosion', source: 'hero.enginePunch', legacyEvent: false });
    } catch (err) {
      reportError('[heroPlanes] engine punch failed', err);
    }
    // the last engine gone: it rolls over and goes down
    if (last && !p.hit) {
      ctx.skyTraffic?.markHit(p);
      this.roll(p, Math.sign(e.thrustPoint.x) || 1);
    }
    this.stats.engines++;
    hero.strike?.('hook');
    hero.fovPunch?.(9);
    hero.shake?.(0.75);
    this.slowMo(0.35, 0.55);
    ctx.events.emit('heroAction', { kind: 'enginePunch', position: at, id: p.id, size: e.radius, power: 1 });
    // blown off the wing: away from the blast, up, then he recovers (a short tumble)
    _d.subVectors(this.pelvis, at);
    if (_d.lengthSq() < 1e-4) _d.set(0, 1, 0);
    _d.normalize().multiplyScalar(18);
    _d.y += 9;
    this.leave(hero, 'blown', true);
    hero.knock(_d);
    return `💥 Engine ${e.index} punched off its pylon${last ? ': no engines left, it rolls over' : ''}`;
  }

  private punchWing(hero: IHero, part: string): string {
    const ctx = this.ctx;
    const p = this.plane!;
    const vis = p.visual;
    const tracked = p.tracked;
    inboardJoints(vis, part, tracked.brokenJoints, this.ids);
    if (!this.ids.length) return this.punchThrough(hero, _b.copy(this.local));
    // where the break line is (world), the frame before the split (for the piece he may ride on)
    let jp: THREE.Vector3 | null = null;
    for (const j of vis.joints) if (j.id === this.ids[0]) jp = j.position;
    const at = new THREE.Vector3().copy(jp ?? vis.partByName[part].boxCenter).applyQuaternion(this.frameQ).add(this.framePos);
    _m.compose(this.framePos, this.frameQ, ONE); // root → world now
    if (!p.hit) ctx.skyTraffic?.markHit(p);
    let pieces: WreckPiece[] = [];
    try {
      pieces = ctx.breakup.breakJoints(tracked, this.ids.slice(), { center: at, energy: 300, kind: 'impact' });
      ctx.fx.sparks(at, _d.copy(UP).applyQuaternion(this.frameQ), 1);
      ctx.fx.debrisBurst?.({ position: at, velocity: this.vel.clone(), count: 24, size: Math.max(0.3, vis.dims.span * 0.006), kind: 'metal' });
      const info = vis.partByName[part];
      if (info?.object.parent && ctx.fx.attachTrail) {
        const off = new THREE.Vector3().set(-Math.sign(info.boxCenter.x) * info.halfExtents.x * 0.8, 0, 0).clampLength(0, 12);
        ctx.fx.attachTrail(info.object, off, { fire: 1, smoke: 1, size: Math.max(0.9, vis.dims.span * 0.025) });
      }
      ctx.damage?.apply({ position: at, radius: 5, impulse: 8, kind: 'impact', source: 'hero.wingPunch', legacyEvent: false });
    } catch (err) {
      reportError('[heroPlanes] wing punch failed', err);
    }
    this.roll(p, Math.sign(vis.partByName[part]?.boxCenter.x ?? 1) || 1);
    this.stats.wings++;
    hero.strike?.('uppercut');
    hero.fovPunch?.(10);
    hero.shake?.(0.8);
    this.slowMo(0.4, 0.8);
    ctx.events.emit('heroAction', { kind: 'wingBreak', position: at, id: p.id, size: vis.dims.span, power: 1 });
    // still standing on the main body?
    const mine = vis.partByName[this.part];
    if (mine && mine.object.parent === vis.root && bodyOf(ctx, p)) return `🪽 ${part[4] === 'L' ? 'Left' : 'Right'} wing torn off`;
    // he rides the wing he stood on down
    for (const pc of pieces) {
      if (pc.parts.indexOf(this.part) < 0) continue;
      this.ridePiece(pc, _m);
      return `🪽 Wing torn off: riding it down`;
    }
    if (this.toPiece()) return `🪽 Wing torn off: riding it down`;
    this.leave(hero, 'gone');
    return `🪽 Wing torn off`;
  }

  /** Punch through the skin at root point q: joints within throughR break, the cabin spills, he falls through. */
  private punchThrough(hero: IHero, q: THREE.Vector3): string {
    const ctx = this.ctx;
    const p = this.plane!;
    const vis = p.visual;
    const tracked = p.tracked;
    // H06: an intact plane with a cabin: he crashes down through the roof INTO the cabin (boarding: the plane is yours,
    // Kestrel walks the aisle) instead of tearing it open and falling out below
    const hc = ctx.features.heroCabin;
    if (!this.piece && hc?.boardable(p.id)) {
      const roof = { x: q.x, y: q.y, z: q.z };
      this.leave(hero, 'through', false);
      const r = hc.board(p.id, { roof });
      if (!r.startsWith('error')) {
        this.stats.throughs++;
        return `👊 Through the roof into the cabin · ${r}`;
      }
    }
    jointsNear(vis, q, HP.ride.throughR, tracked.brokenJoints, this.ids);
    const at = new THREE.Vector3().copy(q).applyQuaternion(this.frameQ).add(this.framePos);
    const down = new THREE.Vector3(0, -1, 0).applyQuaternion(this.frameQ);
    if (!p.hit) ctx.skyTraffic?.markHit(p);
    try {
      if (this.ids.length) ctx.breakup.breakJoints(tracked, this.ids.slice(), { center: at, energy: 500, kind: 'impact' });
      const v = this.vel.clone().addScaledVector(down, -10);
      const sz = Math.max(0.3, vis.dims.height * 0.06);
      ctx.fx.debrisBurst?.({ position: at, velocity: v, count: 36, size: sz, kind: 'panel' });
      ctx.fx.debrisBurst?.({ position: at, velocity: v, count: 22, size: sz * 0.8, kind: 'cushion' });
      ctx.fx.debrisBurst?.({ position: at, velocity: v, count: 30, size: sz * 0.5, kind: 'paper' });
      ctx.fx.mist?.(at, this.vel, Math.max(4, vis.dims.height));
      ctx.fx.sparks(at, down.clone().negate(), 1);
      ctx.damage?.apply({ position: at, radius: 4, impulse: 8, kind: 'impact', source: 'hero.punchThrough', legacyEvent: false });
      this.passengers(at, down, vis.dims.height);
    } catch (err) {
      reportError('[heroPlanes] punch through failed', err);
    }
    this.stats.throughs++;
    hero.strike?.('uppercut');
    hero.fovPunch?.(11);
    hero.shake?.(0.85);
    this.slowMo(0.35, 0.7);
    ctx.events.emit('heroAction', { kind: 'punchThrough', position: at, id: p.id, size: vis.dims.span, power: 1 });
    // a damaged plane / no cabin (H06 boards intact cabins above): he falls through and out below
    this.leave(hero, 'through', true, down.multiplyScalar(16));
    // through the hole: start below the skin
    const s = hero.state;
    _a.copy(at).addScaledVector(_d.set(0, -1, 0).applyQuaternion(this.frameQ), Math.max(3, vis.dims.height * 0.9));
    hero.teleport(_a, s.velocity);
    return `👊 Punched through the fuselage${this.ids.length ? ` (${this.ids.length} joints)` : ''}`;
  }

  private punchTail(hero: IHero): string {
    const ctx = this.ctx;
    const p = this.plane!;
    const vis = p.visual;
    const tracked = p.tracked;
    this.ids.length = 0;
    for (const id of vis.breakModes.tailRequired) if (!tracked.brokenJoints.has(id)) this.ids.push(id);
    for (const id of vis.breakModes.tailOptional) if (!tracked.brokenJoints.has(id)) this.ids.push(id);
    if (!this.ids.length) return this.punchThrough(hero, _b.copy(this.local));
    const fin = vis.partByName.fin ?? vis.partByName.tailCone;
    const at = new THREE.Vector3().copy(fin ? fin.boxCenter : this.local).applyQuaternion(this.frameQ).add(this.framePos);
    if (!p.hit) ctx.skyTraffic?.markHit(p);
    try {
      ctx.breakup.breakJoints(tracked, this.ids.slice(), { center: at, energy: 350, kind: 'tail' });
      ctx.fx.debrisBurst?.({ position: at, velocity: this.vel.clone(), count: 20, size: 0.5, kind: 'metal' });
      ctx.fx.sparks(at, _d.copy(UP).applyQuaternion(this.frameQ), 1);
    } catch (err) {
      reportError('[heroPlanes] tail punch failed', err);
    }
    this.stats.tails++;
    hero.strike?.('kick');
    hero.fovPunch?.(8);
    hero.shake?.(0.6);
    this.slowMo(0.45, 0.5);
    ctx.events.emit('heroAction', { kind: 'wingBreak', position: at, id: p.id, size: vis.dims.span, power: 0.8 });
    const mine = vis.partByName[this.part];
    if (!(mine && mine.object.parent === vis.root && bodyOf(ctx, p)) && !this.toPiece()) this.leave(hero, 'gone');
    return '💥 Tail snapped off';
  }

  /** On a wreck piece: FIRE kicks it away and he leaps clear. */
  private kickOff(hero: IHero): string {
    const pc = this.piece;
    const up = _d.copy(UP).applyQuaternion(this.frameQ);
    if (pc) {
      try {
        const m = Math.max(500, pc.mass);
        pc.body.applyImpulse({ x: -up.x * m * 12, y: -up.y * m * 12, z: -up.z * m * 12 }, true);
      } catch {
        /* gone */
      }
    }
    hero.strike?.('kick');
    hero.shake?.(0.5);
    this.ctx.events.emit('heroAction', { kind: 'jab', position: this.pelvis, power: 1 });
    this.leave(hero, 'jump', true, up.multiplyScalar(14));
    return '🦶 Kicked the wreck away';
  }

  /** Passengers tumble out of the gash (C03 ragdolls, flailing). */
  private passengers(at: THREE.Vector3, down: THREE.Vector3, h: number): void {
    const rag = this.ctx.ragdolls;
    const n = Math.round(HP.ride.passengers * (this.ctx.quality.level === 'low' ? 0.5 : 1));
    if (!rag || n <= 0) return;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 6 + Math.random() * 10;
      try {
        rag.launch({
          from: { x: at.x + down.x * h * 0.4 + Math.cos(a) * 1.5, y: at.y + down.y * h * 0.4, z: at.z + down.z * h * 0.4 + Math.sin(a) * 1.5, yaw: a, clip: 'sitPilot' },
          velocity: { x: this.vel.x * 0.92 + Math.cos(a) * sp - down.x * 4, y: this.vel.y * 0.92 + 3 + Math.random() * 6, z: this.vel.z * 0.92 + Math.sin(a) * sp - down.z * 4 },
          spin: { x: (Math.random() - 0.5) * 8, y: (Math.random() - 0.5) * 6, z: (Math.random() - 0.5) * 8 },
          owner: { kind: 'none' },
          source: 'plane',
          conscious: true,
        });
      } catch {
        /* pool full */
      }
    }
  }

  /** A broken plane rolls toward its broken side (side +1 = the left wing, +X) and noses down. */
  private roll(p: SkyPlane, side: number): void {
    const b = bodyOf(this.ctx, p);
    if (!b) return;
    _w.set(0.12, (Math.random() - 0.5) * 0.1, -side * 0.7).applyQuaternion(this.frameQ);
    b.setAngvel(_w, true);
  }

  // ─────────────────────────────── frames ───────────────────────────────
  private frameObj(): THREE.Object3D | null {
    return this.piece ? this.piece.object : this.plane ? this.plane.visual.root : null;
  }

  private frameBody(): RAPIER_T.RigidBody | null {
    if (this.piece) {
      try {
        return this.ctx.physics.world.bodies.contains(this.piece.body.handle) ? this.piece.body : null;
      } catch {
        return null;
      }
    }
    return this.plane ? bodyOf(this.ctx, this.plane) : null;
  }

  /** Root space → world now (LOCAL): pos + rotation. false = the body is gone. */
  private framePose(pos: THREE.Vector3, quat: THREE.Quaternion): boolean {
    const b = this.frameBody();
    if (!b) return false;
    const t = b.translation(this.rbT);
    const r = b.rotation(this.rbQ);
    if (!this.piece) {
      pos.set(t.x, t.y, t.z);
      quat.set(r.x, r.y, r.z, r.w);
      return true;
    }
    _m2.compose(_p.set(t.x, t.y, t.z), _q.set(r.x, r.y, r.z, r.w), ONE).multiply(this.rootInPiece);
    _m2.decompose(pos, quat, _s);
    return true;
  }

  /** Ride wreck piece pc; rootToWorld = the plane's root → world at the split. */
  private ridePiece(pc: WreckPiece, rootToWorld: THREE.Matrix4): void {
    const t = pc.body.translation(this.rbT);
    const r = pc.body.rotation(this.rbQ);
    _m2.compose(_p.set(t.x, t.y, t.z), _q.set(r.x, r.y, r.z, r.w), ONE).invert();
    this.rootInPiece.multiplyMatrices(_m2, rootToWorld);
    this.piece = pc;
    this.lastYaw = NaN;
  }

  /** The plane split (someone else did it): find the piece holding the part under his feet. */
  private toPiece(): boolean {
    const pieces = this.ctx.breakup.pieces;
    for (const pc of pieces) {
      if (pc.parts.indexOf(this.part) < 0) continue;
      // the frame at the split ≈ the last frame, moved on by its velocity for a step
      _p.copy(this.framePos).addScaledVector(this.vel, 1 / 60);
      _m.compose(_p, this.frameQ, ONE);
      this.ridePiece(pc, _m);
      return true;
    }
    return false;
  }

  shift(dx: number, dz: number): void {
    for (const v of [this.pelvis, this.framePos]) {
      v.x -= dx;
      v.z -= dz;
    }
  }
}

function turn(a: number, b: number, step: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  if (Math.abs(d) <= step) return b;
  return a + Math.sign(d) * step;
}
