import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { reportError } from '../../core/debugOverlay';
import { isMobileDevice } from '../../core/Quality';
import { CONFIG } from '../../config';
import { CELL, RAMP } from '../../fx/textures';
import { playerAt } from '../airstrikes/util';
import { fxKit } from '../meteors/util';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import { Aurora } from './Aurora';
import { Cascade } from './Cascade';
import { SS, type StormStrength } from './config';
import { Satellites } from './Satellites';
import { Station } from './Station';
import { Streaks } from './Streaks';
import { StaticBed, cough, crackle, flareSound, radioDies, restoreSound } from './sound';
import './sky';

/**
 * T4-N05 · Solar storm: the phases (flare → arrival → main → fade), the schedulers (cascades, satellites, sky-traffic
 * failures, the station on Carrington), the player's crossing of a curtain (crackle, sparks, HUD static, a cough, St.
 * Elmo's corona through E03's bolt pool) and the HUD (chip, static). Owns Aurora / Cascade / Satellites / Station /
 * Streaks. Public API = this object (`ctx.features.solarstorm`).
 */

export type StormPhase = 'idle' | 'flare' | 'arrival' | 'main' | 'fade';

const _me = new THREE.Vector3();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _near = { d: 0, hem: 0 };

const rr = (a: number, b: number): number => a + Math.random() * (b - a);

interface SpectacleLike {
  aurora: 'auto' | 'on' | 'storm' | 'off';
}
interface CoronaPool {
  coronaSet(pts: readonly THREE.Vector3[], dirs: readonly THREE.Vector3[], n: number, intensity: number, scale: number, ref: THREE.Vector3): void;
  coronaFollow(refNow: THREE.Vector3, intensity: number): void;
  coronaClear(): void;
}

export class SolarStorm implements FeatureSystem {
  readonly name = 'solarstorm';
  readonly aurora: Aurora;
  readonly cascade: Cascade;
  readonly sats: Satellites;
  readonly station: Station;
  readonly streaks: Streaks;
  private readonly bed: StaticBed;
  strength: StormStrength | null = null;
  phase: StormPhase = 'idle';
  /** Seconds since the flare (game time). */
  t = 0;
  private dFlare = 8;
  private dArrival = 12;
  private dMain = 180;
  private dFade = 60;
  /** Low aurora (curtains down to the rooftops). */
  low = false;
  private sky: SkyOverrideHandle | null = null;
  private green: SkyOverrideHandle | null = null;
  private greenT = 0;
  private nextCascade = 0;
  private nextSat = 0;
  private nextSkyFail = 0;
  private stationDue = -1;
  private spectaclePrev: SpectacleLike['aurora'] | null = null;
  // crossing
  private prevOk = false;
  private prevX = 0;
  private prevZ = 0;
  private crossT = 0;
  private underT = 0;
  private coronaT = 0;
  private readonly coronaPts = [new THREE.Vector3(), new THREE.Vector3()];
  private readonly coronaDirs = [new THREE.Vector3(), new THREE.Vector3()];
  // HUD
  private staticEl: HTMLDivElement | null = null;
  private staticLvl = 0;
  private staticShown = -1;
  chip: HudButtonHandle | null = null;
  private chipLabel = '';
  private chipT = 0;
  restoredT = 0;
  readonly stats = { storms: 0, crossings: 0, coughs: 0, skyFails: 0, stalls: 0 };
  private readonly offs: (() => void)[] = [];
  /** ?solarstormtest: everything at once right after autostart (the one smoke run draws every new shader). */
  private test = typeof location !== 'undefined' && new URLSearchParams(location.search).has('solarstormtest');
  private testT = 0;

  constructor(readonly ctx: GameContext) {
    this.aurora = new Aurora(ctx);
    this.cascade = new Cascade(ctx);
    this.sats = new Satellites(ctx);
    this.station = new Station(ctx);
    this.streaks = new Streaks(ctx);
    this.bed = new StaticBed(ctx);
  }

  init(): void {
    try {
      this.sats.init();
      this.station.init();
    } catch (err) {
      reportError('[solarstorm] init', err);
    }
    this.offs.push(
      this.ctx.events.on('physicsBudget.cleanup', () => {
        this.sats.clear();
        if (!this.station.active) this.station.clearPieces();
      }),
    );
  }

  get running(): boolean {
    return this.phase !== 'idle';
  }

  /** Props night pass (T4 hook in NightLights): lamps darkened by the cascades / blackouts. */
  get darkLive(): boolean {
    return this.cascade.live;
  }

