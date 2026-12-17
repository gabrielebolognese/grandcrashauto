/**
 * F15 · Contrails & sonic booms: the logic half (T8). The renderer is src/fx/AeroFx.ts (owned by Fx: `ctx.fx.aero`).
 * Per frame (slot fx, after the camera = the planes are already interpolated):
 *  - emitters: your plane's engines (contrails above minAlt with thrust, or air-show smoke at any altitude) and the
 *    nearest real sky planes (outer engines) → ribbons of the trail set; your wing tips → the vortex set (humid high-g).
 *  - subjects (your plane, the hero, real sky planes, `trackSupersonic` things): Mach = speed / a(h), vapour cone,
 *    the Mach-1 crossing (→ `sonicBoom` + shimmer ring; P01 jets emit their own boom), and while M > 1 the BOOM CARPET:
 *    a line of 8 samples h·cot μ behind, half-width 0.6·h·cot μ, every 0.25 s → overpressure p → alarms, startled
 *    people, dust off roofs (raycast), D06 glass, D01 impacts, knocked people and blown-out facades on low passes.
 *  - the carpet passing over a camera near the ground → `aerofx.crack` (Audio plays the N-wave right there).
 * Commands `contrails`, `smoke`, `boompass`, `aero`; god items World → Air; agent state `aero`; Codex F15.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { groups, G } from '../../core/Physics';
import { len2, len3 } from '../../core/math';
import { isJet, type PlaneTypeId, type PlaneVisual } from '../../plane/types';
import { AERO, RK, SMOKE_COLORS, type AeroFx, type ContrailMode, type SmokeColor } from '../../fx/AeroFx';
import { kinematicStep, type SkyPlane } from '../../missiles/AirTraffic';
import type { AeroApi, AeroPose } from './types';
import './types';

const NAME = 'aerofx';

/** Speed of sound at altitude h (m, game-scaled atmosphere). */
export function soundSpeed(h: number): number {
  return Math.max(295, 340.3 - 0.0039 * Math.max(0, h));
}

const SUBJECTS = 24;
const KEY_PLAYER = -1;
const KEY_HERO = -2;
const KEY_TRACK = -100;

interface Subject {
  key: number;
  seen: boolean;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  speed: number;
  mach: number;
  agl: number;
  sup: boolean;
  boomAt: number;
  carpetT: number;
  knockT: number;
  scareT: number;
  /** Camera's along-track coordinate vs the carpet line last frame (NaN = unknown). */
  camU: number;
  radius: number;
  length: number;
  vapour: number;
  /** The player's P01 jet: it emits its own sonicBoom. */
  selfBoom: boolean;
}

interface Track {
  id: string;
  key: number;
  get: (out: AeroPose) => boolean;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _e = new THREE.Vector3();
const _t = new THREE.Vector3();
const _up = new THREE.Vector3();
const _down = new THREE.Vector3(0, -1, 0);
const _ray = new THREE.Vector3();
const _row = new THREE.Vector3();
const _pose: AeroPose = { position: new THREE.Vector3(), velocity: new THREE.Vector3() };
const _q = new THREE.Quaternion();

let gctx: GameContext | null = null;

function aeroOf(ctx: GameContext): AeroFx | null {
  return (ctx.fx as unknown as { aero?: AeroFx | null }).aero ?? null;
}

function ground(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

class AeroSystem implements FeatureSystem, AeroApi {
  readonly name = NAME;
  private offs: (() => void)[] = [];
  private readonly subs: Subject[] = [];
  private readonly tracks: Track[] = [];
  private trackSerial = 0;
  // ribbon ownership (trail set)
  private readonly ribKey = new Float64Array(8).fill(NaN);
  private readonly ribKind = new Int8Array(8);
  private readonly ribT = new Float32Array(8);
  private readonly ribFree = new Float32Array(8);
  private readonly ribSeen = new Uint8Array(8);
  private vortexOn = false;
  private vortexT = 0;
  // load factor (player)
  private lastVx = 0;
  private lastVy = 0;
  private lastVz = 0;
  private gLoad = 1;
  private haveV = false;
  // humidity / snow cache (1 Hz)
  private envT = 0;
  private humid = false;
  private snowy = false;
  // stats
  booms = 0;
  carpetHits = 0;
  carpetRows = 0;
  glassCalls = 0;
  topMach = 0;
  private lastRingAt = -1e9;
  private readonly lastRing = new THREE.Vector3();

  constructor(private ctx: GameContext) {
    gctx = ctx;
    for (let i = 0; i < SUBJECTS; i++) {
      this.subs.push({
        key: NaN, seen: false, px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, speed: 0, mach: 0, agl: 0, sup: false, boomAt: -1e9,
        carpetT: 0, knockT: 0, scareT: 0, camU: NaN, radius: 4, length: 6, vapour: 0, selfBoom: false,
      });
    }
  }

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      // every sonic boom of the game (P01 jets, ours, meteors, the gravity gun) snaps a shimmer ring off at its source
      ev.on('sonicBoom', (e) => this.onBoomEvent(e.position, e.velocity)),
      ev.on('heroBoom', (e) => {
        const h = this.ctx.hero;
        this.onBoomEvent(e.position, h ? h.state.velocity : _v.set(0, 0, 1));
      }),
      // D03: a titan tree's tip broke Mach 1 on its way down → ring + a carpet row under it
      ev.on('collapse.boom', (e) => {
        _v.set(0, -e.speed, 0);
        this.onBoomEvent(e.position, _v);
        this.carpetRow(e.position.x, e.position.y, e.position.z, 1, 0, Math.max(1.05, e.speed / 340), e.position.y - ground(this.ctx, e.position.x, e.position.z), null);
      }),
      ev.on('originShift', (e) => {
        const dx = e.delta.x, dz = e.delta.z;
        for (const s of this.subs) {
          s.px -= dx;
          s.pz -= dz;
        }
        this.lastRing.x -= dx;
        this.lastRing.z -= dz;
      }),
    );
  }

