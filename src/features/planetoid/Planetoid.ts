import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { SurfaceMaterial } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type Handoff, type SpawnHandle } from '../../game/registry';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import type { Pose } from '../../world/types';
import { activeOtherWorld, dropOtherWorlds, registerOtherWorld, suspendEarth, type EarthReturn, type OtherWorld } from '../flatworld/earth';
import { QueryOverride, type FlatAnswers } from '../flatworld/queries';
import type { Dest } from '../teleport/places';
import { PL, PLANETS, type PlanetKind } from './config';
import { Crack } from './Crack';
import { Gravity, type Source } from './Gravity';
import { PLANET_UNIFORMS, planetMaterial } from './mesh';
import { Planet } from './Planet';
import { SECTION_RANK } from '../god/model';
import { MapView } from './MapView';
import { Ring } from './Ring';
import { mapHooks } from '../../ui/map/live';
import { PlanetSound } from './Sound';

const OWNER = 'planetoid';
// T8 hook (ASK-T2-mxrcnaro): the walker / the hero walk the sphere through a duck-typed setUp (null = world up)
type UpTaker = { setUp?(v: THREE.Vector3 | null, g?: number): void } | undefined;
const radialModes = (ctx: GameContext): boolean => !!(ctx.walker as UpTaker)?.setUp && !!(ctx.hero as UpTaker)?.setUp;
const spherical = (ctx: GameContext, mode: string): boolean =>
  (mode === 'foot' && !!(ctx.walker as UpTaker)?.setUp) || (mode === 'hero' && !!(ctx.hero as UpTaker)?.setUp);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _u = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();

/** ctx.features.planetoid (T2-N14). */
export interface PlanetApi {
  readonly active: boolean;
  readonly kind: PlanetKind | null;
  /** Enter (or switch to) a planet through one G02 warp; returns the report ('error: …' on failure). */
  enter(kind: PlanetKind): string;
  /** Back to Earth where you left (G02 warp). */
  leave(): string;
  /** Crack the core (2 s rumble → 12 plates drift apart). */
  crack(): string;
  /** Pull the plates back together (3 s, slam). */
  reform(): string;
  /** Put your vehicle in a circular orbit `alt` m up (filming). */
  orbit(alt?: number): string;
  /** Seed the debris ring with n shards. */
  ring(n?: number): string;
  /** Surface gravity (m/s²) now; a number sets it. */
  gravity(g?: number): string;
  /** The planet centre (LOCAL) into out; null on Earth. */
  centreLocal(out: THREE.Vector3): THREE.Vector3 | null;
  /** Radial "up" of the dominant gravity source at a LOCAL point. */
  surfaceUp(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3;
  readonly sources: readonly Source[];
  json(): Record<string, unknown>;
}

/**
 * T2-N14 · Pocket planets. A god card takes you off Earth onto a tiny planet: Earth is suspended through the SAME code
 * as the flat worlds (`suspendEarth`, one G02 warp, exact return), the world / terrain / highway queries answer from the
 * sphere (QueryOverride), world gravity goes off and every awake body falls toward the centre (Gravity.ts), the camera's
 * up follows the surface (CameraRig.setUpFrame), the car's assists use the radial up (vehicle `setUp`). Orbit assist +
 * orbit line for the player, the moon launcher (Twin), explosions seed the debris ring (Ring.ts), crack / reform
 * (Crack.ts). The planet lives at a FIXED remote spot (PL.ax / az): city-bound systems are far away.
 */
export class Planetoid implements FeatureSystem, PlanetApi, OtherWorld {
  readonly name = OWNER;
  active = false;
  kind: PlanetKind | null = null;
  planet: Planet | null = null;
  readonly grav: Gravity;
  readonly rings: Ring;
  readonly cracker: Crack;
  readonly sound: PlanetSound;
  private q = new QueryOverride();
  private ret: EarthReturn | null = null;
  private skyH: SkyOverrideHandle | null = null;
  private h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private focus = new THREE.Vector3();
  private focusOk = false;
  private up = new THREE.Vector3(0, 1, 0);
  private srcI = 0;
  private pull = 1;
  private orbitT = 0;
  private orbitW = 0;
  orbitingNow = false;
  private orbitMoment = false;
  private launchT = 0;
  /** Seconds since leaving the orbit kicker (> 0 = a fresh launch may capture low). */
  private kickT = 0;
  private mapView: MapView;
  private readonly mapDraw = (g: CanvasRenderingContext2D, W: number, H: number, t: number): boolean => (this.active ? this.mapView.draw(g, W, H, t) : false);
  private altNow = 0;
  private readonly moonC = new THREE.Vector3();
  private offs: (() => void)[] = [];
  /** Parked fleet cars around the ring road (despawned with the planet). */
  private parked: SpawnHandle[] = [];
  private backToCar = false;
  private line: THREE.Line;
  private linePos: Float32Array;
  private warmed = false;
  private toast = (t: string) => this.ctx.events.emit('toast', { text: t.startsWith('error: ') ? t.slice(7) : t, ms: 2200 });
  stats = { enters: 0, leaves: 0, cracks: 0, orbits: 0, launches: 0, last: '' };

  private readonly answers: FlatAnswers = {
    height: (x, z) => this.heightAt(x, z),
    surface: (x, z) => this.surfaceAt(x, z),
    water: () => null,
    grip: () => 1,
    respawn: (yaw) => this.respawnPose(yaw),
    highway: () => false,
  };