  /** 0 = this lamp is dead, 1 = lit (LOCAL x, z). */
  lampDim(x: number, z: number): number {
    return this.cascade.lampDim(x, z);
  }

  fixedUpdate(dt: number): void {
    this.sats.fixedUpdate(dt);
  }

  private mul(): number {
    return this.strength === 'flare' ? 0.5 : this.strength === 'carrington' ? 1.5 : 1;
  }

  /** Start (or restart) a storm of this strength now. Report text. */
  start(strength: StormStrength): string {
    const ctx = this.ctx;
    if (this.running) this.end(true);
    this.strength = strength;
    const m = this.mul();
    this.dFlare = SS.flareS * m;
    this.dArrival = SS.arrivalS * m;
    this.dMain = SS.mainS * m;
    this.dFade = SS.fadeS * m;
    this.t = 0;
    this.phase = 'flare';
    this.stats.storms++;
    this.restoredT = 0;
    // the flare: a white flash over the whole sky, the sun swells and turns copper
    const env = ctx.env as { addFlash?(p: number, d?: number, c?: THREE.ColorRepresentation): void; pushSkyOverride?(id: string, w?: number, f?: number): SkyOverrideHandle | null };
    try {
      env.addFlash?.(1.2, 2.5, '#fffbe8');
      if (!this.sky) this.sky = env.pushSkyOverride?.('solarstorm', SS.skyWeight, 3) ?? null;
    } catch (err) {
      reportError('[solarstorm] sky', err);
    }
    flareSound(ctx);
    ctx.cameraRig.shake(0.08, 1.5);
    // the curtains are dealt now (high up, invisible) and come down at the main phase
    const off = ctx.origin.offset;
    if (!playerAt(ctx, _me)) _me.copy(ctx.engine.camera.position);
    this.aurora.deal(_me.x + off.x, _me.z + off.z, this.low);
    this.aurora.target = 0;
    this.aurora.drop = 3500;
    this.aurora.dropTarget = 3500;
    this.cascade.clear();
    this.cascade.remaining = this.dMain + this.dFade;
    this.nextCascade = 2;
    this.nextSat = strength === 'flare' ? rr(6, 14) : 3;
    this.nextSkyFail = rr(10, 30);
    this.stationDue = strength === 'carrington' ? 10 : -1;
    // the sky dome's own aurora storm at night (F16)
    const S = (ctx.env as unknown as { spectacle?: SpectacleLike | null }).spectacle;
    if (S && this.spectaclePrev === null) {
      this.spectaclePrev = S.aurora;
      S.aurora = 'storm';
    }
    ctx.events.emit('toast', { text: `☀️ SOLAR ${strength === 'flare' ? 'FLARE' : strength === 'carrington' ? 'SUPERSTORM (CARRINGTON)' : 'STORM'}: the sun just flashed`, ms: 3000 });
    ctx.events.emit('solarstorm.phase', { phase: 'flare', strength });
    return `ok: ${strength} begins: flare now, static in ${Math.round(this.dFlare)} s, curtains come down in ${Math.round(this.dFlare + this.dArrival)} s, ${Math.round(this.dMain)} s of storm`;
  }

  /** End the storm: curtains rise, lights come back in sweep order (now = everything at once, quietly). */
  end(now = false): string {
    const ctx = this.ctx;
    if (!this.running) return 'error: no solar storm';
    if (now) {
      this.phase = 'idle';
      this.aurora.hide();
      this.cascade.clear();
      this.sats.stopFalling();
      this.station.abort();
      this.release(0.5);
      this.bed.stop();
      this.staticLvl = 0;
      this.coronaOff();
      return 'ok: the storm is over';
    }
    if (this.phase === 'fade') return 'ok: already fading';
    this.enterFade();
    return 'ok: the storm fades: the curtains rise, the lights come back town by town';
  }

  private release(fade: number): void {
    const env = this.ctx.env as { releaseSkyOverride?(h: SkyOverrideHandle | null | undefined, f?: number): void };
    env.releaseSkyOverride?.(this.sky, fade);
    env.releaseSkyOverride?.(this.green, fade);
    this.sky = null;
    this.green = null;
    const S = (this.ctx.env as unknown as { spectacle?: SpectacleLike | null }).spectacle;
    if (S && this.spectaclePrev !== null) S.aurora = this.spectaclePrev;
    this.spectaclePrev = null;
  }

