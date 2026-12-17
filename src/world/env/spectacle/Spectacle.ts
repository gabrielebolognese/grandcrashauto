import * as THREE from 'three';
import { CONFIG } from '../../../config';
import type { GameContext } from '../../../game/contracts';
import { SKY_UNIFORMS } from '../shaders';
import { registerSkyPreset, type SkyOverrideHandle } from '../skyOverride';
import { Meteors } from './Meteors';
import { Rainbow } from './Rainbow';

/**
 * F16 · Sky spectacle (T7, moved from T3). Orchestrates the sky shows and writes the F16 SKY_UNIFORMS (all features
 * compiled in, uniform-gated: no defines, no lights, no recompiles):
 *  - aurora (auto = W07's tundra weight; on / storm forced, × night) + a green ground tint (preset `auroraStorm`);
 *  - meteor showers (30 / 90 per minute at night, a fixed radiant per night; bolides 1 in 40 flash and leave a train;
 *    1 bolide in 100 lands through F04);
 *  - the solar eclipse (90 s compressed: the moon's disc slides over the sun, the sky dims through preset `eclipse`,
 *    the shadow sweeps the dome, 12 s totality with corona + prominences, the diamond ring before / after) and the
 *    lunar eclipse (the moon turns copper, preset `lunarEclipse` tints the moonlight);
 *  - rainbows (after rain, sun 0–42°; a full circle from the air) and the glory above the clouds (Rainbow.ts);
 *  - god rays: High = a post pass (BloomPost.setRays), Medium = the sky's ray fan (uRays), Low = off;
 *  - the great comet (on / off, drifting night to night).
 * Events `skySpectacle { kind, phase }`.
 */

declare module '../../../core/events' {
  interface GameEvents {
    /** F16: a sky show started / peaked / ended (F14 music, NPCs look up). */
    skySpectacle: { kind: 'aurora' | 'meteors' | 'bolide' | 'eclipse' | 'lunarEclipse' | 'rainbow' | 'comet'; phase: 'start' | 'peak' | 'end' };
  }
}

export type AuroraMode = 'auto' | 'on' | 'storm' | 'off';
export type MeteorMode = 'off' | 'on' | 'intense';
export type TriMode = 'auto' | 'force' | 'off';

export interface SpectacleHost {
  /** True sun elevation (deg), world night 0..1, effective rain / cloud cover, camera AGL (m). */
  readonly sunElevation: number;
  readonly night: number;
  readonly rain: number;
  readonly cover: number;
  readonly agl: number;
  /** 0 low, 1 medium, 2 high. */
  readonly qLevel: number;
  /** The camera is above a cloud layer (sea of clouds or the cumulus tops). */
  readonly aboveClouds: boolean;
  readonly hours: number;
  setTime(h: number): void;
  push(id: string, w: number, fade: number): SkyOverrideHandle | null;
  setWeight(h: SkyOverrideHandle | null, w: number): void;
  release(h: SkyOverrideHandle | null, fade: number): void;
  addFlash(peak: number, decay: number, color?: THREE.ColorRepresentation): void;
  /** High: the god-ray post pass (no-op without bloom). */
  setRays(strength: number, x: number, y: number): void;
}

// presets (registered at import; F16 owns 'eclipse')
registerSkyPreset({
  id: 'eclipse',
  label: '🌑 Total eclipse',
  mode: 'tint',
  tintStrength: 1,
  nightDim: 1,
  colors: { zenith: '#0a1430', skyMid: '#1a2142', horizon: '#ff9a4a', fog: '#4a3a4a', glow: '#ff9a4a', hemiSky: '#2a3050', hemiGround: '#1a1420', cloudLit: '#6a5a70', cloudShade: '#1a1828' },
  numbers: { night: 0.85, stars: 0.7, glowStrength: 0.9, hemiIntensity: 0.25, envIntensity: 0.3 },
  mul: { sunIntensity: 0.03 },
});
registerSkyPreset({
  id: 'lunarEclipse',
  label: '🌕 Blood moon',
  mode: 'tint',
  tintStrength: 0.7,
  nightOnly: true,
  colors: { sunColor: '#c0603a', hemiSky: '#5a3a3a', skyMid: '#1a0e10', horizon: '#3a1a1a' },
  numbers: { stars: 1 },
});
registerSkyPreset({
  id: 'auroraStorm',
  label: '🌌 Aurora storm',
  mode: 'tint',
  tintStrength: 0.35,
  nightOnly: true,
  colors: { zenith: '#04161a', skyMid: '#0a2a2a', hemiSky: '#3aa070', horizon: '#14402e' },
  numbers: { stars: 1 },
  fogFarMul: 1.3,
});