  // ─────────────────────────────── API ───────────────────────────────
  boom(o: { position: THREE.Vector3; velocity: THREE.Vector3; mach?: number }): void {
    const sp = o.velocity.length();
    const m = o.mach ?? Math.max(1.05, sp / soundSpeed(o.position.y));
    this.ctx.events.emit('sonicBoom', { position: o.position.clone(), velocity: o.velocity.clone() });
    const h = o.position.y - ground(this.ctx, o.position.x, o.position.z);
    const inv = sp > 1e-3 ? 1 / Math.max(1e-3, len2(o.velocity.x, o.velocity.z)) : 0;
    this.carpetRow(o.position.x, o.position.y, o.position.z, inv ? o.velocity.x * inv : 1, inv ? o.velocity.z * inv : 0, m, h, null);
  }

  trackSupersonic(id: string, getPose: (out: AeroPose) => boolean): () => void {
    const old = this.tracks.findIndex((t) => t.id === id);
    if (old >= 0) this.tracks.splice(old, 1);
    const t: Track = { id, key: KEY_TRACK - ++this.trackSerial, get: getPose };
    this.tracks.push(t);
    return () => {
      const i = this.tracks.indexOf(t);
      if (i >= 0) this.tracks.splice(i, 1);
    };
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const aero = aeroOf(this.ctx);
    if (!aero || dt <= 0) return;
    const ctx = this.ctx;
    this.envT -= dt;
    if (this.envT <= 0) this.sampleEnv();
    for (const s of this.subs) s.seen = false;
    this.ribSeen.fill(0);
    this.topMach = 0;
    const planes = ctx.planes;
    const st = planes.state;
    const flying = planes.active && !!planes.visual && (st.phase === 'flying' || st.phase === 'ground') && !st.onGround;
    // ── your plane ──
    if (flying && planes.visual) {
      const vis = planes.visual;
      this.updateLoad(st.velocity, st.quaternion, dt);
      const mach = st.mach ?? st.airspeed / soundSpeed(st.position.y);
      const s = this.subject(KEY_PLAYER);
      if (s) this.feed(s, st.position, st.velocity, st.altitudeAgl, mach, vis.dims.span * 0.45, vis.dims.length * 0.35, isJet(st.type));
      this.playerEmitters(aero, vis, dt);
      this.playerVortices(aero, vis, dt);
    } else {
      this.haveV = false;
      this.stopVortices(aero);
    }
    // ── the hero ──
    const hero = ctx.hero;
    if (hero?.active && hero.state.speed > 200) {
      const s = this.subject(KEY_HERO);
      const hs = hero.state;
      if (s) this.feed(s, hs.position, hs.velocity, hs.agl, hs.speed / soundSpeed(hs.position.y), 1.3, 2.6, true);
    }
    // ── tracked fast things ──
    for (let i = this.tracks.length - 1; i >= 0; i--) {
      const t = this.tracks[i];
      let ok = false;
      try {
        ok = t.get(_pose);
      } catch {
        ok = false;
      }
      if (!ok) {
        this.tracks.splice(i, 1);
        continue;
      }
      const s = this.subject(t.key);
      const P = _pose.position;
      if (s) this.feed(s, P, _pose.velocity, P.y - ground(ctx, P.x, P.z), _pose.velocity.length() / soundSpeed(P.y), 2, 4, false);
    }
    // ── sky traffic (real planes) ──
    const sky = ctx.skyTraffic;
    if (sky) this.skyPlanes(aero, sky.all(), dt);
    // ── free ribbons nobody fed this frame ──
    for (let r = 0; r < 8; r++) {
      if (!this.ribSeen[r] && !Number.isNaN(this.ribKey[r])) {
        aero.trails.stop(r);
        this.ribKey[r] = NaN;
        this.ribFree[r] = aero.clock;
      }
    }
    // ── subjects: vapour cones, booms, carpets ──
    let best0 = -1, best1 = -1;
    for (let i = 0; i < SUBJECTS; i++) {
      const s = this.subs[i];
      if (Number.isNaN(s.key)) continue;
      if (!s.seen) {
        s.key = NaN;
        continue;
      }
      this.step(s, dt);
      if (s.vapour > 0.01) {
        if (best0 < 0 || s.vapour > this.subs[best0].vapour) {
          best1 = best0;
          best0 = i;
        } else if (best1 < 0 || s.vapour > this.subs[best1].vapour) best1 = i;
      }
    }
    if (best0 >= 0) this.cone(aero, 0, this.subs[best0]);
    if (best1 >= 0) this.cone(aero, 1, this.subs[best1]);
  }

