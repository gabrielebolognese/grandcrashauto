import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { len2 } from '../../npc/nogc';
import { HIP } from '../hero/Controller';
import type { FoeHit } from '../hero/foes';
import { HeroSystem } from '../hero/HeroSystem';
import type { HeroActionId, HeroPower } from '../hero/types';
import { ComboTarget, acquire, acquireWords } from '../hero-combos/targets';
import { HB } from './config';
import { Ghosts } from './Ghosts';
import { Wake } from './Wake';
import type { HeroBlinkApi } from './types';

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const STRIKES = ['jabL', 'jabR', 'hook', 'kick', 'uppercut'] as const;
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = { x: 0, y: 0, z: 0 };
const _t = { x: 0, y: 0, z: 0 };
const _w = { x: 0, y: 0, z: 0 };
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });

/** Compass words → yaw (yaw 0 = +Z = south; north = −Z). */
function compassYaw(w: string): number {
  switch (w) {
    case 'n':
    case 'north':
      return Math.PI;
    case 'e':
    case 'east':
      return Math.PI / 2;
    case 's':
    case 'south':
      return 0;
    case 'w':
    case 'west':
      return -Math.PI / 2;
    default: {
      const d = Number(w);
      return Number.isFinite(d) ? Math.PI - d * DEG : NaN;
    }
  }
}

const enum Bar {
  Off,
  On,
}

/**
 * H08 · BLINK & SPEED MOVES (a HeroPower of H01, priority 6). Blink (V / SPECIAL2 / BLINK) to the crosshair ≤ 600 m ×
 * form, never inside geometry, speed kept along the new look, afterimages along the path (ANY blink: H01's / H03's
 * blink-behind arrive through the `heroAction` 'blink' event with `from`). Afterimage dodge (double-tap A/D, the stick
 * flicked twice, a direction + Shift on foot): 8 m sidestep, a ghost left as a decoy. Super-speed dash (BOOST held
 * within 15 m of the floor): H01's controller overdrive hugs the ground at 360 m/s × form; the boom / vapour cone are
 * H01's; the Wake works the corridor behind him. Blink barrage (V on a target ≤ 60 m): up to 5 stops round it in 2 s
 * real time while the world runs at 0.05, a punch stored at each; then every hit lands in the same frame.
 */
export class BlinkSystem implements FeatureSystem, HeroBlinkApi {
  readonly name = 'heroBlink';
  private ghosts: Ghosts;
  private wake: Wake;
  private offs: (() => void)[] = [];
  private removePower: (() => void) | null = null;
  private rclock = 0;
  // blink
  private lastBlinkT = -9;
  blinks = 0;
  /** A barrage blink in flight: the listener leaves ONE long ghost at the stop instead of a trail. */
  private barrageBlink = false;
  // dodge
  private xPrev = 0;
  private xEdgeT = -9;
  private xEdgeS = 0;
  private boostPrev = false;
  dodges = 0;
  private readonly decoyAt = new THREE.Vector3();
  private decoyT = -9;
  // dash
  private holdT = 0;
  dashing = false;
  private cmdT = 0;
  private cmdSpeed = 0;
  private cmdYaw = NaN;
  dashes = 0;
  peak = 0;
  private dashAgl: number = HB.dashAgl;
  // barrage
  private bar: Bar = Bar.Off;
  private readonly target = new ComboTarget();
  private barT0 = 0;
  private barLast = 0;
  private barAuto = false;
  private barA0 = 0;
  private stops = 0;
  private readonly hitP: THREE.Vector3[] = Array.from({ length: 8 }, () => new THREE.Vector3());
  private readonly hitD: THREE.Vector3[] = Array.from({ length: 8 }, () => new THREE.Vector3());
  private hitStopT = 0;
  readonly last = { hits: 0, kind: '', label: '', frame: -1, resolved: 0 };

  readonly power: HeroPower = {
    id: 'heroBlink',
    priority: 6,
    onAction: (a, ph) => this.onAction(a, ph),
    fixedUpdate: (dt) => this.heroStep(dt),
    update: () => this.heroFrame(),
    onReset: () => this.reset(),
    command: (args) => this.command(args),
    status: (out) => this.statusInto(out),
  };