const D2R = Math.PI / 180;
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);

interface Eclipse {
  kind: 'solar' | 'lunar';
  t: number;
  dur: number;
  ramp: number;
  tot: number;
  /** Tangent the moon travels along (unit, ⟂ the sun). */
  tx: number;
  ty: number;
  tz: number;
  peaked: boolean;
}

export class Spectacle {
  readonly meteors: Meteors;
  readonly rainbow: Rainbow;
  aurora: AuroraMode = 'auto';
  meteorMode: MeteorMode = 'off';
  rainbowMode: TriMode = 'auto';
  raysMode: TriMode = 'auto';
  comet = false;
  eclipse: Eclipse | null = null;
  /** Coverage of the running solar eclipse (agent state). */
  coverage = 0;
  private auroraH: SkyOverrideHandle | null = null;
  private eclipseH: SkyOverrideHandle | null = null;
  private lunarH: SkyOverrideHandle | null = null;
  private auroraLvl = 0;
  private meteorAcc = 0;
  private radiant = new THREE.Vector3(0, 1, 0);
  private radiantDay = -1;
  private sinceRain = 999;
  private rainbowLvl = 0;
  private gloryLvl = 0;
  private raysLvl = 0;
  private cometLvl = 0;
  private day = 0;
  private lastHours = -1;
  private wasRainbow = false;
  stats = { bolides: 0, landed: 0 };

  constructor(private ctx: GameContext, private host: SpectacleHost) {
    this.meteors = new Meteors();
    this.rainbow = new Rainbow(new THREE.SphereGeometry(1, 48, 24));
  }

  get objects(): THREE.Object3D[] {
    return [this.meteors.mesh, this.rainbow.mesh];
  }

  setQuality(level: number): void {
    this.meteors.setCap(level >= 2 ? 24 : level >= 1 ? 16 : 8);
    SKY_UNIFORMS.uAuroraDetail.value = level >= 2 ? 3 : level >= 1 ? 2 : 1;
  }

  /** Start a solar (≈ noon) or lunar (≈ midnight) eclipse lasting `seconds` real seconds (30..300). */
  startEclipse(kind: 'solar' | 'lunar', seconds = 90): void {
    const dur = Math.max(30, Math.min(300, seconds || 90));
    const h = this.host;
    if (kind === 'solar' && h.sunElevation < 15) h.setTime(12);
    if (kind === 'lunar' && h.night < 0.6) h.setTime(0);
    const tot = Math.max(6, Math.min(30, (12 * dur) / 90));
    // the moon travels west → east across the sun
    const sun = SKY_UNIFORMS.uSkySun.value as THREE.Vector3;
    _v.crossVectors(sun, UP);
    if (_v.lengthSq() < 1e-6) _v.set(1, 0, 0);
    _v.normalize();
    this.eclipse = { kind, t: 0, dur, tot, ramp: (dur - tot) / 2, tx: _v.x, ty: _v.y, tz: _v.z, peaked: false };
    this.ctx.events.emit('skySpectacle', { kind: kind === 'solar' ? 'eclipse' : 'lunarEclipse', phase: 'start' });
  }

  stopEclipse(): void {
    if (!this.eclipse) return;
    const kind = this.eclipse.kind;
    this.eclipse = null;
    this.endEclipse(kind);
  }