  private sampleEnv(): void {
    this.envT = 1;
    const ctx = this.ctx;
    const w = ctx.env?.weather;
    this.humid = !!w && (w.wetness > 0.3 || w.rain > 0.02 || w.fog > 0.05 || w.cloudCover > 0.7);
    let snow = !!w && w.snow > 0;
    if (!snow && ctx.terrain) {
      const p = ctx.engine.camera.position;
      try {
        const b = ctx.terrain.biomeAt(p.x, p.z);
        snow = b === 'snow' || b === 'tundra' || b === 'alpine';
      } catch {
        /* terrain */
      }
    }
    this.snowy = snow;
  }

  private contrailAlt(sky: boolean): number {
    const base = this.snowy ? AERO.snowAlt : sky ? Math.min(AERO.minAlt, AERO.skyMinAlt) : AERO.minAlt;
    return base;
  }

  private subject(key: number): Subject | null {
    let free: Subject | null = null;
    for (const s of this.subs) {
      if (s.key === key) {
        s.seen = true;
        return s;
      }
      if (!free && Number.isNaN(s.key)) free = s;
    }
    if (!free) return null;
    free.key = key;
    free.seen = true;
    free.sup = false;
    free.boomAt = -1e9;
    free.carpetT = 0;
    free.knockT = 0;
    free.scareT = 0;
    free.camU = NaN;
    free.vapour = 0;
    free.mach = -1; // first sight: no crossing from "nothing"
    return free;
  }

  private feed(s: Subject, p: THREE.Vector3, v: THREE.Vector3, agl: number, mach: number, radius: number, length: number, selfBoom: boolean): void {
    s.px = p.x;
    s.py = p.y;
    s.pz = p.z;
    s.vx = v.x;
    s.vy = v.y;
    s.vz = v.z;
    s.speed = len3(v.x, v.y, v.z);
    s.agl = Math.max(0, agl);
    if (s.mach < 0) s.sup = mach >= 1; // first frame: already supersonic = no boom (it happened before we saw it)
    s.mach = Number.isFinite(mach) ? mach : 0;
    s.radius = Math.max(0.8, radius);
    s.length = Math.max(1.5, length);
    s.selfBoom = selfBoom;
    if (s.mach > this.topMach) this.topMach = s.mach;
  }

  private step(s: Subject, dt: number): void {
    const ctx = this.ctx;
    const A = AERO;
    const M = s.mach;
    const humid = this.humid;
    // vapour cone strength
    const lo = humid ? A.vapourMinHumid : A.vapourMin;
    let k = 0;
    if (M >= lo && M <= A.vapourMax) k = THREE.MathUtils.smoothstep(M, lo, lo + 0.05) * (1 - THREE.MathUtils.smoothstep(M, 0.995, A.vapourMax));
    if (s.key === KEY_PLAYER && humid && this.gLoad > 5 && M > 0.7) k = Math.max(k, 0.65);
    s.vapour = k * A.vapourAlpha * (humid ? 1 : 0.75);
    // the Mach-1 crossing
    if (!s.sup && M >= 1) {
      s.sup = true;
      if (!s.selfBoom && aeroOf(ctx)!.clock - s.boomAt > 0.5) {
        _p.set(s.px, s.py, s.pz);
        _v.set(s.vx, s.vy, s.vz);
        ctx.events.emit('sonicBoom', { position: _p.clone(), velocity: _v.clone() });
      }
      s.boomAt = aeroOf(ctx)!.clock;
    } else if (s.sup && M < 0.96) s.sup = false;
    // the carpet
    if (M > 1 && s.agl < A.carpet.maxAgl && s.speed > 50) {
      const hs = len2(s.vx, s.vz);
      const fx = hs > 1 ? s.vx / hs : 0, fz = hs > 1 ? s.vz / hs : 1;
      const h = Math.max(5, s.agl);
      const cot = Math.sqrt(Math.max(0, M * M - 1));
      const lag = h * cot;
      const cx = s.px - fx * lag, cz = s.pz - fz * lag;
      s.carpetT -= dt;
      if (s.carpetT <= 0) {
        s.carpetT = A.carpet.interval;
        this.carpetRow(s.px, s.py, s.pz, fx, fz, M, h, s);
      }
      // the carpet over the listener (camera near the ground): the crack right there
      const cam = ctx.engine.camera.position;
      const u = (cam.x - cx) * fx + (cam.z - cz) * fz;
      const lat = Math.abs((cam.x - cx) * -fz + (cam.z - cz) * fx);
      const camAgl = cam.y - ground(ctx, cam.x, cam.z);
      const w = Math.max(40, A.carpet.widthK * h * cot);
      if (s.camU > 0 && u <= 0 && lat < Math.max(w * 1.6, 400) && camAgl < Math.max(80, h * 0.5)) {
        const p = overpressure(h, M);
        _p.copy(cam);
        ctx.events.emit('aerofx.crack', { position: _p, mach: M, overpressure: p });
        this.booms++;
      }
      s.camU = u;
    } else s.camU = NaN;
  }

