import * as THREE from 'three';
import { arrivalHold, drain } from '../structures/lazyPlaces';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { G } from '../../core/Physics';
import { compileBeforeShow } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { CW, MK, ZONE, bridgeAngle, bridgeRiseIn, mechProbe, newMechProbe, pendulumAngle, pendulumDownIn } from '../../terrain/gen/mechanisms';
import type { DestructibleHandle } from '../damage/types';
import { CC } from './config';
import { Breaks } from './breaks';
import { CLOCK_OWNER, MechSystem, NAME, type Part, type Rec } from './mechanisms';
import { Overclock } from './overclock';
import { ClockSound } from './sound';
import './types';

/**
 * B20 · the Clockwork plains live module (feature `clockwork` = `ctx.features.clockwork`): MechSystem (the
 * mechanisms), Overclock, the strike of twelve, signal lamps from the pure phase, steam vents, the ticking layers +
 * machine hum, the Mainspring's D01 trigger, director moments. Active while `biomeWeightNear('clockwork', 12 km) > 0`
 * (or while a wheel still rolls).
 */

interface Vent {
  part: Part;
  next: number;
  period: number;
}

const GREEN = new THREE.Vector4(0.25, 1, 0.4, 0);
const RED = new THREE.Vector4(1, 0.12, 0.08, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();

export class ClockworkSystem implements FeatureSystem {
  readonly name = NAME;
  readonly mech: MechSystem;
  readonly oc: Overclock;
  readonly sound: ClockSound;
  readonly breaks: Breaks;
  near = false;
  private nearT = 0;
  private compiled = false;
  private offs: (() => void)[] = [];
  private lastHours = NaN;
  private bells: { t: number; left: number; hour: number } | null = null;
  private ring: { t: number; x: number; z: number } | null = null;
  private tickT = [0, 0, 0];
  private sigT = 0;
  private springs = new Map<string, DestructibleHandle>();
  private springT = 0;
  private pendingOC: { x: number; z: number } | null = null;
  private vents = new Map<string, Vent>();
  private ventT = 0;
  private ventQueue: string[] = [];
  private probe = newMechProbe();
  private nearestD = Infinity;
  readonly proxy = new THREE.Object3D();
  readonly stats = { strikes: 0, overclocks: 0, vents: 0, puffs: 0 };

  constructor(readonly ctx: GameContext) {
    this.mech = new MechSystem(ctx);
    this.oc = new Overclock(ctx, this.mech);
    this.sound = new ClockSound(ctx);
    this.breaks = new Breaks(ctx, this.mech, this.oc);
    this.breaks.onBreak = (r, at) => {
      if (r.m.kind === MK.piston) this.sound.burst(at);
      else this.sound.shed(at);
    };
    this.proxy.name = 'clockwork.proxy';
    this.proxy.userData.owner = NAME;
    const M = this.mech;
    M.onCrush = (_r, at, what) => {
      this.sound.crunch(at);
      this.ctx.fx.sparks(at, _w.set(0, 1, 0), 2);
      if (what === 'piston') this.ctx.fx.dust(at, 1.5, 0x8a8070);
    };
    M.onPistonDown = (r, at) => {
      if (r.d > 3500) return;
      this.sound.clank(at, r.m.r / 18);
      if (r.d < 1200) {
        this.ctx.fx.dust(at, 0.6 + r.m.r / 30, 0x9a8c70);
        _v.copy(at);
        _v.y += r.m.h + r.m.r * 0.6;
        this.ctx.fx.steam?.(_v, 4 + r.m.r * 0.2);
        this.sound.hiss(_v, 0.6);
      }
    };
    M.onTowerLand = (r, x, z, fx, fz) => this.towerLand(r, x, z, fx, fz);
    M.onBobPass = (r, at, speed) => {
      if (r.d < 900) this.sound.whoosh(at, speed);
    };
    this.oc.onFail = () => {
      this.ctx.game.slowMo(0.4, 2.2);
      this.ctx.cameraRig.shake(0.7, 2.5);
    };
    this.oc.onBurst = (at) => this.sound.burst(at);
    this.oc.onShed = (at) => this.sound.shed(at);
    this.oc.onRoll = (at, first) => {
      if (first) {
        this.sound.burst(at);
        this.ctx.fx.dust(at, 5, 0x9a8c70);
        this.ctx.cameraRig.shake(0.5, 1.5);
        this.ctx.events.emit('bigMoment', { position: at.clone(), score: 2.6, kind: 'clockwork.wheel', subject: this.proxy, radius: 200 });
        this.ctx.events.emit('toast', { text: '⚙️ A cogwheel jumped its axle: it is rolling away across the plain!' });
      } else this.sound.clank(at, 3);
    };
  }

  /** Perf spans (ASK-T1-mxr5wql0): the mechanisms' own are in MechSystem.spans. */
  private sp = { near: -1, oc: -1, mech: -1, show: -1, breaks: -1, vents: -1 };

  init(): void {
    const ctx = this.ctx;
    const P = ctx.perf;
    this.sp.near = P.id('clockwork.near');
    this.sp.oc = P.id('clockwork.overclock');
    this.sp.mech = P.id('clockwork.mech');
    this.sp.show = P.id('clockwork.show');
    this.sp.breaks = P.id('clockwork.breaks');
    this.sp.vents = P.id('clockwork.vents');
    this.mech.init();
    ctx.engine.scene.add(this.mech.staticMesh);
    ctx.engine.scene.add(this.mech.movingMesh);
    this.mech.staticMesh.visible = false;
    this.mech.movingMesh.visible = false;
    this.offs.push(
      ctx.events.on('damage.restored', (e) => {
        if (e?.near) return;
        this.restore();
      }),
      ctx.events.on('physicsBudget.cleanup', () => {
        /* teeth are D01 debris: D01 clears them */
      }),
    );
  }

  fixedUpdate(dt: number): void {
    if (!this.mech.ready) return;
    this.oc.fixedUpdate(dt);
    this.mech.fixedUpdate(dt);
  }

  /** `?clocktest`: after autostart, drive onto Pendulum Road (the one smoke run's shot). */
  private testT = typeof location !== 'undefined' && /[?&]clocktest\b/.test(location.search) ? 4 : -1;

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt ?? dt;
    if (!this.mech.ready) return;
    if (this.testT > 0 && (this.testT -= realDt) <= 0) {
      this.testT = -1;
      console.log('[clockwork] clocktest:', ctx.commands.exec('day'), '·', ctx.commands.exec('pendulum go car'));
    }
    const P = ctx.perf;
    const S = this.sp;
    if ((this.nearT -= realDt) <= 0) {
      P.begin(S.near);
      this.nearT = 1;
      let w = 0;
      try {
        w = ctx.terrain?.biomeWeightNear?.(NAME, 12000) ?? 0;
      } catch {
        w = 0;
      }
      const suspended = !!(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
      this.near = w > 0 && !suspended;
      this.mech.setActive(this.near || this.mech.pinned || !!(this.oc.roll && !this.oc.roll.done));
      if (this.near && !this.compiled) {
        this.compiled = true;
        compileBeforeShow(ctx, [this.mech.staticMesh, this.mech.movingMesh]);
      }
      if (!this.near) {
        this.sound.setHum(0);
        this.sound.setScream(0, 0);
        this.dropVents();
      }
      P.end(S.near);
    }
    P.begin(S.oc);
    this.oc.update(dt);
    P.end(S.oc);
    P.begin(S.mech);
    this.mech.update(dt, realDt);
    P.end(S.mech);
    if (this.pendingOC) {
      const p = this.pendingOC;
      this.pendingOC = null;
      this.overclockAt(p.x, p.z, true);
    }
    this.strikeWatch(dt);
    if (!this.mech.isActive) {
      this.sound.setRumble(0);
      return;
    }
    P.begin(S.show);
    this.signals(realDt);
    this.ambience(dt);
    this.springHandles(realDt);
    P.end(S.show);
    P.begin(S.breaks);
    this.breaks.update(realDt);
    P.end(S.breaks);
    P.begin(S.vents);
    this.updateVents(dt, realDt);
    P.end(S.vents);
    this.director();
  }

  // ─────────────────────────────── the strike of twelve ───────────────────────────────

  private strikeWatch(dt: number): void {
    const h = this.ctx.env.clockHours;
    if (h === undefined) return;
    const prev = this.lastHours;
    this.lastHours = h;
    if (Number.isFinite(prev) && CC.strike && this.near) {
      const crossed12 = prev < 12 && h >= 12 && h - prev < 0.5;
      const crossed0 = prev > 23.5 && h < 0.5;
      if (crossed12 || crossed0) this.strike(crossed12 ? 12 : 0);
    }
    // bells: twelve strokes 2.4 s apart from the nearest towers
    const B = this.bells;
    if (B) {
      B.t -= dt;
      if (B.t <= 0) {
        B.t = 2.4;
        B.left--;
        this.ringTowers();
        if (B.left <= 0) this.bells = null;
      }
    }
    // the steam ring racing outward
    const R = this.ring;
    if (R) {
      R.t += dt;
      const o = this.ctx.origin.offset;
      const rad = 60 + R.t * 140;
      const n = this.ctx.quality.level === 'low' ? 10 : 20;
      if (R.t < 1.6 && Math.floor((R.t - dt) * 8) !== Math.floor(R.t * 8)) {
        for (let k = 0; k < n; k++) {
          const a = (k / n) * Math.PI * 2 + R.t;
          const x = R.x + Math.cos(a) * rad;
          const z = R.z + Math.sin(a) * rad;
          let y: number = CW.plain;
          try {
            y = this.ctx.terrain?.heightAt(x - o.x, z - o.z) ?? y;
          } catch {
            /* far */
          }
          _v.set(x - o.x, y + 1, z - o.z);
          this.ctx.fx.steam?.(_v, 7);
        }
      }
      if (R.t > 1.7) this.ring = null;
    }
  }

  /** Every clock tower chimes, every piston fires at once, the ground shakes, loose cars hop, a ring of steam. */
  strike(hour: number): { pistons: number; towers: number } {
    const ctx = this.ctx;
    const M = this.mech;
    this.stats.strikes++;
    M.slamT = 0;
    this.bells = { t: 0, left: 12, hour };
    const f = M.focusAbs();
    const o = ctx.origin.offset;
    this.ring = { t: 0, x: f.x, z: f.z };
    let pistons = 0;
    let towers = 0;
    for (const r of M.visible) {
      if (r.m.kind === MK.piston && !r.jam) {
        pistons++;
        if (r.d < 2500) {
          _v.set(r.m.ax - o.x, r.y + 2, r.m.az - o.z);
          ctx.fx.steam?.(_v, 9 + r.m.r * 0.3);
        }
      } else if (r.m.kind === MK.clock) towers++;
    }
    // F13 lite: the ground shakes, loose cars hop
    ctx.cameraRig.shake(0.85, 2.6);
    _v.set(f.x - o.x, f.y, f.z - o.z);
    try {
      ctx.physics.applyRadialImpulse(_v, 320, 4.5, G.PLAYER | G.PARKED | G.PROP | G.DEBRIS | G.NPC, 1.1);
    } catch {
      /* physics not ready */
    }
    ctx.events.emit('clockwork.strike', { hour, pistons, towers });
    ctx.events.emit('bigMoment', { position: _v.clone(), score: 2.2, kind: 'clockwork.strike', radius: 300 });
    ctx.events.emit('toast', { text: `🕛 The strike of ${hour === 0 ? 'midnight' : 'twelve'}: every bell rings, every piston fires!` });
    return { pistons, towers };
  }

  private ringTowers(): void {
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    let n = 0;
    const towers = this.mech.visible.filter((r) => r.m.kind === MK.clock).sort((a, b) => a.d - b.d);
    for (const r of towers) {
      if (n >= 3) break;
      _v.set(r.m.ax - o.x, r.y + r.m.r * 0.92, r.m.az - o.z);
      this.sound.bell(_v, r.m.r / 220);
      n++;
    }
    if (!n) {
      _v.copy(cam);
      this.sound.bell(null, 1);
    }
  }

  // ─────────────────────────────── signals, ticking, hum ───────────────────────────────

  private signals(realDt: number): void {
    this.sigT -= realDt;
    if (this.sigT > 0) return;
    this.sigT = 0.2;
    const M = this.mech;
    for (const r of M.visible) {
      const m = r.m;
      if (m.kind !== MK.pendulum && m.kind !== MK.drawbridge) continue;
      if (!r.shown || r.d > CC.smallView + 300) continue;
      const t = M.timeOf(m);
      const sm = M.speedMul(m);
      const mul = Math.max(0.05, sm);
      let green: boolean;
      if (r.jam) green = true;
      else if (sm === 0) green = m.kind !== MK.drawbridge || bridgeAngle(m, t) <= 0.001;
      else if (m.kind === MK.pendulum) green = Math.abs(pendulumAngle(m, t)) > 0.3 && pendulumDownIn(m, t) / mul > 1.8;
      else green = bridgeAngle(m, t) <= 0.001 && bridgeRiseIn(m, t) / mul > 4;
      const s = green ? 1 : 0;
      if (s === r.sig) continue;
      r.sig = s;
      for (const p of r.parts) {
        if (p.geo !== 'signal') continue;
        p.tint.copy(green ? GREEN : RED);
        M.setTint(p);
      }
      if (m.kind === MK.drawbridge && !green && r.d < 1500) {
        _v.set(m.ax - this.ctx.origin.offset.x, r.y + 10, m.az - this.ctx.origin.offset.z);
        if (bridgeAngle(m, t) <= 0.001) this.sound.groan(_v);
      }
    }
  }

  private ambience(dt: number): void {
    const M = this.mech;
    let dmin = Infinity;
    for (const r of M.visible) {
      if (r.m.kind === MK.road) continue;
      const d = r.d - Math.min(r.m.reach * 0.6, 200);
      if (d < dmin) dmin = d;
    }
    this.nearestD = dmin;
    const k = Math.max(0, 1 - dmin / 1500);
    this.sound.setHum(this.near ? 0.3 + 0.7 * k : 0);
    const mul = this.oc.running ? this.oc.mul : 1;
    const low = this.ctx.quality.level === 'low';
    const rates = [1 * mul, 2.5 * mul, 5 * mul];
    const gains = [0.18 + 0.25 * k, dmin < 500 ? 0.3 * (1 - dmin / 500) : 0, dmin < 150 ? 0.25 * (1 - dmin / 150) : 0];
    for (let i = 0; i < 3; i++) {
      if (low && i > 0) break;
      if (gains[i] <= 0) continue;
      this.tickT[i] -= dt * Math.max(0.05, CC.gearSpeed);
      if (this.tickT[i] <= 0) {
        this.tickT[i] += 1 / rates[i];
        if (this.tickT[i] < 0) this.tickT[i] = 0;
        this.sound.tick(i, gains[i]);
      }
    }
    // overclock scream + the wheel's rumble
    const near = this.oc.running ? Math.max(0, 1 - len2(M.focusAbs().x - this.oc.cx, M.focusAbs().z - this.oc.cz) / (CC.overclockRadius * 1.2)) : 0;
    this.sound.setScream(this.oc.running ? this.oc.mul : 0, near);
    const R0 = this.oc.roll;
    if (R0 && !R0.done) {
      const d = len2(R0.x - M.focusAbs().x, R0.z - M.focusAbs().z);
      this.sound.setRumble(Math.max(0, 1 - d / 2500));
    } else this.sound.setRumble(0);
  }

  // ─────────────────────────────── the Mainspring trigger ───────────────────────────────

  private springHandles(realDt: number): void {
    this.springT -= realDt;
    if (this.springT > 0) return;
    this.springT = 0.5;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const o = this.ctx.origin.offset;
    const seen = new Set<string>();
    for (const r of this.mech.visible) {
      const m = r.m;
      if (m.kind !== MK.mainspring) continue;
      if (r.d > 3500) continue;
      seen.add(m.key);
      if (this.springs.has(m.key)) continue;
      const h = dmg.register({
        kind: 'structure',
        material: 'metal',
        center: new THREE.Vector3(m.ax - o.x, r.y + m.r * 0.5, m.az - o.z),
        half: new THREE.Vector3(m.r * 0.33, m.r * 0.5, m.r * 0.33),
        yaw: m.yaw,
        hp: Infinity,
        owner: CLOCK_OWNER,
        onHit: (_h, hit) => {
          // queue (never start things inside a D01 callback)
          if (hit.amount > 5 && !this.oc.running) this.pendingOC = { x: m.ax, z: m.az };
        },
      });
      this.springs.set(m.key, h);
    }
    for (const [k, h] of this.springs) {
      if (seen.has(k)) continue;
      h.unregister();
      this.springs.delete(k);
    }
  }

  /** Overclock at an ABSOLUTE point (the Mainspring or anywhere). */
  overclockAt(x: number, z: number, shot = false): number {
    const n = this.oc.start(x, z);
    this.stats.overclocks++;
    const o = this.ctx.origin.offset;
    _v.set(x - o.x, CW.plain + 100, z - o.z);
    this.ctx.events.emit('clockwork.overclock', { phase: 'start', position: _v.clone(), count: n });
    this.ctx.events.emit('bigMoment', { position: _v.clone(), score: 2.4, kind: 'clockwork.overclock', radius: 400 });
    this.ctx.events.emit('toast', { text: `⚙️ ${shot ? 'The Mainspring snaps loose: ' : ''}OVERCLOCK × ${CC.overclockMul}: ${n} mechanisms within ${Math.round(CC.overclockRadius / 1000)} km race… 30 s to the breaking point` });
    this.ctx.fx.flash?.(_v.x, _v.y, _v.z, 3, 0.6, 900);
    this.sound.burst(_v);
    return n;
  }

  // ─────────────────────────────── steam vents ───────────────────────────────

  private updateVents(dt: number, realDt: number): void {
    const M = this.mech;
    if (this.ctx.quality.level === 'low') {
      this.dropVents();
      return;
    }
    this.ventT -= realDt;
    const f = M.focusAbs();
    if (this.ventT <= 0) {
      this.ventT = 1;
      const C = 160;
      const R = CC.ventDist;
      const seed = CONFIG.game.seed;
      const want = new Set<string>();
      for (let i = Math.floor((f.x - R) / C); i <= Math.floor((f.x + R) / C); i++) {
        for (let j = Math.floor((f.z - R) / C); j <= Math.floor((f.z + R) / C); j++) {
          const h = hash(seed, i, j);
          if (h > 0.16) continue;
          const x = (i + 0.2 + 0.6 * hash(seed, i, j + 7777)) * C;
          const z = (j + 0.2 + 0.6 * hash(seed, i + 7777, j)) * C;
          if (len2(x - f.x, z - f.z) > R) continue;
          const key = `${i}_${j}`;
          want.add(key);
          if (!this.vents.has(key) && !this.ventQueue.includes(key)) this.ventQueue.push(key);
        }
      }
      for (const [k, v] of this.vents) {
        if (want.has(k)) continue;
        M.showPart(v.part, -1);
        this.vents.delete(k);
      }
    }
    // build ≤ 6 queued vents a frame (a height query each; none while an arrival streams: cold far ground)
    const o = this.ctx.origin.offset;
    const nMax = arrivalHold(this.ctx) ? 0 : 6;
    for (let n = 0; n < nMax && this.ventQueue.length; n++) {
      const key = this.ventQueue.shift()!;
      const [i, j] = key.split('_').map(Number);
      const C = 160;
      const seed = CONFIG.game.seed;
      const x = (i + 0.2 + 0.6 * hash(seed, i, j + 7777)) * C;
      const z = (j + 0.2 + 0.6 * hash(seed, i + 7777, j)) * C;
      if (!M.isClock(x, z)) continue;
      if (mechProbe(x, z, seed, CW.plain, this.probe).zone !== ZONE.plain) continue;
      let y: number = CW.plain;
      try {
        y = this.ctx.terrain?.heightAt(x - o.x, z - o.z) ?? y;
      } catch {
        continue;
      }
      if (this.ctx.terrain?.waterAt?.(x - o.x, z - o.z) != null) continue;
      const part = M.staticPart('vent', x, y - 0.4, z, hash(seed, i, j + 31) * 6.28, 2);
      M.showPart(part, 0);
      this.vents.set(key, { part, next: 1 + hash(seed, j, i) * 6, period: 3 + hash(seed, i + 3, j - 5) * 5 });
    }
    this.stats.vents = this.vents.size;
    // puffs
    const cam = this.ctx.engine.camera.position;
    for (const v of this.vents.values()) {
      v.next -= dt * Math.max(0.2, (this.oc.running ? this.oc.mul : 1) * CC.gearSpeed);
      if (v.next > 0) continue;
      v.next = v.period * (0.8 + Math.random() * 0.4);
      _v.set(v.part.x - o.x, v.part.y + 4, v.part.z - o.z);
      const d = _v.distanceTo(cam);
      if (d > 650) continue;
      this.ctx.fx.steam?.(_v, 4 + Math.random() * 3);
      this.stats.puffs++;
      if (d < 220) this.sound.hiss(_v, 0.5);
    }
  }

  private dropVents(): void {
    for (const v of this.vents.values()) this.mech.showPart(v.part, -1);
    this.vents.clear();
    this.ventQueue.length = 0;
  }

  // ─────────────────────────────── director ───────────────────────────────

  private director(): void {
    if (this.oc.rollingAt(this.proxy.position)) {
      if (!this.proxy.parent) this.ctx.engine.scene.add(this.proxy);
      this.proxy.updateMatrixWorld();
    } else if (this.proxy.parent) this.proxy.removeFromParent();
  }

  // ─────────────────────────────── a clock tower comes down ───────────────────────────────

  /** Landing: dust down its length, D01 crush, a last clang of the bell, its gears spill out and roll away. */
  private towerLand(r: Rec, px: number, pz: number, fx: number, fz: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const H = r.m.r;
    const y = r.y;
    const near = r.d < 6000;
    for (let k = 1; k <= 6; k++) {
      const u = (k / 6) * H;
      _v.set(px + fx * u - o.x, y + 2, pz + fz * u - o.z);
      if (near) ctx.fx.dust(_v, 3 + k * 0.4, 0x9a8c70);
      ctx.damage?.apply({ position: _v.clone(), radius: H * 0.1, impulse: 1.2e6, kind: 'crush', source: 'clockwork.tower' });
    }
    _v.set(px + fx * H * 0.81 - o.x, y + H * 0.06, pz + fz * H * 0.81 - o.z);
    this.sound.bell(_v, H / 200);
    this.sound.burst(_v);
    if (r.d < 3000) {
      ctx.cameraRig.shake(0.8, 2);
      ctx.game.slowMo(0.45, 1.5);
    }
    ctx.events.emit('bigMoment', { position: _v.clone(), score: 2.2, kind: 'clockwork.tower', radius: H * 0.5 });
    // the clockwork spills out: brass gears that roll away
    const dmg = ctx.damage;
    if (!dmg || r.d > 3000) return;
    const ax = new THREE.Vector3(fz, 0, -fx);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), ax);
    const n = 8 + Math.floor(Math.random() * 6);
    for (let k = 0; k < n; k++) {
      const rad = 2.5 + Math.random() * 6;
      const sp = 10 + Math.random() * 14;
      const side = (Math.random() - 0.5) * 2;
      dmg.debris.spawn({
        position: new THREE.Vector3(_v.x + ax.x * side * 8, _v.y + rad + 2, _v.z + ax.z * side * 8),
        quaternion: q.clone(),
        half: new THREE.Vector3(rad, 0.9 + Math.random() * 0.8, rad),
        shape: 'cylinder',
        look: 'metal',
        color: Math.random() < 0.6 ? 0xc8a04a : 0xc8743a,
        velocity: new THREE.Vector3(fx * sp + ax.x * side * 6, 4 + Math.random() * 6, fz * sp + ax.z * side * 6),
        angular: ax.clone().multiplyScalar(-(sp / rad)),
        collide: 'full',
        settle: 'rubble',
        life: 45,
      });
    }
    ctx.events.emit('toast', { text: '🕰️ A clock tower came down: its gears are rolling across the plain' });
  }

  /** Bring the nearest standing clock tower down (away from the focus, or toward it). */
  fellNearest(toward: boolean): string {
    const M = this.mech;
    const f = M.focusAbs();
    const r = M.nearest(f.x, f.z, 12000, (q) => q.m.kind === MK.clock && !q.fall);
    if (!r) return 'error: no standing clock tower within 12 km';
    const dx = r.m.ax - f.x;
    const dz = r.m.az - f.z;
    M.fellTower(r, toward ? -dx : dx, toward ? -dz : dz);
    return `🕰️ a ${Math.round(r.m.r)} m clock tower topples ${toward ? 'toward' : 'away from'} you, ${Math.round(len2(dx, dz))} m away`;
  }

  // ─────────────────────────────── restore / status ───────────────────────────────

  restore(): void {
    this.breaks.restore();
    this.oc.restore();
    this.mech.raiseTowers();
    this.mech.slamT = -1;
  }

  /** The nearest accepted mechanism of a kind / landmark from the focus (or from the biome site when far). */
  find(pred: (r: Rec) => boolean, landmark: boolean, kindPred: (k: number, lm: string) => boolean): Rec | null {
    return drain(this.findJob(pred, landmark, kindPred, this.mech.focusAbs()));
  }

  /** find() as steps from an ABSOLUTE point (the lazy places search, ASK-T1-mxr31e5j). */
  *findJob(pred: (r: Rec) => boolean, landmark: boolean, kindPred: (k: number, lm: string) => boolean, f: { x: number; z: number }): Generator<void, Rec | null, void> {
    const M = this.mech;
    const near = M.nearest(f.x, f.z, 12000, pred);
    if (near) return near;
    let from = f;
    if (!this.near && !M.isClock(f.x, f.z)) {
      const s = this.ctx.terrain?.findBiome?.(NAME, f.x, f.z);
      yield;
      if (!s) return null;
      from = { x: s.ax, z: s.az };
    }
    return yield* M.findJob(from.x, from.z, landmark ? 40000 : 16000, (m) => kindPred(m.kind, m.lm), landmark, landmark ? 200 : 160);
  }

  status(): Record<string, unknown> {
    const M = this.mech;
    return {
      near: this.near,
      active: M.isActive,
      gearSpeed: CC.gearSpeed,
      clock: Math.round(M.T * 10) / 10,
      nearest: Number.isFinite(this.nearestD) ? Math.round(this.nearestD) : null,
      ...M.stats,
      overclock: this.oc.status(),
      ...this.stats,
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    for (const h of this.springs.values()) h.unregister();
    this.springs.clear();
    this.breaks.dispose();
    this.dropVents();
    this.sound.dispose();
    this.mech.dispose();
    this.proxy.removeFromParent();
  }
}

function hash(seed: number, a: number, b: number): number {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1) ^ 0x7a31;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
