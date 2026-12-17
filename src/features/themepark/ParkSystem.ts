import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { leakWatch } from '../../core/leakWatch';
import { warmMaterials } from '../../core/warm';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { earthHidden } from '../../world/flat';
import type { StructureInstance } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { PARK } from './config';
import { Geo } from './geo';
import { LAYOUT } from './gen';
import { mascotMaterial, parkMaterial } from './materials';
import { Park } from './Park';
import { ParkSound } from './sound';
import type { ParkHost } from './types';

export interface ThemeParkApi {
  readonly parks: ReadonlyMap<string, Park>;
  /** Live parks, nearest first. */
  live(): { park: Park; dist: number }[];
  /** Board the coaster / the wheel of the nearest live park (ride camera). */
  ride(kind: 'coaster' | 'wheel', park?: Park): string;
  /** Leave the ride camera. */
  leaveRide(): boolean;
  /** Follow the rolling wheel with the camera (s). */
  watchWheel(park: Park, seconds?: number): string;
  reset(): number;
  readonly riding: string | null;
  readonly stats: Record<string, number>;
}

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _flip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const _up = new THREE.Vector3(0, 1, 0);

/**
 * S10 · The theme-park feature system (slot postVehicle): live parks built by the S01 structure streamer, the shared
 * warm-up, the ragdoll budget, slow-mo moments, the sound synth, the ride camera (F at the coaster station / the wheel:
 * an on-board camera override, F again to step off; the car waits where you left it) and the runaway-wheel camera.
 */
export class ParkSystem implements FeatureSystem, ParkHost, ThemeParkApi {
  readonly name = 'themepark';
  readonly parks = new Map<string, Park>();
  sound: ParkSound | null = null;
  readonly focus = new THREE.Vector3();
  private rags: number[] = [];
  private ragT = 0;
  private slowT = 0;
  private flat = false;
  private offs: (() => void)[] = [];
  private warm: THREE.Material[] = [];
  private warmObjs: THREE.Object3D[] = [];
  readonly stats = { live: 0, built: 0, derails: 0, rides: 0 };
  /** Ride camera: which ride of which park. */
  private rideOn: { park: Park; kind: 'coaster' | 'wheel' } | null = null;
  private watch: { park: Park; t: number; pos: THREE.Vector3 } | null = null;
  private readonly rideCam: CameraOverride;
  private readonly watchCam: CameraOverride;
  private camPos = new THREE.Vector3();
  private camQuat = new THREE.Quaternion();
  private camInit = false;

  constructor(readonly ctx: GameContext) {
    this.rideCam = {
      owner: 'themepark.ride', blendIn: 0.7, blendOut: 0.7, shake: true, cancellable: false,
      pose: (dt, out) => this.ridePose(dt, out),
      onEnd: () => {
        this.rideOn = null;
      },
    };
    this.watchCam = {
      owner: 'themepark.watch', blendIn: 0.9, blendOut: 0.9, shake: true, cancellable: true,
      pose: (dt, out) => this.watchPose(dt, out),
      pivot: () => (this.watch ? this.watch.park.wheel.hubPos(_v2) : null),
      onEnd: () => {
        if (this.watch) this.watch.park.wheel.watched = false;
        this.watch = null;
      },
      shift: (dx, dz) => {
        this.camPos.x -= dx;
        this.camPos.z -= dz;
        if (this.watch) {
          this.watch.pos.x -= dx;
          this.watch.pos.z -= dz;
        }
      },
    };
  }

