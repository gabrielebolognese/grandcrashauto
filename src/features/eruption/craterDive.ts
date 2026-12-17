import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import type { GameContext, TrailHandle } from '../../game/contracts';
import type { AutopilotCmd, AutopilotFn, PlaneTypeId, PlaneVisual, TrackedPlane } from '../../plane/types';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit } from '../meteors/util';
import { EC, type EruptionScale } from './config';
import type { EruptionSystem } from './Eruption';
import { HeatScreen } from './HeatScreen';
import { LavaBlobs } from './LavaBlobs';
import { LavaLakes, type Lake } from './LavaLakes';
import type { VolcanoRec } from './types';
import { groundAbs } from './volcanoes';

/**
 * E02 · Dive into the volcano (T4). Lives inside E01's feature (ctx.features.eruption.dive).
 *  - Crater zone (zoneK·craterR, lava → rim + 600 m) around the nearest volcano: a thermal updraft above the crater
 *    (a = up·(1 − r/R)²·k by state, turbulence jolts) throws planes up ("volcano elevator").
 *  - Heat below / just above the rim: the W07 'volcanic' sky, F01 heat shimmer (fallback: warm glow sprites), the
 *    paint blisters (setCharred), instruments flicker (planes.blackout), engines catch fire (explodeEngine +
 *    ENGINE OVERHEAT), a screen-edge heat glow in the cockpit and a crazed windscreen.
 *  - Lava contact (any part box under the lava surface): crown splash of molten blobs, steam, ash blast, orange
 *    flash, every engine on fire, charred end to end, breakup.crash(groundCrash) → the crash UI; lava drag + a slow
 *    2 m/s sink, frozen under the surface after 8 s. Cars explode and sink the same way.
 *  - The answer 3–6 s later through E01: puff / eruption / eruption + spit-back (≥ 2 GJ) / paroxysm (3 dives in
 *    2 min): at the blast the biggest wreck pieces are thrown back out of the crater, burning.
 *  - `craterdive` (src/features/eruption/diveCommands.ts): a plane 4 km out on an autopilot (planes.autopilot,
 *    chained with P02's interceptor) that dives into the lava lake.
 * Lava lakes + `lavaSurfaceAt` + `craterEnter` are local adapters until B09 lands (TODO(B09)).
 */

export type DiveKind = 'plane' | 'car' | 'hero' | 'other';

interface Answer {
  volcanoId: string;
  name: string;
  scale: EruptionScale;
  spit: boolean;
  /** Game time of the contact. */
  t0: number;
  blasted: boolean;
  spitDone: boolean;
  energy: number;
  /** E01 started (or escalated) a run for it: the spit waits for its blast; else our own timer. */
  own: boolean;
  spitAt: number;
  kind: DiveKind;
  angry: boolean;
  report: string;
}

interface DiveAp {
  id: string;
  rec: VolcanoRec;
  speed: number;
  skim: boolean;
  dive: boolean;
  passed: boolean;
  refreshT: number;
  type: PlaneTypeId;
}

/** `craterdive status` / gca.json().features.craterdive */
export interface CraterDiveStatus {
  inZone: boolean;
  heat: number;
  lavaContact: boolean;
  energyMJ: number;
  answer: EruptionScale | null;
  volcano: string | null;
  autopilot: 'dive' | 'skim' | null;
  contactKmh: number;
  engineFires: number;
  updraft: number;
  lakes: number;
  blobs: number;
  spit: boolean;
  enterCount: number;
}

declare module '../../core/events' {
  interface GameEvents {
    /**
     * B09's crater entry (TODO(B09): B09 emits it for every body; until it lands E02 emits it for your plane / car /
     * hero). Fired once per entry when a body crosses below the rim inside craterR. position LOCAL.
     */
    craterEnter: { volcanoId: string; kind: 'plane' | 'car' | 'hero' | 'other'; speed: number; position: THREE.Vector3 };
    /** E02: heat (inside the crater), contact (the lava splash), spit (the volcano throws the wreck back). LOCAL. */
    craterDive: { phase: 'heat' | 'contact' | 'spit'; energy: number; position: THREE.Vector3 };
  }
}

const rr = (a: number, b: number): number => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);
const wrapPi = (a: number): number => {
  a = (a + Math.PI) % (Math.PI * 2);
  return (a < 0 ? a + Math.PI * 2 : a) - Math.PI;
};

const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _ra = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _zero = { x: 0, y: 0, z: 0 };
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _e = new THREE.Vector3();
const ZERO3 = new THREE.Vector3();
const _qa = new THREE.Quaternion();
const _m4 = new THREE.Matrix4();

export class CraterDive {
  readonly lakes: LavaLakes;
  readonly blobs: LavaBlobs;
  private readonly screen = new HeatScreen();
  private time = 0;
  private near: VolcanoRec[] = [];
  private nearT = 0;
  private lastFx = NaN;
  private lastFz = NaN;
  /** The volcano whose zone the subject is in / nearest to (zone checks). */
  private cur: VolcanoRec | null = null;
  inZone = false;
  /** Heat of your plane / car (0..1) and of the camera's air (screen effects). */
  heat = 0;
  private camHeat = 0;
  /** Updraft acceleration on your plane last step (m/s²). */
  updraft = 0;
  private below = false;
  private enterCount = 0;
  private heatHi = 0;
  private dose = 0;
  private fires = 0;
  private nextFireT = 0;
  private flickerT = 0;
  private shakeT = 0;
  private hazeT = 0;
  private spriteT = 0;
  private joltT = 0;
  private char = 0;
  private charVisual: PlaneVisual | null = null;
  private charRamp = -1;
  private charFrom = 0;
  private sky: SkyOverrideHandle | null = null;
  private skyW = 0;
  // ── contact ──
  lavaContact = false;
  private contactT = -1;
  private contactKind: DiveKind = 'plane';
  private contactKmh = 0;
  energy = 0;
  private contactTracked: TrackedPlane | null = null;
  answer: Answer | null = null;
  private readonly dives = new Map<string, number[]>();
  /** Seconds under the lava, by body handle (Rapier handles are bit-cast f64: plain Map keys). */
  private readonly sub = new Map<number, number>();
  /** Bodies claimed from B09's generic lava contact (TODO(B09): its claim / release). */
  private readonly claimed: number[] = [];
  private trails: { h: TrailHandle; until: number }[] = [];
  // ── autopilot ──
  private ap: DiveAp | null = null;
  private prevAp: AutopilotFn | null = null;
  private carPush: { id: string; until: number; at: number } | null = null;
  private offs: (() => void)[] = [];
  private perfId = -1;
  /** Sub-spans (ASK-T1-mxr5wql0). */
  private spNear = -1;
  private spLakes = -1;
  private spBlobs = -1;

  constructor(private readonly ctx: GameContext, private readonly sys: EruptionSystem) {
    this.lakes = new LavaLakes(ctx, sys.puffs);
    this.blobs = new LavaBlobs(ctx, sys.puffs);
  }