  private endEclipse(kind: 'solar' | 'lunar'): void {
    this.host.release(this.eclipseH, 2);
    this.host.release(this.lunarH, 3);
    this.eclipseH = this.lunarH = null;
    SKY_UNIFORMS.uEclipse.value = 0;
    SKY_UNIFORMS.uCorona.value = 0;
    SKY_UNIFORMS.uDiamond.value = 0;
    SKY_UNIFORMS.uEclipseSweep.value.w = 0;
    (SKY_UNIFORMS.uMoonTint.value as THREE.Color).setRGB(1, 1, 1);
    this.coverage = 0;
    this.ctx.events.emit('skySpectacle', { kind: kind === 'solar' ? 'eclipse' : 'lunarEclipse', phase: 'end' });
  }

  update(dt: number, realDt: number): void {
    const h = this.host;
    // game day counter (radiant per night, comet drift)
    if (this.lastHours >= 0 && h.hours < this.lastHours - 12) this.day++;
    this.lastHours = h.hours;
    this.updateAurora(realDt);
    this.updateMeteors(dt);
    this.updateEclipse(realDt);
    this.updateRainbow(realDt);
    this.updateRays(realDt);
    this.updateComet(realDt);
  }

  // ─────────────────────────────── aurora ───────────────────────────────

  private updateAurora(realDt: number): void {
    const h = this.host;
    const night = THREE.MathUtils.smoothstep(h.night, 0.4, 0.85);
    const want = this.aurora === 'storm' ? 1 : this.aurora === 'on' ? 0.75 : 0;
    this.auroraLvl += (want * night - this.auroraLvl) * (1 - Math.exp(-realDt * 0.5));
    SKY_UNIFORMS.uAurora.value = this.auroraLvl;
    SKY_UNIFORMS.uAuroraStorm.value = this.aurora === 'storm' ? 1 : 0;
    // the ground tint (PMREM refresh is W07's business, rate-limited there)
    const tint = this.auroraLvl * (this.aurora === 'storm' ? 1 : 0.55);
    if (tint > 0.02 && !this.auroraH) this.auroraH = h.push('auroraStorm', tint, 3);
    else if (this.auroraH && tint <= 0.02) {
      h.release(this.auroraH, 3);
      this.auroraH = null;
    } else if (this.auroraH) h.setWeight(this.auroraH, tint);
  }

  // ─────────────────────────────── meteors ───────────────────────────────

  private updateMeteors(dt: number): void {
    const m = this.meteors;
    const h = this.host;
    const night = THREE.MathUtils.smoothstep(h.night, 0.5, 0.9);
    const rate = this.meteorMode === 'intense' ? 90 : this.meteorMode === 'on' ? 30 : 0;
    m.mesh.visible = rate > 0 || m.perMinute() > 0;
    if (rate <= 0 || night <= 0 || dt <= 0) return;
    if (this.radiantDay !== this.day) {
      // a fixed radiant per night (seeded by the game day)
      this.radiantDay = this.day;
      const s = Math.sin(this.day * 12.9898 + CONFIG.game.seed * 0.001) * 43758.5453;
      const az = (s - Math.floor(s)) * Math.PI * 2;
      const el = 35 * D2R;
      this.radiant.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
    }
    this.meteorAcc += (rate / 60) * night * dt;
    while (this.meteorAcc >= 1) {
      this.meteorAcc -= 1;
      this.spawnMeteor();
    }
  }

