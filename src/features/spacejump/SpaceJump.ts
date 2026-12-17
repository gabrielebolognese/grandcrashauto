import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type Handoff } from '../../game/registry';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import { len2, len3 } from '../../core/math';
import { reportError } from '../../core/debugOverlay';
import { SKY_UNIFORMS } from '../../world/env/shaders';
import { earthHidden } from '../../world/flat';
import type { TeleportOpts } from '../teleport/Teleporter';
import { MACH1, airRatio } from './air';
import { SJ } from './config';
import { Limb } from './Limb';
import { OrbitalGround } from './OrbitalGround';
import { Plasma } from './Plasma';

export type JetType = 'viper' | 'hammerhead' | 'wraith';
export const JETS: readonly JetType[] = ['viper', 'hammerhead', 'wraith'];

/** Y07 public API: `ctx.features.spacejump`. */
export interface SpaceJumpApi {
  /** Teleport 30 km up over ABSOLUTE (ax, az) (null = here): skydive / keep flying / a jet diving. Report string. */
  start(kind: 'jump' | 'jet', jet: JetType | null, at: { ax: number; az: number; name: string } | null, after?: string): string;
  setWarp(on: boolean): string;
  readonly warp: boolean;
  readonly altitude: number;
  state(): Record<string, unknown>;
}

declare module '../../game/features' {
  interface FeatureMap {
    spacejump: SpaceJumpApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** Y07: a kinetic impact faster than 400 m/s (LOCAL ground point, impact speed m/s, energy J, fireball radius m). */
    'spacejump.strike': { position: THREE.Vector3; speed: number; energy: number; radius: number };
    /** Y07: the time warp went on / off. */
    'spacejump.warp': { on: boolean };
  }
}

const sstep = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const C_ZENITH = new THREE.Color('#02030a');
const C_MID = new THREE.Color('#050818');
const C_HORIZON = new THREE.Color('#0a1634');
const C_BG = new THREE.Color('#02030a');
const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _tr = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const AXIS_X = new THREE.Vector3(1, 0, 0);