  /** One carpet row behind (px, py, pz) flying along (fx, fz) at Mach M, h above the ground. */
  private carpetRow(px: number, py: number, pz: number, fx: number, fz: number, M: number, h: number, s: Subject | null): void {
    const ctx = this.ctx;
    const C = AERO.carpet;
    h = Math.max(5, h);
    if (h > C.maxAgl) return;
    const cot = Math.sqrt(Math.max(0.01, M * M - 1));
    const lag = h * cot;
    const w = Math.max(15, C.widthK * h * cot);
    const p = overpressure(h, M);
    const cx = px - fx * lag, cz = pz - fz * lag;
    const gy = ground(ctx, cx, cz);
    _row.set(cx, gy, cz);
    this.carpetRows++;
    ctx.events.emit('boomCarpet', { position: _row, overpressure: p });
    if (p < C.alarmP) return;
    const rx = -fz, rz = fx;
    const n = Math.max(2, Math.min(16, C.samples | 0));
    const glass = p >= C.glassP;
    const knock = p >= C.knockP;
    const top = Math.max(gy + 2, py - 3);
    for (let i = 0; i < n; i++) {
      const sN = -1 + (2 * i) / (n - 1);
      const x = cx + rx * sN * w, z = cz + rz * sN * w;
      // what is under the line here: a roof, or the ground
      const g = ground(ctx, x, z);
      let y = g;
      _ray.set(x, top, z);
      const hit = top - g > 2 ? safeRay(ctx, _ray, top - g + 1) : -1;
      if (hit >= 0) y = top - hit;
      const roof = y > g + 3;
      _p.set(x, y + 0.5, z);
      if (i % 2 === 0 || roof) ctx.fx.dust(_p, Math.min(1, 0.35 + 0.5 * p) * (roof ? 1.1 : 0.7));
      if ((i === 1 || i === n - 2) && Math.random() < 0.8) ctx.events.emit('shockwave.alarm', { position: _p });
      if (glass && (i === 0 || i === n - 1 || i === (n >> 1))) {
        // the overpressure arrives from above: windows from the roofline down break as it sweeps the street
        _p.set(x, Math.max(g + 6, y - Math.min(20, h * 0.3)), z);
        const r = 18 + 22 * Math.min(1.5, p) + (knock ? 10 : 0);
        try {
          ctx.glass?.shatterSphere(_p, r, { speed: 340, chance: knock ? 1 : Math.min(1, p * 1.2), falloff: knock ? 'none' : 'quad', source: 'sonicBoom' });
          this.glassCalls++;
        } catch {
          /* D06 */
        }
        try {
          const hits = ctx.damage?.apply({ position: _p, radius: 25, impulse: 800 * p, kind: 'impact', source: 'sonicBoom', push: knock }) ?? 0;
          this.carpetHits += hits > 0 ? hits : 1;
        } catch {
          /* D01 */
        }
      }
    }
    const now = aeroOf(ctx)?.clock ?? 0;
    // people: heads snap up, they duck and run; on a low pass they are knocked flat
    _row.set(cx, gy, cz);
    if (!s || now - s.scareT > 0.9) {
      if (s) s.scareT = now;
      try {
        ctx.npcs.scare?.(_row, w + 40);
        ctx.events.emit('npcStartled', { position: _row, count: 8, scream: true });
      } catch {
        /* npcs */
      }
    }
    if (knock && (!s || now - s.knockT > 0.5)) {
      if (s) s.knockT = now;
      try {
        ctx.npcs.ragdollBlast?.(_row, Math.min(60, w + 10), 3 + 2.5 * Math.min(1.5, p));
      } catch {
        /* ragdolls */
      }
    }
  }

  // ─────────────────────────────── emitters ───────────────────────────────
  private updateLoad(v: THREE.Vector3, q: THREE.Quaternion, dt: number): void {
    if (!this.haveV) {
      this.haveV = true;
      this.gLoad = 1;
    } else {
      const ax = (v.x - this.lastVx) / dt, ay = (v.y - this.lastVy) / dt + 9.81, az = (v.z - this.lastVz) / dt;
      _up.set(0, 1, 0).applyQuaternion(q);
      const n = (ax * _up.x + ay * _up.y + az * _up.z) / 9.81;
      if (Number.isFinite(n)) this.gLoad += (n - this.gLoad) * Math.min(1, dt / 0.15);
    }
    this.lastVx = v.x;
    this.lastVy = v.y;
    this.lastVz = v.z;
  }