  private enterFade(): void {
    this.phase = 'fade';
    this.t = this.dFlare + this.dArrival + this.dMain;
    this.aurora.target = 0;
    this.aurora.dropTarget = 4000;
    this.cascade.restore(Math.min(30, this.dFade * 0.5));
    this.ctx.events.emit('solarstorm.phase', { phase: 'fade', strength: this.strength ?? 'storm' });
  }

  setLow(on: boolean): void {
    this.low = on;
    this.aurora.setLow(on);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const has = playerAt(ctx, _me);
    if (this.test && has && ctx.game.state === 'driving' && (this.testT += dt) > 1) this.runTest();
    this.cascade.update(dt);
    this.streaks.begin();
    this.sats.update(dt, this.streaks, has ? _me : null);
    this.station.update(dt, this.streaks, has ? _me : null);
    this.streaks.end(ctx.env.nightFactor ?? 0);
    this.aurora.update(dt);
    if (this.phase !== 'idle') this.tick(dt, has);
    else if (this.aurora.level > 0) this.aurora.target = 0;
    // the crossing test (the player only)
    if (has && this.aurora.mesh.visible) {
      const ax = _me.x + off.x, az = _me.z + off.z;
      const jump = (ax - this.prevX) ** 2 + (az - this.prevZ) ** 2 > 400 * 400; // a teleport is no crossing
      if (this.prevOk && !jump) {
        const hit = this.aurora.cross(this.prevX, this.prevZ, ax, az, _me.y, _near);
        this.crossT -= dt;
        this.underT -= dt;
        if (hit >= 0 && this.crossT <= 0) {
          this.crossT = SS.crossCooldown;
          this.through();
        } else if (this.low && _near.d < 160 && _me.y < _near.hem && _me.y > _near.hem - 400 && this.underT <= 0 && ctx.game.mode !== 'plane') {
          // a low curtain over a hill road: the car crackles and stalls
          this.underT = SS.carStallCooldown;
          this.zap(0.7);
          if (ctx.game.mode === 'car') {
            try {
              ctx.vehicle.stall?.(SS.stallS);
              this.stats.stalls++;
            } catch {
              /* no stall */
            }
          }
        }
      }
      this.prevOk = true;
      this.prevX = ax;
      this.prevZ = az;
      // re-deal when the player flew far away from the sheets
      if (this.phase === 'main' && this.aurora.anchorDist(ax, az) > SS.redealR && this.aurora.level > 0.5) {
        this.aurora.deal(ax, az, this.low);
      }
    } else this.prevOk = false;
    // the corona on the wings
    if (this.coronaT > 0) {
      this.coronaT -= dt;
      const pool = this.coronaPool();
      if (pool && has) pool.coronaFollow(_me, this.coronaT / 3);
      if (this.coronaT <= 0) this.coronaOff();
    }
    // static overlay fades
    this.staticLvl = Math.max(0, this.staticLvl - dt * 2.2);
  }

  private tick(dt: number, has: boolean): void {
    const ctx = this.ctx;
    this.t += dt;
    const tA = this.dFlare, tM = tA + this.dArrival, tF = tM + this.dMain, tE = tF + this.dFade;
    this.cascade.remaining = Math.max(10, tE - this.t);
    if (this.phase === 'flare' && this.t >= tA) {
      this.phase = 'arrival';
      radioDies(ctx);
      this.staticLvl = 1.2;
      ctx.events.emit('toast', { text: '📻 The radio dies into static · GEOMAGNETIC STORM · G5', ms: 2800 });
      ctx.events.emit('solarstorm.phase', { phase: 'arrival', strength: this.strength ?? 'storm' });
    }
    if (this.phase === 'arrival' && this.t >= tM) {
      this.phase = 'main';
      this.aurora.target = 1;
      this.aurora.dropTarget = 0;
      ctx.events.emit('toast', { text: '🟩 The aurora comes down in broad daylight', ms: 2600 });
      ctx.events.emit('solarstorm.phase', { phase: 'main', strength: this.strength ?? 'storm' });
      ctx.events.emit('bigMoment', { position: ctx.engine.camera.position.clone().setY(ctx.engine.camera.position.y + 600), score: 0.6, kind: 'solarstorm.aurora', radius: 2000 });
    }
    if (this.phase === 'main') {
      if (this.t >= tF) this.enterFade();
      else this.mainStep(dt, has);
    }
    if (this.phase === 'fade' && this.t >= tE) {
      this.phase = 'idle';
      this.release(6);
      this.restoredT = 6;
      restoreSound(ctx);
      ctx.events.emit('toast', { text: '💡 GRID RESTORED', ms: 2600 });
      ctx.events.emit('solarstorm.phase', { phase: 'idle', strength: this.strength ?? 'storm' });
    }
    // the static bed breathes with the storm
    const bed = this.phase === 'arrival' ? 1 : this.phase === 'main' ? 0.75 : this.phase === 'fade' ? Math.max(0, 1 - (this.t - tF) / Math.max(1, this.dFade)) * 0.6 : 0;
    this.bed.set(bed, dt);
    // the green cast while the curtains hang overhead
    this.greenT -= dt;
    if (this.greenT <= 0) {
      this.greenT = 0.5;
      const off = ctx.origin.offset;
      const w = has ? this.aurora.overhead(_me.x + off.x, _me.z + off.z) * 0.75 : this.aurora.level * 0.4;
      const env = ctx.env as { pushSkyOverride?(id: string, w?: number, f?: number): SkyOverrideHandle | null; setSkyOverrideWeight?(h: SkyOverrideHandle | null | undefined, w: number): void };
      if (w > 0.03 && !this.green) this.green = env.pushSkyOverride?.('solarstormaurora', w, 4) ?? null;
      else if (this.green) env.setSkyOverrideWeight?.(this.green, w);
    }
  }

