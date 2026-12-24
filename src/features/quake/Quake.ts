import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { playerPose } from '../../game/coreCommands';
import { clamp, groundAt, rr } from '../meteors/util';
import { QC, type SinkSize } from './config';
import { crackMaterial, Fault, updateGeysers, type Geyser } from './Fault';
import { SinkSystem } from './Sinkhole';
import { QuakeSound } from './sound';
import type { QuakeApi, QuakePhase, QuakeStart, QuakeStatus } from './types';

/**
 * F13 · Earthquakes & sinkholes (T4). A quake: P-wave tremor (2 s) → S-wave strong shaking → decaying tail; ground
 * acceleration a = 0.4 g · 10^(0.5 (M − 7)) / (1 + d / 2 km) (cap 1.5 g) at 1.5–4 Hz. The nearest ≤ 60 dynamic bodies
 * round the player get oscillating shoves + vertical jolts every fixed step (cached list, rescanned every 0.5 s), lamp
 * posts topple, people stumble, traffic panics, the camera vibrates (CameraRig.vibrate), buildings take D01 'shake'
 * (glass, D02 chunks, E05 landslides react to it) and the weak ones drop one by one (D02 collapse), M ≥ 7 tears a
 * fault crack through the epicentre (Fault.ts), M ≥ 8 liquefies parks and beaches, M ≥ 7 brings 1–3 aftershocks and
 * 30 % of quakes end with a sinkhole near you (Sinkhole.ts). Epicentres / faults / pits are kept ABSOLUTE.
 */

interface Q {
  id: number;
  ax: number;
  az: number;
  mag: number;
  dur: number;
  t: number;
  phase: QuakePhase;
  f: number;
  dirX: number;
  dirZ: number;
  after: boolean;
  dmgT: number;
  swayT: number;
  lots: { set: string; lot: number }[];
  source: string;
}

interface Pending {
  t: number;
  kind: 'after' | 'sink';
  ax: number;
  az: number;
  mag: number;
}

interface Liq {
  h: number;
  ax: number;
  az: number;
  y0: number;
  depth: number;
  t: number;
}

const CAND = 160;
const sH = new Float64Array(CAND);
const sD = new Float64Array(CAND);
let sN = 0;
const sK = new Float64Array(48);
let sKN = 0;
const sF = new Float64Array(48);
let sFN = 0;
let sCx = 0, sCz = 0;
const _vt = { x: 0, y: 0, z: 0 };
function sVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (b && b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < sN; i++) if (sH[i] === h) return true;
    if (sN >= CAND) return true;
    const t = b.translation(_vt);
    sH[sN] = h;
    sD[sN] = (t.x - sCx) * (t.x - sCx) + (t.z - sCz) * (t.z - sCz);
    sN++;
  } else if (b && b.isKinematic()) {
    if (sKN < sK.length) sK[sKN++] = col.handle;
  } else if (sFN < sF.length) sF[sFN++] = col.handle;
  return true;
}

const MAXBODY = 64;
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _bt = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _tr = { x: 0, y: 0, z: 0 };
const _dir = new THREE.Vector3();
const _esc = new THREE.Vector3();
const G_ACC = 9.81;

const smooth = (x: number): number => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};
const hash01 = (n: number): number => (Math.imul((n | 0) ^ 0x5bd1e995, 2654435761) >>> 0) / 4294967296;