  /** Claim (or keep) a trail ribbon for emitter `key` of `kind`; -1 = none free. */
  private ribbon(aero: AeroFx, key: number, kind: number, life: number): number {
    const max = aero.ribbonCount;
    for (let r = 0; r < max; r++) {
      if (this.ribKey[r] === key) {
        if (this.ribKind[r] !== kind) {
          aero.trails.start(r, kind, life);
          this.ribKind[r] = kind;
          this.ribT[r] = 0;
        }
        this.ribSeen[r] = 1;
        return r;
      }
    }
    let pick = -1;
    for (let r = 0; r < max; r++) {
      if (!Number.isNaN(this.ribKey[r]) || this.ribSeen[r]) continue;
      if (pick < 0 || this.ribFree[r] < this.ribFree[pick]) pick = r;
    }
    if (pick < 0) return -1;
    this.ribKey[pick] = key;
    this.ribKind[pick] = kind;
    this.ribT[pick] = 0;
    this.ribSeen[pick] = 1;
    aero.trails.start(pick, kind, life);
    return pick;
  }

  private emit(aero: AeroFx, r: number, x: number, y: number, z: number, v: THREE.Vector3, dt: number, life: number): void {
    const sp = v.length();
    const tx = sp > 0.1 ? v.x / sp : 0, ty = sp > 0.1 ? v.y / sp : 0, tz = sp > 0.1 ? v.z / sp : 1;
    const T = aero.trails;
    this.ribT[r] -= dt;
    if (this.ribT[r] <= 0 || !T.active(r)) {
      const interval = Math.max(AERO.interval, life / Math.max(8, aero.pointCount - 3));
      this.ribT[r] = interval;
      T.point(r, x, y, z, tx, ty, tz, aero.clock);
    } else T.moveTip(r, x, y, z, tx, ty, tz, aero.clock);
  }

  private playerEmitters(aero: AeroFx, vis: PlaneVisual, dt: number): void {
    const st = this.ctx.planes.state;
    const smoke = AERO.smoke as SmokeColor;
    const mode = AERO.contrails as ContrailMode;
    const smokeKind = smoke === 'white' ? RK.white : smoke === 'red' ? RK.red : smoke === 'blue' ? RK.blue : smoke === 'rainbow' ? RK.rainbow : -1;
    const contrailOk = mode !== 'off' && (mode === 'on' ? st.altitudeAgl > 150 : st.altitude >= this.contrailAlt(false));
    const root = vis.root;
    const E = vis.engines;
    for (let i = 0; i < E.length && i < 4; i++) {
      const es = st.engines[i];
      const thrust = es ? (es.status === 'ok' || es.status === 'fire' ? es.spool : 0) : st.throttle;
      let kind = -1;
      if (smokeKind >= 0) kind = smokeKind;
      else if (contrailOk && thrust >= AERO.minThrust) kind = RK.contrail;
      if (kind < 0) continue;
      const life = kind === RK.contrail ? AERO.contrailLife : AERO.smokeLife;
      const r = this.ribbon(aero, 1000 + i, kind, life);
      if (r < 0) continue;
      _e.copy(E[i].exhaustPoint).applyQuaternion(root.quaternion).add(root.position);
      this.emit(aero, r, _e.x, _e.y, _e.z, st.velocity, dt, life);
    }
  }

  private playerVortices(aero: AeroFx, vis: PlaneVisual, dt: number): void {
    const st = this.ctx.planes.state;
    const want = aero.vortexEnabled && st.airspeed > 50 && ((this.humid && (this.gLoad > AERO.vortexG || st.aoa > AERO.vortexAoa)) || this.gLoad > 5.5);
    const V = aero.vortices;
    if (!want) {
      this.stopVortices(aero);
      return;
    }
    if (!this.vortexOn) {
      this.vortexOn = true;
      V.start(0, RK.vortexL, AERO.vortexLife);
      V.start(1, RK.vortexR, AERO.vortexLife);
      this.vortexT = 0;
    }
    const root = vis.root;
    const sp = st.velocity.length();
    const tx = sp > 0.1 ? st.velocity.x / sp : 0, ty = sp > 0.1 ? st.velocity.y / sp : 0, tz = sp > 0.1 ? st.velocity.z / sp : 1;
    this.vortexT -= dt;
    const push = this.vortexT <= 0;
    if (push) this.vortexT = 0.02;
    for (let side = 0; side < 2; side++) {
      // left wing = +X in plane space
      _e.set((side === 0 ? 1 : -1) * vis.dims.span * 0.49, 0.1, -vis.dims.length * 0.06).applyQuaternion(root.quaternion).add(root.position);
      if (push) V.point(side, _e.x, _e.y, _e.z, tx, ty, tz, aero.clock);
      else V.moveTip(side, _e.x, _e.y, _e.z, tx, ty, tz, aero.clock);
    }
  }