  init(): void {
    const ctx = this.ctx;
    this.lakes.init();
    this.blobs.init();
    this.screen.init();
    this.applyQuality();
    this.perfId = ctx.perf?.id?.('eruption.dive') ?? -1;
    this.spNear = ctx.perf.id('eruption.diveNear');
    this.spLakes = ctx.perf.id('eruption.diveLakes');
    this.spBlobs = ctx.perf.id('eruption.diveBlobs');
    const ev = ctx.events;
    this.offs.push(
      ev.on('craterEnter', (e) => this.onEnter(e.volcanoId, e.kind, e.speed, e.position)),
      ev.on('eruptionStage', (e) => {
        const A = this.answer;
        if (A && e.id === A.volcanoId && e.stage === 'blast' && !A.blasted) {
          A.blasted = true;
          if (A.spit && !A.spitDone) this.spit();
        }
      }),
      ev.on('originShift', (e) => this.blobs.shift(e.delta.x, e.delta.z)),
      ev.on('carReset', () => this.onReset()),
      ev.on('planeSpawned', () => this.onPlaneSpawned()),
      ev.on('modeChanged', (e) => {
        if (e.mode !== 'plane') this.releaseAp();
      }),
    );
  }

  applyQuality(): void {
    const l = this.ctx.quality.level;
    const caps = EC.dive.blobCap;
    this.blobs.setCap((caps[l === 'low' ? 'low' : l === 'medium' ? 'medium' : 'high'] ?? 80) * (this.ctx.quality.isMobile ? 0.6 : 1));
  }

  /** The dive answer is pending / running for this volcano: E01's crater-hit trigger leaves it alone. */
  answering(id: string): boolean {
    const A = this.answer;
    return !!A && A.volcanoId === id && this.time - A.t0 < 30;
  }

  // ─────────────────────────────── subject ───────────────────────────────

  /** Your plane (intact, flying) or null. */
  private plane(): TrackedPlane | null {
    const P = this.ctx.planes;
    if (this.ctx.game.mode !== 'plane' || !P?.active || P.crashed) return null;
    const t = P.currentTracked ?? null;
    return t && t.body ? t : null;
  }

  private subjectPos(out: THREE.Vector3): DiveKind | null {
    const ctx = this.ctx;
    const mode = ctx.game.mode as string;
    if (mode === 'plane') {
      if (!ctx.planes?.active) return null;
      out.copy(ctx.planes.state.position);
      return 'plane';
    }
    if (mode === 'car') {
      const s = ctx.vehicle?.state;
      if (!s) return null;
      out.copy(s.position);
      return 'car';
    }
    const f = ctx.control?.active?.focus;
    if (!f) return null;
    out.copy(f);
    return mode === 'hero' ? 'hero' : 'other';
  }

  // ─────────────────────────────── frame ───────────────────────────────

  update(dt: number): void {
    const ctx = this.ctx;
    if (this.perfId >= 0) ctx.perf?.begin?.(this.perfId);
    try {
      this.step(dt);
    } catch (err) {
      reportError('[eruption] crater dive update failed', err);
    }
    if (this.spLakes >= 0) ctx.perf.begin(this.spLakes);
    this.lakes.update(dt);
    if (this.spLakes >= 0) ctx.perf.end(this.spLakes);
    if (this.spBlobs >= 0) ctx.perf.begin(this.spBlobs);
    this.blobs.update(dt);
    if (this.spBlobs >= 0) ctx.perf.end(this.spBlobs);
    if (this.perfId >= 0) ctx.perf?.end?.(this.perfId);
  }

  private step(dt: number): void {
    const ctx = this.ctx;
    const D = EC.dive;
    if (dt > 0) this.time += dt;
    const off = ctx.origin.offset;
    const kind = this.subjectPos(_v);
    const cam = ctx.engine.camera.position;
    // nearby volcanoes (lakes + zone), refreshed twice a second or after a jump
    const fx = (kind ? _v.x : cam.x) + off.x, fz = (kind ? _v.z : cam.z) + off.z;
    const jumped = !(Math.abs(fx - this.lastFx) < 600 && Math.abs(fz - this.lastFz) < 600);
    if ((this.nearT -= dt) <= 0 || jumped) {
      this.nearT = 0.5;
      this.lastFx = fx;
      this.lastFz = fz;
      if (this.spNear >= 0) ctx.perf.begin(this.spNear);
      try {
        this.near = this.sys.volcanoes(fx, fz, D.lakeView);
        this.lakes.sync(this.near);
      } finally {
        if (this.spNear >= 0) ctx.perf.end(this.spNear);
      }
    }
    this.cur = this.near[0] ?? null;
    if (this.ap && (this.ap.refreshT -= dt) <= 0) {
      this.ap.refreshT = 1;
      const fresh = this.sys.getVolcano(this.ap.id);
      if (fresh) this.ap.rec = fresh;
    }
    // ── zone + heat of the subject ──
    const rec = this.cur;
    let heat = 0;
    let inZone = false;
    if (rec && kind) {
      const cx = rec.ax - off.x, cz = rec.az - off.z;
      const r = Math.sqrt((_v.x - cx) ** 2 + (_v.z - cz) ** 2);
      const zoneR = D.zoneK * rec.craterR;
      inZone = r < zoneR && _v.y > rec.lavaY - 40 && _v.y < rec.rimY + D.top;
      if (inZone) heat = this.heatAt(rec, r, _v.y);
      // B09's craterEnter, emitted locally until B09 lands
      const under = r < rec.craterR && _v.y < rec.rimY;
      if (under && !this.below) {
        this.below = true;
        if (!this.sys.b09.available) {
          const spd = kind === 'plane' ? ctx.planes.state.airspeed : kind === 'car' ? Math.abs(ctx.vehicle.state.speed) : 0;
          ctx.events.emit('craterEnter', { volcanoId: rec.id, kind, speed: spd, position: _v.clone() });
        }
      } else if (this.below && (r > rec.craterR * 1.15 || _v.y > rec.rimY + 40)) this.below = false;
    } else this.below = false;
    this.inZone = inZone;
    this.heat = heat;
    // the camera's air (sky, shimmer, cockpit glow follow what you SEE)
    let ch = 0;
    if (rec) {
      const cx = rec.ax - off.x, cz = rec.az - off.z;
      const r = Math.sqrt((cam.x - cx) ** 2 + (cam.z - cz) ** 2);
      if (r < D.zoneK * rec.craterR && cam.y > rec.lavaY - 40 && cam.y < rec.rimY + D.top) ch = this.heatAt(rec, r, cam.y);
    }
    this.camHeat = ch;
    // ── your plane in the heat ──
    const T = this.plane();
    if (T && heat > 0) this.planeHeat(T, heat, dt);
    else {
      this.heatHi = 0;
      this.dose = Math.max(0, this.dose - dt * 0.15);
    }
    if (kind === 'car' && heat > 0.2 && (this.shakeT -= dt) <= 0) {
      this.shakeT = 0.3;
      ctx.cameraRig.shake(0.05 + 0.2 * heat, 0.35);
    }
    // the plane's paint goes black end to end after the contact (over 3 s)
    if (this.charRamp >= 0) {
      this.charRamp += dt;
      const v = ctx.planes?.visual ?? null;
      if (v && v === this.charVisual) {
        const k = Math.min(1, this.charRamp / 3);
        this.char = this.charFrom + (1 - this.charFrom) * k;
        v.setCharred('*', this.char);
      }
      if (this.charRamp >= 3) this.charRamp = -1;
    }
    this.screenFx(dt, ch);
    // ── the answer ──
    const A = this.answer;
    if (A) {
      if (!A.spitDone && A.spit && !A.own && this.time >= A.spitAt) this.spit();
      // E01's blast never came (cancelled, restored): spit anyway after 12 s
      if (!A.spitDone && A.spit && A.own && this.time - A.t0 > 12) this.spit();
      if (this.time - A.t0 > 90) this.answer = null;
    }
    if (this.lavaContact && this.time - this.contactT > 150) this.endContact();
    // trails of the spat pieces burn out
    for (let i = this.trails.length - 1; i >= 0; i--) {
      if (this.time < this.trails[i].until) continue;
      try {
        this.trails[i].h.stop();
      } catch {
        /* gone */
      }
      this.trails.splice(i, 1);
    }
    // the car pushed off the rim (craterdive car)
    if (this.carPush) this.pushCar();
    // the autopilot ends with the flight
    if (this.ap && (!ctx.planes?.active || ctx.planes.crashed || ctx.game.mode !== 'plane')) this.releaseAp();
  }