  constructor(private readonly ctx: GameContext) {
    this.ghosts = new Ghosts(ctx);
    this.wake = new Wake(ctx);
  }

  private sys(): HeroSystem | null {
    const h = this.ctx.hero;
    return h instanceof HeroSystem ? h : null;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.ghosts.init();
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        this.ghosts.shift(delta.x, delta.z);
        this.wake.shift(delta.x, delta.z);
        this.target.shift(delta.x, delta.z);
        this.decoyAt.x -= delta.x;
        this.decoyAt.z -= delta.z;
        for (let i = 0; i < 8; i++) {
          this.hitP[i].x -= delta.x;
          this.hitP[i].z -= delta.z;
        }
      }),
      ctx.events.on('heroAction', (e) => {
        if (e.kind === 'blink' && e.from) this.onBlink(e.from, e.position);
      }),
      ctx.events.on('stateChanged', ({ to }) => {
        if (to === 'menu' || to === 'title' || to === 'garage') this.reset();
      }),
    );
    const h = ctx.hero;
    if (h) this.removePower = h.addPower(this.power);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.reset();
    const rp = this.removePower;
    this.removePower = null;
    if (rp) rp();
    this.ghosts.dispose();
  }

  /** R / Become away / menus: dash off, barrage cancelled (time back to 1), ghosts gone. */
  reset(): void {
    const sys = this.sys();
    if (this.dashing) sys?.overdrive(null);
    this.dashing = false;
    this.cmdT = 0;
    this.holdT = 0;
    if (this.bar !== Bar.Off) {
      this.bar = Bar.Off;
      this.target.clear();
    }
    this.ctx.game.holdTimeScale('hero.barrage', null);
    this.ctx.game.holdTimeScale('hero.barrageHit', null);
    this.hitStopT = 0;
    this.ghosts.clear();
    this.wake.clear();
  }

  // ───────────────────────────── frame / step ─────────────────────────────
  /** Feature update (every frame the world simulates, hero or not): ghosts fade on real time, the barrage clock. */
  update(): void {
    const realDt = this.ctx.engine.realDt;
    this.rclock += realDt;
    this.ghosts.update(realDt);
    if (this.hitStopT > 0) {
      this.hitStopT -= realDt;
      if (this.hitStopT <= 0) this.ctx.game.holdTimeScale('hero.barrageHit', null);
    }
    if (this.bar === Bar.On) {
      const sys = this.sys();
      if (!sys?.active) {
        this.resolve();
        return;
      }
      const age = this.rclock - this.barT0;
      const since = this.rclock - this.barLast;
      if (this.barAuto && this.stops < HB.stops && since >= HB.autoGap) this.nextStop(sys);
      else if (age >= HB.window || (this.stops >= HB.stops && since >= 0.2) || (!this.barAuto && since >= HB.idle)) this.resolve();
    }
  }

  /** Feature fixed step: the wake corridor keeps working through its queue after the dash ends. */
  fixedUpdate(dt: number): void {
    if (!this.dashing) this.wake.idle(dt);
    if (this.wake.busy) this.wake.step();
  }

  /** The hero's step (power): feed the wake while dashing; the command dash timer; leave the dash when it climbs out. */
  private heroStep(dt: number): void {
    const sys = this.sys();
    if (!sys || !this.dashing) return;
    const s = sys.ctl.state;
    const p = s.position;
    if (s.speed > this.peak) this.peak = s.speed;
    const g = sys.ctl.floorAt(p.x, p.z);
    const w = sys.ctl.waterAt(p.x, p.z);
    const water = w === w && w > g;
    const floor = water ? w : g;
    if (s.speed > 120 && p.y - HIP - floor < HB.dashAglMax + 3) this.wake.push(p.x, p.y, p.z, dt, s.speed, floor, water);
    else this.wake.idle(dt);
    if (this.cmdT > 0) {
      this.cmdT -= dt;
      if (this.cmdT <= 0) this.stopDash(sys);
    }
  }

  /** The hero's frame (power, hero active): input for the dodge and the dash. */
  private heroFrame(): void {
    const sys = this.sys();
    if (!sys) return;
    const ctx = this.ctx;
    const st = ctx.input.state;
    const s = sys.ctl.state;
    const busy = sys.ctl.external || s.grabbing || s.charging || ctx.game.state !== 'driving';
    // ── dodge: double-tap / double flick of the side input, or a side direction + BOOST press on foot ──
    const mx = st.moveX;
    const edge = Math.abs(mx) > 0.6 && Math.abs(this.xPrev) < 0.3;
    if (edge && !busy && this.bar === Bar.Off) {
      const sg = mx > 0 ? 1 : -1;
      if (sg === this.xEdgeS && this.rclock - this.xEdgeT < HB.dodgeWindow) {
        this.dodge(sys, sg);
        this.xEdgeT = -9;
      } else {
        this.xEdgeT = this.rclock;
        this.xEdgeS = sg;
      }
    }
    this.xPrev = mx;
    const boost = st.boost;
    const sideOnly = Math.abs(mx) > 0.5 && Math.abs(st.moveY) < 0.35;
    if (boost && !this.boostPrev && sideOnly && s.mode === 'ground' && !busy && this.bar === Bar.Off) this.dodge(sys, mx > 0 ? 1 : -1);
    this.boostPrev = boost;
    // ── super-speed dash: BOOST held low ──
    if (!this.dashing) {
      this.holdT = boost && !sideOnly ? this.holdT + ctx.engine.realDt : 0;
      const need = s.mode === 'ground' ? HB.holdGround : HB.holdAir;
      if (this.holdT >= need && s.agl < HB.dashAglMax && !busy && this.bar === Bar.Off && s.pitch < HB.exitPitch) this.startDash(sys, 0, 0);
      return;
    }
    // dashing: a command holds it, else BOOST does; looking up hard climbs out
    const held = this.cmdT > 0 || boost;
    if (!held || busy || (this.cmdT <= 0 && s.pitch > HB.exitPitch)) {
      this.stopDash(sys);
      return;
    }
    if (this.cmdT > 0 && Number.isFinite(this.cmdYaw)) s.yaw = this.cmdYaw;
    // the look pitch nudges the height he hugs (down = lower)
    this.dashAgl = Math.max(1.2, Math.min(HB.dashAglMax - 3, HB.dashAgl + s.pitch * 14));
    this.applyOverdrive(sys);
  }

  private applyOverdrive(sys: HeroSystem): void {
    const sp = this.cmdSpeed > 0 ? this.cmdSpeed : HB.dashSpeed * sys.powerScale();
    sys.overdrive({ speed: sp, accel: sp / Math.max(0.2, HB.dashAccelS), turnDeg: HB.dashTurn, agl: this.dashAgl });
  }

  // ───────────────────────────── moves ─────────────────────────────
  private startDash(sys: HeroSystem, sec: number, speed: number): void {
    this.dashing = true;
    this.holdT = 0;
    this.cmdT = sec;
    this.cmdSpeed = speed;
    this.dashes++;
    this.peak = 0;
    this.dashAgl = HB.dashAgl;
    this.applyOverdrive(sys);
    sys.fovPunch(6);
    sys.shake(0.3);
    const c = sys.centerOf(_a);
    sys.fxs.flare(c, 0.6, sys.kiColor);
    this.ctx.events.emit('heroAction', { kind: 'speedDash', position: c, power: Math.min(1, sys.powerScale() / 3.5) });
  }

  private stopDash(sys: HeroSystem): void {
    this.dashing = false;
    this.cmdT = 0;
    this.cmdSpeed = 0;
    this.cmdYaw = NaN;
    sys.overdrive(null);
  }

  /** V (or a command): a barrage on a target in the sights, else the blink to the crosshair. */
  private onAction(a: HeroActionId, ph: 'press' | 'release'): boolean {
    const sys = this.sys();
    if (!sys?.active || ph !== 'press') return false;
    if (a === 'fire') {
      if (this.bar !== Bar.On) return false;
      if (this.rclock - this.barLast >= 0.12 && this.stops < HB.stops) this.nextStop(sys);
      return true;
    }
    if (a !== 'blink') return false;
    // H03 owns V inside a fight (blink-behind a launched target)
    const cs = this.ctx.features.heroCombos?.state;
    if (cs && cs !== 'idle' && cs !== 'watch') return false;
    if (this.bar === Bar.On) {
      if (this.rclock - this.barLast >= 0.08 && this.stops < HB.stops) this.nextStop(sys);
      return true;
    }
    // a target in the sights within reach → the barrage
    try {
      if (acquire(this.ctx, sys, this.target, HB.barrageReach, HB.barrageCone) && this.barrageable()) {
        this.startBarrage(sys, false);
        return true;
      }
    } catch (err) {
      reportError('[heroBlink] barrage target failed', err);
    }
    this.target.clear();
    this.blinkCrosshair(sys);
    return true;
  }

  private barrageable(): boolean {
    const k = this.target.kind;
    return this.target.on && (k === 'car' || k === 'person' || k === 'piece' || k === 'prop' || k === 'plane' || k === 'ship' || k === 'foe');
  }

  /** The crosshair blink: hit point − 2 m along the ray (≤ range × form, max 3 km), else 300 m along the look. */
  blinkCrosshair(sys: HeroSystem): boolean {
    if (this.rclock - this.lastBlinkT < 1 / Math.max(1, HB.maxPerSec)) return false;
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_v);
    const c = sys.centerOf(_c);
    const range = Math.min(HB.rangeMax, HB.range * Math.max(1, sys.powerScale()));
    const aim = sys.aimNow();
    if (aim && aim.kind !== 'plane' && !aim.locked) {
      // along the camera ray to the hit point, pulled back
      _d.subVectors(aim.point, cam.position);
      const L = _d.length();
      _d.multiplyScalar(1 / Math.max(1e-3, L));
      _a.copy(aim.point).addScaledVector(_d, -HB.pullBack);
      if (_a.distanceTo(c) > range) _a.copy(c).addScaledVector(_d, range);
    } else if (aim) {
      // a soft-locked plane: beside it (H05 rides take it from there)
      _a.copy(aim.point);
      _d.subVectors(_a, c);
      const L = _d.length();
      _d.multiplyScalar(1 / Math.max(1e-3, L));
      _a.addScaledVector(_d, -Math.min(L, 12));
      if (_a.distanceTo(c) > range) _a.copy(c).addScaledVector(_d, range);
    } else {
      _d.copy(_v);
      _a.copy(c).addScaledVector(_v, Math.min(range, HB.missDist));
    }
    return this.blinkTo(sys, _a, _d);
  }

  /** Blink to a LOCAL point (pulled out of any solid back along `dir`), the speed kept along the look. */
  blinkTo(sys: HeroSystem, to: THREE.Vector3, dir: THREE.Vector3): boolean {
    this.safe(sys, to, dir);
    const s = sys.ctl.state;
    const cp = Math.cos(s.pitch);
    _b.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp).multiplyScalar(s.speed > 4 ? s.speed : 0);
    this.lastBlinkT = this.rclock;
    this.blinks++;
    sys.blinkTo(to, { vel: _b, punch: HB.punch });
    return true;
  }

  /** Never inside geometry: back along -dir in 2.5 m steps while the point is inside a solid, then lift out. */
  private safe(sys: HeroSystem, p: THREE.Vector3, dir: THREE.Vector3): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    const gr = groups(G.PLAYER, G.WORLD | G.PARKED);
    for (let i = 0; i < 12; i++) {
      _p.x = p.x;
      _p.y = p.y;
      _p.z = p.z;
      let pr: RAPIER_T.PointColliderProjection | null = null;
      try {
        pr = world.projectPoint(_p, true, undefined, gr);
      } catch {
        return;
      }
      if (!pr || !pr.isInside) break;
      if (i < 8) p.addScaledVector(dir, -2.5);
      else p.y += 6;
    }
    // under the floor (terrain / a deck): blinkTo lifts it, but keep the feet above it here too
    const g = sys.ctl.floorAt(p.x, p.z);
    if (p.y < g + HIP + 0.3) p.y = g + HIP + 0.3;
  }

  /** Every blink (H01 V, H03 blink-behind, ours): afterimages along the path; a barrage stop leaves one long ghost. */
  private onBlink(from: THREE.Vector3, to: THREE.Vector3): void {
    const sys = this.sys();
    if (!sys) return;
    const body = sys.character;
    const col = sys.kiColor;
    _v.subVectors(to, from);
    const L = _v.length();
    if (this.barrageBlink) {
      this.ghosts.spawn(body, 0, 0, 0, 1, HB.window + 0.8, col, _v.x, _v.y, _v.z, 0.4);
      return;
    }
    const n = Math.max(1, Math.min(6, Math.round(HB.ghosts)));
    for (let i = 0; i < n; i++) {
      const t = i / n;
      this.ghosts.spawn(body, _v.x * t, _v.y * t, _v.z * t, 0.45 + 0.55 * t, HB.ghostLife * (0.6 + 0.4 * t), col, _v.x, _v.y, _v.z, Math.min(3, HB.ghostSmear * (1 + L / 300)));
    }
  }

  /** 8 m sidestep in a blink of an eye (clipped by walls), a ghost left standing as the decoy. */
  dodge(sys: HeroSystem, side: number): boolean {
    const s = sys.ctl.state;
    const c = sys.centerOf(_c);
    _d.set(-Math.cos(s.yaw) * side, 0, Math.sin(s.yaw) * side);
    let dist = HB.dodgeDist;
    const world = this.ctx.physics.world;
    if (world) {
      _ray.origin.x = c.x;
      _ray.origin.y = c.y;
      _ray.origin.z = c.z;
      _ray.dir.x = _d.x;
      _ray.dir.y = 0;
      _ray.dir.z = _d.z;
      try {
        const hit = world.castRay(_ray, dist + 0.7, true, undefined, groups(G.PLAYER, G.WORLD | G.PARKED));
        if (hit) dist = Math.min(dist, hit.timeOfImpact - 0.7);
      } catch {
        /* world */
      }
    }
    if (dist < 1) return false;
    // the ghost stays where he stood
    this.ghosts.spawn(sys.character, 0, 0, 0, 0.9, HB.ghostLife * 1.4, sys.kiColor, _d.x, 0, _d.z, 0.9);
    this.decoyAt.copy(c);
    this.decoyT = this.rclock;
    _a.copy(c).addScaledVector(_d, dist);
    sys.fxs.streak(c, _a, sys.kiColor);
    _b.copy(s.velocity);
    const air = s.mode !== 'ground';
    if (!air) {
      // stay on the floor (a kerb, a slope)
      _a.y = sys.ctl.floorAt(_a.x, _a.z, c.y - HIP) + HIP;
    }
    sys.ctl.place(_a, _b, air);
    sys.fovPunch(3);
    this.dodges++;
    this.ctx.events.emit('heroAction', { kind: 'dodge', position: _a, power: 0.6, from: this.decoyAt });
    return true;
  }

  // ───────────────────────────── barrage ─────────────────────────────
  private startBarrage(sys: HeroSystem, auto: boolean): void {
    const t = this.target;
    this.bar = Bar.On;
    this.barAuto = auto;
    this.barT0 = this.rclock;
    this.stops = 0;
    const c = sys.centerOf(_c);
    this.barA0 = Math.atan2(c.x - t.pos.x, c.z - t.pos.z);
    this.ctx.game.holdTimeScale('hero.barrage', HB.timeScale);
    this.nextStop(sys);
  }

  /** Blink to the next stop round the target (a pentagram: every stop across from the last), punch, store the hit. */
  private nextStop(sys: HeroSystem): void {
    const t = this.target;
    if (this.stops >= HB.stops || !t.refresh(this.ctx, 0)) {
      this.resolve();
      return;
    }
    const k = this.stops;
    const ang = this.barA0 + k * (TAU * 2) / 5;
    const ux = Math.sin(ang), uz = Math.cos(ang);
    const r = t.radiusAlong(this.ctx, ux, uz) + 0.7;
    _a.set(t.pos.x + ux * r, t.pos.y + Math.min(0.4, t.top() * 0.3), t.pos.z + uz * r);
    // feet above the floor (a car on the street: he stands beside it)
    const g = sys.ctl.floorAt(_a.x, _a.z, _a.y);
    if (_a.y < g + HIP) _a.y = g + HIP;
    _d.set(-ux, 0, -uz);
    this.barrageBlink = true;
    try {
      sys.blinkTo(_a, { vel: _v.set(0, 0, 0), punch: 4 });
    } finally {
      this.barrageBlink = false;
    }
    // the punch, frozen mid-swing: the fist reaches the target's surface
    const hp = this.hitP[k], hd = this.hitD[k];
    hd.copy(_d);
    hp.set(t.pos.x + ux * (r - 0.75), _a.y + 0.25, t.pos.z + uz * (r - 0.75));
    sys.strike(STRIKES[k % STRIKES.length], Math.atan2(_d.x, _d.z), hp);
    sys.fxs.punch(hp, hd, 0.9, sys.kiColor);
    sys.shake(0.25);
    this.stops++;
    this.barLast = this.rclock;
    this.ctx.events.emit('heroAction', { kind: 'barrage', position: hp, n: this.stops, power: 0.7 });
  }

  /** Time snaps back: every stored hit lands in this frame (summed impulse, × damageK damage). */
  private resolve(): void {
    if (this.bar === Bar.Off) return;
    this.bar = Bar.Off;
    const ctx = this.ctx;
    ctx.game.holdTimeScale('hero.barrage', null);
    const sys = this.sys();
    const t = this.target;
    const n = this.stops;
    this.stops = 0;
    if (!sys || n === 0 || !t.on) {
      t.clear();
      return;
    }
    const dmg = Math.max(1, sys.damageScale()) * HB.damageK;
    const vk = Math.sqrt(dmg);
    // summed direction of the blows (+ a lift)
    _v.set(0, 0, 0);
    for (let i = 0; i < n; i++) _v.add(this.hitD[i]);
    _v.multiplyScalar(HB.hitDv * vk);
    _v.y += HB.hitDv * vk * (0.25 + 0.15 * n);
    try {
      switch (t.kind) {
        case 'car':
        case 'piece':
        case 'prop': {
          const world = ctx.physics.world;
          const col = world?.getCollider(t.col);
          let body = col?.parent() ?? null;
          if (body && !body.isDynamic()) {
            ctx.features.traffic?.wake(t.col);
            body = col?.parent() ?? null;
          }
          for (let i = 0; i < n; i++) {
            ctx.damage?.apply({ position: this.hitP[i], radius: 2.5, impulse: 14 * dmg, kind: 'impact', source: 'hero.barrage', sourceRef: sys, dir: this.hitD[i], collider: t.col, damage: t.kind === 'car' ? HB.vehicleDp * dmg : undefined, push: false });
          }
          if (body && body.isDynamic()) {
            const m = body.mass();
            body.wakeUp();
            body.applyImpulse({ x: _v.x * m, y: _v.y * m, z: _v.z * m }, true);
            const w = body.angvel(_w);
            body.setAngvel({ x: w.x + (Math.random() - 0.5) * 6 * vk, y: w.y + (Math.random() - 0.5) * 4, z: w.z + (Math.random() - 0.5) * 6 * vk }, true);
          }
          break;
        }
        case 'foe': {
          // H09: the rival takes every stored blow at once (k = blows), thrown along their sum
          const f = t.foe;
          if (f) {
            const fh = this.foeHit;
            fh.kind = 'barrage';
            fh.D = Math.max(1, sys.damageScale());
            fh.k = n;
            fh.at.copy(t.pos);
            fh.dir.copy(_v).normalize();
            f.hit(fh);
          }
          break;
        }
        case 'person': {
          const tp = t.pos;
          const hit = ctx.npcs.ragdollHit?.(tp.x, tp.y, tp.z, 1.5, _v.x * 1.4, _v.y * 1.4, _v.z * 1.4) ?? 0;
          if (!hit) ctx.ragdolls?.impulseAt(tp, 2, len2(_v.x, _v.z) * 1.4 + 6, 0.6);
          break;
        }
        default:
          for (let i = 0; i < n; i++) {
            ctx.damage?.apply({ position: this.hitP[i], radius: 4, impulse: 40 * dmg, kind: 'impact', source: 'hero.barrage', sourceRef: sys, dir: this.hitD[i], push: true });
          }
          break;
      }
    } catch (err) {
      reportError('[heroBlink] barrage hits failed', err);
    }
    // every blow shows at once: rings out from all five sides
    const ek = Math.sqrt(Math.max(1, sys.effectScale()));
    for (let i = 0; i < n; i++) sys.fxs.punch(this.hitP[i], this.hitD[i], Math.min(2, 1.3 * ek), sys.kiColor);
    sys.fxs.flare(t.pos, Math.min(1.5, 0.8 + 0.15 * n), sys.kiColor);
    sys.fxs.ringPush(t.pos, 8 + 2 * n, 4 + n, 0.6, 1.5);
    sys.shake(Math.min(1, 0.35 + 0.12 * n));
    sys.fovPunch(6 + n);
    ctx.game.holdTimeScale('hero.barrageHit', 0.08);
    this.hitStopT = 0.09;
    ctx.game.slowMo(0.35, 0.7);
    this.ghosts.clear();
    this.last.hits = n;
    this.last.kind = t.kind;
    this.last.label = t.label;
    this.last.frame = ctx.engine.frame ?? -1;
    this.last.resolved++;
    ctx.events.emit('heroAction', { kind: 'barrageHit', position: t.pos, n, power: Math.min(1, n / 5) });
    t.clear();
  }

  private readonly foeHit: FoeHit = { kind: 'barrage', D: 1, k: 1, at: new THREE.Vector3(), dir: new THREE.Vector3() };

  // ───────────────────────────── API ─────────────────────────────
  get barrage(): boolean {
    return this.bar === Bar.On;
  }
  get ghostCount(): number {
    return this.ghosts.count;
  }
  decoy(out: THREE.Vector3): boolean {
    if (this.rclock - this.decoyT > HB.decoyS) return false;
    out.copy(this.decoyAt);
    return true;
  }

  // ───────────────────────────── commands ─────────────────────────────
  private command(args: string[]): string | null {
    const sub = args[0];
    const sys = this.sys();
    if (!sys) return null;
    switch (sub) {
      case 'blink':
        return this.cmdBlink(sys, args.slice(1));
      case 'dodge': {
        const w = (args[1] ?? 'left').toLowerCase();
        const side = w === 'right' || w === 'r' ? 1 : -1;
        return this.dodge(sys, side) ? `dodge ${side > 0 ? 'right' : 'left'}` : 'error: no room to dodge that way';
      }
      case 'dash':
        return this.cmdDash(sys, args.slice(1));
      case 'barrage': {
        const words = args.slice(1);
        let name: string | null = null;
        try {
          name = acquireWords(this.ctx, sys, this.target, words.length ? words : ['nearest', 'car']);
        } catch (err) {
          reportError('[heroBlink] barrage words failed', err);
        }
        if (!name || !this.barrageable()) {
          this.target.clear();
          return `error: nothing to barrage called "${words.join(' ') || 'nearest car'}"`;
        }
        if (this.bar === Bar.On) this.resolve();
        this.startBarrage(sys, true);
        return `blink barrage on ${name}: ${HB.stops} stops, then every hit at once`;
      }
      default:
        return null;
    }
  }

  private cmdBlink(sys: HeroSystem, w: string[]): string {
    const s = sys.ctl.state;
    const c = sys.centerOf(_c);
    if (!w.length) {
      this.lastBlinkT = -9;
      this.blinkCrosshair(sys);
      return 'blink to the crosshair';
    }
    const k = w[0].toLowerCase();
    if (k === 'forward' || k === 'up') {
      const dist = Math.max(1, Math.min(HB.rangeMax, Number(w[1]) || 100));
      if (k === 'up') _d.set(0, 1, 0);
      else {
        const cp = Math.cos(s.pitch);
        _d.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
      }
      _a.copy(c).addScaledVector(_d, dist);
      this.lastBlinkT = -9;
      this.blinkTo(sys, _a, _d);
      return `blink ${k} ${Math.round(dist)} m`;
    }
    const name = sys.lookWords(w, _a);
    if (!name) return `error: nothing to blink to called "${w.join(' ')}"`;
    _d.subVectors(_a, c);
    const L = _d.length();
    _d.multiplyScalar(1 / Math.max(1e-3, L));
    _a.addScaledVector(_d, -Math.min(L, 3));
    this.lastBlinkT = -9;
    this.blinkTo(sys, _a, _d);
    return `blink to ${name}`;
  }

  /** `hero dash <n|e|s|w|deg|to place> [s] [speed N]` (a bare `hero dash [s]` stays H01's dash). */
  private cmdDash(sys: HeroSystem, w: string[]): string | null {
    if (!w.length) return null;
    const first = w[0].toLowerCase();
    const si = w.indexOf('speed');
    const speed = si >= 0 ? Number(w[si + 1]) : NaN;
    let yaw = NaN;
    let rest = 1;
    if (first === 'to') {
      const words: string[] = [];
      for (let i = 1; i < w.length && w[i] !== 'speed' && !(i > 1 && Number.isFinite(Number(w[i])) && i === w.length - 1); i++) words.push(w[i]);
      const name = sys.lookWords(words, _a);
      if (!name) return `error: no place called "${words.join(' ')}"`;
      const c = sys.centerOf(_c);
      yaw = Math.atan2(_a.x - c.x, _a.z - c.z);
      rest = 1 + words.length;
    } else {
      const isWord = ['n', 'e', 's', 'w', 'north', 'east', 'south', 'west'].includes(first);
      // a lone number is H01's `hero dash [s]`; a number followed by more (seconds / speed) is a compass bearing
      if (!isWord && !(Number.isFinite(Number(first)) && (w.length > 1 || si >= 0))) return null;
      yaw = compassYaw(first);
      if (!Number.isFinite(yaw)) return null;
    }
    const secW = w[rest];
    const sec = secW !== undefined && secW !== 'speed' && Number.isFinite(Number(secW)) ? Math.max(0.5, Math.min(60, Number(secW))) : 4;
    const s = sys.ctl.state;
    s.yaw = yaw;
    s.pitch = -0.08;
    sys.ctl.ap.on = false;
    this.cmdYaw = yaw;
    const sp = Number.isFinite(speed) && speed > 10 ? Math.min(4000, speed) : 0;
    if (this.dashing) {
      this.cmdT = sec;
      this.cmdSpeed = sp;
      this.applyOverdrive(sys);
    } else this.startDash(sys, sec, sp);
    this.cmdYaw = yaw;
    return `super-speed dash for ${sec.toFixed(1)} s at ${Math.round(sp || HB.dashSpeed * sys.powerScale())} m/s, ${Math.round(s.agl)} m up`;
  }

  private statusInto(out: Record<string, unknown>): void {
    const w = this.wake;
    out.blink = {
      blinks: this.blinks,
      dodges: this.dodges,
      ghosts: this.ghosts.count,
      dashing: this.dashing,
      dashes: this.dashes,
      dashPeak: Math.round(this.peak),
      wakeBodies: w.bodies,
      wakePeople: w.people,
      windows: w.windows,
      boats: w.boats,
      barrage: this.bar === Bar.On ? this.stops : 0,
      lastBarrage: this.last.resolved ? { hits: this.last.hits, kind: this.last.kind, label: this.last.label, frame: this.last.frame } : null,
    };
  }

  agentState(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    this.statusInto(out);
    return out.blink as Record<string, unknown>;
  }
}