function blank(): Handoff {
  return { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
}

interface Hidden {
  obj: THREE.Object3D;
  was: boolean;
}

/**
 * Y07 · Space jump. A session starts when you get above 8 km (the `space` command, Teleport → 🚀 Space, or any climb)
 * and ends below 3 km. Visuals by CAMERA height every frame (uiUpdate, after env / terrain / the rig wrote theirs):
 * orbital ground fade 6 → 8 km, flat far layers hidden above 8.2 km (horizon ring, giants, ocean grid: the orbital
 * ground shows them curved), curvature 8 → 14 km, sky tint + the blue limb 10 → 20 km, fog off 8 → 12 km, clip planes
 * (near alt / 4000, far 400 km). Player side (update / postStep): time warp ×4 above 3 km, the jet's thin-air dive
 * model (Mach 3 cap above 10 km, ≤ 25 m/s² back to its top speed below), re-entry plasma, the skydiver's Mach-1
 * boom below 15 km, and the orbital strike for anything hitting the ground faster than 400 m/s.
 */
export class SpaceJumpSystem implements FeatureSystem, SpaceJumpApi {
  readonly name = 'spacejump';
  readonly orbital: OrbitalGround;
  readonly limb = new Limb();
  readonly plasma: Plasma;
  session = false;
  warp = false;
  altitude = 0;
  speed = 0;
  private agl = 0;
  private h = blank();
  private hr = blank();
  private prevSpeed = 0;
  private prevAgl = 1e9;
  private prevPos = new THREE.Vector3();
  private prevVel = new THREE.Vector3();
  private prevOk = false;
  private strikeCd = 0;
  private boomDone = false;
  private jetV = -1;
  private simFrame = false;
  private enterWas = false;
  private hidden: Hidden[] = [];
  private hideOn = false;
  private lowT = 0;
  private heat = 0;
  private time = { value: 0 };
  private chip: { setLabel(t: string): void } | null = null;
  private chipText = '';
  private offs: (() => void)[] = [];
  strikes = 0;
  lastStrike: { speed: number; radius: number; energyGJ: number } | null = null;
  private starts = 0;

  constructor(private ctx: GameContext) {
    this.orbital = new OrbitalGround(ctx);
    this.plasma = new Plasma(this.time);
  }

  setChip(c: { setLabel(t: string): void }): void {
    this.chip = c;
  }

  get warpable(): boolean {
    return this.session && this.altitude > SJ.warpFloor + 50 && this.ctx.game.state === 'driving';
  }

  init(): void {
    const { ctx } = this;
    const scene = ctx.engine.scene;
    scene.add(this.limb.mesh, this.plasma.group);
    try {
      const geos = this.plasma.geometries;
      const mats = this.plasma.materials;
      warmMaterials(ctx, [
        { material: this.orbital.mesh.material as THREE.Material, geometry: this.orbital.mesh.geometry },
        { material: this.limb.mat, geometry: this.limb.mesh.geometry },
        { material: mats[0], geometry: geos[0] },
        { material: mats[1], geometry: geos[1] },
      ]);
    } catch (err) {
      reportError('[spacejump] warm-up failed', err);
    }
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        this.prevPos.x -= delta.x;
        this.prevPos.z -= delta.z;
      }),
      ctx.events.on('carReset', () => this.endSession()),
      ctx.events.on('stateChanged', ({ to }) => {
        if (to !== 'driving' && to !== 'paused') this.endSession();
      }),
      ctx.events.on('skydive.phase', (e) => {
        if (e.who === 'formation') return;
        if (e.phase === 'splat' && e.speed > SJ.strikeSpeed) this.strike(e.position, this.prevVel, e.speed, 90);
        else if (e.phase === 'splat' || e.phase === 'land') this.setWarp(false);
      }),
      ctx.events.on('planeImpact', (e) => {
        if (e.replay) return;
        const v = len3(e.velocity.x, e.velocity.y, e.velocity.z);
        if (v > SJ.strikeSpeed) this.strike(e.position, e.velocity, v, this.planeMass());
        else this.setWarp(false);
      }),
    );
  }

  // ─────────────────────────────── API ───────────────────────────────
  start(kind: 'jump' | 'jet', jet: JetType | null, at: { ax: number; az: number; name: string } | null, after?: string): string {
    const { ctx } = this;
    const tp = ctx.features.teleport;
    const o = ctx.origin.offset;
    const h = ctx.control.handoff(this.hr);
    const ax = at ? at.ax : h.position.x + o.x;
    const az = at ? at.az : h.position.z + o.z;
    const name = at?.name ?? 'right here';
    try {
      this.orbital.ensure(ax, az); // the bake runs behind the warp cover
    } catch (err) {
      reportError('[spacejump] orbital bake failed', err);
    }
    const def = registry.playable(ctx.control.active.id);
    const keep = kind !== 'jet' && (ctx.game.mode === 'plane' || !!def?.air);
    const opts: TeleportOpts = {
      alt: SJ.altitude,
      coverIcon: '🚀',
      coverTitle: kind === 'jet' ? `Space dive · ${jet}` : 'Space jump',
      coverText: `${(SJ.altitude / 1000).toFixed(0)} km above ${name}`,
    };
    if (kind === 'jet' && jet) {
      opts.as = `plane.${jet}`;
      opts.speed = SJ.jetSpeed;
    } else if (!keep) {
      opts.asFoot = true;
      opts.speed = 0;
    }
    this.setWarp(false);
    this.starts++;
    const seq = this.starts;
    if (!tp) {
      // no G02: the skydive command and the plane spawner do it without the warp
      if (kind === 'jet' && jet) {
        const x = ax - o.x;
        const z = az - o.z;
        void ctx.control.become(`plane.${jet}`, { agl: SJ.altitude });
        ctx.planes.spawnAir?.(jet, x, z, SJ.altitude, 0, 1, SJ.jetSpeed);
        this.arrived(kind, jet, after);
        return `space dive in a ${jet} from ${SJ.altitude} m over ${name}`;
      }
      return ctx.commands.run(`jump agl ${SJ.altitude}`);
    }
    tp.teleportTo({ ax, az, name: at?.name }, opts).then(
      (rep) => {
        if (seq !== this.starts || rep.startsWith('error')) return;
        this.arrived(kind, jet, after);
      },
      (err) => reportError('[spacejump] teleport failed', err),
    );
    return kind === 'jet'
      ? `space dive: a ${jet} ${SJ.altitude} m above ${name}, nose ${SJ.jetPitch}° down at ${SJ.jetSpeed} m/s${after ? ` (then: ${after})` : ''} · warp on fast-forwards to 3 km`
      : `space jump: ${SJ.altitude} m above ${name}${keep ? ' (still flying)' : ' (skydiving)'} · warp on fast-forwards to 3 km`;
  }

  private arrived(kind: 'jump' | 'jet', jet: JetType | null, after?: string): void {
    const { ctx } = this;
    this.session = true;
    this.boomDone = false;
    this.jetV = -1;
    if (kind === 'jet' && jet && ctx.game.mode === 'plane') this.pitchDown();
    const touch = !!ctx.quality.isMobile;
    ctx.events.emit('toast', { text: `🚀 ${(this.altitude / 1000).toFixed(1)} km up · ${touch ? '⏩ WARP' : 'Enter'} fast-forwards to 3 km`, ms: 3200 });
    if (SJ.revealS > 0) this.revealShot();
    if (after) {
      try {
        ctx.commands.run(after);
      } catch (err) {
        reportError('[spacejump] follow-up command failed', err);
      }
    }
  }

  /** The jet: nose down (jetPitch) along its heading at jetSpeed, afterburner lit. */
  private pitchDown(): void {
    const P = this.ctx.planes;
    const body = P.flightSnapshot?.()?.body;
    if (!body) return;
    const r = body.rotation(_rot);
    _q.set(r.x, r.y, r.z, r.w);
    _v.set(0, 0, 1).applyQuaternion(_q);
    const yaw = Math.atan2(_v.x, _v.z);
    _q.setFromAxisAngle(UP, yaw).multiply(_q2.setFromAxisAngle(AXIS_X, (SJ.jetPitch * Math.PI) / 180));
    body.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
    _v.set(0, 0, 1).applyQuaternion(_q).multiplyScalar(SJ.jetSpeed);
    body.setLinvel({ x: _v.x, y: _v.y, z: _v.z }, true);
    body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    try {
      P.setAfterburner?.(true);
    } catch {
      /* not a jet */
    }
  }

  setWarp(on: boolean): string {
    if (on && !this.warpable) return `error: warp works while falling above ${SJ.warpFloor} m in a space jump (you are at ${Math.round(this.altitude)} m)`;
    if (on === this.warp) return on ? 'warp already on' : 'warp off';
    this.warp = on;
    this.ctx.game.holdTimeScale('spacejump', on ? SJ.warpScale : null);
    this.ctx.events.emit('spacejump.warp', { on });
    if (on) this.ctx.events.emit('toast', { text: `⏩ WARP ×${SJ.warpScale} to ${SJ.warpFloor / 1000} km`, ms: 1400 });
    return on ? `warp ×${SJ.warpScale} on until ${SJ.warpFloor} m` : 'warp off';
  }

  private endSession(): void {
    this.setWarp(false);
    this.session = false;
    this.jetV = -1;
  }

  // ─────────────────────────────── per fixed step ───────────────────────────────
  /** Jets in thin air: the flight model's sea-level drag and speed governor would hold them at their top speed. */
  postStep(dt: number): void {
    const { ctx } = this;
    const P = ctx.planes;
    if (ctx.game.mode !== 'plane' || P.crashed || !P.active) {
      this.jetV = -1;
      return;
    }
    const snap = P.flightSnapshot?.();
    if (!snap) return;
    const body = snap.body;
    const t = body.translation(_tr);
    const high = t.y > SJ.capAlt;
    const vTop = Math.max(60, (snap.model as { vTop?: number }).vTop ?? 300);
    if ((!high && this.jetV <= vTop * 1.02) || (P.state?.altitudeAgl ?? 1e9) < 80) {
      this.jetV = -1;
      return;
    }
    const lv = body.linvel(_lv);
    const V = len3(lv.x, lv.y, lv.z);
    if (V < 5) return;
    // engaged in a dive (or still faster than the plane's top speed after one): level flight up high stays native
    if (this.jetV < 0) {
      if (lv.y / V > -0.25) return;
      this.jetV = V;
    }
    let want: number;
    if (high) {
      const ab = P.state?.afterburner ?? 0;
      const kD = (9.81 + 14) / (vTop * vTop);
      const spool = Math.min(1, Math.max(0, snap.spool ?? 1));
      const a = (-9.81 * lv.y) / V + 5 * spool + 9 * ab - kD * airRatio(t.y) * this.jetV * this.jetV;
      want = Math.min(SJ.jetCap, this.jetV + a * dt);
    } else want = Math.max(vTop, this.jetV - SJ.jetDecel * dt); // the air thickens: back to the top speed
    let out = V;
    if (V < want - 0.5 || (high && V > SJ.jetCap)) {
      out = Math.min(want, SJ.jetCap);
      const k = out / V;
      body.setLinvel({ x: lv.x * k, y: lv.y * k, z: lv.z * k }, true);
    }
    this.jetV = out;
  }

  // ─────────────────────────────── per frame (simulation) ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    this.simFrame = true;
    this.time.value += ctx.engine.realDt;
    if (this.strikeCd > 0) this.strikeCd -= ctx.engine.realDt;
    let h: Handoff;
    try {
      h = ctx.control.handoff(this.h);
    } catch {
      return;
    }
    const p = h.position;
    const v = h.velocity;
    this.altitude = p.y;
    this.agl = h.agl;
    const speed = (this.speed = len3(v.x, v.y, v.z));
    // session: above the orbital line by any means; over below the warp floor
    if (!this.session && p.y > SJ.fadeHi && ctx.game.state === 'driving') {
      this.session = true;
      this.boomDone = false;
    }
    if (this.session && p.y < SJ.warpFloor) this.endSession();
    if (this.warp && !this.warpable) this.setWarp(false);
    // pad / phone warp (Enter is read in uiUpdate: core's skip trigger owns the key)
    const inp = ctx.input;
    if (inp.pressed('spacejump.warp') || inp.pressed('spacejump.warpJet')) this.setWarp(!this.warp);
    // the skydiver's Mach-1 crossing in the thickening air (jets boom by themselves)
    const sky = ctx.features.skydive?.phase;
    if (this.session && !this.boomDone && ctx.game.mode !== 'plane' && sky && sky !== 'off' && p.y < 15000 && this.prevOk) {
      if ((this.prevSpeed - MACH1) * (speed - MACH1) < 0) {
        this.boomDone = true;
        try {
          ctx.features.aerofx?.boom({ position: p, velocity: v, mach: speed / MACH1 });
        } catch {
          /* F15 */
        }
      }
    }
    // generic kinetic impact (cars, heroes… dropped from space): a sudden stop near the ground at > 400 m/s
    if (this.prevOk && ctx.game.mode !== 'plane' && this.strikeCd <= 0 && this.prevSpeed > SJ.strikeSpeed && this.prevVel.y < -0.5 * this.prevSpeed && speed < this.prevSpeed * 0.5 && this.prevAgl < Math.max(80, this.prevSpeed * dt * 4)) {
      const mass = ctx.game.mode === 'car' ? 1400 : ctx.game.mode === 'foot' ? 90 : 400;
      this.strike(this.prevPos, this.prevVel, this.prevSpeed, mass);
    }
    // re-entry plasma: heat = ρ/ρ0 · (v / 500)³ above ~12 km
    const heat = airRatio(p.y) * Math.pow(speed / 500, 3);
    const glow = sstep(SJ.glowHeatLo, SJ.glowHeatHi, heat) * sstep(SJ.glowAlt - 3000, SJ.glowAlt, p.y) * sstep(SJ.glowSpeed, SJ.glowSpeed + 60, speed);
    this.heat = glow;
    const r = ctx.game.mode === 'plane' ? 9 : ctx.game.mode === 'car' ? 3.2 : 1.5;
    this.plasma.frame(glow, p, v, r, ctx.quality.level !== 'low' && !ctx.quality.isMobile);
    this.prevPos.copy(p);
    this.prevVel.copy(v);
    this.prevSpeed = speed;
    this.prevAgl = h.agl;
    this.prevOk = true;
  }

  // ─────────────────────────────── per frame (always, after everyone) ───────────────────────────────
  uiUpdate(realDt: number): void {
    const { ctx } = this;
    const sim = this.simFrame;
    this.simFrame = false;
    // Enter = warp toggle (rising edge; core's skip trigger fires too, harmless outside a plane sequence)
    const enter = ctx.input.enabled && ctx.input.isKeyDown('Enter');
    if (enter && !this.enterWas && this.warpable) this.setWarp(!this.warp);
    this.enterWas = enter;
    this.updateChip();
    const cam = ctx.engine.camera;
    const earth = !earthHidden(ctx); // G07 flat worlds: no planet below
    const camY = earth ? cam.position.y : 0;
    const o = ctx.origin.offset;
    // the orbital ground: bake when you get high, free it a minute after you came down
    if (camY > SJ.disposeBelow) {
      this.lowT = 0;
      try {
        // (not behind a teleport's warp: the camera is still at home while a `space` start bakes the destination)
        if (!ctx.features.teleport?.busy) this.orbital.ensure(cam.position.x + o.x, cam.position.z + o.z);
      } catch (err) {
        reportError('[spacejump] orbital bake failed', err);
      }
    } else if (this.orbital.stage !== 'none') {
      this.lowT += realDt;
      if (this.lowT > SJ.disposeS && !this.orbital.busy) this.orbital.release();
      else if (this.lowT > SJ.disposeS * 2) this.orbital.release();
    }
    const kOrb = sstep(SJ.fadeLo, SJ.fadeHi, camY);
    const kCurve = sstep(SJ.curveLo, SJ.curveHi, camY);
    const kSky = sstep(SJ.skyLo, SJ.skyHi, camY);
    const kFog = sstep(SJ.fogLo, SJ.fogHi, camY);
    const curveK = kCurve / (2 * SJ.planetR);
    const sun = SKY_UNIFORMS.uSkySun.value;
    const day = sstep(-0.12, 0.18, sun.y);
    this.orbital.frame(cam.position, curveK, kOrb, day);
    // the limb: tangent circle of the curved ground
    const wl = CONFIG.world.waterLevel ?? 0;
    const hc = Math.max(1, camY - wl);
    const dist = curveK > 1e-12 ? Math.sqrt(hc / curveK) : 1e12;
    const limbOn = kSky > 0.002 && this.orbital.ready && dist < SJ.farMax * 0.85;
    const drop = 40 + Math.max(0, camY) * 0.006;
    this.limb.frame(limbOn ? kSky : 0, cam.position, dist, wl - hc - drop, Math.min(12000, Math.max(2500, camY * 0.35)), day);
    // clip planes: the rig set its own this frame; ours win above the fade start
    if (kOrb > 0.001 || camY > SJ.fadeLo) {
      const near = Math.max(cam.near, Math.min(SJ.nearMax, camY / SJ.nearDiv));
      const far = Math.max(cam.far, SJ.farMax);
      if (Math.abs(near - cam.near) > 1e-3 || Math.abs(far - cam.far) > 1) {
        cam.near = near;
        cam.far = far;
        cam.updateProjectionMatrix();
      }
    }
    this.hideFlat(camY > SJ.hideAt || (this.hideOn && camY > SJ.hideAt - 300));
    // sky + fog: env rewrites them in its update; blend only on frames it did (no drift while paused)
    if (sim && (kSky > 0.001 || kFog > 0.001)) this.tintSky(kSky, kFog, camY);
  }

  private tintSky(kSky: number, kFog: number, camY: number): void {
    const U = SKY_UNIFORMS;
    if (kSky > 0.001) {
      U.uZenith.value.lerp(C_ZENITH, kSky);
      U.uSkyMid.value.lerp(C_MID, kSky);
      U.uHorizon.value.lerp(C_HORIZON, kSky);
      U.uSkyGround.value.lerp(C_HORIZON, kSky);
      U.uGlowStrength.value *= 1 - 0.65 * kSky;
      U.uSunSize.value *= 1 - 0.4 * kSky;
      U.uSunDisk.value *= 1 + 1.5 * kSky;
      U.uCover.value *= 1 - kSky;
      const stars = sstep(SJ.skyLo, 20000, camY);
      U.uStars.value = Math.max(U.uStars.value, stars);
      U.uMilky.value = Math.max(U.uMilky.value, stars * 0.8);
      const bg = this.ctx.engine.scene.background as THREE.Color | null;
      if (bg && (bg as THREE.Color).isColor) bg.lerp(C_BG, kSky);
    }
    if (kFog > 0.001) {
      const G = GLOBAL_UNIFORMS;
      const fog = this.ctx.engine.scene.fog as THREE.Fog | null;
      const nearF = 2e6;
      const farF = 4e6;
      if (fog && (fog as THREE.Fog).isFog) {
        fog.near += (nearF - fog.near) * kFog;
        fog.far += (farF - fog.far) * kFog;
      }
      G.uFogNear.value += (nearF - G.uFogNear.value) * kFog;
      G.uFogFar.value += (farF - G.uFogFar.value) * kFog;
      G.uFogDensity.value *= 1 - kFog;
    }
  }

  /** The flat far layers (horizon ring, giants, ocean grid) would float over the curved planet: hidden up there. */
  private hideFlat(on: boolean): void {
    if (on) {
      if (!this.hideOn) {
        this.hideOn = true;
        this.hidden.length = 0;
        const scene = this.ctx.engine.scene;
        for (const name of ['terrain.ring', 'terrain.giants']) {
          const obj = scene.getObjectByName(name);
          if (obj) this.hidden.push({ obj, was: obj.visible });
        }
        const oc = (this.ctx.env as unknown as { ocean?: { mesh?: THREE.Object3D; farMesh?: THREE.Object3D } | null }).ocean;
        if (oc?.mesh) this.hidden.push({ obj: oc.mesh, was: oc.mesh.visible });
        if (oc?.farMesh) this.hidden.push({ obj: oc.farMesh, was: false }); // env re-decides it every frame
      }
      for (const h of this.hidden) h.obj.visible = false; // every frame: env re-shows the far sea mask
    } else if (this.hideOn) {
      this.hideOn = false;
      const flat = earthHidden(this.ctx);
      for (const h of this.hidden) if (h.was && !flat) h.obj.visible = true;
      this.hidden.length = 0;
    }
  }

  private updateChip(): void {
    if (!this.chip) return;
    let t = '';
    if (this.session && this.altitude > SJ.warpFloor) {
      const km = (this.altitude / 1000).toFixed(1);
      const mach = this.speed / MACH1;
      t = `${km} km · ${mach >= 0.95 ? `M${mach.toFixed(1)}` : `${Math.round(this.speed * 3.6)} km/h`}${this.warp ? ' · ⏩' : ''}`;
    }
    if (t !== this.chipText) {
      this.chipText = t;
      this.chip.setLabel(t);
    }
  }

  // ─────────────────────────────── the orbital strike ───────────────────────────────
  private planeMass(): number {
    const t = this.ctx.planes.currentType;
    const c = t ? (CONFIG.planes as unknown as Record<string, { mass?: number }>)[t] : null;
    return c?.mass ?? 18500;
  }

  strike(at: THREE.Vector3, vel: THREE.Vector3, speed: number, mass: number): void {
    const { ctx } = this;
    if (this.strikeCd > 0) return;
    this.strikeCd = 2.5;
    this.setWarp(false);
    const E = 0.5 * mass * speed * speed;
    const r = Math.min(SJ.rMax, Math.max(SJ.rMin, SJ.strikeK * Math.cbrt(E)));
    let gy = at.y;
    try {
      const g = ctx.world.groundHeightAt(at.x, at.z);
      if (Number.isFinite(g)) gy = Math.min(at.y, g);
    } catch {
      /* world */
    }
    const p = new THREE.Vector3(at.x, gy, at.z);
    this.strikes++;
    this.lastStrike = { speed: Math.round(speed), radius: Math.round(r), energyGJ: Math.round(E / 1e7) / 100 };
    try {
      ctx.env.addFlash?.(1.8, 1.6, '#ffffff');
      ctx.fx.blast?.({
        position: p.clone().setY(gy + r * 0.22),
        tier: r >= 140 ? 'nuke' : 'huge',
        fireball: r,
        radius: r * 1.8,
        impulse: 40 + r * 0.25,
        source: 'spacejump.strike',
        shock: true,
      });
      ctx.craters?.add({ position: p, radius: r * 0.5, kind: 'crater', fire: true, source: 'spacejump.strike', cut: true });
      ctx.fx.plume?.({ position: p, kind: 'dust', height: SJ.plumeH, width: r * 5, life: SJ.plumeLife, source: 'spacejump' });
      if (r >= 90) ctx.fx.plume?.({ position: p, kind: 'smoke', height: SJ.plumeH * 0.8, width: r * 3, life: SJ.plumeLife * 0.8, glow: 1, source: 'spacejump' });
      ctx.game.slowMo(0.25, 1.6);
    } catch (err) {
      reportError('[spacejump] strike fx failed', err);
    }
    ctx.events.emit('spacejump.strike', { position: p, speed, energy: E, radius: r });
    ctx.events.emit('toast', { text: `☄ ORBITAL STRIKE · ${Math.round(speed)} m/s · ${(E / 1e9).toFixed(2)} GJ · ${Math.round(r)} m fireball`, ms: 3600 });
    this.wideShot(p, vel, r);
  }

  /** Thrown back to a wide shot of the impact and its climbing plume. */
  private wideShot(p: THREE.Vector3, vel: THREE.Vector3, r: number): void {
    const rig = this.ctx.cameraRig;
    if (!rig.setOverride || SJ.wideS <= 0) return;
    const hx = vel.x;
    const hz = vel.z;
    const hl = len2(hx, hz);
    const cam = this.ctx.engine.camera.position;
    let bx: number, bz: number;
    if (hl > 1) {
      bx = -hx / hl;
      bz = -hz / hl;
    } else {
      const cl = len2(cam.x - p.x, cam.z - p.z) || 1;
      bx = (cam.x - p.x) / cl;
      bz = (cam.z - p.z) / cl;
    }
    // a little to the side of the incoming path: the strike reads in profile
    const sx = bx * 0.8 - bz * 0.6;
    const sz = bz * 0.8 + bx * 0.6;
    const back = r * 7 + 220;
    const eye = new THREE.Vector3(p.x + sx * back, p.y + r * 2.2 + 90, p.z + sz * back);
    const target = p.clone();
    let t = 0;
    const T = SJ.wideS;
    const ov: CameraOverride = {
      owner: 'spacejump',
      blendIn: 0.15,
      blendOut: 1.4,
      shake: true,
      cancellable: true,
      pose(dt: number, out: CameraOverridePose): boolean {
        t += dt;
        if (t > T) return false;
        const k = t / T;
        // slow push back and up while the plume climbs
        _v.set(eye.x + sx * back * 0.35 * k, eye.y + back * 0.25 * k, eye.z + sz * back * 0.35 * k);
        _v2.set(target.x, target.y + r * 0.6 + k * Math.min(900, 400 + r * 4), target.z);
        _m.lookAt(_v, _v2, UP);
        out.pos.copy(_v);
        out.quat.setFromRotationMatrix(_m);
        out.fov = 58 - 6 * k;
        return true;
      },
      shift(dx: number, dz: number): void {
        eye.x -= dx;
        eye.z -= dz;
        target.x -= dx;
        target.z -= dz;
      },
    };
    rig.setOverride(ov);
  }

  /** The opening shot at 30 km: the camera swings out wide, the planet's curved limb behind you. */
  private revealShot(): void {
    const { ctx } = this;
    const rig = ctx.cameraRig;
    if (!rig.setOverride) return;
    const hr = this.hr;
    const T = SJ.revealS;
    let t = 0;
    const plane = ctx.game.mode === 'plane';
    const dist0 = plane ? 40 : 9;
    const dist1 = plane ? 160 : 70;
    const piv = new THREE.Vector3();
    let yaw0 = NaN;
    const ov: CameraOverride = {
      owner: 'spacejump.reveal',
      blendIn: 0.6,
      blendOut: 1.2,
      shake: false,
      cancellable: true,
      pose(dt: number, out: CameraOverridePose): boolean {
        t += dt;
        if (t > T) return false;
        let h: Handoff;
        try {
          h = ctx.control.handoff(hr);
        } catch {
          return false;
        }
        if (yaw0 !== yaw0) yaw0 = h.yaw + Math.PI * 0.75;
        const k = sstep(0, 1, t / T);
        const a = yaw0 + k * 1.1;
        const d = dist0 + (dist1 - dist0) * k;
        piv.copy(h.position);
        _v.set(piv.x + Math.sin(a) * d, piv.y + d * (0.12 + 0.25 * k), piv.z + Math.cos(a) * d);
        // look past the faller, down toward the horizon
        _v2.set(piv.x - Math.sin(a) * d * 2, piv.y - d * (0.9 + 0.8 * k), piv.z - Math.cos(a) * d * 2);
        _m.lookAt(_v, _v2, UP);
        out.pos.copy(_v);
        out.quat.setFromRotationMatrix(_m);
        out.fov = 62 + 10 * k;
        return true;
      },
      pivot: () => piv,
    };
    rig.setOverride(ov);
  }

  state(): Record<string, unknown> {
    return {
      altitude: Math.round(this.altitude),
      agl: Math.round(this.agl),
      speed: Math.round(this.speed),
      mach: Math.round((this.speed / MACH1) * 100) / 100,
      session: this.session,
      warp: this.warp,
      heat: Math.round(this.heat * 100) / 100,
      orbital: this.orbital.stage,
      bakeMs: this.orbital.bakeMs,
      bakes: this.orbital.bakes,
      flatHidden: this.hideOn,
      strikes: this.strikes,
      lastStrike: this.lastStrike,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.setWarp(false);
    this.hideFlat(false);
    this.orbital.dispose();
    this.limb.dispose();
    this.plasma.dispose();
  }
}