  private mainStep(dt: number, has: boolean): void {
    const ctx = this.ctx;
    const st = this.strength ?? 'storm';
    // grid cascades
    this.nextCascade -= dt;
    if (this.nextCascade <= 0) {
      const k = st === 'carrington' ? 0.6 : st === 'flare' ? 1.6 : 1;
      this.nextCascade = rr(SS.cascadeEvery[0], SS.cascadeEvery[1]) * k;
      try {
        this.cascade.start();
      } catch (err) {
        reportError('[solarstorm] cascade', err);
      }
    }
    // satellites
    this.nextSat -= dt;
    if (this.nextSat <= 0 && has) {
      const phone = isMobileDevice() || ctx.quality.level === 'low';
      const base = st === 'carrington' ? SS.satEveryCarrington : rr(SS.satEvery[0], SS.satEvery[1]) * (st === 'flare' ? 2 : 1);
      this.nextSat = base * (phone ? 2 : 1);
      if (this.sats.falling < (phone ? SS.maxSatsPhone : SS.maxSats)) {
        const off = ctx.origin.offset;
        const near = Math.random() < 0.55;
        const r = near ? rr(300, SS.satNear * 0.9) : rr(SS.satNear, 20000);
        const a = Math.random() * Math.PI * 2;
        this.sats.drop(_me.x + off.x + Math.sin(a) * r, _me.z + off.z + Math.cos(a) * r, rr(0.7, 1.4));
      }
    }
    // sky traffic loses power (≤ 2 a minute)
    this.nextSkyFail -= dt;
    if (this.nextSkyFail <= 0) {
      this.nextSkyFail = 60 / Math.max(0.1, SS.skyFailsPerMin) * rr(0.8, 1.6);
      this.skyFail();
    }
    // the station (Carrington)
    if (this.stationDue >= 0) {
      this.stationDue -= dt;
      if (this.stationDue < 0 && has && !this.station.active) {
        const off = ctx.origin.offset;
        const a = Math.random() * Math.PI * 2, r = rr(1500, 3000);
        const res = this.station.launch(_me.x + off.x + Math.sin(a) * r, _me.z + off.z + Math.cos(a) * r, SS.stationCountdown);
        if (!res.startsWith('error')) ctx.events.emit('toast', { text: `☄ The orbital station is coming down · ${SS.stationCountdown} s`, ms: 3200 });
      }
    }
  }

  /** A real sky plane loses an engine (P04 per-part damage: fire, limp, maybe a crash: its own flows). */
  private skyFail(): void {
    const S = this.ctx.skyTraffic;
    if (!S) return;
    try {
      const all = S.all();
      const cand = all.filter((p) => !(p as unknown as { hit?: boolean }).hit);
      if (!cand.length) return;
      const p = cand[Math.floor(Math.random() * cand.length)];
      const hp = (CONFIG.missiles as unknown as { skyPartHp?: number }).skyPartHp || 75;
      S.damage(p.id, 'engine1', hp * 1.1, 'electric');
      this.stats.skyFails++;
    } catch (err) {
      reportError('[solarstorm] sky traffic', err);
    }
  }