  private stopVortices(aero: AeroFx): void {
    if (!this.vortexOn) return;
    this.vortexOn = false;
    aero.vortices.stop(0);
    aero.vortices.stop(1);
  }

  private skyPlanes(aero: AeroFx, list: readonly SkyPlane[], dt: number): void {
    const cam = this.ctx.engine.camera.position;
    const mode = AERO.contrails as ContrailMode;
    const minAlt = this.contrailAlt(true);
    // nearest first: a tiny insertion sort of the real planes into a fixed index list (no allocation)
    const n = SKY_MAX;
    let m = 0;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (p.hit || p.gone || p.down) continue;
      const d = (p.pos.x - cam.x) ** 2 + (p.pos.z - cam.z) ** 2;
      let j: number;
      if (m < n) j = m++;
      else if (d < skyD[n - 1]) j = n - 1;
      else continue;
      while (j > 0 && skyD[j - 1] > d) {
        skyI[j] = skyI[j - 1];
        skyD[j] = skyD[j - 1];
        j--;
      }
      skyI[j] = i;
      skyD[j] = d;
    }
    for (let k = 0; k < m; k++) {
      const p = list[skyI[k]];
      const root = p.visual.root;
      const a = soundSpeed(root.position.y);
      // subject (Mach / boom / carpet) for the fast ones
      if (p.speed > 0.7 * a) {
        const s = this.subject(p.id);
        if (s) {
          const g = ground(this.ctx, root.position.x, root.position.z);
          const sc = root.scale.x || 1; // T7 hook (ASK-T2 size ray): a resized plane's cone / carpet follow its size
          this.feed(s, root.position, p.vel, root.position.y - g, p.speed / a, p.visual.dims.span * 0.45 * sc, p.visual.dims.length * 0.35 * sc, false);
        }
      }
      // contrails from the outer engines
      if (mode === 'off') continue;
      const ok = mode === 'on' ? root.position.y > 300 : root.position.y >= minAlt;
      if (!ok || p.limp > 0.6) continue;
      const E = p.visual.engines;
      if (!E.length) continue;
      for (let e = 0; e < 2; e++) {
        const ei = e === 0 ? 0 : E.length - 1;
        if (e === 1 && ei === 0) break;
        const r = this.ribbon(aero, (p.id + 1) * 16 + e, RK.contrail, AERO.contrailLife);
        if (r < 0) break;
        _t.copy(E[ei].exhaustPoint).multiplyScalar(root.scale.x || 1).applyQuaternion(root.quaternion).add(root.position); // T7 hook (ASK-T2): resized
        this.emit(aero, r, _t.x, _t.y, _t.z, p.vel, dt, AERO.contrailLife);
      }
    }
  }

  private cone(aero: AeroFx, slot: number, s: Subject): void {
    const sp = Math.max(1e-3, s.speed);
    const dx = s.vx / sp, dy = s.vy / sp, dz = s.vz / sp;
    // centred a little behind the nose of the wing station (the root is the centre of mass)
    aero.vapour(slot, s.px + dx * s.length * 0.05, s.py + dy * s.length * 0.05, s.pz + dz * s.length * 0.05, dx, dy, dz, s.radius, s.length, s.vapour);
  }

  private onBoomEvent(pos: THREE.Vector3, vel: THREE.Vector3): void {
    const aero = aeroOf(this.ctx);
    if (!aero) return;
    this.booms++;
    if (aero.clock - this.lastRingAt < 0.5 && this.lastRing.distanceToSquared(pos) < 150 * 150) return;
    this.lastRingAt = aero.clock;
    this.lastRing.copy(pos);
    const sp = vel.length();
    // mark the nearest subject as having boomed (dedupe for our own crossing detection)
    for (const s of this.subs) {
      if (Number.isNaN(s.key)) continue;
      if ((s.px - pos.x) ** 2 + (s.py - pos.y) ** 2 + (s.pz - pos.z) ** 2 < 300 * 300) s.boomAt = aero.clock;
    }
    let r = 6;
    for (const s of this.subs) if (!Number.isNaN(s.key) && (s.px - pos.x) ** 2 + (s.pz - pos.z) ** 2 < 100 * 100) r = Math.max(r, s.radius * 1.4);
    aero.ring(pos.x, pos.y, pos.z, sp > 1 ? vel.x : 0, sp > 1 ? vel.y : 0, sp > 1 ? vel.z : 1, r);
    // F02's air shell + condensation ring on top (no damage, no fireball)
    try {
      this.ctx.features.shockwave?.spawn({ position: pos, tier: 'small', airOnly: true, damage: false, source: 'sonicBoom', strength: 0.6 });
    } catch {
      /* optional */
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.tracks.length = 0;
  }

  /** Player-visible state for `aero status` / gca.json(). */
  status(): { mach: number; vapour: boolean; contrails: number; booms: number; carpetHits: number; carpetRows: number; gLoad: number; humid: boolean; smoke: string; mode: string } {
    const aero = aeroOf(this.ctx);
    let c = 0;
    for (let r = 0; r < 8; r++) if (!Number.isNaN(this.ribKey[r])) c++;
    return {
      mach: Math.round(this.topMach * 100) / 100, vapour: !!aero?.vapourShown, contrails: c, booms: this.booms, carpetHits: this.carpetHits,
      carpetRows: this.carpetRows, gLoad: Math.round(this.gLoad * 10) / 10, humid: this.humid, smoke: String(AERO.smoke), mode: String(AERO.contrails),
    };
  }
}