  private spawnMeteor(force = false): void {
    // a random sky point 18–75° up, moving away from the radiant
    const az = Math.random() * Math.PI * 2;
    const el = (18 + Math.random() * 57) * D2R;
    const from = _v.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
    const away = _v2.copy(from).addScaledVector(this.radiant, -from.dot(this.radiant));
    if (away.lengthSq() < 1e-6) away.set(1, 0, 0);
    away.normalize();
    const bolide = force || Math.random() < 1 / 40;
    const len = ((bolide ? 18 : 5) + Math.random() * (bolide ? 20 : 20)) * D2R;
    // rotate `from` by len toward `away` (great circle)
    const axis = _v3.crossVectors(from, away).normalize();
    _q.setFromAxisAngle(axis, len);
    const to = away.copy(from).applyQuaternion(_q);
    if (to.y < 0.02) to.y = 0.02;
    to.normalize();
    const dur = bolide ? 1.6 + Math.random() * 0.8 : 0.3 + Math.random() * 0.9;
    this.meteors.spawn(from, to, dur, bolide ? 1 : 0.5 + Math.random() * 0.5, bolide ? 1 : 0);
    if (!bolide) return;
    this.stats.bolides++;
    // fragments near the end, the glowing train, the flash
    for (let f = 0; f < 2 + Math.floor(Math.random() * 3); f++) {
      const fa = _v3.copy(to).addScaledVector(axis, (Math.random() - 0.5) * 0.03).normalize();
      const end = _v2.copy(fa).addScaledVector(_v.subVectors(to, from).normalize(), 0.03 + Math.random() * 0.04).addScaledVector(axis, (Math.random() - 0.5) * 0.04).normalize();
      this.meteors.spawn(fa, end, 0.4 + Math.random() * 0.4, 0.6, 0, dur * 0.85);
    }
    this.meteors.spawn(from, to, 4, 0.8, 2, dur * 0.5);
    this.host.addFlash(0.25, 0.8, 0xbfffd8);
    this.ctx.events.emit('skySpectacle', { kind: 'bolide', phase: 'peak' });
    this.crowdLooksUp(0.7);
    // 1 bolide in 100 does not burn up: it lands 3–8 km away (F04)
    if (Math.random() < 0.01) this.landBolide();
  }

  /** A bolide that reaches the ground (F04 meteors), 3–8 km away. Returns false without F04. */
  landBolide(): boolean {
    const api = this.ctx.features.meteors;
    if (!api) return false;
    const cam = this.ctx.engine.camera.position;
    const a = Math.random() * Math.PI * 2;
    const d = 3000 + Math.random() * 5000;
    const id = api.drop({ target: new THREE.Vector3(cam.x + Math.cos(a) * d, 0, cam.z + Math.sin(a) * d), size: 'small' });
    if (id) this.stats.landed++;
    return id > 0;
  }

  /** `meteors bolide`: one bolide now. */
  bolideNow(): void {
    this.spawnMeteor(true);
  }

  // ─────────────────────────────── eclipses ───────────────────────────────

  private updateEclipse(realDt: number): void {
    const E = this.eclipse;
    if (!E) return;
    const h = this.host;
    E.t += realDt;
    const ramp = E.ramp;
    const t = E.t;
    let c: number;
    if (t < ramp) c = THREE.MathUtils.smoothstep(t / ramp, 0, 1);
    else if (t < ramp + E.tot) c = 1;
    else c = 1 - THREE.MathUtils.smoothstep((t - ramp - E.tot) / ramp, 0, 1);
    if (E.t >= E.dur) {
      this.eclipse = null;
      this.endEclipse(E.kind);
      return;
    }
    if (!E.peaked && c >= 1) {
      E.peaked = true;
      this.ctx.events.emit('skySpectacle', { kind: E.kind === 'solar' ? 'eclipse' : 'lunarEclipse', phase: 'peak' });
      this.crowdLooksUp(E.kind === 'solar' ? 1.2 : 0.6);
    }
    this.coverage = c;
    if (E.kind === 'lunar') {
      const k = THREE.MathUtils.smoothstep(c, 0.3, 1);
      (SKY_UNIFORMS.uMoonTint.value as THREE.Color).setRGB(1, 1, 1).lerp(_c.setRGB(0.95, 0.32, 0.16), k).multiplyScalar(1 - 0.45 * k);
      if (!this.lunarH && k > 0.01) this.lunarH = h.push('lunarEclipse', k, 2);
      else if (this.lunarH) h.setWeight(this.lunarH, k);
      return;
    }
    // solar: the moon's disc direction slides along the tangent, 2.1 sun radii out at c = 0
    const sun = SKY_UNIFORMS.uSkySun.value as THREE.Vector3;
    const sunR = 0.0095 * (SKY_UNIFORMS.uSunSize.value as number);
    const off = sunR * 2.1 * (1 - Math.min(c, 0.994)) * (t < ramp ? -1 : 1);
    (SKY_UNIFORMS.uEclipseDir.value as THREE.Vector3).set(sun.x + E.tx * off, sun.y + E.ty * off, sun.z + E.tz * off).normalize();
    SKY_UNIFORMS.uEclipse.value = Math.min(1, c * 1.05 + 0.02);
    SKY_UNIFORMS.uCorona.value = THREE.MathUtils.smoothstep(c, 0.965, 1);
    // the diamond ring: 1 s before / after totality
    const dStart = Math.abs(t - ramp);
    const dEnd = Math.abs(t - ramp - E.tot);
    SKY_UNIFORMS.uDiamond.value = Math.max(0, 1 - Math.min(dStart, dEnd) / 1.0);
    // the shadow sweeping the dome (10 s before totality → gone 10 s after)
    const sw = SKY_UNIFORMS.uEclipseSweep.value as THREE.Vector4;
    const before = ramp - t;
    const after = t - ramp - E.tot;
    sw.set(-E.tx, -E.ty, -E.tz, before > 0 ? Math.max(0, 1 - before / 10) : after > 0 ? Math.max(0, 1 - after / 10) : 1);
    const w = c * c * c;
    if (!this.eclipseH && w > 0.001) this.eclipseH = h.push('eclipse', w, 0.4);
    else if (this.eclipseH) h.setWeight(this.eclipseH, w);
  }

