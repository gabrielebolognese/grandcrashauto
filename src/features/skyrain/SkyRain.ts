import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type Handoff, type SpawnHandle } from '../../game/registry';
import { G, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { FleetVehicleHandle } from '../fleet/types';
import type { Herds } from '../animals/Herds';
import { HALF_H, KIND_NAME, KIND_OF, K_BARREL, K_CAR, K_COW, K_PIANO, MASS, SKYRAIN, type RainKind } from './config';
import { barrelGeometry, cowGeometry, pianoGeometry, shadowGeometry, shadowMaterial } from './meshes';
import { RainSound } from './sound';

/**
 * Y02 · It's raining cars: the timed sky weather of absurd things. A rain = area (around you, led by your velocity, or
 * a fixed LOCAL point) × a rate that ramps in / holds / tapers × a kind (cars, cows, pianos, barrels, mix).
 * Each faller is a record falling ANALYTICALLY (gravity + quadratic drag to its terminal speed + spin), drawn through
 * instancing (cars: V01 batch slots, others: one InstancedMesh per kind) with a landing-shadow blob at its predicted
 * contact (ground height, refined by a physics ray for roofs / decks / cars). handoffAgl m above the contact it becomes
 * the owner's real thing (V01 physics car, C05 ragdoll cow, X04 sky barrel) so damage / sound / ragdolls are theirs.
 * Pianos stay mine: they shatter into D01 debris with a KLANG. The last finaleLead s drop ONE oversized object.
 */

const MAX_FALLERS = 160;
const INST_CAP = 72;
const CAR_IDS = ['sedan', 'hatch', 'coupe2', 'sports', 'wagon', 'suv2', 'pickup', 'van', 'minivan', 'taxi', 'police', 'micro', 'muscle2', 'cabrio', 'icecream', 'rally', 'super', 'bus'];
/** Rough object length (m) per kind: the shadow's final size. */
const SIZE = [4.4, 2.4, 2.4, 1.0];

class Faller {
  on = false;
  kind = 0;
  giant = false;
  scale = 1;
  readonly p = new THREE.Vector3();
  readonly v = new THREE.Vector3();
  readonly q = new THREE.Quaternion();
  readonly ax = new THREE.Vector3(0, 1, 0);
  rate = 1;
  term = 60;
  contactY = 0;
  landX = 0;
  landZ = 0;
  checkT = 0;
  water = false;
  slot = -1;
  defId = '';
  readonly color = new THREE.Color();
  colorHex = '#ffffff';
  seed = 0;
  whistled = false;
  mooT = 0;
  bounces = 0;
  restT = -1;
  age = 0;
}

interface Landed {
  kind: number;
  giant: boolean;
  t: number;
  car: FleetVehicleHandle | null;
  other: SpawnHandle | null;
  herdId: number;
  contactY: number;
  speed: number;
  impactDone: boolean;
}

interface Rain {
  kind: RainKind;
  t: number;
  dur: number;
  follow: boolean;
  cx: number;
  cz: number;
  radius: number;
  acc: number;
  windX: number;
  windZ: number;
  finaleDone: boolean;
}

export interface RainStart {
  kind: RainKind;
  seconds?: number;
  /** LOCAL fixed centre (x, z); omitted = around the player (follows you). */
  at?: { x: number; z: number } | null;
  radius?: number;
}

export interface SkyRainApi {
  readonly raining: boolean;
  readonly kind: RainKind | null;
  start(o: RainStart): string;
  stop(silent?: boolean): void;
  finaleNow(): string;
  /** Last rain settings (the god menu / U / repeat). */
  readonly lastKind: RainKind;
  stats(): Record<string, unknown>;
}

const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _lv = new THREE.Vector3();
const _tp = new THREE.Vector3();
const _ip = new THREE.Vector3();
const _hq = new THREE.Quaternion();
const _e = new THREE.Euler();
const _half = new THREE.Vector3();
const _ang = new THREE.Vector3();
const _hp = new THREE.Vector3();
const UPV = new THREE.Vector3(0, 1, 0);
const rr = (a: number, b: number) => a + Math.random() * (b - a);
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

export class SkyRain implements FeatureSystem, SkyRainApi {
  readonly name = 'skyrain';
  private fallers: Faller[] = [];
  private landed: Landed[] = [];
  private rain: Rain | null = null;
  private meshes: (THREE.InstancedMesh | null)[] = [null, null, null, null];
  private mats: THREE.Material[] = [];
  private shadow: THREE.InstancedMesh | null = null;
  private shadowDark: THREE.InstancedBufferAttribute | null = null;
  private sound: RainSound;
  private ray: RAPIER.Ray | null = null;
  private readonly h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private readonly me = new THREE.Vector3();
  private readonly meV = new THREE.Vector3();
  private carMode = false;
  private whistleT = 0;
  private mooGap = 0;
  private hearT = 0;
  private mixT = 0;
  private mixKind = 0;
  private offs: (() => void)[] = [];
  lastKind: RainKind = 'cars';
  private st = { rains: 0, spawned: 0, handed: 0, landedTotal: 0, pianos: 0, bullseyes: 0, finales: 0, blasts: 0 };

  constructor(private readonly ctx: GameContext) {
    this.sound = new RainSound(ctx);
    for (let i = 0; i < MAX_FALLERS; i++) this.fallers.push(new Faller());
    this.lastKind = SKYRAIN.kind;
  }

  get raining(): boolean {
    return !!this.rain;
  }
  get kind(): RainKind | null {
    return this.rain?.kind ?? null;
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const { ctx } = this;
    const shadows = !!ctx.quality.current.shadows;
    const mk = (geo: THREE.BufferGeometry, mat: THREE.Material, owner: string): THREE.InstancedMesh => {
      const m = new THREE.InstancedMesh(geo, mat, INST_CAP);
      m.count = 0;
      m.visible = false;
      m.frustumCulled = false;
      m.castShadow = shadows;
      m.userData.noOriginShift = true;
      m.userData.owner = owner;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      ctx.engine.scene.add(m);
      return m;
    };
    const cowMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
    const pianoMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.18, metalness: 0.15 });
    const barrelMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.35 });
    this.mats.push(cowMat, pianoMat, barrelMat);
    this.meshes[K_COW] = mk(cowGeometry(), cowMat, 'skyrain');
    this.meshes[K_PIANO] = mk(pianoGeometry(), pianoMat, 'skyrain');
    this.meshes[K_BARREL] = mk(barrelGeometry(), barrelMat, 'skyrain');
    const sg = shadowGeometry();
    this.shadowDark = new THREE.InstancedBufferAttribute(new Float32Array(MAX_FALLERS), 1);
    this.shadowDark.setUsage(THREE.DynamicDrawUsage);
    sg.setAttribute('aDark', this.shadowDark);
    const smat = shadowMaterial();
    this.mats.push(smat);
    const sh = new THREE.InstancedMesh(sg, smat, MAX_FALLERS);
    sh.count = 0;
    sh.visible = false;
    sh.frustumCulled = false;
    sh.renderOrder = 2;
    sh.userData.noOriginShift = true;
    sh.userData.owner = 'skyrain';
    sh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    ctx.engine.scene.add(sh);
    this.shadow = sh;
    warmMaterials(ctx, [
      { material: cowMat, instanced: true, shadow: shadows, geometry: this.meshes[K_COW]!.geometry },
      { material: pianoMat, instanced: true, shadow: shadows, geometry: this.meshes[K_PIANO]!.geometry },
      { material: barrelMat, instanced: true, shadow: shadows, geometry: this.meshes[K_BARREL]!.geometry },
      { material: smat, instanced: true, geometry: sg },
    ]);
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ctx.events.on('carReset', (e) => void (e.keepScene || this.onReset())),
      ctx.events.on('qualityChanged', () => {
        const s = !!ctx.quality.current.shadows;
        for (const m of this.meshes) if (m) m.castShadow = s;
      }),
    );
  }

  dispose(): void {
    this.stop(true);
    this.clearFallers();
    for (const o of this.offs) o();
    this.offs.length = 0;
    for (const m of this.meshes) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.meshes = [null, null, null, null];
    if (this.shadow) {
      this.shadow.removeFromParent();
      this.shadow.geometry.dispose();
      this.shadow.dispose();
      this.shadow = null;
    }
    for (const m of this.mats) m.dispose();
    this.mats.length = 0;
  }

  // ─────────────────────────────── API ───────────────────────────────
  start(o: RainStart): string {
    const { ctx } = this;
    const kind = o.kind;
    const dur = Math.max(4, Math.min(600, o.seconds ?? SKYRAIN.duration));
    const wa = Math.random() * Math.PI * 2;
    const wind = Number(SKYRAIN.wind) || 0;
    const wasOn = !!this.rain;
    this.rain = {
      kind, t: 0, dur, follow: !o.at, cx: o.at?.x ?? 0, cz: o.at?.z ?? 0,
      radius: Math.max(10, o.radius ?? SKYRAIN.radius), acc: 0,
      windX: Math.cos(wa) * wind, windZ: Math.sin(wa) * wind, finaleDone: !SKYRAIN.finale,
    };
    this.lastKind = kind;
    this.st.rains++;
    this.mixT = 0;
    ctx.env.holdWeather?.('skyrain', 'cloudy');
    if (!wasOn) this.sound.incoming();
    ctx.events.emit('skyRain', { kind, on: true });
    ctx.events.emit('toast', { text: `${ICON[kind]} It's raining ${kind}! (${Math.round(dur)} s)`, ms: 2200 });
    return `raining ${kind} for ${Math.round(dur)} s ${o.at ? 'over a fixed spot' : 'around you'} (radius ${Math.round(this.rain.radius)} m, finale ${this.rain.finaleDone ? 'off' : `at ${Math.round(dur - SKYRAIN.finaleLead)} s`})`;
  }

  stop(silent = false): void {
    const r = this.rain;
    if (!r) return;
    this.rain = null;
    this.ctx.env.holdWeather?.('skyrain', null);
    this.ctx.events.emit('skyRain', { kind: r.kind, on: false });
    if (!silent) this.ctx.events.emit('toast', { text: 'The sky clears', ms: 1400 });
  }

  finaleNow(): string {
    const r = this.rain;
    this.readPlayer();
    const kind = r ? (r.kind === 'mix' ? KIND_NAME[this.mixKind] : r.kind) : this.lastKind === 'mix' ? 'cars' : this.lastKind;
    const cx = r && !r.follow ? r.cx : this.me.x + this.meV.x * SKYRAIN.leadS;
    const cz = r && !r.follow ? r.cz : this.me.z + this.meV.z * SKYRAIN.leadS;
    if (r) r.finaleDone = true;
    return this.spawnFinale(KIND_OF[kind as Exclude<RainKind, 'mix'>], cx, cz) ? `finale: ${FINALE_NAME[KIND_OF[kind as Exclude<RainKind, 'mix'>]]} incoming` : 'error: no free faller';
  }

  stats(): Record<string, unknown> {
    const r = this.rain;
    let falling = 0;
    for (const f of this.fallers) if (f.on) falling++;
    return {
      kind: r?.kind ?? null, t: r ? +r.t.toFixed(1) : 0, dur: r?.dur ?? 0, follow: r?.follow ?? null,
      live: this.live(), falling, landed: this.landed.length, cap: this.cap(),
      chords: this.sound.chords, ...this.st,
    };
  }

  // ─────────────────────────────── update ───────────────────────────────
  update(dt: number): void {
    if (!(dt > 0)) return;
    this.readPlayer();
    const r = this.rain;
    if (r) this.tickRain(r, dt);
    this.tickFallers(dt);
    this.tickLanded(dt);
    this.draw();
  }

  private readPlayer(): void {
    const { ctx } = this;
    const st = ctx.game.state;
    if (st === 'driving' || st === 'paused') {
      ctx.control.handoff(this.h);
      this.me.copy(this.h.position);
      this.meV.copy(this.h.velocity);
      this.carMode = ctx.game.mode === 'car' && ctx.control.active?.mode === 'car';
    } else {
      this.me.copy(ctx.engine.camera.position);
      this.me.y = this.groundAt(this.me.x, this.me.z);
      this.meV.set(0, 0, 0);
      this.carMode = false;
    }
  }

  private cap(): number {
    return Math.max(1, this.ctx.quality.isMobile ? SKYRAIN.liveCapPhone : SKYRAIN.liveCap);
  }

  private live(): number {
    let n = 0;
    for (const f of this.fallers) if (f.on && !f.giant) n++;
    const fz = SKYRAIN.freezeAfter;
    for (const l of this.landed) if (l.t < fz && (l.car || l.other || l.herdId >= 0)) n++;
    return n;
  }

  private tickRain(r: Rain, dt: number): void {
    const { ctx } = this;
    r.t += dt;
    if (r.follow) {
      r.cx = this.me.x + this.meV.x * SKYRAIN.leadS;
      r.cz = this.me.z + this.meV.z * SKYRAIN.leadS;
    }
    // the finale: one oversized object at the centre
    if (!r.finaleDone && r.t >= r.dur - SKYRAIN.finaleLead) {
      r.finaleDone = true;
      const k = r.kind === 'mix' ? Math.floor(Math.random() * 4) : KIND_OF[r.kind];
      this.spawnFinale(k, r.cx, r.cz);
    }
    if (r.t >= r.dur) {
      this.stop();
      return;
    }
    // rate: ramp in / hold / taper
    const ramp = Math.max(0.1, SKYRAIN.ramp);
    const env = Math.min(clamp01(r.t / ramp), clamp01((r.dur - r.t) / ramp));
    const low = ctx.quality.level === 'low';
    let peak = Number(SKYRAIN.rates[r.kind]) || 0;
    if (ctx.quality.isMobile) peak *= SKYRAIN.phoneRate;
    if (low) peak *= SKYRAIN.lowRate;
    r.acc += peak * env * dt;
    // mix on low quality: one kind at a time, rotating
    this.mixT -= dt;
    if (this.mixT <= 0) {
      this.mixT = 6;
      this.mixKind = (this.mixKind + 1) % 4;
    }
    let guard = 6;
    while (r.acc >= 1 && guard-- > 0) {
      r.acc -= 1;
      if (this.live() >= this.cap()) {
        r.acc = 0;
        break;
      }
      const k = r.kind !== 'mix' ? KIND_OF[r.kind] : low ? this.mixKind : Math.floor(Math.random() * 4);
      this.spawnAround(r, k);
    }
    // C04 crowds: heads turn up at the whistling sky
    this.hearT -= dt;
    if (this.hearT <= 0) {
      this.hearT = 2;
      _hp.set(r.cx, this.groundAt(r.cx, r.cz) + 40, r.cz);
      ctx.npcs.hear?.(_hp, r.radius);
    }
  }

  private spawnAround(r: Rain, kind: number): void {
    let x: number, z: number;
    if (r.follow && Math.random() < SKYRAIN.aimShare) {
      // it rains ON you
      const a = Math.random() * Math.PI * 2, d = Math.sqrt(Math.random()) * SKYRAIN.aimR;
      x = r.cx + Math.cos(a) * d;
      z = r.cz + Math.sin(a) * d;
    } else {
      const a = Math.random() * Math.PI * 2, d = Math.sqrt(Math.random()) * r.radius;
      x = r.cx + Math.cos(a) * d;
      z = r.cz + Math.sin(a) * d;
    }
    // the wind drifts it while it falls: start upwind of the target
    x -= r.windX * 4.5;
    z -= r.windZ * 4.5;
    const f = this.spawnFaller(kind, x, z, false);
    if (f) {
      f.v.x = r.windX;
      f.v.z = r.windZ;
    }
  }

  private freeFaller(): Faller | null {
    for (const f of this.fallers) if (!f.on) return f;
    return null;
  }

  private spawnFaller(kind: number, x: number, z: number, giant: boolean): Faller | null {
    const f = this.freeFaller();
    if (!f) return null;
    const g = this.groundAt(x, z);
    const alt = SKYRAIN.altitude;
    f.on = true;
    f.kind = kind;
    f.giant = giant;
    f.scale = 1;
    f.age = 0;
    f.p.set(x, g + rr(alt[0], alt[1]) * (giant ? 1.1 : 1), z);
    f.v.set(0, -SKYRAIN.startSpeed, 0);
    _e.set(Math.random() * 6.283, Math.random() * 6.283, Math.random() * 6.283);
    f.q.setFromEuler(_e);
    f.ax.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5);
    if (f.ax.lengthSq() < 1e-4) f.ax.set(1, 0, 0);
    f.ax.normalize();
    f.rate = rr(SKYRAIN.spin[0], SKYRAIN.spin[1]) * (giant ? 0.35 : 1);
    const T = SKYRAIN.terminal;
    f.term = kind === K_CAR ? T.cars : kind === K_COW ? T.cows : kind === K_PIANO ? T.pianos : T.barrels;
    f.contactY = g + HALF_H[kind];
    f.landX = x;
    f.landZ = z;
    f.checkT = Math.random() * 0.25;
    f.water = false;
    f.slot = -1;
    f.whistled = false;
    f.mooT = rr(0.3, 2.5);
    f.bounces = 0;
    f.restT = -1;
    if (kind === K_CAR) {
      const fleet = this.ctx.fleet;
      let def = null;
      if (giant) def = fleet?.def('decker') ?? fleet?.def('bus') ?? null;
      for (let tries = 0; !def && fleet && tries < 4; tries++) def = fleet.def(CAR_IDS[Math.floor(Math.random() * CAR_IDS.length)]);
      if (!fleet || !def) {
        f.on = false;
        return null;
      }
      if (giant) f.scale = 4;
      f.defId = def.id;
      const pal = def.body.palette;
      f.colorHex = String(pal[Math.floor(Math.random() * pal.length) % pal.length] ?? '#d0d0d0');
      f.color.set(f.colorHex);
      f.seed = (Math.random() * 2 ** 31) | 0;
      _m.compose(f.p, f.q, _s.setScalar(f.scale));
      f.slot = fleet.batch(def.id).add(_m, f.color, Math.random());
    } else if (giant) {
      f.scale = kind === K_COW ? 8 : kind === K_PIANO ? 6 : 4.5;
    }
    if (giant) f.contactY = g + HALF_H[kind] * f.scale;
    this.st.spawned++;
    return f;
  }

  private spawnFinale(kind: number, cx: number, cz: number): boolean {
    const f = this.spawnFaller(kind, cx, cz, true);
    if (!f) return false;
    this.st.finales++;
    this.ctx.events.emit('toast', { text: `⚠️ ${FINALE_NAME[kind]} incoming!`, ms: 2600 });
    return true;
  }

  private releaseFaller(f: Faller): void {
    if (f.kind === K_CAR && f.slot >= 0) {
      try {
        this.ctx.fleet?.batch(f.defId).remove(f.slot);
      } catch {
        /* the fleet went away */
      }
    }
    f.slot = -1;
    f.on = false;
  }

  private clearFallers(): void {
    for (const f of this.fallers) if (f.on) this.releaseFaller(f);
  }

  private onReset(): void {
    this.stop(true);
    this.clearFallers();
  }

  private shift(dx: number, dz: number): void {
    for (const f of this.fallers) {
      if (!f.on) continue;
      f.p.x -= dx;
      f.p.z -= dz;
      f.landX -= dx;
      f.landZ -= dz;
    }
    const r = this.rain;
    if (r) {
      r.cx -= dx;
      r.cz -= dz;
    }
    this.me.x -= dx;
    this.me.z -= dz;
  }

  // ─────────────────────────────── the fall ───────────────────────────────
  private tickFallers(dt: number): void {
    const { ctx } = this;
    const gr = SKYRAIN.gravity;
    const cam = ctx.engine.camera.position;
    this.whistleT -= dt;
    this.mooGap -= dt;
    let whistleBest: Faller | null = null;
    let whistleD = 45;
    for (const f of this.fallers) {
      if (!f.on) continue;
      f.age += dt;
      if (f.restT >= 0) {
        this.tickGiantRest(f, dt);
        continue;
      }
      // gravity + quadratic drag (exactly terminal at f.term)
      f.v.y -= gr * dt;
      const sp = f.v.length();
      if (sp > 1e-3) {
        const k = Math.min(0.5, (gr * (sp / f.term) * (sp / f.term) * dt) / sp);
        f.v.multiplyScalar(1 - k);
      }
      f.p.addScaledVector(f.v, dt);
      _q.setFromAxisAngle(f.ax, f.rate * dt);
      f.q.premultiply(_q);
      // predicted contact (staggered 4 Hz)
      f.checkT -= dt;
      if (f.checkT <= 0) {
        f.checkT = 0.25;
        this.predict(f);
      }
      const h = f.p.y - f.contactY;
      // whistles + moos
      if (!f.whistled && this.whistleT <= 0 && h > 40) {
        const d = Math.sqrt((f.landX - cam.x) ** 2 + (f.landZ - cam.z) ** 2);
        if (d < whistleD) {
          whistleD = d;
          whistleBest = f;
        }
      }
      if (f.kind === K_COW) {
        f.mooT -= dt;
        if (f.mooT <= 0) {
          f.mooT = rr(2.5, 4.5);
          const d = f.p.distanceTo(cam);
          if (d < 160 && this.mooGap <= 0) {
            this.mooGap = 0.8;
            this.sound.moo(Math.pow(1 - d / 160, 1.3), 1 + clamp01(-f.v.y / 60) * 0.25);
          }
        }
      }
      // contact
      const handable = !f.giant || f.kind === K_CAR;
      if (handable && f.kind !== K_PIANO && h <= SKYRAIN.handoffAgl * (f.giant ? 2 : 1)) {
        this.handOff(f);
        continue;
      }
      if (h <= 0) this.impactAnalytic(f);
      else if (f.age > 40) this.releaseFaller(f); // safety: fell through the world
    }
    if (whistleBest) {
      const f = whistleBest;
      f.whistled = true;
      this.whistleT = 0.45;
      const tl = (f.p.y - f.contactY) / Math.max(10, (-f.v.y + f.term) * 0.5);
      if (tl < 5) this.sound.whistle(tl, Math.pow(1 - whistleD / 45, 0.7));
      else f.whistled = false;
    }
  }

  private predict(f: Faller): void {
    const { ctx } = this;
    const h0 = f.p.y - f.contactY;
    const vs = Math.max(10, (-f.v.y + f.term) * 0.5);
    const tl = Math.max(0, h0) / vs;
    const lx = f.p.x + f.v.x * tl, lz = f.p.z + f.v.z * tl;
    const half = HALF_H[f.kind] * f.scale;
    let cy = this.groundAt(lx, lz) + half;
    let x = lx, z = lz;
    // close: a ray along the fall finds roofs, decks, cars (and the player's roof: bullseye)
    if (h0 < 170) {
      const ray = this.rayObj();
      const sp = f.v.length() || 1;
      ray.origin.x = f.p.x;
      ray.origin.y = f.p.y - half;
      ray.origin.z = f.p.z;
      ray.dir.x = f.v.x / sp;
      ray.dir.y = f.v.y / sp;
      ray.dir.z = f.v.z / sp;
      const max = h0 * 1.6 + 30;
      const hit = ctx.physics.world.castRay(ray, max, true, undefined, groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC), undefined, undefined);
      if (hit) {
        const t = hit.timeOfImpact;
        x = ray.origin.x + ray.dir.x * t;
        z = ray.origin.z + ray.dir.z * t;
        cy = ray.origin.y + ray.dir.y * t + half;
      }
      f.water = !hit && ctx.world.isDeepWater(x, z);
    }
    f.landX = x;
    f.landZ = z;
    f.contactY = cy;
  }

  private rayObj(): RAPIER.Ray {
    if (!this.ray) this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    return this.ray;
  }

  /** Hand-off to the owner's real thing (V01 car / C05 cow / X04 barrel). */
  private handOff(f: Faller): void {
    const { ctx } = this;
    const speed = f.v.length();
    const cap = SKYRAIN.handoffMaxSpeed;
    _v.copy(f.v);
    if (speed > cap) _v.multiplyScalar(cap / speed);
    const rec: Landed = { kind: f.kind, giant: f.giant, t: 0, car: null, other: null, herdId: -1, contactY: f.contactY, speed: Math.min(f.term, Math.sqrt(speed * speed + 2 * SKYRAIN.gravity * Math.max(0, f.p.y - f.contactY))), impactDone: false };
    if (f.kind === K_CAR) {
      const fleet = ctx.fleet;
      const defId = f.defId;
      this.releaseFaller(f); // its batch slot goes; the record stays readable until the next spawn
      const hnd = fleet?.spawn(defId, { position: f.p, yaw: 0 }, { velocity: _v, rotation: f.q, color: f.colorHex, seed: f.seed, scale: f.scale, ai: 'none' }) ?? null;
      if (hnd) {
        const b = hnd.body;
        if (b) {
          b.enableCcd(true);
          b.setAngvel({ x: f.ax.x * f.rate, y: f.ax.y * f.rate, z: f.ax.z * f.rate }, true);
        }
        rec.car = hnd;
      } else rec.impactDone = true;
    } else if (f.kind === K_COW) {
      const H = (ctx.features.animals as unknown as { herdsSys?: Herds | null } | undefined)?.herdsSys ?? null;
      const h = H?.add({ species: 'cow', count: 1, center: f.p, owner: 'skyrain', seed: (Math.random() * 1e9) | 0 }) ?? null;
      if (H && h && h.members.length) {
        const i = h.members[0];
        H.x[i] = f.p.x;
        H.y[i] = f.p.y - HALF_H[K_COW];
        H.z[i] = f.p.z;
        _e.setFromQuaternion(f.q, 'YXZ');
        H.yaw[i] = _e.y;
        H.launchOne(i, _v.x, _v.y, _v.z);
        rec.herdId = h.id;
      }
      rec.impactDone = true;
      this.releaseFaller(f);
    } else {
      // barrels: X04's sky barrel goes off where it lands
      const def = registry.spawnable('explosives.barrel');
      _e.setFromQuaternion(f.q, 'YXZ');
      let hnd: SpawnHandle | null = null;
      try {
        hnd = def?.spawn({ position: f.p.clone(), yaw: _e.y, velocity: _v.clone(), how: 'sky' }, ctx) ?? null;
      } catch {
        hnd = null;
      }
      rec.other = hnd;
      rec.impactDone = true;
      this.st.blasts++;
      this.releaseFaller(f);
    }
    this.st.handed++;
    this.landed.push(rec);
  }

  /** Pianos (always), the giant cow / piano / fuel tank: the analytic contact is the impact. */
  private impactAnalytic(f: Faller): void {
    const { ctx } = this;
    const half = HALF_H[f.kind] * f.scale;
    _ip.set(f.p.x, f.contactY - half, f.p.z);
    const speed = f.v.length();
    if (f.water) {
      ctx.fx.splash?.({ position: _ip.clone(), velocity: f.v.clone(), size: 2 * f.scale });
      this.releaseFaller(f);
      return;
    }
    if (f.giant && f.kind === K_COW) {
      this.giantBounce(f, speed);
      return;
    }
    this.hitDamage(_ip, f.kind, speed, f.scale, f.giant);
    if (f.kind === K_PIANO) this.breakPiano(f, _ip, speed);
    else if (f.kind === K_BARREL) {
      ctx.fx.blast?.({ position: _ip.clone().setY(_ip.y + (f.giant ? 4 : 0.8)), tier: f.giant ? 'huge' : 'small', source: 'skyrain' });
      this.st.blasts++;
    }
    if (f.giant) this.finaleMoment(_ip, f.kind);
    this.checkBullseye(_ip, f.kind);
    this.releaseFaller(f);
    this.st.landedTotal++;
  }

  private hitDamage(p: THREE.Vector3, kind: number, speed: number, scale: number, giant: boolean): void {
    const m = MASS[kind] * scale * scale * scale;
    const dmg = Math.min(SKYRAIN.dmgMax * (giant ? 4 : 1), (0.5 * m * speed * speed) / Math.max(1, SKYRAIN.dmgDiv));
    this.ctx.damage?.apply({
      position: p.clone(), radius: (giant ? 4 : 1.6) * Math.max(1, SIZE[kind] * 0.6) * (giant ? scale * 0.5 : 1), impulse: Math.min(60, (m * speed) / 4000),
      kind: giant ? 'crush' : 'impact', source: 'skyrain', damage: dmg, falloff: 'smooth', push: giant,
    });
  }

  private breakPiano(f: Faller, p: THREE.Vector3, speed: number): void {
    const { ctx } = this;
    const S = f.scale;
    const deb = ctx.damage?.debris;
    const cam = ctx.engine.camera.position;
    const d = p.distanceTo(cam);
    this.sound.klang(Math.pow(clamp01(1 - d / (f.giant ? 900 : 260)), 1.2), f.giant);
    this.st.pianos++;
    ctx.fx.dust(_hp.copy(p).setY(p.y + 0.5), f.giant ? 6 : 1.4, 0xd8cfc0);
    ctx.fx.sparks(_hp, UPV, f.giant ? 2 : 0.6);
    if (d < 60 * S) ctx.cameraRig.shake(Math.min(1, (f.giant ? 1.2 : 0.35) * (1 - d / (60 * S))), f.giant ? 0.9 : 0.3);
    if (!deb) return;
    const k = Math.min(1, speed / 60);
    // 10–14 pieces: lid, legs, key rows, case chunks, the music desk
    const n = 10 + Math.floor(Math.random() * 5);
    for (let i = 0; i < n; i++) {
      let look: 'wood' | 'paint' = 'wood';
      let color = 0x0d0d10;
      let shape: 'box' | 'slab' | 'wedge' | 'cylinder' = 'box';
      if (i === 0) _half.set(0.72, 0.02, 0.95); // the lid
      else if (i <= 3) {
        _half.set(0.07, 0.32, 0.07); // legs
        shape = 'cylinder';
      } else if (i <= 5) {
        _half.set(0.72, 0.035, 0.1); // key rows
        look = 'paint';
        color = i === 4 ? 0xf4f1e8 : 0x15151a;
      } else if (i === 6) _half.set(0.45, 0.15, 0.01); // music desk
      else {
        _half.set(rr(0.2, 0.45), rr(0.08, 0.16), rr(0.2, 0.5)); // case chunks
        shape = Math.random() < 0.5 ? 'wedge' : 'slab';
      }
      _half.multiplyScalar(S);
      _e.set(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28);
      _hq.setFromEuler(_e);
      const a = Math.random() * Math.PI * 2;
      const out = (4 + Math.random() * 10) * (0.5 + k) * Math.sqrt(S);
      _v2.set(Math.cos(a) * out, (5 + Math.random() * 9) * (0.6 + k) * Math.sqrt(S), Math.sin(a) * out);
      _ang.set(rr(-12, 12), rr(-12, 12), rr(-12, 12));
      _hp.set(p.x + Math.cos(a) * 0.5 * S, p.y + (0.4 + Math.random() * 0.6) * S, p.z + Math.sin(a) * 0.5 * S);
      deb.spawn({ position: _hp, quaternion: _hq, half: _half, shape, look, color, velocity: _v2, angular: _ang, mass: 15 * S * S, life: 25, collide: 'full', settle: 'fade' });
    }
    // splinters + a spray of loose keys
    _v2.set(0, 4, 0);
    deb.burst(_hp.copy(p).setY(p.y + 0.6 * S), { count: 10, size: 0.12 * S, look: 'wood', color: 0x111111, velocity: _v2, speed: 9 * Math.sqrt(S) });
    deb.burst(_hp, { count: 8, size: 0.09 * S, look: 'paint', color: 0xf4f1e8, velocity: _v2, speed: 7 * Math.sqrt(S) });
  }

  /** The 20 m inflatable cow: three rubbery bounces, then it rests, then it deflates. */
  private giantBounce(f: Faller, speed: number): void {
    const { ctx } = this;
    _ip.set(f.p.x, f.contactY - HALF_H[K_COW] * f.scale, f.p.z);
    const cam = ctx.engine.camera.position;
    const d = _ip.distanceTo(cam);
    this.sound.boing(clamp01(1 - d / 700));
    ctx.fx.dust(_ip, 5, 0xd8cfc0);
    if (d < 200) ctx.cameraRig.shake(Math.min(1, 1 - d / 200), 0.6);
    this.hitDamage(_ip, K_COW, speed * 0.5, f.scale * 0.5, true);
    ctx.physics.applyRadialImpulse(_ip, 24, f.bounces === 0 ? 9 : 6, G.PARKED | G.PROP | G.DEBRIS | G.NPC | G.PLAYER, 0.9);
    if (f.bounces === 0) {
      this.finaleMoment(_ip, K_COW);
      this.checkBullseye(_ip, K_COW);
    }
    f.bounces++;
    f.p.y = f.contactY;
    if (f.bounces >= 3 || speed < 6) {
      f.v.set(0, 0, 0);
      f.restT = 0;
      _e.setFromQuaternion(f.q, 'YXZ');
      f.q.setFromAxisAngle(UPV, _e.y); // lands upright-ish: it is an inflatable
      return;
    }
    f.v.y = Math.abs(f.v.y) * 0.55;
    f.v.x = f.v.x * 0.6 + rr(-4, 4);
    f.v.z = f.v.z * 0.6 + rr(-4, 4);
    f.rate *= 0.6;
  }

  private tickGiantRest(f: Faller, dt: number): void {
    f.restT += dt;
    // wobble, then a slow sad deflate
    if (f.restT > 7) {
      const k = clamp01((f.restT - 7) / 2.5);
      f.scale = 8 * (1 - 0.85 * k);
      f.p.y = f.contactY - HALF_H[K_COW] * 8 + HALF_H[K_COW] * f.scale;
      _q.setFromAxisAngle(f.ax, Math.sin(f.restT * 9) * 0.03);
      f.q.multiply(_q);
      if (k >= 1) this.releaseFaller(f);
    }
  }

  private finaleMoment(p: THREE.Vector3, kind: number): void {
    const pos = p.clone();
    this.ctx.events.emit('bigMoment', { position: pos, score: 2.2, kind: 'skyrain.finale', radius: 40 });
    this.ctx.events.emit('skyrain.finale', { kind: KIND_NAME[kind], position: pos });
  }

  private checkBullseye(p: THREE.Vector3, kind: number): void {
    if (!this.carMode) return;
    const dx = p.x - this.me.x, dz = p.z - this.me.z, dy = p.y - this.me.y;
    if (dx * dx + dz * dz > 3.2 * 3.2 || dy < -1 || dy > 5) return;
    const { ctx } = this;
    this.st.bullseyes++;
    const pos = p.clone();
    ctx.events.emit('toast', { text: `🎯 BULLSEYE! A ${KIND_NAME[kind].slice(0, -1)} on your roof`, ms: 2400 });
    ctx.events.emit('skyrain.bullseye', { kind: KIND_NAME[kind], position: pos });
    ctx.director?.cut?.(pos, { kind: 'witness', radius: 12, seconds: 3 });
    (ctx.features.slowmo as unknown as { hitStop?(s: number): void } | undefined)?.hitStop?.(0.25);
  }

  // ─────────────────────────────── landed things ───────────────────────────────
  private tickLanded(dt: number): void {
    const { ctx } = this;
    const fade = SKYRAIN.fadeAfter;
    for (let i = this.landed.length - 1; i >= 0; i--) {
      const l = this.landed[i];
      l.t += dt;
      if (!l.impactDone && l.car) {
        const c = l.car;
        if (!c.alive) l.impactDone = true;
        else {
          const b = c.body;
          let vy = -99;
          let y = c.position.y;
          if (b) {
            vy = b.linvel(_lv).y;
            y = b.translation(_tp).y;
          }
          if ((l.t > 0.06 && (vy > -6 || y < l.contactY + 1)) || l.t > 2.5) {
            l.impactDone = true;
            this.carImpact(l, c);
          }
        }
      }
      if (l.t >= fade) {
        if (l.car?.alive) l.car.despawn();
        if (l.other?.alive) l.other.despawn();
        if (l.herdId >= 0) {
          const A = ctx.features.animals as unknown as { removeHerd?(id: number): void } | undefined;
          A?.removeHerd?.(l.herdId);
        }
        this.landed.splice(i, 1);
      }
    }
  }

  private carImpact(l: Landed, c: FleetVehicleHandle): void {
    const { ctx } = this;
    this.st.landedTotal++;
    _ip.copy(c.position);
    const S = l.giant ? 4 : 1;
    this.hitDamage(_ip, K_CAR, l.speed, S, l.giant);
    const cam = ctx.engine.camera.position;
    const d = _ip.distanceTo(cam);
    this.sound.crunch(Math.pow(clamp01(1 - d / 260), 1.2));
    ctx.fx.dust(_ip, l.giant ? 5 : 1.2, 0xcfc6b8);
    if (d < 120) ctx.fx.glassShards(_ip, l.giant ? 40 : 12);
    if (d < 40 * S) ctx.cameraRig.shake(Math.min(1, 0.4 * S * (1 - d / (40 * S))), 0.35);
    if (l.giant) {
      ctx.fx.blast?.({ position: _ip.clone().setY(_ip.y + 3), tier: 'huge', source: 'skyrain' });
      ctx.fx.fuelFire?.({ position: _ip.clone(), size: 14, duration: 25, onWater: false });
      this.st.blasts++;
      this.finaleMoment(_ip, K_CAR);
    } else {
      const r = Math.random();
      if (r < SKYRAIN.carBlast) {
        c.explode();
        ctx.fx.blast?.({ position: _ip.clone().setY(_ip.y + 1.2), tier: 'medium', source: 'skyrain' });
        this.st.blasts++;
      } else if (r < SKYRAIN.carBlast + SKYRAIN.carFire) ctx.fx.fuelFire?.({ position: _ip.clone(), size: 3, duration: 14, onWater: false });
    }
    this.checkBullseye(_ip, K_CAR);
  }

  // ─────────────────────────────── drawing ───────────────────────────────
  private draw(): void {
    const sh = this.shadow;
    const dark = this.shadowDark;
    const fleet = this.ctx.fleet;
    const counts = [0, 0, 0, 0];
    const lowQ = this.ctx.quality.level === 'low';
    const showShadows = !!SKYRAIN.shadows;
    let ns = 0;
    for (const f of this.fallers) {
      if (!f.on) continue;
      _m.compose(f.p, f.q, _s.setScalar(f.scale));
      if (f.kind === K_CAR) {
        if (f.slot >= 0 && fleet) fleet.batch(f.defId).set(f.slot, _m);
      } else {
        const mesh = this.meshes[f.kind];
        if (mesh && counts[f.kind] < INST_CAP) mesh.setMatrixAt(counts[f.kind]++, _m);
      }
      if (sh && dark && showShadows && f.restT < 0) {
        const h = f.p.y - f.contactY;
        if (h > 0) {
          const full = Math.max(2.5, SIZE[f.kind] * f.scale * 1.15);
          const k = clamp01(1 - h / 260);
          const size = lowQ ? full : 2 + (full - 2) * k;
          const dk = lowQ ? 0.45 : 0.12 + 0.6 * k * k;
          _hp.set(f.landX, f.contactY - HALF_H[f.kind] * f.scale + 0.06, f.landZ);
          _m.compose(_hp, _q.identity(), _s.set(size, 1, size));
          sh.setMatrixAt(ns, _m);
          dark.setX(ns, dk);
          ns++;
        }
      }
    }
    for (let k = 1; k < 4; k++) {
      const mesh = this.meshes[k];
      if (!mesh) continue;
      if (mesh.count !== counts[k] || counts[k] > 0) {
        mesh.count = counts[k];
        mesh.visible = counts[k] > 0;
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
    if (sh && dark) {
      sh.count = ns;
      sh.visible = ns > 0;
      if (ns > 0) {
        sh.instanceMatrix.needsUpdate = true;
        dark.needsUpdate = true;
      }
    }
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }
}

export const ICON: Record<RainKind, string> = { cars: '🚗', cows: '🐄', pianos: '🎹', barrels: '🛢️', mix: '🌧️' };
export const FINALE_NAME = ['a giant burning double-decker', 'a 20 m inflatable cow', 'a concert grand the size of a house', 'a fuel tank'];