const SKY_MAX = 6;
const skyI = new Int32Array(SKY_MAX);
const skyD = new Float64Array(SKY_MAX);

function overpressure(h: number, M: number): number {
  return Math.pow(60 / Math.max(h, 30), 0.75) * Math.pow(Math.max(1e-4, M - 1), 0.125);
}

/** Distance down to the first world collider (roof / ground) from `o`, or -1. */
function safeRay(ctx: GameContext, o: THREE.Vector3, max: number): number {
  try {
    const hit = ctx.physics.raycast(o, _down, max, groups(G.ALL, G.WORLD));
    return hit ? hit.toi : -1;
  } catch {
    return -1;
  }
}

let system: AeroSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['F15'],
  slot: 'fx',
  create: (ctx) => {
    system = new AeroSystem(ctx);
    return system;
  },
});

// ─────────────────────────────── boompass ───────────────────────────────
interface Pass {
  id: number;
  t: number;
  alt: number;
  v0: number;
  v1: number;
  travelled: number;
  lit: boolean;
}
let pass: Pass | null = null;

function boompass(args: string[], ctx: GameContext): string {
  const sky = ctx.skyTraffic;
  if (!sky) return 'error: no sky traffic (P04) to fly the pass';
  const nums = args.map((a) => parseFloat(a)).filter((v) => Number.isFinite(v));
  const agl = THREE.MathUtils.clamp(nums[0] ?? 45, 25, 500);
  const mach = THREE.MathUtils.clamp(nums[1] ?? 1.3, 1.05, 2);
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_v).setY(0);
  if (_v.lengthSq() < 1e-6) _v.set(0, 0, 1);
  _v.normalize();
  const c = cam.position;
  // the highest ground along the run (3 km out → 3 km past)
  let gMax = -1e9;
  for (let i = -6; i <= 6; i++) gMax = Math.max(gMax, ground(ctx, c.x + _v.x * i * 500, c.z + _v.z * i * 500));
  const alt = Math.max(gMax, ground(ctx, c.x, c.z)) + agl;
  const a = soundSpeed(alt);
  const type: PlaneTypeId = 'wraith';
  _p.set(c.x + _v.x * 3000, alt, c.z + _v.z * 3000);
  const yaw = Math.atan2(-_v.x, -_v.z);
  _q.setFromAxisAngle(_up.set(0, 1, 0), yaw);
  const v0 = 0.9 * a;
  const vel = new THREE.Vector3(-_v.x * v0, 0, -_v.z * v0);
  if (pass) {
    sky.control(pass.id, null);
    sky.remove(pass.id);
    pass = null;
  }
  let id: number;
  try {
    id = sky.adopt({ type, pos: _p.clone(), quat: _q.clone(), vel });
  } catch (err) {
    return `error: could not spawn the jet (${String(err)})`;
  }
  const P: Pass = { id, t: 0, alt, v0, v1: mach * a, travelled: 0, lit: false };
  pass = P;
  const ok = sky.control(id, (p, b, dt) => {
    P.t += dt;
    const k = Math.min(1, P.t / 3.5);
    const speed = P.v0 + (P.v1 - P.v0) * k * k * (3 - 2 * k);
    kinematicStep(p, b, 0, P.alt, speed, dt, 30);
    P.travelled += speed * dt;
    if (!P.lit) {
      P.lit = true;
      for (const e of p.visual.engines) p.visual.setAfterburner?.(e.index, 1, 1);
    }
    if (P.travelled > 9000) {
      // past and gone: hand it back to the sky, climbing away at cruise
      for (const e of p.visual.engines) p.visual.setAfterburner?.(e.index, 0, 0.6);
      p.speed = p.cruise;
      p.alt = P.alt + 1500;
      sky.control(P.id, null);
      if (pass === P) pass = null;
    }
  });
  if (!ok) return 'error: the jet did not take the controls';
  const eta = 3.5 + Math.max(0, 3000 - 3.5 * 0.5 * (P.v0 + P.v1)) / P.v1;
  return `boompass: Wraith ${Math.round(agl)} m over the ground, accelerating to Mach ${mach.toFixed(2)} (${Math.round(mach * a * 3.6)} km/h), 3 km out, overhead in ~${eta.toFixed(1)} s (sky id ${id})`;
}