  /** Heat 0..1 at a LOCAL height / radius in a crater (rises past the rim toward the lava, fades at the zone edge). */
  private heatAt(rec: VolcanoRec, r: number, y: number): number {
    const D = EC.dive;
    const top = rec.rimY + D.heatAbove;
    const h = clamp((top - y) / Math.max(10, top - rec.lavaY), 0, 1);
    const zoneR = D.zoneK * rec.craterR;
    const fade = r <= rec.craterR ? 1 : clamp(1 - (r - rec.craterR) / Math.max(1, zoneR - rec.craterR), 0, 1);
    return h * fade;
  }

  /** Paint blisters, engines overheat into fire, instruments flicker, the camera shudders. */
  private planeHeat(T: TrackedPlane, heat: number, dt: number): void {
    const ctx = this.ctx;
    const D = EC.dive;
    const P = ctx.planes;
    const vis = T.visual;
    if (vis !== this.charVisual) {
      this.charVisual = vis;
      this.char = 0;
    }
    const before = this.char;
    this.char = Math.min(1, this.char + D.charRate * heat * dt);
    if (this.char - before > 0 || this.char > 0) vis.setCharred('*', this.char);
    this.heatHi = heat > D.fireHeat ? this.heatHi + dt : 0;
    this.dose += Math.max(0, heat - 0.45) * 2.2 * dt;
    if (this.fires === 0) {
      if (this.heatHi > D.fireAfter || this.dose >= D.fireDose) {
        if (this.igniteOne()) {
          this.fires++;
          this.nextFireT = this.time + D.fireEvery;
          ctx.events.emit('masterCaution', { text: 'ENGINE OVERHEAT', level: 'warning' });
          ctx.events.emit('toast', { text: '🔥 ENGINE OVERHEAT: the crater air is on fire', ms: 2000 });
        }
      }
    } else if (heat > 0.5 && this.time >= this.nextFireT) {
      if (this.igniteOne()) this.fires++;
      this.nextFireT = this.time + D.fireEvery;
    }
    if (heat > D.flicker && (this.flickerT -= dt) <= 0) {
      this.flickerT = rr(0.5, 1.6) / Math.max(0.3, heat);
      try {
        P.blackout?.(0.1 + Math.random() * 0.22 * heat);
      } catch {
        /* no avionics */
      }
    }
    if ((this.shakeT -= dt) <= 0) {
      this.shakeT = 0.25;
      ctx.cameraRig.shake(0.06 + 0.32 * heat, 0.35);
    }
  }

  /** One random healthy engine catches fire (P02 explodeEngine). */
  private igniteOne(): boolean {
    const P = this.ctx.planes;
    const E = P.state.engines;
    const n = E.length;
    if (!n) return false;
    const s = Math.floor(Math.random() * n);
    for (let k = 0; k < n; k++) {
      const i = (s + k) % n;
      if (E[i].status !== 'ok') continue;
      try {
        P.explodeEngine(i + 1);
      } catch (err) {
        reportError('[eruption] explodeEngine failed', err);
      }
      return true;
    }
    return false;
  }

  /** Sky, heat shimmer (fallback: warm sprites), cockpit glow + windscreen crazing — from the camera's air. */
  private screenFx(dt: number, h: number): void {
    const ctx = this.ctx;
    const D = EC.dive;
    // W07 'volcanic' sky: orange air
    const w = D.sky * h;
    const env = ctx.env;
    if (w > 0.02) {
      if (!this.sky) {
        this.sky = env.pushSkyOverride?.('volcanic', w, 0.5) ?? null;
        this.skyW = w;
      } else if (Math.abs(w - this.skyW) > 0.02) {
        this.skyW = w;
        const rt = (env as unknown as { skyOverride?: { setHandleWeight?(hd: SkyOverrideHandle, x: number): void } }).skyOverride;
        rt?.setHandleWeight?.(this.sky, w);
      }
    } else if (this.sky) {
      env.releaseSkyOverride?.(this.sky, 1.5);
      this.sky = null;
      this.skyW = 0;
    }
    // heat shimmer around the camera (F01's haze pass; Low / no post: warm glow sprites)
    if (h > 0.04) {
      const kit = fxKit(ctx);
      const haze = (ctx.fx as unknown as { kit?: { haze?: { enabled?: boolean; add?(x: number, y: number, z: number, r: number, t0: number, life: number, s: number, rise: number): void } } }).kit?.haze;
      const cam = ctx.engine.camera.position;
      if (haze?.enabled && haze.add && kit) {
        if ((this.hazeT -= dt) <= 0) {
          this.hazeT = 0.3;
          // ~3 overlapping sources (0.9 s each, every 0.3 s): their sum ≈ 1.7 × this (F01 blasts use 1)
          haze.add(cam.x, cam.y, cam.z, 90, kit.time, 0.9, 0.12 + 0.3 * h, 0);
        }
      } else if (kit && (this.spriteT -= dt) <= 0) {
        this.spriteT = 0.08;
        ctx.engine.camera.getWorldDirection(_w);
        for (let k = 0; k < 2; k++) {
          const s = kit.s.reset();
          const d = rr(8, 30);
          s.x = cam.x + _w.x * d + rr(-8, 8);
          s.y = cam.y + _w.y * d + rr(-5, 5);
          s.z = cam.z + _w.z * d + rr(-8, 8);
          s.vy = rr(2, 6);
          s.life = rr(0.5, 0.9);
          s.size0 = rr(4, 9);
          s.size1 = s.size0 * 1.6;
          s.cell = CELL.GLOW;
          s.ramp = RAMP.EMBER;
          s.heat = 0.35 + 0.5 * h;
          s.turb = 2;
          s.tint(1, 0.55, 0.25, 0.25 * h);
          kit.glow.emit(s, kit.time);
        }
      }
    }
    // the cockpit glows orange-red, the windscreen crazes past 0.8
    if (D.vignette) {
      const view = ctx.cameraRig.view;
      const cockpit = view === 'cockpit';
      const ph = this.plane() ? this.heat : 0;
      const g = cockpit ? Math.max(h, ph) : h * D.vignetteOut;
      const craze = cockpit && ph > 0.8 ? (ph - 0.8) / 0.2 : cockpit && this.lavaContact && this.contactKind === 'plane' && this.time - this.contactT < 4 ? 1 : 0;
      this.screen.set(g, craze);
    } else this.screen.set(0, 0);
  }