export class QuakeSystem implements FeatureSystem, QuakeApi {
  readonly name = 'quake';
  private quakes: Q[] = [];
  private pending: Pending[] = [];
  private faults: Fault[] = [];
  private geysers: Geyser[] = [];
  private liq: Liq[] = [];
  readonly sound: QuakeSound;
  readonly sinks: SinkSystem;
  private nextId = 1;
  private time = 0;
  private scanT = 0;
  private ball: RAPIER_T.Ball | null = null;
  private ballR = 0;
  private bH = new Float64Array(MAXBODY);
  private bP1 = new Float32Array(MAXBODY);
  private bP2 = new Float32Array(MAXBODY);
  private bN = 0;
  private oH = new Float64Array(MAXBODY);
  private oP1 = new Float32Array(MAXBODY);
  private oP2 = new Float32Array(MAXBODY);
  private collapseT = 0;
  private collapsed = 0;
  private aCam = 0;
  /** The quake felt most at the player right now (frequency / axis of the shoves). */
  private main: Q | null = null;
  private offs: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.sound = new QuakeSound(ctx);
    this.sinks = new SinkSystem(ctx, this.sound);
  }

  init(): void {
    const ctx = this.ctx;
    this.sinks.init();
    warmMaterials(ctx, [{ material: crackMaterial() }]);
    const ev = ctx.events;
    this.offs.push(
      ev.on('carReset', (e) => this.onReset(e.keepScene)),
      ev.on('physicsBudget.cleanup', () => this.sinks.clear()),
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        this.sinks.clear();
        this.clearFaults();
      }),
    );
  }

  // ─────────────────────────────── API ───────────────────────────────

  start(o: QuakeStart): number {
    const ctx = this.ctx;
    const [m0, m1] = QC.mag;
    const mag = clamp(o.magnitude, m0, m1);
    const off = ctx.origin.offset;
    const dur = o.seconds && o.seconds > 0 ? o.seconds : QC.durBase + QC.durPerMag * (mag - 4);
    const [f0, f1] = QC.freq;
    const a = Math.random() * Math.PI * 2;
    const q: Q = {
      id: this.nextId++,
      ax: o.position.x + off.x,
      az: o.position.z + off.z,
      mag,
      dur: Math.max(3, dur),
      t: 0,
      phase: 'p',
      f: f0 + (f1 - f0) * clamp((mag - 4) / 5, 0, 1) * rr(0.85, 1.15),
      dirX: Math.sin(a),
      dirZ: Math.cos(a),
      after: !!o.aftershock,
      dmgT: 0,
      swayT: 0,
      lots: [],
      source: o.source ?? 'command',
    };
    this.quakes.push(q);
    this.emitPhase(q);
    ctx.features.traffic?.panic(this.local(q, _p), 600);
    this.scanT = 0;
    return q.id;
  }

  sinkhole(position: THREE.Vector3, size: SinkSize | number, source = 'command'): number {
    const r = typeof size === 'number' ? clamp(size, 4, 150) : QC.sinkhole.sizes[size] ?? 30;
    return this.sinks.open(position, r, source);
  }

  stopAll(): number {
    const n = this.quakes.length;
    for (const q of this.quakes) {
      q.phase = 'end';
      this.emitPhase(q);
    }
    this.quakes.length = 0;
    this.pending.length = 0;
    this.geysers.length = 0;
    this.bN = 0;
    this.main = null;
    this.aCam = 0;
    this.sound.silence();
    this.ctx.cameraRig.vibrate?.(0, 0);
    for (const f of this.faults) f.done = true;
    return n;
  }

  clearPits(): number {
    return this.sinks.clear();
  }

  accelAt(x: number, z: number): number {
    const o = this.ctx.origin.offset;
    let best = 0;
    for (const q of this.quakes) {
      const a = this.aOf(q, x + o.x, z + o.z);
      if (a > best) best = a;
    }
    return best;
  }

  status(): QuakeStatus {
    const q = this.main ?? this.quakes[0] ?? null;
    return {
      active: this.quakes.length > 0,
      magnitude: q ? Math.round(q.mag * 10) / 10 : 0,
      a: Math.round(this.aCam * 100) / 100,
      phase: q ? q.phase : null,
      bodies: this.bN,
      collapsed: this.collapsed,
      faults: this.faults.length,
      geysers: this.geysers.length,
      sinkholes: this.sinks.pits.map((p) => ({ x: Math.round(p.ax), z: Math.round(p.az), r: p.r, phase: p.phase, swallowed: p.swallowed })),
    };
  }

  // ─────────────────────────────── field ───────────────────────────────

  private local(q: Q, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    out.set(q.ax - o.x, 0, q.az - o.z);
    out.y = groundAt(this.ctx, out.x, out.z);
    return out;
  }

  /** Envelope 0..1: P tremor, S strong phase, decaying tail. */
  private env(q: Q): number {
    const P = QC.pWave;
    const t = q.t;
    if (t < P) return QC.pLevel * smooth(t / P);
    const s1 = P + QC.strongShare * (q.dur - P);
    if (t < s1) return QC.pLevel + (1 - QC.pLevel) * smooth((t - P) / 0.6) * (0.85 + 0.15 * Math.sin(t * 2.3));
    const u = clamp((t - s1) / Math.max(0.5, q.dur - s1), 0, 1);
    return (1 - u) * (1 - u);
  }

  /** Acceleration (g) of quake q at an ABSOLUTE point. */
  private aOf(q: Q, ax: number, az: number): number {
    const d = Math.sqrt((ax - q.ax) * (ax - q.ax) + (az - q.az) * (az - q.az));
    const a0 = QC.accelK * Math.pow(10, 0.5 * (q.mag - 7));
    return Math.min(QC.accelCap, a0 / (1 + d / QC.accelDist)) * this.env(q);
  }

  private emitPhase(q: Q): void {
    this.ctx.events.emit('quake', { position: this.local(q, _q), magnitude: q.mag, phase: q.phase });
  }

  // ─────────────────────────────── loop ───────────────────────────────

  fixedUpdate(dt: number): void {
    const q = this.main;
    if (!q || !this.bN) return;
    const world = this.ctx.physics.world;
    const w = 2 * Math.PI * q.f;
    const tt = q.t;
    const px = -q.dirZ, pz = q.dirX;
    const K = QC.bodyK * G_ACC * dt;
    for (let i = 0; i < this.bN; i++) {
      const b = world.getRigidBody(this.bH[i]);
      if (!b || !b.isDynamic() || !b.isEnabled()) continue;
      const t = b.translation(_bt);
      const a = this.accelAt(t.x, t.z);
      if (a < 0.004) continue;
      const m = b.mass();
      const s1 = Math.sin(w * tt + this.bP1[i]), s2 = Math.sin(1.37 * w * tt + this.bP2[i]);
      const k = a * K * m;
      _imp.x = (s1 * q.dirX * 0.85 + s2 * px * 0.5) * k;
      _imp.y = 0;
      _imp.z = (s1 * q.dirZ * 0.85 + s2 * pz * 0.5) * k;
      if (Math.random() < QC.joltRate * a * dt) {
        // a jolt: the ground kicks up under it (cars bounce, crates hop)
        _imp.y = m * QC.joltDv * a * rr(0.6, 1.3);
        b.applyImpulse(_imp, true);
        const r = m * a * 0.35;
        _imp.x = rr(-r, r);
        _imp.y = rr(-r, r) * 0.3;
        _imp.z = rr(-r, r);
        b.applyTorqueImpulse(_imp, true);
      } else b.applyImpulse(_imp, true);
    }
  }

  update(dt: number): void {
    const ctx = this.ctx;
    this.time += dt;
    this.runPending();
    const me = playerPose(ctx).position;
    const o = ctx.origin.offset;
    // phases
    let best = 0;
    this.main = null;
    for (let i = this.quakes.length - 1; i >= 0; i--) {
      const q = this.quakes[i];
      q.t += dt;
      const s1 = QC.pWave + QC.strongShare * (q.dur - QC.pWave);
      if (q.phase === 'p' && q.t >= QC.pWave) this.strong(q);
      if (q.phase === 's' && q.t >= s1) {
        q.phase = 'tail';
        this.emitPhase(q);
      }
      if (q.t >= q.dur) {
        this.end(q);
        this.quakes.splice(i, 1);
        continue;
      }
      const a = this.aOf(q, me.x + o.x, me.z + o.z);
      if (a >= best) {
        best = a;
        this.main = q;
      }
      this.damageTick(q, dt, me);
    }
    // the camera, the sound
    const cam = ctx.engine.camera.position;
    this.aCam = this.accelAt(cam.x, cam.z);
    if (this.quakes.length) {
      ctx.cameraRig.vibrate?.(clamp(QC.camK * this.aCam, 0, QC.camMax), 0.2);
      const q = this.main;
      if (q && (q.phase === 's' || q.phase === 'tail')) {
        q.swayT -= dt;
        if (q.swayT <= 0 && this.aCam > 0.02) {
          q.swayT = QC.swayS * rr(0.7, 1.3);
          ctx.cameraRig.shake(Math.min(0.55, 0.1 + this.aCam * 0.45), 0.9);
        }
      }
      this.scanT -= dt;
      if (this.scanT <= 0) {
        this.scanT = QC.scanS;
        this.scan(me);
      }
    } else this.bN = 0;
    this.sound.update(this.aCam, dt);
    // buildings fall one at a time (sinkhole rims first)
    this.collapseT -= dt;
    if (this.collapseT <= 0) this.popCollapse();
    // the crack, the geysers, the pits, the sinking cars
    for (const f of this.faults) f.update(dt, this.sound, this.geysers);
    if (this.geysers.length) updateGeysers(ctx, this.geysers, dt);
    this.sinks.update(dt);
    if (this.liq.length) this.tickLiq(dt);
  }

  /** The S-wave arrives: the big shaking. */
  private strong(q: Q): void {
    const ctx = this.ctx;
    q.phase = 's';
    this.emitPhase(q);
    const c = this.local(q, _p);
    const me = playerPose(ctx).position;
    const dMe = Math.sqrt((c.x - me.x) ** 2 + (c.z - me.z) ** 2);
    const aMe = this.aOf(q, me.x + ctx.origin.offset.x, me.z + ctx.origin.offset.z) / Math.max(0.01, this.env(q));
    ctx.features.traffic?.panic(dMe < 1500 ? c : me, 900);
    // E05 slides + parked-car alarms listen to this
    ctx.events.emit('heavy.quake', { position: dMe < 2500 ? c.clone() : me.clone(), speed: 0, radius: clamp(150 * (q.mag - 4), 120, 900) });
    if (q.mag >= 6 && !q.after) ctx.events.emit('bigMoment', { position: c.clone(), score: clamp(1.4 + (q.mag - 6) * 0.6, 1.4, 3.2), kind: 'quake', radius: 300 });
    ctx.events.emit('vibrate', { pattern: [80, 40, 160, 40, 260, 40, 160] });
    if (aMe > QC.knockG) ctx.npcs.knockNearest?.(me, Math.round(clamp(aMe * 10, 3, 16)), 2.5);
    // F02: the ground ring rolling out of the epicentre (visible ones)
    if (q.mag >= 7 && dMe < 3000) {
      ctx.features.shockwave?.spawn({ position: c.clone(), tier: q.mag >= 8.5 ? 'huge' : 'medium', strength: 0.35, damage: false, source: 'quake' });
    }
    // the fault (M ≥ 7, within sight)
    if (q.mag >= QC.fault.minMag && !q.after && dMe < 4000) {
      const [l0, l1] = QC.fault.length;
      const len = l0 + (l1 - l0) * clamp((q.mag - 7) / 2, 0, 1);
      const f = new Fault(ctx, q.ax, q.az, len, q.mag);
      ctx.engine.scene.add(f.mesh);
      this.faults.push(f);
      while (this.faults.length > QC.fault.keep) this.faults.shift()!.dispose();
    }
    // the weak buildings that will fall
    this.pickLots(q, c);
  }

  private pickLots(q: Q, c: THREE.Vector3): void {
    const cd = this.ctx.cityDamage;
    if (!cd || q.mag < 6) return;
    const n = QC.collapses[Math.min(3, Math.floor(q.mag - 6))] ?? 0;
    if (!n) return;
    const me = playerPose(this.ctx).position;
    const dMe = Math.sqrt((c.x - me.x) ** 2 + (c.z - me.z) ** 2);
    // around the epicentre when it is near, else round the player (what you can see fall)
    const at = dMe < QC.collapseR ? c : me;
    const o = this.ctx.origin.offset;
    const seen = new Set<string>();
    const cands: { set: string; lot: number; score: number }[] = [];
    cd.forEachSection(at, QC.collapseR, (set, lot, s) => {
      const key = set + ':' + lot;
      if (seen.has(key)) return;
      seen.add(key);
      const a = this.aOf(q, s.cx + o.x, s.cz + o.z) / Math.max(0.01, this.env(q));
      if (a < QC.collapseG) return;
      cands.push({ set, lot, score: a * (0.4 + hash01(lot * 31 + set.length)) });
    });
    cands.sort((x, y) => y.score - x.score);
    for (let i = 0; i < Math.min(n, cands.length); i++) q.lots.push({ set: cands[i].set, lot: cands[i].lot });
  }

  private popCollapse(): void {
    const cd = this.ctx.cityDamage;
    if (!cd) return;
    let next = this.sinks.rimQueue.shift();
    if (!next) {
      for (const q of this.quakes) {
        if (q.phase !== 's' && q.phase !== 'tail') continue;
        if (q.t < QC.pWave + 1.2) continue;
        next = q.lots.shift();
        if (next) break;
      }
    }
    if (!next) return;
    try {
      cd.collapse(next.set, next.lot);
      this.collapsed++;
    } catch {
      /* lot gone (unloaded) */
    }
    this.collapseT = QC.collapseGap;
  }

  /** D01 'shake' on the buildings round the epicentre (near) or round you. */
  private damageTick(q: Q, dt: number, me: THREE.Vector3): void {
    q.dmgT -= dt;
    if (q.dmgT > 0) return;
    q.dmgT = QC.dmgS;
    const c = this.local(q, _q);
    const dMe = Math.sqrt((c.x - me.x) ** 2 + (c.z - me.z) ** 2);
    const at = dMe < QC.dmgR ? c : me;
    const o = this.ctx.origin.offset;
    const a = this.aOf(q, at.x + o.x, at.z + o.z);
    if (a < 0.05) return;
    this.ctx.damage?.apply({ position: at.clone(), radius: QC.dmgR, impulse: QC.dmgK * a * a, kind: 'shake', falloff: 'smooth', push: false, noDedupe: true, source: 'quake' });
  }

  /** Every 0.5 s: the nearest dynamic bodies round you (the fixed-step list), toppling props, waking traffic. */
  private scan(me: THREE.Vector3): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const aMe = this.accelAt(me.x, me.z);
    if (aMe < 0.004) {
      this.bN = 0;
      return;
    }
    const R = QC.scanR;
    if (!this.ball || this.ballR !== R) {
      this.ball = new RAPIER.Ball(R);
      this.ballR = R;
    }
    sN = sKN = sFN = 0;
    sCx = me.x;
    sCz = me.z;
    _tr.x = me.x;
    _tr.y = me.y;
    _tr.z = me.z;
    try {
      world.intersectionsWithShape(_tr, _rot, this.ball, sVisit, undefined, groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS));
    } catch {
      return;
    }
    // nearest `cap` (selection: cap ≤ 60, candidates ≤ 160)
    const lvl = ctx.quality.isMobile || ctx.quality.level === 'low' ? 'low' : ctx.quality.level === 'medium' ? 'medium' : 'high';
    const cap = Math.min(MAXBODY, QC.bodiesCap[lvl]);
    for (let j = 0; j < this.bN; j++) {
      this.oH[j] = this.bH[j];
      this.oP1[j] = this.bP1[j];
      this.oP2[j] = this.bP2[j];
    }
    const oN = this.bN;
    let n = 0;
    while (n < cap && n < sN) {
      let bi = n;
      for (let j = n + 1; j < sN; j++) if (sD[j] < sD[bi]) bi = j;
      const th = sH[n], td = sD[n];
      sH[n] = sH[bi];
      sD[n] = sD[bi];
      sH[bi] = th;
      sD[bi] = td;
      // keep the phase of a body already shaking (no snap in its motion)
      let k = -1;
      for (let j = 0; j < oN; j++) if (this.oH[j] === sH[n]) k = j;
      this.bH[n] = sH[n];
      this.bP1[n] = k >= 0 ? this.oP1[k] : Math.random() * 6.283;
      this.bP2[n] = k >= 0 ? this.oP2[k] : Math.random() * 6.283;
      n++;
    }
    this.bN = n;
    // traffic in range turns physical and starts bouncing (a few per scan)
    if (aMe > 0.15) {
      const traffic = ctx.features.traffic;
      const wake = Math.min(sKN, Math.round(aMe * 6));
      for (let i = 0; i < wake; i++) traffic?.wake(sK[i]);
    }
    // lamp posts and signs lose their footing
    if (aMe > QC.toppleG && ctx.props.topple) {
      let toppled = 0;
      for (let i = 0; i < sFN && toppled < 4; i++) {
        if (Math.random() > QC.toppleChance * aMe) continue;
        const tag = ctx.physics.tagOf(sF[i]);
        if (!tag || tag.kind !== 'prop' || tag.id === undefined) continue;
        const a = Math.random() * Math.PI * 2;
        _dir.set(Math.sin(a), 0, Math.cos(a));
        if (ctx.props.topple(tag.id, _dir, 1.5 + aMe * 2)) toppled++;
      }
    }
    // people lose their feet now and then
    if (aMe > QC.knockG && Math.random() < 0.35) ctx.npcs.knockNearest?.(me, Math.round(aMe * 3) + 1, 2);
    // liquefaction: M ≥ 8, strong phase, cars / props on soft ground sink
    const q = this.main;
    if (q && q.mag >= 8 && q.phase === 's' && aMe > 0.5) this.liquefy(n);
  }

  private liquefy(n: number): void {
    const ctx = this.ctx;
    const L = QC.liquefy;
    const world = ctx.physics.world;
    const o = ctx.origin.offset;
    const ch = ctx.vehicle.chassis ? ctx.vehicle.chassis.handle : NaN;
    for (let i = 0; i < n && this.liq.length < L.max; i++) {
      const b = world.getRigidBody(this.bH[i]);
      if (!b || b.handle === ch || !b.isDynamic() || Math.random() > 0.3) continue;
      const c0 = b.numColliders() ? b.collider(0) : null;
      if (!c0 || !(((c0.collisionGroups() >>> 16) & (G.PARKED | G.PROP)) !== 0)) continue;
      if (this.liq.some((l) => l.h === b.handle)) continue;
      const t = b.translation(_bt);
      let surf = '';
      try {
        surf = ctx.world.surfaceAt(t.x, t.z);
      } catch {
        continue;
      }
      if (surf !== 'grass' && surf !== 'sand' && surf !== 'dirt') continue;
      try {
        b.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
      } catch {
        continue;
      }
      this.liq.push({ h: b.handle, ax: t.x + o.x, az: t.z + o.z, y0: t.y, depth: rr(L.depth[0], L.depth[1]), t: 0 });
    }
  }

  private tickLiq(dt: number): void {
    const world = this.ctx.physics.world;
    const o = this.ctx.origin.offset;
    for (const l of this.liq) {
      if (l.t >= QC.liquefy.sinkS) continue;
      l.t += dt;
      const b = world.getRigidBody(l.h);
      if (!b) continue;
      _tr.x = l.ax - o.x;
      _tr.y = l.y0 - l.depth * smooth(l.t / QC.liquefy.sinkS);
      _tr.z = l.az - o.z;
      b.setNextKinematicTranslation(_tr);
    }
  }

  /** Sunk cars come back up (R). */
  private releaseLiq(): void {
    const world = this.ctx.physics.world;
    const o = this.ctx.origin.offset;
    for (const l of this.liq) {
      const b = world.getRigidBody(l.h);
      if (!b) continue;
      try {
        b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
        b.setTranslation({ x: l.ax - o.x, y: l.y0 + 0.3, z: l.az - o.z }, true);
      } catch {
        /* body gone */
      }
    }
    this.liq.length = 0;
  }

  private end(q: Q): void {
    q.phase = 'end';
    this.emitPhase(q);
    if (q.after) return;
    if (q.mag >= 7) {
      const n = 1 + Math.floor(Math.random() * 3);
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2, d = rr(100, 600);
        this.pending.push({ t: this.time + rr(4, QC.aftershockWindow), kind: 'after', ax: q.ax + Math.sin(a) * d, az: q.az + Math.cos(a) * d, mag: Math.max(4, q.mag - 2) });
      }
    }
    if (Math.random() < QC.surpriseChance) {
      const me = playerPose(this.ctx).position;
      const o = this.ctx.origin.offset;
      const a = Math.random() * Math.PI * 2, d = rr(80, QC.surpriseR);
      this.pending.push({ t: this.time + rr(1.5, 5), kind: 'sink', ax: me.x + o.x + Math.sin(a) * d, az: me.z + o.z + Math.cos(a) * d, mag: q.mag });
    }
  }

  private runPending(): void {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const p = this.pending[i];
      if (p.t > this.time) continue;
      this.pending.splice(i, 1);
      const o = this.ctx.origin.offset;
      _p.set(p.ax - o.x, 0, p.az - o.z);
      if (p.kind === 'after') {
        this.start({ magnitude: p.mag, position: _p, aftershock: true, source: 'aftershock' });
        this.ctx.events.emit('toast', { text: `🫨 Aftershock! M ${p.mag.toFixed(1)}`, ms: 2200 });
      } else {
        _p.y = groundAt(this.ctx, _p.x, _p.z);
        const size: SinkSize = p.mag >= 8 && Math.random() < 0.4 ? 'giant' : Math.random() < 0.5 ? 'big' : 'small';
        if (this.sinkhole(_p, size, 'aftershock') >= 0) this.ctx.events.emit('toast', { text: '🕳️ The ground is giving way…', ms: 2400 });
      }
    }
  }

  private onReset(keepScene = false): void {
    if (!keepScene) {
      this.stopAll();
      this.releaseLiq();
    }
    // never respawn into an open pit
    const ctx = this.ctx;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return;
    const s = ctx.vehicle.state.position;
    const esc = this.sinks.escapePoint(s.x, s.z, _esc);
    const f = ctx.vehicle.state.forward;
    if (esc) ctx.vehicle.reset({ position: { x: esc.x, y: esc.y, z: esc.z }, yaw: Math.atan2(f.x, f.z) });
  }

  private clearFaults(): void {
    for (const f of this.faults) f.dispose();
    this.faults.length = 0;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.stopAll();
    this.clearFaults();
    this.sinks.dispose();
    this.sound.dispose();
  }
}