  init(): void {
    this.sound = new ParkSound(this.ctx);
    this.warmUp();
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => {
        this.camPos.x -= e.delta.x;
        this.camPos.z -= e.delta.z;
      }),
    );
    const off = this.ctx.damage?.onRestore?.((o) => {
      for (const p of this.parks.values()) {
        if (o?.near && o.near.distanceTo(p.root.position) > (o.radius ?? 0) + 700) continue;
        p.restore();
      }
    });
    if (off) this.offs.push(off);
    // F in a car next to the coaster station / the wheel (chained in front of the other car-F hooks)
    const prev = this.ctx.carInteract;
    this.ctx.carInteract = () => this.interact() || (prev ? prev() : false);
    try {
      this.ctx.ui.addButton({
        id: 'themepark.ride', slot: 'context', label: 'RIDE', icon: '🎢', modes: ['car'], priority: 5, action: 'interact',
        visible: () => !!this.rideOn || !!this.candidate(),
      });
    } catch (err) {
      reportError('[themepark] ride button failed', err);
    }
  }

  /** Programs compile at boot: the parts batch, the static mesh, a mascot, the sign, the tethers. */
  private warmUp(): void {
    const ctx = this.ctx;
    try {
      const mat = parkMaterial();
      const g = new Geo();
      g.color(0xffffff, 1).box(0, 0, 0, 0.5, 0.5, 0.5);
      const geo = g.toGeometry();
      const u = { uPress: { value: 1 }, uCrumple: { value: 0 }, uSeed: { value: 0 } };
      const mm = mascotMaterial(u);
      const tex = new THREE.Texture();
      tex.colorSpace = THREE.SRGBColorSpace;
      const sign = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide, toneMapped: false });
      const line = new THREE.LineBasicMaterial({ color: 0x3b3f4a });
      this.warm.push(mat, mm, sign, line);
      warmMaterials(ctx, [
        { material: mat, shadow: true, geometry: geo },
        { material: mm, shadow: true, geometry: geo },
        { material: sign },
        { material: line, line: true },
      ]);
      const b = new THREE.BatchedMesh(2, geo.getAttribute('position').count + 8, 0, mat);
      const id = b.addInstance(b.addGeometry(geo));
      b.setMatrixAt(id, new THREE.Matrix4().makeTranslation(0, -900, 0));
      b.frustumCulled = false;
      b.castShadow = true;
      b.userData.warmup = true;
      b.userData.owner = 'themepark';
      b.name = 'themepark-warm';
      ctx.engine.scene.add(b);
      this.warmObjs.push(b);
    } catch (err) {
      reportError('[themepark] warm-up failed', err);
    }
  }

  // ─────────────────────────────── S01 builder ───────────────────────────────
  *build(site: StructureSite): Generator<void, StructureInstance | null, void> {
    const old = this.parks.get(site.key);
    if (old) this.drop(old);
    const p = new Park(this, site);
    leakWatch.track(p, 'themepark.park');
    let done = false;
    try {
      this.ctx.engine.scene.add(p.root);
      yield* p.build();
      this.parks.set(site.key, p);
      if (this.flat) p.setHidden(true);
      this.stats.built++;
      done = true;
      return {
        root: p.root,
        aimY: () => p.root.position.y + 20,
        setHidden: (on: boolean) => p.setHidden(on || this.flat),
        dispose: () => this.drop(p),
      };
    } finally {
      if (!done) {
        try {
          p.dispose();
          leakWatch.released(p);
        } catch (err) {
          reportError('[themepark] abandoned build dispose failed', err);
        }
      }
    }
  }

  private drop(p: Park): void {
    if (this.parks.get(p.key) === p) this.parks.delete(p.key);
    if (this.rideOn?.park === p) this.leaveRide();
    if (this.watch?.park === p) this.ctx.cameraRig.setOverride?.(null);
    try {
      p.dispose();
    } catch (err) {
      reportError('[themepark] dispose failed', err);
    }
    leakWatch.released(p);
  }

  // ─────────────────────────────── host ───────────────────────────────
  takeRagdoll(): boolean {
    const cap = this.ctx.quality.level === 'low' ? 24 : 64;
    if (this.rags.length >= cap) this.pruneRags();
    return this.rags.length < cap && !!this.ctx.ragdolls;
  }

  noteRagdoll(id: number): void {
    this.rags.push(id);
  }

  private pruneRags(): void {
    const R = this.ctx.ragdolls;
    if (!R) {
      this.rags.length = 0;
      return;
    }
    let w = 0;
    for (let i = 0; i < this.rags.length; i++) if (R.alive(this.rags[i])) this.rags[w++] = this.rags[i];
    this.rags.length = w;
  }

  moment(text: string, slow: number, at: THREE.Vector3): void {
    const cam = this.ctx.engine.camera.position;
    if (cam.distanceTo(at) > 900) return;
    this.ctx.events.emit('toast', { text, ms: 2400 });
    if (slow > 0 && slow < 1 && this.slowT <= 0) {
      this.ctx.game.holdTimeScale('themepark', slow);
      this.slowT = 1.4;
    }
  }

  // ─────────────────────────────── rides ───────────────────────────────
  live(): { park: Park; dist: number }[] {
    const out: { park: Park; dist: number }[] = [];
    for (const p of this.parks.values()) out.push({ park: p, dist: p.dist });
    return out.sort((a, b) => a.dist - b.dist);
  }

  get riding(): string | null {
    return this.rideOn ? `${this.rideOn.kind} at ${this.rideOn.park.name}` : null;
  }

  /** A ride the player can board right now (car within reach of the station / the wheel). */
  private candidate(): { park: Park; kind: 'coaster' | 'wheel' } | null {
    if (this.ctx.game.mode !== 'car') return null;
    const p = this.ctx.vehicle?.state?.position;
    if (!p) return null;
    for (const park of this.parks.values()) {
      if (!park.physOn || park.hidden) continue;
      if (park.coaster.stationPos(_v).distanceTo(p) < 28 && !park.coaster.derailed) return { park, kind: 'coaster' };
      park.toLocal(LAYOUT.wheel.x, 0, LAYOUT.wheel.z, _v);
      _v.y = p.y;
      if (_v.distanceTo(p) < 34 && park.wheel.phase === 'attached') return { park, kind: 'wheel' };
    }
    return null;
  }

  private interact(): boolean {
    if (this.rideOn) {
      this.leaveRide();
      return true;
    }
    const c = this.candidate();
    if (!c) return false;
    this.ride(c.kind, c.park);
    return true;
  }

  ride(kind: 'coaster' | 'wheel', park?: Park): string {
    const p = park ?? this.live()[0]?.park;
    if (!p) return 'error: no theme park loaded near you (park go)';
    if (kind === 'coaster' && p.coaster.derailed) return `error: the ${p.name} train is off the rails (a fresh one in a moment, or park reset)`;
    if (kind === 'wheel' && p.wheel.phase !== 'attached') return `error: the ${p.name} wheel is not on its stand (park reset)`;
    this.rideOn = { park: p, kind };
    this.camInit = false;
    this.stats.rides++;
    this.ctx.cameraRig.setOverride?.(this.rideCam);
    this.ctx.events.emit('toast', { text: kind === 'coaster' ? `🎢 All aboard the ${p.name} coaster! (F to step off)` : `🎡 Up you go on the ${p.name} wheel (F to step off)`, ms: 2600 });
    return kind === 'coaster' ? `🎢 riding the ${p.name} coaster (front seat; ride off to step off)` : `🎡 riding the ${p.name} ferris wheel (ride off to step off)`;
  }

  leaveRide(): boolean {
    if (!this.rideOn) return false;
    this.rideOn = null;
    if (this.ctx.cameraRig.override === this.rideCam) this.ctx.cameraRig.setOverride?.(null, 0.6);
    return true;
  }

  private ridePose(dt: number, out: CameraOverridePose): boolean {
    const r = this.rideOn;
    if (!r || !this.parks.has(r.park.key)) return false;
    const ok = r.kind === 'coaster' ? r.park.coaster.seatPose(_v, _q) : r.park.wheel.seatPose(_v, _q);
    if (!ok) {
      // derailed / the wheel broke loose: hold the last view for a beat, then hand back
      this.rideOn = null;
      return false;
    }
    _q.multiply(_flip);
    if (!this.camInit) {
      this.camPos.copy(_v);
      this.camQuat.copy(_q);
      this.camInit = true;
    }
    const k = 1 - Math.exp(-dt * (r.kind === 'coaster' ? 18 : 6));
    this.camPos.lerp(_v, Math.min(1, k * 1.5));
    this.camQuat.slerp(_q, k);
    out.pos.copy(this.camPos);
    out.quat.copy(this.camQuat);
    out.fov = r.kind === 'coaster' ? 82 : 62;
    return true;
  }

  watchWheel(park: Park, seconds = 40): string {
    this.watch = { park, t: seconds, pos: new THREE.Vector3() };
    park.wheel.watched = true;
    this.camInit = false;
    this.ctx.cameraRig.setOverride?.(this.watchCam);
    return `🎥 following the ${park.name} wheel for ${seconds} s (C cancels)`;
  }

  private watchPose(dt: number, out: CameraOverridePose): boolean {
    const w = this.watch;
    if (!w || !this.parks.has(w.park.key)) return false;
    w.t -= dt;
    if (w.t <= 0) return false;
    const hub = w.park.wheel.hubPos(_v);
    const d = w.park.wheel.rollDir(_v2);
    // behind and to the side of the roll, a little above the hub; while it still stands: a slow orbit
    const sx = d.z, sz = -d.x;
    const tx = hub.x - d.x * 62 + sx * 38, tz = hub.z - d.z * 62 + sz * 38;
    let ty = hub.y + 16;
    try {
      ty = Math.max(ty, this.ctx.world.groundHeightAt(tx, tz) + 4);
    } catch {
      /* no world */
    }
    if (!this.camInit) {
      this.camPos.set(tx, ty, tz);
      this.camInit = true;
    }
    const k = 1 - Math.exp(-dt * 2.2);
    this.camPos.x += (tx - this.camPos.x) * k;
    this.camPos.y += (ty - this.camPos.y) * k;
    this.camPos.z += (tz - this.camPos.z) * k;
    out.pos.copy(this.camPos);
    _m.lookAt(this.camPos, hub, _up);
    _q2.setFromRotationMatrix(_m);
    out.quat.copy(_q2);
    out.fov = 58;
    return true;
  }

  reset(): number {
    let n = 0;
    for (const p of this.parks.values()) {
      try {
        this.ctx.damage?.restoreAll({ near: p.root.position.clone(), radius: 900 });
      } catch {
        /* D01 off */
      }
      p.restore();
      n++;
    }
    return n;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    this.focus.copy(f);
    const flat = earthHidden(ctx);
    if (flat !== this.flat) {
      this.flat = flat;
      for (const p of this.parks.values()) p.setHidden(flat);
    }
    const rdt = Math.max(1e-3, ctx.engine.realDt);
    if (this.slowT > 0) {
      this.slowT -= rdt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('themepark', null);
    }
    this.ragT -= dt;
    if (this.ragT <= 0) {
      this.ragT = 0.5;
      this.pruneRags();
    }
    let derails = 0;
    for (const p of this.parks.values()) {
      try {
        p.update(dt);
      } catch (err) {
        reportError(`[themepark] ${p.key} update failed`, err);
      }
      derails += p.coaster.derails;
    }
    // the carousel tune plays when you are near one
    for (const p of this.parks.values()) {
      if (p.dist < 260 && !p.hidden && Math.random() < dt * 0.02) this.sound?.calliope(p.toLocal(LAYOUT.carousel.x, 3, LAYOUT.carousel.z, _v), false);
    }
    if (!this.flat) this.sound?.update(rdt);
    this.stats.live = this.parks.size;
    this.stats.derails = derails;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.leaveRide();
    for (const p of Array.from(this.parks.values())) this.drop(p);
    this.ctx.game.holdTimeScale('themepark', null);
    this.sound?.dispose();
    for (const o of this.warmObjs) o.removeFromParent();
    this.warm.length = 0;
  }
}