  // ─────────────────────────────── rainbow + glory ───────────────────────────────

  private updateRainbow(realDt: number): void {
    const h = this.host;
    if (h.rain > 0.05) this.sinceRain = 0;
    else this.sinceRain += realDt;
    const el = h.sunElevation;
    const sunOk = el > 0 && el < 42 ? 1 - THREE.MathUtils.smoothstep(el, 36, 42) : 0;
    const wet = (h.rain >= 0.05 && h.rain <= 0.5) || this.sinceRain < 120 ? 1 : 0;
    const clear = h.cover < 0.9 ? 1 : 0;
    let want = this.rainbowMode === 'off' ? 0 : this.rainbowMode === 'force' ? (el > -1 && el < 50 ? 1 : 0) : wet * clear * sunOk;
    want *= 1 - h.night;
    this.rainbowLvl += (want - this.rainbowLvl) * (1 - Math.exp(-realDt * 0.4));
    const glory = (this.rainbowMode !== 'off' && h.aboveClouds && el > 5 ? 1 : 0) * (1 - h.night);
    this.gloryLvl += (glory - this.gloryLvl) * (1 - Math.exp(-realDt * 0.8));
    const full = THREE.MathUtils.smoothstep(h.agl, 400, 700);
    this.rainbow.set(this.rainbowLvl, this.gloryLvl, full);
    const on = this.rainbowLvl > 0.3;
    if (on !== this.wasRainbow) {
      this.wasRainbow = on;
      this.ctx.events.emit('skySpectacle', { kind: 'rainbow', phase: on ? 'start' : 'end' });
    }
  }

  // ─────────────────────────────── god rays ───────────────────────────────

  private updateRays(realDt: number): void {
    const h = this.host;
    const el = h.sunElevation;
    let want = 0;
    if (this.raysMode !== 'off' && h.qLevel >= 1 && el > -1 && !this.eclipse) {
      const low = 1 - THREE.MathUtils.smoothstep(el, 0, 30);
      const gaps = Math.min(1, 4 * h.cover * (1 - h.cover) + 0.15);
      want = this.raysMode === 'force' ? Math.max(0.6, low) : low * gaps;
      want *= 1 - h.night;
    }
    this.raysLvl += (want - this.raysLvl) * (1 - Math.exp(-realDt * 0.7));
    // Medium: the sky fan; High: the post pass toward the sun's screen point
    SKY_UNIFORMS.uRays.value = h.qLevel === 1 ? this.raysLvl : 0;
    if (h.qLevel >= 2) {
      const cam = this.ctx.engine.camera;
      const sun = SKY_UNIFORMS.uSkySun.value as THREE.Vector3;
      cam.getWorldDirection(_v);
      const facing = _v.dot(sun);
      if (this.raysLvl > 0.01 && facing > 0.05) {
        _v2.copy(cam.position).addScaledVector(sun, 1000).project(cam);
        const k = THREE.MathUtils.smoothstep(facing, 0.05, 0.5);
        h.setRays(this.raysLvl * k, _v2.x * 0.5 + 0.5, _v2.y * 0.5 + 0.5);
      } else h.setRays(0, 0.5, 0.5);
    } else h.setRays(0, 0.5, 0.5);
  }