// ─────────────────────────────── commands ───────────────────────────────
function contrailsCommand(args: string[], _raw: string, ctx: GameContext): string {
  const w = args[0];
  if (w === 'on' || w === 'off' || w === 'auto') {
    (AERO as { contrails: ContrailMode }).contrails = w;
    return `contrails ${w}${w === 'auto' ? ` (above ${AERO.minAlt} m, ${AERO.skyMinAlt} m for sky traffic, ${AERO.snowAlt} m in snow)` : w === 'on' ? ' (every flying plane above 150 m)' : ''}`;
  }
  if (w === 'clear') {
    aeroOf(ctx)?.clear();
    return 'contrails cleared';
  }
  const s = system?.status();
  return s ? `contrails ${s.mode} · ${s.contrails} ribbon(s) emitting · smoke ${s.smoke}` : 'error: aero fx not running';
}

function smokeCommand(args: string[]): string {
  const w = (args[0] ?? '') as SmokeColor;
  if (!SMOKE_COLORS.includes(w)) return `smoke is ${AERO.smoke} (smoke ${SMOKE_COLORS.join('|')})`;
  (AERO as { smoke: SmokeColor }).smoke = w;
  return w === 'off' ? 'smoke trails off' : `${w} smoke trails on (fly any plane)`;
}

function aeroCommand(args: string[], _raw: string, ctx: GameContext): string {
  if (!system) return 'error: aero fx not running';
  if (args[0] === 'boom') {
    const st = ctx.planes.state;
    const flying = ctx.planes.active && st.phase === 'flying';
    _p.copy(flying ? st.position : ctx.engine.camera.position);
    _v.copy(flying ? st.velocity : _t.set(0, 0, 400));
    system.boom({ position: _p, velocity: _v, mach: 1.2 });
    return 'boom';
  }
  return JSON.stringify(system.status());
}

registerAgentCommand('contrails', contrailsCommand, 'contrails [on|off|auto|clear] — F15 contrails: auto = above ~2.2 km with thrust (sky traffic 1.6 km, snow 900 m), on = every flying plane, off; clear removes the trails in the sky', { feature: NAME });
registerAgentCommand('smoke', (a) => smokeCommand(a), 'smoke white|red|blue|rainbow|off — F15 air-show smoke trails from your plane\'s engines at any altitude (20 s trails)', { feature: NAME });
registerAgentCommand('boompass', (a, _r, ctx) => boompass(a, ctx), 'boompass [agl 25..500] [mach 1.05..2] — F15 a Wraith jet streaks over the camera from 3 km out at that height, breaking Mach 1 on the way (vapour cone + boom ring), its boom carpet shatters windows, sets off alarms and knocks people over below 60 m', { feature: NAME });
registerAgentCommand('aero', aeroCommand, 'aero [status|boom] — F15 {mach, vapour, contrails, booms, carpetHits}; boom = a sonic boom at your plane / the camera', { feature: NAME });
registerAgentState('aero', () => system?.status() ?? null);

registerGodItem({
  id: 'aerofx.smoke', tab: 'world', section: 'Air', label: 'Smoke trails', icon: '✈️', feature: NAME, kind: 'choice',
  options: [
    { value: 'off', label: 'Off' }, { value: 'white', label: 'White' }, { value: 'red', label: 'Red' },
    { value: 'blue', label: 'Blue' }, { value: 'rainbow', label: 'Rainbow' },
  ],
  get: () => String(AERO.smoke),
  set: (v) => {
    smokeCommand([String(v)]);
  },
  command: 'smoke rainbow',
});
registerGodItem({
  id: 'aerofx.contrails', tab: 'world', section: 'Air', label: 'Contrails', icon: '☁️', feature: NAME, kind: 'choice',
  options: [{ value: 'auto', label: 'Auto (altitude)' }, { value: 'on', label: 'Always' }, { value: 'off', label: 'Off' }],
  get: () => String(AERO.contrails),
  set: (v) => {
    if (gctx) contrailsCommand([String(v)], '', gctx);
  },
  command: 'contrails on',
});

registerCodex({
  id: 'F15',
  title: 'Contrails & sonic booms',
  pitch: 'Break the sound barrier over the city and watch every window go.',
  category: 'Spectacle',
  feature: NAME,
  controls: {
    pc: 'Automatic: fly high (above ~2.2 km) for contrails that hang in the sky for 90 s, pull hard in humid air for wingtip vortices, push a jet toward Mach 1 (Shift throttle up, dive) for the vapour cone and the boom. Below 60 m at Mach 1.2+ the boom carpet blows out windows and knocks people flat. Tab → World → Air → Smoke trails for air-show smoke.',
    pad: 'Automatic (throttle up, dive). GOD → World → Air → Smoke trails / Contrails.',
    phone: 'Automatic (throttle up, dive). ☰ GOD → World → Air → Smoke trails / Contrails.',
  },
  tryIt: 'teleport downtown ground; walk; wait 1; boompass 45 1.3',
});

export {};