  // ─────────────────────────────── crater entry ───────────────────────────────

  private onEnter(id: string, kind: string, speed: number, pos: THREE.Vector3): void {
    const ctx = this.ctx;
    const rec = this.sys.getVolcano(id);
    if (!rec) return;
    this.enterCount++;
    const off = ctx.origin.offset;
    const lake = this.lakes.byId(id);
    _e.set(rec.ax - off.x, lake?.y ?? rec.lavaY, rec.az - off.z);
    ctx.events.emit('craterDive', { phase: 'heat', energy: 0, position: pos.clone() });
    if (kind === 'plane' || kind === 'car') {
      ctx.events.emit('toast', { text: `🔥 Inside the crater of ${rec.name}${kind === 'plane' ? `: ${Math.round(speed * 3.6)} km/h` : ''}`, ms: 1800 });
      // the director rides it down (else the chase / plane rig shakes harder with the heat)
      const subj = kind === 'plane' ? (ctx.planes.cameraTarget?.object ?? ctx.planes.visual?.root ?? null) : null;
      const vy = kind === 'plane' ? ctx.planes.state.velocity.y : 0;
      try {
        ctx.director?.request({ position: _e.clone(), kind: 'craterDive', subject: subj, prefer: 'track', duration: 5, predictedAt: vy < -3 ? Math.max(0, (pos.y - _e.y) / -vy) : undefined, radius: rec.craterR, score: 6 });
      } catch (err) {
        reportError('[eruption] director.request failed', err);
      }
    }
  }

  // ─────────────────────────────── physics ───────────────────────────────

  fixedUpdate(dt: number): void {
    try {
      this.fixedStep(dt);
    } catch (err) {
      reportError('[eruption] crater dive physics failed', err);
    }
  }

  private fixedStep(dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const T = this.plane();
    const rec = this.cur;
    this.updraft = 0;
    if (T && T.body && rec) {
      const b = T.body;
      const t = b.translation(_rt);
      const cx = rec.ax - off.x, cz = rec.az - off.z;
      const r = Math.sqrt((t.x - cx) ** 2 + (t.z - cz) ** 2);
      if (r < EC.dive.zoneK * rec.craterR * 1.1) {
        this.lift(T, b, rec, r, t.y, dt);
        if (this.ap && !this.ap.skim && this.ap.id === rec.id) this.terminal(b, rec, cx, cz, dt);
        this.planeContact(T, b, rec, dt);
      }
    }
    // your car rolling into the lake
    if (ctx.game.mode === 'car' && !this.carContactDone()) this.carContact();
    // lava drag + sinking on everything that went in
    if (this.lavaContact) this.lavaBodies(dt);
  }

  /** Thermal updraft (above the crater, rim − ½ depth … rim + top) + turbulence jolts. */
  private lift(T: TrackedPlane, b: RAPIER.RigidBody, rec: VolcanoRec, r: number, y: number, dt: number): void {
    const D = EC.dive;
    const R = D.upK * rec.craterR;
    if (r >= R) return;
    const depth = Math.max(10, rec.rimY - rec.lavaY);
    const y0 = rec.lavaY, y1 = rec.rimY - 0.5 * depth, y2 = rec.rimY + D.upFull, y3 = rec.rimY + D.top;
    if (y <= y0 || y >= y3) return;
    const fy = y < y1 ? 0.3 + 0.7 * (y - y0) / Math.max(1, y1 - y0) : y > y2 ? 1 - (y - y2) / Math.max(1, y3 - y2) : 1;
    const u = 1 - r / R;
    const k = D.k[rec.state] ?? 1;
    const a = D.up * u * u * k * fy;
    if (a < 0.05) return;
    this.updraft = a;
    const m = b.mass();
    _imp.x = 0;
    _imp.y = m * a * dt;
    _imp.z = 0;
    b.applyImpulse(_imp, true);
    // turbulence: random jolts about the body axes (Δω up to joltW rad/s at the core)
    if ((this.joltT -= dt) <= 0) {
      this.joltT = rr(D.jolt[0], D.jolt[1]);
      const I = T.visual.inertia;
      const s = D.joltW * Math.min(1, a / D.up);
      _w.set(rr(-1, 1) * s * I.x, rr(-1, 1) * s * 0.5 * I.y, rr(-1, 1) * s * I.z);
      const q = b.rotation(_rq);
      _w.applyQuaternion(_qa.set(q.x, q.y, q.z, q.w));
      _imp.x = _w.x;
      _imp.y = _w.y;
      _imp.z = _w.z;
      b.applyTorqueImpulse(_imp, true);
      // a vertical gust on top
      _imp.x = 0;
      _imp.y = m * rr(-0.3, 0.5) * a * 0.15;
      _imp.z = 0;
      b.applyImpulse(_imp, true);
    }
  }

  /**
   * The dive autopilot's last seconds: bend the path (down / sideways, the speed kept) so it ends in the middle of the
   * lake, and lift it over the rim crest if it comes in low. Closed loop: it also beats the updraft of a quiet volcano.
   */
  private terminal(b: RAPIER.RigidBody, rec: VolcanoRec, cx: number, cz: number, dt: number): void {
    const t = b.translation(_rt);
    const v = b.linvel(_rv);
    const r = Math.sqrt((t.x - cx) ** 2 + (t.z - cz) ** 2);
    if (r > rec.craterR * 1.35 || t.y > rec.rimY + 220) return;
    const lake = this.lakes.byId(rec.id);
    const ly = lake?.y ?? rec.lavaY;
    const vh = Math.max(1, Math.sqrt(v.x * v.x + v.z * v.z));
    const dx = v.x / vh, dz = v.z / vh;
    // the centre along / across the track
    const along = (cx - t.x) * dx + (cz - t.z) * dz;
    const cross = (cx - t.x) * -dz + (cz - t.z) * dx;
    let ax = 0, ay: number, az = 0;
    if (along > 8) {
      const tp = along / vh;
      let vyWant = -(t.y - ly) / tp;
      // still outside the crest: no lower than rim + 25 m over it
      if (r > rec.craterR) vyWant = Math.max(vyWant, -(t.y - (rec.rimY + 25)) / Math.max(0.3, (r - rec.craterR) / vh));
      ay = clamp((vyWant - v.y) / 0.6, -30, 25);
      const tl = Math.max(0.6, tp);
      const lat = clamp((2 * cross) / (tl * tl), -20, 20);
      ax = -dz * lat;
      az = dx * lat;
    } else ay = v.y > -25 ? -20 : 0;
    // never into the rim crest: lift over it while still on / outside it
    if (r > rec.craterR * 0.97 && t.y < rec.rimY + 14) ay = Math.max(ay, 16);
    const m = b.mass();
    _imp.x = m * ax * dt;
    _imp.y = m * ay * dt;
    _imp.z = m * az * dt;
    b.applyImpulse(_imp, true);
  }