  private runTest(): void {
    this.test = false;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    this.low = true;
    this.start('carrington');
    this.phase = 'arrival';
    this.t = this.dFlare + this.dArrival - 0.05;
    this.aurora.level = 1;
    this.aurora.drop = 0;
    this.aurora.dropTarget = 0;
    this.stationDue = -1;
    const yaw = this.cascadeYaw();
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    this.cascade.start(_me.clone(), true);
    this.sats.drop(_me.x + off.x + fx * 250, _me.z + off.z + fz * 250, 1, 5);
    this.station.launch(_me.x + off.x + fx * 900, _me.z + off.z + fz * 900, 10);
    // eslint-disable-next-line no-console
    console.info('[solarstorm] test: storm + cascade + satellite + station');
  }

  private cascadeYaw(): number {
    try {
      return this.ctx.control.handoff().yaw;
    } catch {
      return 0;
    }
  }

  /** The player went through a curtain. */
  private through(): void {
    const ctx = this.ctx;
    this.stats.crossings++;
    this.zap(1);
    if (ctx.game.mode === 'plane') {
      // avionics fuzz, maybe an engine cough (relit after 2 s), St. Elmo's fire on the wings for 3 s
      try {
        ctx.planes.blackout?.(0.6);
      } catch {
        /* no blackout */
      }
      if (Math.random() < SS.coughChance) {
        this.stats.coughs++;
        cough(ctx);
        try {
          const E = ctx.planes.state.engines;
          for (let i = 0; i < E.length; i++) if (E[i].status === 'ok') E[i].spool = Math.min(E[i].spool, 0.15);
          ctx.planes.blackout?.(2);
        } catch {
          /* no engines */
        }
        ctx.events.emit('toast', { text: '⚡ The engines cough… and relight', ms: 1800 });
      }
      this.corona();
    } else if (ctx.game.mode === 'car') {
      try {
        ctx.vehicle.stall?.(0.8);
      } catch {
        /* no stall */
      }
    }
  }

  /** Crackle + sparks around the player + HUD static. */
  private zap(k: number): void {
    const ctx = this.ctx;
    crackle(ctx, k);
    this.staticLvl = Math.max(this.staticLvl, 0.9 * k);
    ctx.events.emit('vibrate', { pattern: [15, 25, 15, 25, 40] });
    ctx.cameraRig.shake(0.12 * k, 0.5);
    const kit = fxKit(ctx);
    if (!kit) return;
    const s = kit.s;
    const span = ctx.game.mode === 'plane' ? 9 : 2.5;
    for (let i = 0; i < 30; i++) {
      const side = i % 2 === 0 ? 1 : -1;
      s.reset();
      s.x = _me.x + side * span * rr(0.6, 1.1);
      s.y = _me.y + rr(-0.5, 1);
      s.z = _me.z + rr(-2, 2);
      s.vx = rr(-6, 6);
      s.vy = rr(-3, 6);
      s.vz = rr(-6, 6);
      s.life = rr(0.2, 0.6);
      s.size0 = rr(0.15, 0.35);
      s.size1 = 0.05;
      s.cell = CELL.SPARK;
      s.ramp = RAMP.SPARK;
      s.tint(0.5, 1, 0.7, 1);
      kit.glow.emit(s, kit.time);
    }
  }

  private coronaPool(): CoronaPool | null {
    const ss = this.ctx.features.stormstrike as unknown as { pool?: Partial<CoronaPool> } | undefined;
    const p = ss?.pool;
    return p && typeof p.coronaSet === 'function' && typeof p.coronaFollow === 'function' && typeof p.coronaClear === 'function' ? (p as CoronaPool) : null;
  }

  private corona(): void {
    const pool = this.coronaPool();
    const o = this.ctx.planes.cameraTarget?.object;
    if (!pool || !o) return;
    try {
      o.getWorldQuaternion(_q4);
      for (let i = 0; i < 2; i++) {
        const side = i === 0 ? 1 : -1;
        this.coronaDirs[i].set(side, 0, 0).applyQuaternion(_q4);
        this.coronaPts[i].copy(_me).addScaledVector(this.coronaDirs[i], 7);
      }
      pool.coronaSet(this.coronaPts, this.coronaDirs, 2, 1, 2.5, _v.copy(_me));
      this.coronaT = 3;
    } catch (err) {
      reportError('[solarstorm] corona', err);
    }
  }

  private coronaOff(): void {
    this.coronaT = 0;
    try {
      this.coronaPool()?.coronaClear();
    } catch {
      /* gone */
    }
  }