  /** Aurora level now (F16's own or W07's tundra weight): Environment refreshes the env map every 4 s above 0.3. */
  get auroraNow(): number {
    return Math.max(this.auroraLvl, SKY_UNIFORMS.uOvAurora.value as number);
  }

  /** People near a ground camera look up and call out (a shout, never a scream) at totality / a bolide. */
  private crowdLooksUp(level: number): void {
    if (this.host.agl > 60 || !this.ctx.npcs) return;
    _crowd.position.copy(this.ctx.engine.camera.position);
    _crowd.level = level;
    this.ctx.events.emit('npcStartled', _crowd);
  }

  /** God-ray strength now (agent state). */
  get rays(): number {
    return this.raysLvl;
  }

  // ─────────────────────────────── comet ───────────────────────────────

  private updateComet(realDt: number): void {
    const h = this.host;
    const want = this.comet ? THREE.MathUtils.smoothstep(h.night, 0.3, 0.8) : 0;
    this.cometLvl += (want - this.cometLvl) * (1 - Math.exp(-realDt * 0.6));
    SKY_UNIFORMS.uComet.value = this.cometLvl;
    if (this.cometLvl < 0.001) return;
    // the head: 22° up, drifting 3° a night
    const az = (205 + this.day * 3) * D2R;
    const el = 22 * D2R;
    const head = (SKY_UNIFORMS.uCometDir.value as THREE.Vector3).set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
    // the tail points away from the sun (the true sun, below the horizon at night)
    const sun = SKY_UNIFORMS.uSkySun.value as THREE.Vector3;
    const tail = (SKY_UNIFORMS.uCometTail.value as THREE.Vector3).copy(sun).multiplyScalar(-1);
    tail.addScaledVector(head, -tail.dot(head));
    if (tail.lengthSq() < 1e-6) tail.copy(UP).addScaledVector(head, -head.y);
    tail.normalize();
    // keep it above the horizon-ish: lean the tail upward
    tail.lerp(_v.copy(UP).addScaledVector(head, -head.y).normalize(), 0.35).normalize();
  }

  status(): Record<string, unknown> {
    const E = this.eclipse;
    return {
      aurora: { mode: this.aurora, level: Math.round(Math.max(this.auroraLvl, SKY_UNIFORMS.uOvAurora.value as number) * 100) / 100 },
      meteors: this.meteorMode,
      meteorsPerMin: this.meteors.perMinute(),
      bolides: this.stats.bolides,
      eclipse: E ? { kind: E.kind, phase: E.t < E.ramp ? 'partial' : E.t < E.ramp + E.tot ? 'totality' : 'ending', coverage: Math.round(this.coverage * 1000) / 1000, t: Math.round(E.t), of: E.dur } : null,
      night: Math.round(this.host.night * 100) / 100,
      rainbow: { mode: this.rainbowMode, level: Math.round(this.rainbowLvl * 100) / 100, glory: Math.round(this.gloryLvl * 100) / 100 },
      rays: { mode: this.raysMode, level: Math.round(this.raysLvl * 100) / 100 },
      comet: this.comet,
    };
  }

  dispose(): void {
    this.meteors.dispose();
    this.rainbow.mesh.geometry.dispose();
    this.rainbow.dispose();
  }
}

const _c = new THREE.Color();
const _crowd: { position: THREE.Vector3; count: number; scream: boolean; level: number } = { position: new THREE.Vector3(), count: 2, scream: false, level: 1 };