  /** Any part box of your plane under the lava → the splash, the crash, the answer. */
  private planeContact(T: TrackedPlane, b: RAPIER.RigidBody, rec: VolcanoRec, _dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const t = b.translation(_rt);
    const vis = T.visual;
    const reach = Math.max(vis.dims.length, vis.dims.span) * 0.6;
    const lake = this.lakes.byId(rec.id);
    const ly = lake ? lake.y : rec.lavaY;
    if (t.y - reach > ly + 2) return;
    // B09 owns lavaSurfaceAt when it exists (its lakes, rivers, fissures)
    const S = this.lavaSurfaceAt(t.x + off.x, t.z + off.z, rec, lake);
    if (S === null) return;
    const q = b.rotation(_rq);
    const x = q.x, y = q.y, z = q.z, w = q.w;
    const r00 = 1 - 2 * (y * y + z * z), r01 = 2 * (x * y - w * z), r02 = 2 * (x * z + w * y);
    const r10 = 2 * (x * y + w * z), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - w * x);
    const r20 = 2 * (x * z - w * y), r21 = 2 * (y * z + w * x), r22 = 1 - 2 * (x * x + y * y);
    let hit: string | null = null;
    let lowest = Infinity;
    let hx = 0, hz = 0;
    for (const p of vis.parts) {
      if (p.object.parent !== vis.root) continue; // already torn off (a wreck piece)
      const c = p.boxCenter, he = p.halfExtents;
      const cy = t.y + r10 * c.x + r11 * c.y + r12 * c.z;
      const low = cy - (Math.abs(r10) * he.x + Math.abs(r11) * he.y + Math.abs(r12) * he.z);
      if (low < S && low < lowest) {
        lowest = low;
        hit = p.name;
        hx = t.x + r00 * c.x + r01 * c.y + r02 * c.z;
        hz = t.z + r20 * c.x + r21 * c.y + r22 * c.z;
      }
    }
    if (!hit) return;
    this.contactPlane(T, b, rec, lake, hit, hx, S, hz);
  }

  /** Lava surface height at an ABSOLUTE point, or null (B09's lavaSurfaceAt when present, else our lakes). */
  lavaSurfaceAt(ax: number, az: number, rec?: VolcanoRec | null, lake?: Lake | null): number | null {
    const B = (this.ctx.features as unknown as { volcanoes?: { lavaSurfaceAt?(x: number, z: number): number | null } }).volcanoes;
    if (typeof B?.lavaSurfaceAt === 'function' && (!rec || !rec.local)) {
      try {
        const y = B.lavaSurfaceAt(ax, az);
        if (typeof y === 'number' && Number.isFinite(y)) return y;
      } catch {
        /* fall back */
      }
    }
    const L = lake && (ax - lake.ax) ** 2 + (az - lake.az) ** 2 < lake.r * lake.r * 1.1 ? lake : this.lakes.at(ax, az, 1.05);
    return L ? L.y : null;
  }

  private carContactDone(): boolean {
    return this.lavaContact && this.contactKind === 'car' && this.time - this.contactT < 30;
  }

  private carContact(): void {
    const ctx = this.ctx;
    const V = ctx.vehicle;
    const b = V?.chassis;
    if (!b || V.state.exploded) return;
    const t = b.translation(_rt);
    const off = ctx.origin.offset;
    const S = this.lavaSurfaceAt(t.x + off.x, t.z + off.z);
    if (S === null || t.y - 0.5 > S) return;
    const lake = this.lakes.at(t.x + off.x, t.z + off.z, 1.05);
    const rec = lake?.rec ?? this.cur;
    if (!rec) return;
    const v = b.linvel(_rv);
    const m = b.mass();
    const sp = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    const E = 0.5 * m * sp * sp;
    this.beginContact('car', rec, lake, E, sp, t.x, S, t.z, v.x, v.y, v.z, Math.max(2, Math.cbrt(m) * 0.35));
    try {
      V.explode();
    } catch (err) {
      reportError('[eruption] vehicle.explode failed', err);
    }
    ctx.game.slowMo(0.35, 1.5);
  }

  private contactPlane(T: TrackedPlane, b: RAPIER.RigidBody, rec: VolcanoRec, lake: Lake | null, part: string, x: number, y: number, z: number): void {
    const ctx = this.ctx;
    const P = ctx.planes;
    const vis = T.visual;
    const v = b.linvel(_rv);
    const sp = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    const m = vis.mass;
    const E = 0.5 * m * sp * sp;
    this.beginContact('plane', rec, lake, E, sp, x, y, z, v.x, v.y, v.z, vis.dims.span);
    this.contactTracked = T;
    // every engine on fire (before the crash: a wrecked plane takes no engine blasts)
    const engines = P.state.engines;
    for (let i = 0; i < engines.length; i++) {
      if (engines[i].status !== 'ok') continue;
      try {
        P.explodeEngine(i + 1);
      } catch {
        /* that engine */
      }
    }
    this.fires = engines.length;
    // the paint goes black end to end (3 s) and it burns along the fuselage and the wings
    this.charVisual = vis;
    this.charFrom = this.char;
    this.charRamp = 0;
    if (ctx.fx.attachTrail) {
      let n = 0;
      for (const name of ['fuselageCenter', 'wingL2', 'wingR2', 'fuselageRear', 'wingL1', 'wingR1']) {
        const p = vis.partByName[name];
        if (!p || n >= 3) continue;
        try {
          // at the part's box centre, in the part's own frame (part origins may all sit at the root)
          _m4.compose(p.object.position, p.object.quaternion, p.object.scale).invert();
          const at = p.boxCenter.clone().applyMatrix4(_m4);
          const h = ctx.fx.attachTrail(p.object, at, { fire: 1, smoke: 1, size: Math.max(2, Math.min(9, vis.dims.span * 0.09)) });
          this.trails.push({ h, until: this.time + 40 });
          n++;
        } catch {
          /* fx */
        }
      }
    }
    // the crash flow (crash UI, slow-mo, the fuel fire) through the breakup system
    const vh = Math.sqrt(v.x * v.x + v.z * v.z);
    const info = {
      position: new THREE.Vector3(x, y, z),
      velocity: new THREE.Vector3(v.x, v.y, v.z),
      normalSpeed: Math.max(0, -v.y),
      tangentSpeed: vh,
      angleDeg: (Math.atan2(Math.max(0, -v.y), Math.max(0.1, vh)) * 180) / Math.PI,
      part,
      energy: E,
      surface: 'other' as const,
    };
    try {
      ctx.breakup.crash(T, 'groundCrash', info);
    } catch (err) {
      reportError('[eruption] breakup.crash failed', err);
    }
    this.releaseAp();
    ctx.game.slowMo(0.35, 1.5);
  }

  /** The splash (crown, steam, ash blast, flash, ripple) + the answer. LOCAL point on the lava. */
  private beginContact(kind: DiveKind, rec: VolcanoRec, lake: Lake | null, E: number, sp: number, x: number, y: number, z: number, vx: number, vy: number, vz: number, span: number): void {
    const ctx = this.ctx;
    const D = EC.dive;
    const off = ctx.origin.offset;
    this.lavaContact = true;
    this.contactT = this.time;
    this.contactKind = kind;
    this.contactKmh = sp * 3.6;
    this.energy = E;
    this.sub.clear();
    const lx = rec.ax - off.x, lz = rec.az - off.z;
    const lr = lake?.r ?? rec.craterR * 0.55;
    const e = Math.sqrt(Math.min(1, E / 1e10));
    // the crown: molten rock thrown up to ~150 m, glowing droplets raining back
    const nb = Math.round(D.blobMin + (D.blobMax - D.blobMin) * e);
    const vh = Math.sqrt(vx * vx + vz * vz) || 1;
    this.blobs.crown(x, y, z, nb, D.blobSpeed[0] * (0.7 + 0.3 * e + 0.2), D.blobSpeed[1] * (0.55 + 0.45 * Math.max(e, kind === 'car' ? 0 : 0.35)), lx, lz, lr, y, Math.min(14, sp * 0.08), vx / vh, vz / vh);
    // steam boiling off: a ring of puffs + fx steam
    const puffs = this.sys.puffs;
    const ns = kind === 'car' ? 5 : 10;
    for (let k = 0; k < ns; k++) {
      const a = (k / ns) * Math.PI * 2 + Math.random() * 0.4;
      const rad = rr(8, 26) * (kind === 'car' ? 0.5 : 1);
      puffs.puff(x + Math.cos(a) * rad, y + 4, z + Math.sin(a) * rad, Math.cos(a) * 5, rr(9, 16), Math.sin(a) * 5, rr(25, 55) * (kind === 'car' ? 0.5 : 1), 4, rr(12, 20), 0.62, 0.06, 0.55, 0.3, 1.4, 0.35);
    }
    if (ctx.fx.steam) {
      for (let k = 0; k < 4; k++) {
        const a = (k / 4) * Math.PI * 2;
        ctx.fx.steam(new THREE.Vector3(x + Math.cos(a) * 12, y + 2, z + Math.sin(a) * 12), kind === 'car' ? 6 : 16);
      }
    }
    // the ash blast (E01 ignores 'eruption.*' sources, so the splash itself never wakes the mountain)
    _e.set(x, y + 2, z);
    if (ctx.fx.blast) {
      try {
        ctx.fx.blast({ position: _e.clone(), radius: Math.max(6, 0.4 * span), style: 'ash', source: 'eruption.dive', chunks: false, fires: false });
      } catch (err) {
        reportError('[eruption] fx.blast failed', err);
      }
    } else ctx.fx.explosionEx?.({ position: _e.clone(), radius: Math.max(6, 0.4 * span), kind: 'impact', nearSurface: 'ground', light: true });
    // an orange flash that lights the crater walls
    const kit = fxKit(ctx);
    if (kit) kit.flash(x, y + 12, z, 5 + 6 * e, 1.4, 260 + 500 * e, 0, 1, 0.45, 0.12);
    else ctx.fx.flash?.(x, y + 12, z, 5 + 6 * e, 1.4, 260 + 500 * e);
    // a glowing ring races across the lake; hot air shimmers over it
    if (lake) this.lakes.hit(lake, x + off.x, z + off.z, 0.6 + 1.6 * e);
    const haze = (ctx.fx as unknown as { kit?: { haze?: { add?(x: number, y: number, z: number, r: number, t0: number, life: number, s: number, rise: number): void } } }).kit?.haze;
    if (kit && haze?.add) haze.add(lx, y + 30, lz, lr * 1.5, kit.time, 7, 0.8, 16);
    ctx.events.emit('wonders.sfx', { kind: 'groan', position: _e.clone(), size: 600 + 1800 * e });
    ctx.events.emit('craterDive', { phase: 'contact', energy: E, position: _e.clone() });
    const gj = E >= 1e9 ? `${(E / 1e9).toFixed(1)} GJ` : `${Math.max(0.1, E / 1e6).toFixed(E < 1e7 ? 1 : 0)} MJ`;
    ctx.events.emit('toast', { text: `🌋 Into the lava at ${Math.round(sp * 3.6)} km/h · ${gj}: ${rec.name} will answer`, ms: 2600 });
    this.answerFor(rec, E, kind);
  }

  /** E01: puff / eruption / eruption + spit / paroxysm (3 dives in 2 min), 3–6 s from now. */
  private answerFor(rec: VolcanoRec, E: number, kind: DiveKind): void {
    const D = EC.dive;
    const now = this.time;
    let list = this.dives.get(rec.id);
    if (!list) this.dives.set(rec.id, (list = []));
    for (let i = list.length - 1; i >= 0; i--) if (now - list[i] > D.angryS) list.splice(i, 1);
    list.push(now);
    let scale: EruptionScale = E < D.puffJ ? 'puff' : 'eruption';
    let spit = E >= D.spitJ;
    const angry = list.length >= D.angry;
    if (angry) {
      scale = 'paroxysm';
      spit = true;
      list.length = 0;
    }
    // the extra: even a car gets coughed back out
    if (kind === 'car') spit = true;
    const a0 = D.answer[0], a1 = D.answer[1];
    // a paroxysm adds 3 s of silence before it detonates
    const unrest = scale === 'paroxysm' ? rr(Math.max(0.4, a0 - EC.silence), Math.max(0.8, a1 - EC.silence)) : rr(a0, a1);
    const r = this.sys.erupt(rec.id, scale, 0, { unrestS: unrest });
    const own = !r.startsWith('error') && !r.includes('already erupting');
    this.answer = { volcanoId: rec.id, name: rec.name, scale, spit, t0: now, blasted: false, spitDone: false, energy: E, own, spitAt: now + rr(a0, a1), kind, angry, report: r };
    if (angry) this.ctx.events.emit('toast', { text: `💥 ${rec.name} had enough`, ms: 2600 });
  }

  /** The blast throws the biggest burning pieces back out of the crater (camera follows the largest). */
  private spit(): void {
    const ctx = this.ctx;
    const A = this.answer;
    if (!A || A.spitDone) return;
    A.spitDone = true;
    const rec = this.sys.getVolcano(A.volcanoId);
    if (!rec) return;
    const D = EC.dive;
    const off = ctx.origin.offset;
    const lake = this.lakes.byId(rec.id);
    const cx = rec.ax - off.x, cz = rec.az - off.z;
    const ly = lake?.y ?? rec.lavaY;
    const lr = lake?.r ?? rec.craterR * 0.55;
    const reach2 = (rec.craterR * 1.4) ** 2;
    const cand: { b: RAPIER.RigidBody; obj: THREE.Object3D | null; m: number }[] = [];
    const ok = (b: RAPIER.RigidBody | null | undefined): b is RAPIER.RigidBody => {
      if (!b || !b.isValid() || b.bodyType() !== RAPIER.RigidBodyType.Dynamic) return false;
      const t = b.translation(_rt);
      return (t.x - cx) ** 2 + (t.z - cz) ** 2 < reach2 && t.y < rec.rimY + 30;
    };
    if (A.kind === 'plane') {
      // a wreck that went in whole is torn apart by the blast (middle + tail joints): the halves fly separately
      const W = this.contactTracked;
      if (W && W.body && ok(W.body)) {
        const ids = [...W.visual.breakModes.middle, ...W.visual.breakModes.tailRequired].filter((j) => !W.brokenJoints.has(j));
        if (ids.length) {
          W.body.translation(_rt);
          try {
            ctx.breakup.breakJoints(W, ids, { center: new THREE.Vector3(_rt.x, _rt.y, _rt.z), energy: 0.6, kind: 'middle' });
          } catch (err) {
            reportError('[eruption] breakJoints failed', err);
          }
        }
      }
      for (const p of ctx.breakup.pieces) if (ok(p.body)) cand.push({ b: p.body, obj: p.object, m: p.mass });
      const T = this.contactTracked;
      if (T && T.body && ok(T.body)) cand.push({ b: T.body, obj: T.visual.root, m: T.visual.mass });
    } else if (A.kind === 'car') {
      const b = ctx.vehicle?.chassis;
      if (ok(b)) cand.push({ b, obj: null, m: b.mass() });
    }
    cand.sort((p, q) => q.m - p.m);
    const n = Math.min(D.spitN, cand.length);
    const small = A.kind === 'car';
    let first: { b: RAPIER.RigidBody; obj: THREE.Object3D | null } | null = null;
    for (let i = 0; i < n; i++) {
      const c = cand[i];
      const a = Math.random() * Math.PI * 2;
      const u = Math.sqrt(Math.random()) * lr * 0.3;
      _ra.x = cx + Math.cos(a) * u;
      _ra.y = ly + 20 + i * 8;
      _ra.z = cz + Math.sin(a) * u;
      c.b.setTranslation(_ra, true);
      const vh = rr(D.spitVh[0], D.spitVh[1]) * (small ? 0.5 : 1);
      _ra.x = Math.cos(a) * vh;
      _ra.y = rr(D.spitVy[0], D.spitVy[1]) * (small ? 0.45 : 1);
      _ra.z = Math.sin(a) * vh;
      c.b.setLinvel(_ra, true);
      _ra.x = rr(-1.6, 1.6);
      _ra.y = rr(-1, 1);
      _ra.z = rr(-1.6, 1.6);
      c.b.setAngvel(_ra, true);
      this.sub.delete(c.b.handle);
      if (c.obj && ctx.fx.attachTrail) {
        try {
          const h = ctx.fx.attachTrail(c.obj, ZERO3, { fire: 1, smoke: 1, size: clamp(Math.cbrt(c.m) / 5, 2, 10) });
          this.trails.push({ h, until: this.time + 25 });
        } catch {
          /* fx */
        }
      }
      if (!first) first = c;
    }
    // the throat bursts: a crown of molten rock and an ash blast under the pieces
    _e.set(cx, ly + 4, cz);
    this.blobs.crown(cx, ly, cz, small ? 50 : 120, 30, small ? 55 : 75, cx, cz, lr, ly);
    if (ctx.fx.blast) {
      try {
        ctx.fx.blast({ position: _e.clone(), tier: small ? 'medium' : 'huge', radius: small ? 25 : 40, fireball: small ? 18 : 34, style: 'ash', source: 'eruption.dive.spit', damage: false, chunks: false });
      } catch (err) {
        reportError('[eruption] fx.blast failed', err);
      }
    }
    if (lake) this.lakes.hit(lake, rec.ax, rec.az, 2);
    if (first) {
      first.b.translation(_rt);
      _e.set(_rt.x, _rt.y, _rt.z);
      try {
        ctx.director?.request({ position: _e.clone(), kind: 'craterSpit', subject: first.obj, prefer: 'track', duration: 6, radius: 120, score: 9 });
      } catch {
        /* director */
      }
      const cam = ctx.engine.camera.position;
      if ((cam.x - cx) ** 2 + (cam.z - cz) ** 2 < 6000 * 6000) ctx.game.slowMo(0.45, 1.2);
      ctx.events.emit('toast', { text: n > 1 ? `🌋 ${rec.name} spits your burning wreck back out` : small ? `🌋 ${rec.name} coughs your car back up` : `🌋 ${rec.name} spits your plane back out`, ms: 2600 });
    }
    ctx.events.emit('craterDive', { phase: 'spit', energy: A.energy, position: _e.clone() });
  }

  /** Lava drag, the slow sink, frozen under the surface after freezeS: your car / plane / its pieces. */
  private lavaBodies(dt: number): void {
    const ctx = this.ctx;
    if (this.contactKind === 'plane') {
      const T = this.contactTracked;
      if (T?.body) this.lavaStep(T.body, dt);
      for (const p of ctx.breakup.pieces) this.lavaStep(p.body, dt);
    } else if (this.contactKind === 'car') {
      const b = ctx.vehicle?.chassis;
      if (b) this.lavaStep(b, dt);
    }
  }

  private lavaStep(b: RAPIER.RigidBody, dt: number): void {
    if (!b.isValid() || b.bodyType() !== RAPIER.RigidBodyType.Dynamic) return;
    const D = EC.dive;
    const off = this.ctx.origin.offset;
    const t = b.translation(_rt);
    const lake = this.lakes.at(t.x + off.x, t.z + off.z, 1.02);
    if (!lake) return;
    const depth = lake.y - t.y;
    if (depth < -3) return;
    const k = clamp((depth + 3) / 6, 0, 1);
    const m = b.mass();
    const v = b.linvel(_rv);
    const h = b.handle;
    const was = this.sub.get(h);
    if (was === undefined) this.claim(h);
    const s = (was ?? 0) + (depth > 0 ? dt : 0);
    this.sub.set(h, s);
    const g = 9.81 * b.gravityScale();
    if (s > D.freezeS && depth > 1) {
      // frozen under the crust: held still, gravity cancelled
      b.setLinvel(_zero, false);
      b.setAngvel(_zero, false);
      _imp.x = 0;
      _imp.y = m * g * dt;
      _imp.z = 0;
      b.applyImpulse(_imp, false);
      return;
    }
    // horizontal drag F = −drag·m·v; vertical: the lava carries the weight, the body relaxes to a slow sink
    const kh = Math.min(0.9, D.drag * dt * k);
    const kv = Math.min(0.9, 5 * dt * k);
    _imp.x = -m * v.x * kh;
    _imp.z = -m * v.z * kh;
    _imp.y = m * ((-D.sink - v.y) * kv + g * dt * k);
    b.applyImpulse(_imp, true);
    const w = b.angvel(_ra);
    const ka = 1 - Math.min(0.9, 3 * dt * k);
    _ra.x = w.x * ka;
    _ra.y = w.y * ka;
    _ra.z = w.z * ka;
    b.setAngvel(_ra, true);
  }

  // ─────────────────────────────── the car on the rim (craterdive car) ───────────────────────────────

  /** `craterdive car`: once your car stands on the rim, shove it over the edge toward the lake. */
  armCarPush(id: string): void {
    this.carPush = { id, until: this.time + 10, at: -1 };
  }

  private pushCar(): void {
    const P = this.carPush!;
    const ctx = this.ctx;
    if (this.time > P.until || ctx.game.mode !== 'car') {
      this.carPush = null;
      return;
    }
    const b = ctx.vehicle?.chassis;
    const rec = this.sys.getVolcano(P.id);
    if (!b || !rec || ctx.vehicle.state.exploded) return;
    const off = ctx.origin.offset;
    const t = b.translation(_rt);
    const dx = rec.ax - off.x - t.x, dz = rec.az - off.z - t.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > rec.craterR * 1.6 || d < 1) return;
    // a beat on the edge (the camera settles, you see the lake below), then over it goes
    if (P.at < 0) P.at = this.time + 0.9;
    if (this.time < P.at) return;
    this.carPush = null;
    _ra.x = (dx / d) * 30;
    _ra.y = 7;
    _ra.z = (dz / d) * 30;
    b.setLinvel(_ra, true);
    ctx.events.emit('toast', { text: `🚗 Over the rim of ${rec.name}`, ms: 1600 });
  }

  // ─────────────────────────────── autopilot (craterdive) ───────────────────────────────

  /**
   * Engage the dive (or skim) autopilot on your plane toward a volcano. Chains planes.autopilot (P02's interceptor
   * keeps working when ours is off). Any stick input hands the plane back.
   */
  engage(rec: VolcanoRec, type: PlaneTypeId, speed: number, skim: boolean): boolean {
    const P = this.ctx.planes;
    if (!P?.active) return false;
    if (P.autopilot !== this.apFn) {
      this.prevAp = P.autopilot ?? null;
      P.autopilot = this.apFn;
    }
    this.ap = { id: rec.id, rec, speed, skim, dive: false, passed: false, refreshT: 1, type };
    return true;
  }

  releaseAp(): void {
    if (!this.ap) return;
    this.ap = null;
    const P = this.ctx.planes;
    if (P && P.autopilot === this.apFn) P.autopilot = this.prevAp;
    this.prevAp = null;
  }

  get autopilot(): 'dive' | 'skim' | null {
    return this.ap ? (this.ap.skim ? 'skim' : 'dive') : null;
  }

  private readonly apFn: AutopilotFn = (dt, pos, vel, out) => {
    const st = this.ap;
    if (!st) return this.prevAp ? this.prevAp(dt, pos, vel, out) : false;
    return this.fly(st, pos, vel, out);
  };

  private fly(st: DiveAp, pos: { x: number; y: number; z: number }, vel: { x: number; y: number; z: number }, out: AutopilotCmd): boolean {
    const ctx = this.ctx;
    const P = ctx.planes;
    if ((P.pilotInput ?? 0) > 0.3) {
      this.releaseAp();
      ctx.events.emit('toast', { text: '✈ You have the controls', ms: 1400 });
      return false;
    }
    const D = EC.dive;
    const rec = st.rec;
    const off = ctx.origin.offset;
    const cx = rec.ax - off.x, cz = rec.az - off.z;
    const dx = cx - pos.x, dz = cz - pos.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    const V = Math.max(30, Math.sqrt(vel.x * vel.x + vel.y * vel.y + vel.z * vel.z));
    const lake = this.lakes.byId(rec.id);
    const ly = lake?.y ?? rec.lavaY;
    // heading: bank toward the crater (straight on once a skim has passed it)
    let err = wrapPi(Math.atan2(dx, -dz) - Math.atan2(vel.x, -vel.z));
    if (st.skim && st.passed) err = 0;
    const lim = d < 1500 ? 0.35 : 0.6;
    out.bank = clamp(err * 2.2, -lim, lim);
    out.speed = st.speed;
    out.brake = 0;
    if (st.skim) {
      // the volcano elevator: level across the crater just over the rim; inside the updraft the autopilot holds
      // whatever path the hot air gives it (it never pushes back down), so the plane goes up like a lift
      const want = rec.rimY + 35;
      if (d < D.upK * rec.craterR * 1.1 || (st.passed && d < rec.craterR * 4)) {
        const vh = Math.sqrt(vel.x * vel.x + vel.z * vel.z);
        out.gamma = clamp(Math.atan2(vel.y, Math.max(1, vh)), -0.2, 0.6);
      } else out.gamma = clamp((want - pos.y) / Math.max(250, V * 4), -0.25, 0.25);
      if (d < rec.craterR) st.passed = true;
      if (st.passed && d > 2500) {
        this.releaseAp();
        ctx.events.emit('toast', { text: '✈ Elevator ride over: you have the controls', ms: 1600 });
        return false;
      }
      return true;
    }
    // the dive: down to a gate just over the near rim, then straight down the slope into the lake
    const gateY = rec.rimY + D.gate;
    const dG = Math.max(rec.craterR * 1.05, (gateY - ly) / Math.tan(D.slope));
    if (!st.dive && d <= dG + V * 1.6) {
      st.dive = true;
      ctx.events.emit('toast', { text: '⬇ Nose down: into the crater', ms: 1400 });
    }
    if (!st.dive) out.gamma = clamp(Math.atan2(gateY - pos.y, Math.max(50, d - dG)), -0.35, 0.2);
    else out.gamma = clamp(Math.atan2(ly - pos.y, Math.max(20, d)), -0.6, 0.1);
    return true;
  }

  // ─────────────────────────────── bookkeeping ───────────────────────────────

  private onPlaneSpawned(): void {
    this.charVisual = null;
    this.char = 0;
    this.charRamp = -1;
    this.fires = 0;
    this.dose = 0;
    this.heatHi = 0;
    this.below = false;
    this.releaseAp();
  }

  private onReset(): void {
    this.sub.clear();
    this.carPush = null;
    this.below = false;
    if (this.contactKind === 'car') this.endContact();
  }

  /** B09's generic lava contact skips bodies E02 handles (duck-typed until B09 lands). */
  private claim(h: number): void {
    const V = (this.ctx.features as unknown as { volcanoes?: { claim?(h: number): void } }).volcanoes;
    if (typeof V?.claim !== 'function' || this.claimed.length > 64) return;
    try {
      V.claim(h);
      this.claimed.push(h);
    } catch {
      /* B09 */
    }
  }

  private endContact(): void {
    const V = (this.ctx.features as unknown as { volcanoes?: { release?(h: number): void } }).volcanoes;
    if (typeof V?.release === 'function') {
      for (const h of this.claimed) {
        try {
          V.release(h);
        } catch {
          /* B09 */
        }
      }
    }
    this.claimed.length = 0;
    this.lavaContact = false;
    this.contactTracked = null;
    this.sub.clear();
  }

  status(): CraterDiveStatus {
    const A = this.answer;
    return {
      inZone: this.inZone,
      heat: Math.round(this.heat * 100) / 100,
      lavaContact: this.lavaContact,
      energyMJ: Math.round(this.energy / 1e5) / 10,
      answer: A ? A.scale : null,
      volcano: this.cur ? `${this.cur.id} ${this.cur.name}` : null,
      autopilot: this.autopilot,
      contactKmh: Math.round(this.contactKmh),
      engineFires: this.fires,
      updraft: Math.round(this.updraft * 10) / 10,
      lakes: this.lakes.lakes.length,
      blobs: this.blobs.count,
      spit: !!A?.spitDone,
      enterCount: this.enterCount,
    };
  }

  /** World restore: lakes and blobs go (the cones are healed away). */
  clear(): void {
    this.lakes.clear();
    this.blobs.clear();
    this.near = [];
    this.cur = null;
    this.answer = null;
    this.endContact();
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.releaseAp();
    if (this.sky) this.ctx.env.releaseSkyOverride?.(this.sky, 1);
    this.sky = null;
    for (const t of this.trails) {
      try {
        t.h.stop();
      } catch {
        /* gone */
      }
    }
    this.trails.length = 0;
    this.screen.dispose();
    this.lakes.dispose();
    this.blobs.dispose();
  }
}