  constructor(private ctx: GameContext) {
    this.grav = new Gravity(ctx);
    this.rings = new Ring(ctx);
    this.cracker = new Crack(ctx);
    this.sound = new PlanetSound(ctx);
    const self = this;
    this.mapView = new MapView(ctx, {
      get planet() {
        return self.planet;
      },
      get ringCount() {
        return self.rings.count;
      },
      get ringN() {
        return self.grav.ringN;
      },
      get cracked() {
        return self.cracker.cracked;
      },
    });
    // the orbit line: 96 points of the circle ahead (dashed look via vertex colours)
    const n = 96;
    this.linePos = new Float32Array(n * 3);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.linePos, 3).setUsage(THREE.DynamicDrawUsage));
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const k = (i & 2 ? 0.25 : 1) * (1 - i / n);
      col[i * 3] = 0.6 * k + 0.2;
      col[i * 3 + 1] = 0.95 * k + 0.05;
      col[i * 3 + 2] = 1 * k + 0.1;
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.line = new THREE.Line(g, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false, toneMapped: false }));
    this.line.frustumCulled = false;
    this.line.visible = false;
    this.line.userData.owner = OWNER;
    this.line.userData.noOriginShift = true;
  }

  get sources(): readonly Source[] {
    return this.grav.sources;
  }

  init(): void {
    const { ctx } = this;
    mapHooks.view = this.mapDraw;
    this.offs.push(
      () => {
        if (mapHooks.view === this.mapDraw) mapHooks.view = null;
      },
      registerOtherWorld(this),
      ctx.events.on('originShift', (e) => this.onShift(e.delta.x, e.delta.z)),
      ctx.events.on('explosion', (e) => this.onBlast(e.position, e.radius)),
      ctx.events.on('planeExplosion', (e) => this.onBlast(e.position, e.radius)),
      ctx.events.on('stateChanged', ({ to }) => {
        if (this.active && (to === 'title' || to === 'menu')) {
          this.deactivate(true);
          this.ret = null;
        }
      }),
      // walkers / heroes keep world up (T8's walker has no setUp yet): on a planet you get a car back
      ctx.events.on('modeChanged', ({ mode }) => {
        if (!this.active || mode === 'car' || mode === 'plane' || spherical(ctx, mode) || this.backToCar) return; // T8 hook (ASK-T2-mxrcnaro)
        this.backToCar = true;
        setTimeout(() => {
          this.backToCar = false;
          if (!this.active || ctx.game.mode === 'car' || ctx.game.mode === 'plane' || spherical(ctx, ctx.game.mode)) return;
          void ctx.control.become('car');
          this.toast(radialModes(ctx) ? '🚗 this one rides a car here' : '🚶 walking on planets soon: here is a car');
        }, 400);
      }),
      ctx.events.on('carReset', () => {
        this.orbitT = 0;
        this.orbitingNow = false;
      }),
    );
  }

  // ─────────────────────────────── API ───────────────────────────────
  centreLocal(out: THREE.Vector3): THREE.Vector3 | null {
    return this.planet ? out.copy(this.planet.centre) : null;
  }

  surfaceUp(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return this.grav.upAt(p, out);
  }

  enter(kind: PlanetKind): string {
    const { ctx } = this;
    const def = PLANETS[kind];
    if (!def) return 'error: planet pebble | town | twin';
    if (this.active && kind === this.kind) return `already on ${def.name} ("planet leave" goes back)`;
    const st = ctx.game.state;
    if (st === 'garage' || st === 'boot') return 'error: leave the garage first';
    const tp = ctx.features.teleport;
    if (tp?.busy) return 'error: a teleport is already running';
    const r = this.active ? null : this.captureReturn();
    const other = activeOtherWorld();
    const plane = ctx.game.mode === 'plane';
    const carOrPlane = ctx.game.mode === 'car' || plane || spherical(ctx, ctx.game.mode); // T8 hook (ASK-T2-mxrcnaro)
    const dest: Dest = { id: `planet-${kind}`, name: def.name, icon: def.icon, ax: PL.ax, az: PL.az, blurb: `pocket planet · ${def.blurb}` };
    const swap = this.active;
    const before = () => {
      if (swap && this.active) {
        this.swapPlanet(kind);
        return;
      }
      const carried = other && other.name !== OWNER ? dropOtherWorlds(OWNER) : null;
      this.ret = carried ?? r;
      this.activate(kind);
    };
    if (!tp) {
      ctx.ui.fade(() => {
        before();
        const p = this.planet;
        if (!p) return;
        const step = CONFIG.world.originShiftStep || 128;
        const sx = Math.round(p.centre.x / step) * step, sz = Math.round(p.centre.z / step) * step;
        if (sx || sz) ctx.origin.shift(sx, sz);
        const pose = this.respawnPose(0);
        const h = ctx.control.handoff(this.h);
        h.position.set(pose.position.x, pose.position.y + (plane ? PL.planeAlt : 0), pose.position.z);
        h.grounded = !plane;
        h.agl = plane ? PL.planeAlt : 0;
        ctx.control.place(h);
        ctx.cameraRig.snap();
      });
    } else {
      const rep = tp.go(dest, {
        exact: true,
        heading: r?.heading ?? 0,
        speed: plane ? Math.max(60, r?.speed ?? 80) : Math.min(20, r?.speed ?? 0),
        alt: plane ? PL.planeAlt : 'ground',
        keepFlat: true,
        as: carOrPlane ? undefined : 'car',
        coverTitle: def.name,
        coverText: `Pocket planet · ${def.blurb}`,
        beforeAnchor: before,
      });
      if (rep.startsWith('error')) return rep;
    }
    this.stats.enters++;
    if (!carOrPlane) setTimeout(() => this.toast(radialModes(ctx) ? '🚗 this one rides a car here' : '🚶 walking on planets soon: here is a car'), 1500);
    return `${def.icon} off to ${def.name}: ${def.blurb} ("planet leave" or "earth" goes back)`;
  }

  leave(): string {
    const { ctx } = this;
    if (!this.active) return activeOtherWorld()?.leave() ?? 'already on Earth';
    const tp = ctx.features.teleport;
    if (tp?.busy) return 'error: a teleport is already running';
    const r = this.ret;
    this.stats.leaves++;
    if (!tp) {
      ctx.ui.fade(() => {
        this.deactivate(true);
        this.ret = null;
      });
      return 'back to Earth (no teleport feature: you stay where you are)';
    }
    if (!r) {
      const d = tp.resolve('city');
      if (d) tp.go(d, { beforeAnchor: () => this.deactivate(true) });
      else this.deactivate(true);
      return '🌍 back to Earth (the city)';
    }
    const dest: Dest = { id: 'earth', name: 'Back to Earth', icon: '🌍', ax: r.ax, az: r.az, blurb: 'where you left' };
    const rep = tp.go(dest, {
      exact: true,
      heading: r.heading,
      speed: r.speed,
      alt: r.alt > 0 ? r.alt : 'ground',
      y: r.alt > 0 ? undefined : r.deckY,
      coverText: 'Earth · right where you left',
      beforeAnchor: () => {
        this.deactivate(true);
        this.ret = null;
      },
    });
    if (rep.startsWith('error')) return rep;
    return '🌍 back to Earth, right where you left';
  }

  restoreEarth(): void {
    if (!this.active) return;
    this.deactivate(true);
    this.ret = null;
  }

  dropForSwap(): EarthReturn | null {
    if (!this.active) return null;
    const r = this.ret;
    this.ret = null;
    this.deactivate(false);
    return r;
  }

  reset(): boolean {
    const { ctx } = this;
    if (!this.active || !this.planet) return false;
    this.orbitT = 0;
    this.orbitingNow = false;
    if (ctx.game.mode !== 'plane') return false; // cars / characters: findRespawn = the north pole
    const pose = this.respawnPose(ctx.control.handoff(this.h).yaw);
    const h = this.h;
    h.position.set(pose.position.x, pose.position.y + PL.planeAlt, pose.position.z);
    h.agl = PL.planeAlt;
    h.grounded = false;
    h.yaw = pose.yaw;
    h.pitch = 0;
    const def = registry.playable(ctx.control.active.id);
    const v = Math.max(def?.cruise ?? 80, 50);
    h.velocity.set(Math.sin(pose.yaw) * v, 0, Math.cos(pose.yaw) * v);
    ctx.ui.fade(() => {
      try {
        ctx.fx.clearAll();
        ctx.control.place(h);
        ctx.cameraRig.snap();
      } catch (err) {
        reportError('[planetoid] plane reset failed', err);
      }
    });
    return true;
  }

  crack(): string {
    const p = this.planet;
    if (!p) return 'error: not on a planet ("planet pebble" first)';
    const r = this.cracker.start(p);
    if (this.cracker.phase === 'rumble') {
      this.stats.cracks++;
      this.sound.rumble(PL.crack.rumble);
    }
    return r;
  }

  reform(): string {
    const p = this.planet;
    if (!p) return 'error: not on a planet';
    const r = this.cracker.reform(p);
    if (this.cracker.phase === 'reform') this.sound.pull(PL.crack.reform);
    return r;
  }

  gravity(g?: number): string {
    if (g !== undefined && Number.isFinite(g)) PL.g = Math.max(0, Math.min(60, g));
    return `🪐 surface gravity ${PL.g.toFixed(2)} m/s²${this.planet ? ` · orbit speed at the surface ${Math.round(this.grav.circular(0, this.planet.def.R) * 3.6)} km/h` : ''}`;
  }

  orbit(alt = PL.orbit.alt): string {
    const { ctx } = this;
    const p = this.planet;
    if (!p) return 'error: not on a planet';
    const C = p.centre;
    const hh = ctx.control.handoff(this.h);
    _u.subVectors(hh.position, C);
    if (_u.lengthSq() < 1) _u.set(0, 1, 0);
    _u.normalize();
    const r = p.shape.r(_u.x, _u.y, _u.z) + Math.max(15, alt);
    const pos = _a.copy(C).addScaledVector(_u, r);
    // heading: your forward projected on the tangent plane
    const fwd = _b.set(Math.sin(hh.yaw), 0, Math.cos(hh.yaw));
    if (ctx.game.mode === 'car' && ctx.vehicle.active) fwd.copy(ctx.vehicle.state.forward);
    fwd.addScaledVector(_u, -fwd.dot(_u));
    if (fwd.lengthSq() < 1e-4) fwd.set(1, 0, 0).addScaledVector(_u, -_u.x);
    fwd.normalize();
    const vc = this.grav.circular(0, r);
    const b = ctx.vehicle.chassis;
    if (ctx.game.mode === 'car' && b && b.isEnabled()) {
      const left = _v.crossVectors(_u, fwd).normalize();
      _m.makeBasis(left, _u, fwd);
      _q.setFromRotationMatrix(_m);
      b.setTranslation({ x: pos.x, y: pos.y, z: pos.z }, true);
      b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
      b.setLinvel({ x: fwd.x * vc, y: fwd.y * vc, z: fwd.z * vc }, true);
      b.setAngvel({ x: 0, y: 0, z: 0 }, true);
    } else {
      const h = this.h;
      h.position.copy(pos);
      h.velocity.copy(fwd).multiplyScalar(vc);
      h.grounded = false;
      h.agl = alt;
      h.yaw = Math.atan2(fwd.x, fwd.z);
      h.pitch = 0;
      ctx.control.place(h);
    }
    this.orbitT = 0;
    this.stats.orbits++;
    ctx.cameraRig.snap();
    return `🛰 in orbit ${Math.round(r - p.def.R)} m up at ${Math.round(vc * 3.6)} km/h (S / brake = retro burn to come down)`;
  }

  ring(n = 600): string {
    const p = this.planet;
    if (!p) return 'error: not on a planet';
    const k = 8;
    const R = p.def.R;
    const N = this.grav.ringN;
    _a.copy(Math.abs(N.y) < 0.95 ? _b.set(0, 1, 0) : _b.set(1, 0, 0)).cross(N).normalize();
    _b.crossVectors(N, _a);
    let made = 0;
    for (let i = 0; i < k; i++) {
      const th = (i / k) * Math.PI * 2;
      _u.copy(_a).multiplyScalar(Math.cos(th)).addScaledVector(_b, Math.sin(th)).multiplyScalar(R * (1.25 + 0.25 * Math.random()));
      made += this.rings.seed(_u, Math.ceil(n / k), N, 0.45, 0.3);
    }
    return `💫 ${made} shards orbiting (${this.rings.count} in the ring)`;
  }

  // ─────────────────────────────── the swap ───────────────────────────────
  private captureReturn(): EarthReturn {
    const { ctx } = this;
    const hh = ctx.control.handoff(this.h);
    const o = ctx.origin.offset;
    const heading = ((((Math.PI - hh.yaw) * 180) / Math.PI) % 360 + 360) % 360;
    const speed = Math.sqrt(hh.velocity.x * hh.velocity.x + hh.velocity.z * hh.velocity.z);
    let g = hh.position.y - hh.agl;
    try {
      const gg = ctx.world.groundHeightAt(hh.position.x, hh.position.z);
      if (Number.isFinite(gg)) g = gg;
    } catch {
      /* world */
    }
    const above = Math.max(0, hh.position.y - g);
    const air = !hh.grounded && above > 1.5;
    return {
      ax: hh.position.x + o.x,
      az: hh.position.z + o.z,
      heading,
      speed,
      alt: air ? Math.round(above) : 0,
      deckY: !air && above > 2.5 ? hh.position.y : undefined,
      playable: ctx.control.active.id,
    };
  }

  /** At full cover: Earth goes, the planet comes. */
  private activate(kind: PlanetKind): void {
    const { ctx } = this;
    this.build(kind);
    this.q.install(ctx, this.answers);
    suspendEarth(ctx, true);
    CONFIG.physics.gravityOff = true;
    this.active = true;
    this.kind = kind;
    ctx.events.emit('worldProfile', { profile: 'flat', kind: 'planet', hours: PL.hour, weather: 'clear', fog: 0x15142a, change: 'enter' });
    try {
      this.skyH = ctx.env.pushSkyOverride?.('planetoid.space', 1, 0) ?? null;
    } catch {
      this.skyH = null;
    }
    // the tilt makes no sense on a sphere: level it
    const tilt = ctx.features.tilt as { targetAngle?: number; level?(s?: number): string } | undefined;
    if (tilt && (tilt.targetAngle ?? 0) > 0.5) tilt.level?.(0.3);
    this.sound.hum(true);
    this.menuRank(true);
  }

  /** While on a planet the god menu's World tab leads with Pocket planets. */
  private menuRank(on: boolean): void {
    const w = (SECTION_RANK.world ??= {});
    if (on) w['Pocket planets'] = -2;
    else delete w['Pocket planets'];
  }

  private build(kind: PlanetKind): void {
    const { ctx } = this;
    const def = PLANETS[kind];
    const o = ctx.origin.offset;
    const C = _a.set(PL.ax - o.x, PL.floor + def.R, PL.az - o.z);
    const p = new Planet(ctx, def, C);
    try {
      p.build();
    } catch (err) {
      reportError('[planetoid] planet build failed', err);
    }
    this.planet = p;
    const scene = ctx.engine.scene;
    scene.add(p.root);
    scene.add(this.cracker.core);
    scene.add(this.rings.mesh);
    scene.add(this.line);
    this.rings.reset(def.R, PL.g * this.gScale());
    this.grav.sources.length = 0;
    this.grav.sources.push({ c: p.centre, R: def.R, g: PL.g });
    if (p.moon) {
      this.moonC.copy(p.centre).add(p.moon.off);
      this.grav.sources.push({ c: this.moonC, R: p.moon.shape.R, g: PL.g * PL.moonG });
    }
    this.registerBuildings(p);
    this.parkCars(p);
    this.srcI = 0;
    this.up.set(0, 1, 0);
    this.focusOk = false;
    this.orbitT = 0;
    this.orbitW = 0;
    this.pull = 1;
    this.stats.last = `${def.name}: ${p.plates.length} plates, ${p.buildings.length} buildings, ${Math.round(p.tris / 1000)}k triangles`;
  }

  private gScale(): number {
    const ps = (this.ctx.features as { physicsSliders?: { values?: { gravity?: number } } }).physicsSliders;
    const v = ps?.values?.gravity;
    return typeof v === 'number' && Number.isFinite(v) ? v : 1;
  }

  /** D01: each building is a destructible (sphere); destroyed = debris that falls to the core. */
  private registerBuildings(p: Planet): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    for (let i = 0; i < p.buildings.length; i++) {
      const b = p.buildings[i];
      try {
        b.dmg = dmg.register({
          kind: 'building',
          material: 'concrete',
          center: _v.copy(b.c).add(p.centre),
          radius: Math.max(b.half.x, b.half.y, b.half.z),
          hp: 500 + b.half.y * 80,
          colliders: b.collider ? [b.collider.handle] : undefined,
          height: b.half.y * 2,
          onHit: () => {},
          onDestroyed: () => {
            if (this.planet === p) this.cracker.breakBuilding(p, i);
          },
          onRestore: () => {
            if (this.planet === p) p.restoreBuilding(i);
          },
        });
      } catch (err) {
        reportError('[planetoid] building register failed', err);
        break;
      }
    }
  }

  /** V01 fleet cars parked along the equator ring road (both shoulders, clear of the kickers), posed radially. */
  private parkCars(p: Planet): void {
    const { ctx } = this;
    const def = registry.spawnable('fleet.random');
    const n = ctx.quality.isMobile ? Math.ceil(p.def.cars / 2) : p.def.cars;
    if (!def || n <= 0) return;
    const R = p.def.R;
    const off = (PL.roadW - 2.6) / R;
    for (let i = 0; i < n; i++) {
      const t = ((i + 0.5) / n) * Math.PI * 2 + Math.sin(i * 12.9898) * 0.08;
      let clear = true;
      for (const k of p.kickers) {
        const da = ((((Math.atan2(k.up.x, k.up.z) - t) % (Math.PI * 2)) + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
        if (Math.abs(k.up.y) < 0.2 && Math.abs(da) < 0.12) clear = false;
      }
      if (!clear) continue;
      const side = i & 1 ? 1 : -1;
      Planet.circle(0, t, _u, _b); // up, road tangent
      const s = _v.crossVectors(_b, _u).normalize();
      _u.addScaledVector(s, side * off).normalize();
      const fwd = _b.multiplyScalar(side); // drive on the right: each shoulder faces its own way
      fwd.addScaledVector(_u, -fwd.dot(_u)).normalize();
      const left = _v.crossVectors(_u, fwd).normalize();
      _m.makeBasis(left, _u, fwd);
      _q.setFromRotationMatrix(_m);
      const pos = _a.copy(p.centre).addScaledVector(_u, R + 0.1);
      try {
        const h = def.spawn({ position: pos.clone(), yaw: 0, how: 'command' }, ctx) as (SpawnHandle & { setPose?(p: THREE.Vector3, q: THREE.Quaternion): void }) | null;
        if (!h) continue;
        h.setPose?.(pos, _q);
        this.parked.push(h);
      } catch (err) {
        reportError('[planetoid] parked car failed', err);
        break;
      }
    }
  }

  private swapPlanet(kind: PlanetKind): void {
    this.teardown();
    this.build(kind);
    this.kind = kind;
    this.ctx.events.emit('worldProfile', { profile: 'flat', kind: 'planet', hours: PL.hour, weather: 'clear', fog: 0x15142a, change: 'kind' });
  }

  private teardown(): void {
    const { ctx } = this;
    for (const h of this.parked) {
      try {
        if (h.alive) h.despawn();
      } catch {
        /* fleet gone */
      }
    }
    this.parked.length = 0;
    this.cracker.reset(this.planet);
    this.planet?.dispose();
    this.planet = null;
    this.rings.clear();
    this.grav.clear();
    this.grav.sources.length = 0;
    this.cracker.core.removeFromParent();
    this.rings.mesh.removeFromParent();
    this.line.removeFromParent();
    this.line.visible = false;
    ctx.cameraRig.setUpFrame?.(OWNER, null);
    (ctx.vehicle as { setUp?(v: THREE.Vector3 | null): void }).setUp?.(null);
    (ctx.walker as UpTaker)?.setUp?.(null); // T8 hook (ASK-T2-mxrcnaro)
    (ctx.hero as UpTaker)?.setUp?.(null);
  }

  /** Earth comes back (at full cover); `resume` false = another world takes over in the same warp. */
  private deactivate(resume: boolean): void {
    const { ctx } = this;
    if (!this.active) return;
    this.active = false;
    this.teardown();
    this.q.restore();
    CONFIG.physics.gravityOff = false;
    try {
      ctx.env.releaseSkyOverride?.(this.skyH, 0);
    } catch {
      /* env */
    }
    this.skyH = null;
    this.sound.hum(false);
    this.menuRank(false);
    if (resume) {
      const hours = suspendEarth(ctx, false);
      ctx.events.emit('worldProfile', { profile: 'earth', hours, change: 'leave' });
    }
    this.kind = null;
  }

  // ─────────────────────────────── queries ───────────────────────────────
  /**
   * groundHeightAt: the TOP of the sphere where the vertical through (x, z) hits it. A player on the lower half gets
   * −1e4 (no "ground above you" for checks that ask "am I below the ground?"); far away (arrival) = the top.
   */
  private heightAt(x: number, z: number): number {
    const p = this.planet;
    if (!p) return -1e4;
    let best = -1e4;
    const f = this.focus;
    const C = p.centre;
    const R = p.def.R;
    const nearP = this.focusOk && f.distanceToSquared(C) < 6.25 * R * R;
    const m = p.moon;
    const nearM = !!m && this.focusOk && f.distanceToSquared(this.moonC) < 6.25 * m.shape.R * m.shape.R;
    if (!nearM && (!nearP || f.y > C.y - 0.15 * R)) {
      const y = p.shape.topY(x - C.x, z - C.z);
      if (y === y) best = C.y + y;
    }
    if (m && (nearM || !nearP) && (!nearM || f.y > this.moonC.y - 0.15 * m.shape.R)) {
      const y = m.shape.topY(x - this.moonC.x, z - this.moonC.z);
      if (y === y) best = Math.max(best, this.moonC.y + y);
    }
    return best;
  }

  private surfaceAt(x: number, z: number): SurfaceMaterial {
    const p = this.planet;
    if (!p) return 'grass';
    const C = p.centre;
    const dx = x - C.x, dz = z - C.z;
    const y = p.shape.topY(dx, dz);
    if (!(y === y)) return 'grass';
    const r = Math.sqrt(dx * dx + y * y + dz * dz);
    const ux = dx / r, uy = y / r, uz = dz / r;
    if (p.shape.road(ux, uy, uz) > 0.5) return 'asphalt';
    if (p.shape.lakeW(ux, uy, uz) > 0.05) return 'sand';
    return 'grass';
  }

  /** North pole (on its plate, wherever the crack moved it). */
  private respawnPose(yaw: number): Pose {
    const p = this.planet;
    if (!p) return { position: { x: 0, y: 0, z: 0 }, yaw };
    const r = p.shape.r(0, 1, 0);
    _v.set(0, r, 0);
    const pl = p.plates[p.plateOf(0, 1, 0)];
    if (pl) _v.applyQuaternion(pl.q).add(pl.off);
    _v.add(p.centre);
    return { position: { x: _v.x, y: _v.y, z: _v.z }, yaw };
  }

  // ─────────────────────────────── events ───────────────────────────────
  private onShift(dx: number, dz: number): void {
    const p = this.planet;
    if (!p) return;
    p.shift(dx, dz); // sources[0].c IS p.centre
    this.moonC.x -= dx;
    this.moonC.z -= dz;
    this.focus.x -= dx;
    this.focus.z -= dz;
  }

  private onBlast(pos: THREE.Vector3, radius: number): void {
    const p = this.planet;
    if (!this.active || !p || !pos || !(radius > 0)) return;
    const R = p.def.R;
    const d2 = pos.distanceToSquared(p.centre);
    if (d2 > 9 * R * R) return;
    const n = Math.min(260, Math.round(radius * 16));
    if (n < 6) return;
    _a.subVectors(pos, p.centre);
    this.rings.seed(_a, n, this.grav.ringN, 0.3 + Math.min(0.5, radius / 60), 0.7);
  }

  // ─────────────────────────────── per step / frame ───────────────────────────────
  fixedUpdate(dt: number): void {
    const p = this.planet;
    if (!this.active || !p) return;
    if (p.moon) this.moonC.copy(p.centre).add(p.moon.off);
    const s0 = this.grav.sources[0];
    if (s0) s0.g = PL.g;
    const s1 = this.grav.sources[1];
    if (s1) s1.g = PL.g * PL.moonG;
    try {
      this.cracker.fixedUpdate(dt, p);
    } catch (err) {
      reportError('[planetoid] crack step failed', err);
      this.cracker.reset(p);
    }
    const ch = this.ctx.game.mode === 'car' ? this.ctx.vehicle.chassis : null;
    this.grav.playerHandle = ch ? ch.handle : -1;
    this.grav.step(dt);
    if (ch) {
      this.orbitAssist(dt, p);
      this.launcher(dt, p);
    } else this.orbitingNow = false;
  }

  private readonly tv = new THREE.Vector3();
  private readonly lv = new THREE.Vector3();

  /**
   * The orbit assist. Captured when airborne at 0.7–1.5 × the circular speed and either already high (> 12 m) or just
   * off the orbit kicker; then the tangential speed eases to circular and the climb rate to a safe orbit altitude
   * (PL.orbit.alt), cancelling drag / glide, for `holdS` s. Brake = retro burn (shed speed, the assist lets go).
   */
  private orbitAssist(dt: number, p: Planet): void {
    const { ctx } = this;
    const b = ctx.vehicle.chassis;
    const O = PL.orbit;
    if (!b || !b.isEnabled() || ctx.vehicle.state.exploded) {
      this.orbitingNow = false;
      return;
    }
    const t = b.translation(this.tv);
    const C = p.centre;
    const dx = t.x - C.x, dy = t.y - C.y, dz = t.z - C.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d < 1) return;
    const ux = dx / d, uy = dy / d, uz = dz / d;
    const alt = d - p.shape.r(ux, uy, uz);
    this.altNow = alt;
    const air = !!ctx.vehicle.state.airborne;
    // just left the orbit kicker?
    this.kickT = Math.max(0, this.kickT - dt);
    for (const k of p.kickers) {
      if (k.kind !== 'orbit') continue;
      const lx = C.x + k.lip.x - t.x, ly = C.y + k.lip.y - t.y, lz = C.z + k.lip.z - t.z;
      if (lx * lx + ly * ly + lz * lz < 16 * 16) this.kickT = 1.5;
    }
    const v = b.linvel(this.lv);
    const vr = v.x * ux + v.y * uy + v.z * uz;
    const tx = v.x - ux * vr, ty = v.y - uy * vr, tz = v.z - uz * vr;
    const vt = Math.sqrt(tx * tx + ty * ty + tz * tz);
    const vc = this.grav.circular(0, d);
    if (!air || alt < 2) this.orbitT = 0;
    const lo = this.kickT > 0 ? 0.75 : 0.7;
    const capture =
      air && vt > 1 && this.srcI === 0 && this.orbitT < O.holdS && vt > lo * vc && vt < 1.5 * vc && (this.orbitingNow || alt > 12 || this.kickT > 0);
    if (!capture) {
      this.orbitingNow = false;
      if (!air) this.orbitMoment = false;
      return;
    }
    this.orbitingNow = true;
    this.orbitT += dt;
    if (!this.orbitMoment) {
      this.orbitMoment = true;
      this.stats.orbits++;
      ctx.game.slowMo(0.4, 1.6);
      ctx.events.emit('bigMoment', { position: new THREE.Vector3(t.x, t.y, t.z), score: 2, kind: 'planetoid.orbit', radius: 30 });
      this.toast('🛰 ORBIT! (S / brake = retro burn to come down)');
      this.sound.whoosh();
    }
    let kt: number;
    let nr: number;
    if (ctx.input.state.brake > 0.3) {
      // retro burn: shed tangential speed, the assist lets go until you land
      kt = Math.max(0, 1 - (O.retro * dt) / vt);
      nr = vr;
      this.orbitT = O.holdS;
    } else {
      const k = Math.min(1, O.k * dt);
      kt = 1 + (vc / vt - 1) * k;
      const want = Math.max(-6, Math.min(14, (O.alt - alt) * 0.4));
      nr = vr + (want - vr) * Math.min(1, 2 * dt);
    }
    b.setLinvel({ x: tx * kt + ux * nr, y: ty * kt + uy * nr, z: tz * kt + uz * nr }, true);
  }

  /** Twin: leaving the launcher fast = the "space cannon" (velocity set to a computed shot that lands on the moon). */
  private launcher(dt: number, p: Planet): void {
    if (this.launchT > 0) {
      this.launchT -= dt;
      return;
    }
    const m = p.moon;
    if (!m) return;
    const { ctx } = this;
    const b = ctx.vehicle.chassis;
    if (!b || !b.isEnabled()) return;
    const k = p.kickers.find((x) => x.kind === 'launcher');
    if (!k) return;
    const t = b.translation(this.tv);
    _a.copy(k.lip).add(p.centre);
    if (_a.distanceToSquared(this.tv.set(t.x, t.y, t.z)) > 15 * 15) return;
    const v = b.linvel(this.lv);
    const along = v.x * k.fwd.x + v.y * k.fwd.y + v.z * k.fwd.z;
    if (along < PL.launcher.minKmh / 3.6) return;
    this.launchT = 4;
    const shot = this.aimShot(this.tv, Math.max(PL.launcher.speed, along));
    if (!shot) return;
    b.setLinvel({ x: shot.x, y: shot.y, z: shot.z }, true);
    this.stats.launches++;
    ctx.game.slowMo(0.35, 1.4);
    ctx.events.emit('bigMoment', { position: this.tv.clone(), score: 2.2, kind: 'planetoid.launch', radius: 40 });
    this.toast('🚀 TO THE MOON!');
    this.sound.whoosh();
  }

  /** A velocity from p0 that reaches the moon (shooting over elevation × speed, both gravities). Null = none. */
  private aimShot(p0: THREE.Vector3, speed: number): THREE.Vector3 | null {
    const p = this.planet;
    const m = p?.moon;
    if (!p || !m) return null;
    const C = p.centre;
    const M = this.moonC;
    const up0 = _u.subVectors(p0, C).normalize();
    const hz = _b.subVectors(M, p0);
    hz.addScaledVector(up0, -hz.dot(up0)).normalize();
    const rM = m.shape.R + 4;
    let best: THREE.Vector3 | null = null;
    let bestMiss = Infinity;
    const pos = new THREE.Vector3();
    const vel = new THREE.Vector3();
    const acc = new THREE.Vector3();
    for (const sk of [1, 1.12, 1.25, 1.4]) {
      const sp = speed * sk;
      for (let deg = 8; deg <= 88; deg += 2) {
        const th = (deg * Math.PI) / 180;
        vel.copy(hz).multiplyScalar(Math.cos(th) * sp).addScaledVector(up0, Math.sin(th) * sp);
        const v0 = vel.clone();
        pos.copy(p0);
        let miss = Infinity;
        for (let i = 0; i < 1400; i++) {
          this.grav.accel(pos, acc);
          vel.addScaledVector(acc, 0.05);
          pos.addScaledVector(vel, 0.05);
          const dm = pos.distanceTo(M) - rM;
          if (dm < miss) miss = dm;
          if (dm < 0 || pos.distanceToSquared(C) < p.def.R * p.def.R) break;
        }
        if (miss < bestMiss) {
          bestMiss = miss;
          best = v0;
        }
        if (miss <= 0) return v0;
      }
    }
    return best;
  }

  update(dt: number, alpha: number): void {
    const p = this.planet;
    if (!this.active || !p) return;
    const { ctx } = this;
    const hh = ctx.control.handoff(this.h);
    this.focus.copy(hh.position);
    this.focusOk = true;
    p.pose(alpha);
    p.flushDirty();
    this.cracker.update(dt, p);
    this.rings.update(dt, p.centre);
    this.upFrame(dt, p);
    this.orbitLine(p);
  }

  /** The camera's / car's up: radial from the dominant source (held beyond 2.5 R), the orbit pull-back. */
  private upFrame(dt: number, p: Planet): void {
    const { ctx } = this;
    const i = this.grav.accel(this.focus, _a);
    const gHere = _a.length(); // T8 hook (ASK-T2-mxrcnaro): the local pull for the walker / hero
    const s = this.grav.sources[i] ?? this.grav.sources[0];
    if (!s) return;
    _v.subVectors(this.focus, s.c);
    const d = _v.length();
    if (i !== this.srcI && i >= 0) {
      this.srcI = i;
      ctx.cameraRig.snap(); // another centre: no blend across the two frames
    }
    if (d > 1 && d < s.R * 2.5) this.up.copy(_v).divideScalar(d);
    const O = PL.cam;
    const alt = d - s.R;
    const air = alt > O.pullAlt;
    this.orbitW += ((this.orbitingNow ? 1 : 0) - this.orbitW) * (1 - Math.exp(-dt / O.ease));
    const orbitPull = (p.def.R * O.orbitView) / Math.max(4, CONFIG.camera.distance);
    const target = Math.max(air ? O.pullAir : 1, 1 + (orbitPull - 1) * this.orbitW * this.orbitW);
    this.pull += (target - this.pull) * (1 - Math.exp(-dt / O.ease));
    ctx.cameraRig.setUpFrame?.(OWNER, this.up, s.c, this.pull);
    if (ctx.game.mode === 'car') (ctx.vehicle as { setUp?(v: THREE.Vector3 | null): void }).setUp?.(this.up);
    // T8 hook (ASK-T2-mxrcnaro): every frame, whatever the mode (Become foot / hero lands already on the sphere)
    (ctx.walker as UpTaker)?.setUp?.(this.up, gHere);
    (ctx.hero as UpTaker)?.setUp?.(this.up, gHere);
  }

  /** The orbit ahead: a dashed circle through you in your velocity's plane (shown while orbiting). */
  private orbitLine(p: Planet): void {
    const show = this.orbitW > 0.05 && this.ctx.game.mode === 'car';
    this.line.visible = show;
    if (!show) return;
    const v = this.ctx.vehicle.state.velocity;
    const C = p.centre;
    _u.subVectors(this.ctx.vehicle.state.position, C);
    const r = _u.length();
    if (r < 1) return;
    _u.divideScalar(r);
    _b.copy(v).addScaledVector(_u, -v.dot(_u));
    if (_b.lengthSq() < 1) return;
    _b.normalize();
    const n = this.linePos.length / 3;
    for (let i = 0; i < n; i++) {
      const th = 0.05 + (i / n) * Math.PI * 1.6;
      const c = Math.cos(th), s = Math.sin(th);
      this.linePos[i * 3] = C.x + (_u.x * c + _b.x * s) * r;
      this.linePos[i * 3 + 1] = C.y + (_u.y * c + _b.y * s) * r;
      this.linePos[i * 3 + 2] = C.z + (_u.z * c + _b.z * s) * r;
    }
    const at = this.line.geometry.getAttribute('position') as THREE.BufferAttribute;
    at.needsUpdate = true;
    (this.line.material as THREE.LineBasicMaterial).opacity = 0.85 * this.orbitW;
  }

  uiUpdate(realDt: number): void {
    if (!this.warmed && this.ctx.game.state !== 'boot') {
      this.warmed = true;
      this.warm();
    }
    this.sound.update(realDt, this.active, this.cracker.phase);
  }

  /** Compile the planet / ring / core programs in the background (they appear later behind a warp). */
  private warm(): void {
    try {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
      g.setAttribute('aGlow', new THREE.Float32BufferAttribute([0, 0, 0], 1));
      warmMaterials(this.ctx, [
        { material: planetMaterial(), geometry: g, shadow: true },
        { material: this.rings.mesh.material as THREE.Material, instanced: 'color' },
        { material: this.cracker.core.material as THREE.Material },
      ]);
    } catch (err) {
      reportError('[planetoid] warm-up failed', err);
    }
  }

  json(): Record<string, unknown> {
    const p = this.planet;
    return {
      active: this.active,
      kind: this.kind,
      R: p?.def.R ?? null,
      altitude: p ? Math.round(this.altNow) : null,
      orbiting: this.orbitingNow,
      ringPieces: this.rings.count,
      orbitingBodies: this.grav.orbiting,
      pulled: this.grav.count,
      cracked: this.cracker.cracked,
      phase: this.cracker.phase,
      plates: p?.plates.length ?? 0,
      buildings: p ? p.buildings.filter((b) => b.alive).length : 0,
      moon: !!p?.moon,
      g: PL.g,
      seam: Math.round(PLANET_UNIFORMS.uSeam.value * 100) / 100,
      ret: this.ret ? { ax: Math.round(this.ret.ax), az: Math.round(this.ret.az), as: this.ret.playable } : null,
      ...this.stats,
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    if (this.active) this.deactivate(true);
    this.rings.dispose();
    this.cracker.dispose();
    this.sound.dispose();
    this.line.geometry.dispose();
    (this.line.material as THREE.Material).dispose();
  }
}