  // ─────────────────────────────── HUD ───────────────────────────────

  uiUpdate(realDt: number): void {
    // static overlay (own DOM: scanlines + jitter, no backdrop-filter)
    const lvl = Math.min(1, this.staticLvl + (this.phase === 'arrival' ? 0.15 + 0.15 * Math.max(0, Math.sin(this.t * 9)) : 0));
    const q = Math.round(lvl * 20) / 20;
    if (q !== this.staticShown) {
      this.staticShown = q;
      const el = this.staticDom();
      if (el) {
        el.style.opacity = String(q * 0.75);
        el.style.display = q > 0 ? 'block' : 'none';
      }
    }
    if (q > 0 && this.staticEl) this.staticEl.style.backgroundPosition = `0 ${Math.floor(Math.random() * 40)}px`;
    // chip
    this.restoredT = Math.max(0, this.restoredT - realDt);
    this.chipT -= realDt;
    if (this.chipT > 0 || !this.chip) return;
    this.chipT = 0.25;
    let lbl = '';
    if (this.station.incoming && this.station.eta > 0) {
      const s = Math.ceil(this.station.eta);
      lbl = `☄ STATION ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    } else if (this.phase === 'arrival' || this.phase === 'main') lbl = Math.random() < 0.12 ? '▒▒▒ STORM · G5 ▒' : 'GEOMAGNETIC STORM · G5';
    else if (this.phase === 'flare') lbl = 'SOLAR FLARE';
    else if (this.phase === 'fade') lbl = 'STORM FADING';
    else if (this.restoredT > 0) lbl = 'GRID RESTORED';
    if (lbl && lbl !== this.chipLabel) {
      this.chipLabel = lbl;
      this.chip.setLabel(lbl);
    }
  }

  private staticDom(): HTMLDivElement | null {
    if (this.staticEl) return this.staticEl;
    if (typeof document === 'undefined') return null;
    const el = document.createElement('div');
    el.className = 'keep solarstorm-static';
    el.style.cssText =
      'position:fixed;inset:0;pointer-events:none;z-index:40;display:none;' +
      'background-image:repeating-linear-gradient(0deg,rgba(160,255,200,.18) 0px,rgba(160,255,200,.18) 1px,transparent 2px,transparent 4px),' +
      'repeating-linear-gradient(90deg,rgba(255,255,255,.05) 0px,transparent 3px,transparent 7px);';
    const t = document.createElement('div');
    t.textContent = '⚡ GEOMAGNETIC INTERFERENCE';
    t.style.cssText = 'position:absolute;left:50%;top:22%;transform:translateX(-50%);font:700 14px/1 system-ui,sans-serif;letter-spacing:.2em;color:#b8ffd8;text-shadow:0 0 8px #3aff9a';
    el.appendChild(t);
    (document.getElementById('ui-root') ?? document.body).appendChild(el);
    this.staticEl = el;
    return el;
  }

  /** The station: a director follow on its core (chip tap). */
  watchStation(): string {
    const d = this.ctx.features.director as unknown as { follow?(f: unknown): string } | undefined;
    if (!d?.follow || !this.station.active) return 'error: no station coming down';
    const f = this.station.follow();
    return d.follow({ subject: this.station.proxy, size: 120, kind: 'station', predict: f.predict, alive: f.alive, maxSeconds: 120 });
  }

  status(): Record<string, unknown> {
    return {
      phase: this.phase,
      strength: this.strength,
      t: Math.round(this.t),
      low: this.low,
      aurora: { level: Math.round(this.aurora.level * 100) / 100, sheets: this.aurora.n, drop: Math.round(this.aurora.drop) },
      grid: { fronts: this.cascade.running, ...this.cascade.stats, darkCells: this.cascade.darkCells, last: this.cascade.lastLine },
      satellites: { falling: this.sats.falling, ...this.sats.stats },
      station: this.station.status(),
      player: { ...this.stats },
    };
  }

  /** Cleanup: wrecks, hulk, slabs go (an incoming station keeps coming). */
  clearWrecks(): void {
    this.sats.clear();
    if (!this.station.active) this.station.clearPieces();
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    if (this.running) this.end(true);
    this.cascade.clear();
    this.aurora.dispose();
    this.sats.dispose();
    this.station.dispose();
    this.streaks.dispose();
    this.bed.stop();
    this.staticEl?.remove();
    this.staticEl = null;
  }
}

const _q4 = new THREE.Quaternion();
