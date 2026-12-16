import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups, type SurfaceMaterial } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type Handoff } from '../../game/registry';
import type { Pose } from '../../world/types';
import type { Dest } from '../teleport/places';
import { FLAT, KINDS, type FlatKind } from './config';
import { FLAT_UNIFORMS, FlatGround } from './ground';
import { ICE_DEEP, IceSheet } from './IceSheet';
import { LampColliders } from './lamps';
import { QueryOverride, type FlatAnswers } from './queries';

/** Where you were on Earth (ABSOLUTE), how you moved: `earth` / Back to Earth lands you there exactly (G02 exact). */
interface ReturnPose {
  ax: number;
  az: number;
  /** deg, 0 = north */
  heading: number;
  speed: number;
  /** In the air: metres over the ground; 0 = on the ground. */
  alt: number;
  /** On a deck / roof above the terrain: its height (absolute y). */
  deckY?: number;
  playable: string;
}

/** ctx.features.flatworld (G07). */
export interface FlatApi {
  readonly active: boolean;
  readonly kind: FlatKind | null;
  /** Enter (or switch to) a flat world; returns the report ('error: …' on failure). */
  enter(kind: FlatKind): string;
  /** Back to Earth where you left (G02 warp). */
  leave(): string;
  /**
   * G02: a teleport elsewhere while flat brings Earth back first (called at full cover, before the re-centre). The
   * saved return pose is dropped (you are going somewhere else).
   */
  restoreEarth(): void;
  /** Game's R hook: planes respawn over the centre; false = the normal reset (cars / characters: findRespawn = centre). */
  reset(): boolean;
  /** Ice sheet: crack / break the ice N m ahead of you (video maker). */
  iceStrike(breakIt: boolean, ahead: number): string;
  /** The centre, LOCAL (into `out`). */
  centreLocal(out: THREE.Vector3): THREE.Vector3;
}

declare module '../../game/contracts' {
  interface IWorld {
    /** G07 (T2 hook in World.ts): hide the city, disable its fixed body, stop chunk streaming. */
    setSuspended?(on: boolean): void;
  }
  interface IHighways {
    /** G07 (T2 hook in Highways.ts): hide every mesh, drop chunk bodies, stop streaming / jobs. */
    setSuspended?(on: boolean): void;
  }
}

const OWNER = 'flatworld';

/**
 * G07 · Flat worlds. Pick a kind and the city, terrain and roads give way to an empty endless floor (white studio,
 * mirror salt flat, green grid, ice sheet, night asphalt) where nothing is until you put it there.
 *  - The floor lives at a FIXED remote spot (CONFIG.features.flatworld.centre, 30.7 km south, realistic ring): far
 *    from every city-bound system (props, people, city traffic, city damage, towers), so they need no hook at all.
 *  - Entering / leaving = one G02 warp (src/features/teleport): at full cover, `beforeAnchor` swaps the world (suspend
 *    protocol below), then G02 re-centres the origin on the target and places you there EXACTLY, keeping what you are,
 *    your speed, heading and height (a jet keeps its altitude). Back to Earth = the saved ABSOLUTE pose.
 *  - Suspend protocol: `worldProfile { profile: 'flat' | 'earth', kind, hours, weather, fog }` (env hides the sea and
 *    the island scenery, holds the clock, tints the fog) + `setSuspended(on)` on terrain (W01), world/city (T2 hook)
 *    and highways (T2 hook); airports unload while terrain is suspended (T2 hook); features that stream world stuff
 *    check `ctx.terrain.suspended` (structures, titans, lake city, chain far). Sky traffic density → 0 (CONFIG write,
 *    not saved). Queries answer flat through QueryOverride (instance overrides on world / terrain / highways).
 *  - Physics: ONE fixed cuboid (16 km square, 2 m thick, top at y 0) tagged ground, re-centred on every origin shift.
 */
export class FlatWorld implements FeatureSystem, FlatApi {
  readonly name = OWNER;
  active = false;
  kind: FlatKind | null = null;
  private ground: FlatGround | null = null;
  private q = new QueryOverride();
  private ice: IceSheet;
  private lamps: LampColliders;
  private body: RAPIER.RigidBody | null = null;
  private colliders: RAPIER.Collider[] = [];
  private ret: ReturnPose | null = null;
  private earthHour: number | undefined;
  private skyDensity: number | null = null;
  private pending: FlatKind | null = null;
  private h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private ripI = 0;
  private time = 0;
  private offs: (() => void)[] = [];
  private tmp = new THREE.Vector3();
  /** Enter / leave counts (agent state) and the last report. */
  stats = { enters: 0, leaves: 0, swaps: 0, last: '' };

  private readonly answers: FlatAnswers = {
    height: (x, z) => this.ice.heightAt(x, z),
    // in an ice hole your wheels are on a floating plate (the water system handles the swim)
    surface: (x, z) => (this.ice.waterAt(x, z) !== null ? 'snow' : this.surfaceNow()),
    water: (x, z) => this.ice.waterAt(x, z),
    grip: () => (this.kind === 'ice' ? 0.5 : 1),
    respawn: (yaw) => this.respawnPose(yaw),
    highway: () => this.kind === 'night',
  };

  constructor(private ctx: GameContext) {
    this.ice = new IceSheet(ctx, this);
    this.lamps = new LampColliders(ctx);
  }

  init(): void {
    const { ctx } = this;
    this.offs.push(
      ctx.events.on('originShift', () => {
        // the floor is uniform: re-centring it under the new local origin (= near you) is invisible (ice holes are
        // re-cut at their absolute spots)
        if (!this.body) return;
        this.body.setTranslation({ x: 0, y: -1, z: 0 }, true);
        if (this.ice.hasHoles) this.rebuildFloor();
      }),
      ctx.events.on('explosion', (e) => this.onBlast(e.position, e.radius)),
      ctx.events.on('planeExplosion', (e) => this.onBlast(e.position, e.radius)),
      ctx.events.on('impact', (e) => {
        if (this.active && this.kind === 'ice' && e.force > 0) this.ice.onImpact(e.position, e.force);
      }),
      // heavy things break through: a plane hitting the ice cracks it, its next impact (or a blast) breaks it open
      ctx.events.on('planeImpact', (e) => {
        if (this.active && this.kind === 'ice') this.ice.onImpact(e.position, FLAT.ice.crackImpulse * 2);
      }),
      ctx.events.on('stateChanged', ({ to }) => {
        // the title / main menu showcase is Earth's: leave quietly (no warp there)
        if (this.active && (to === 'title' || to === 'menu')) {
          this.deactivate();
          this.ret = null;
        }
      }),
    );
  }

  // ─────────────────────────────── API ───────────────────────────────
  centreLocal(out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(FLAT.centre.ax - o.x, 0, FLAT.centre.az - o.z);
  }

  enter(kind: FlatKind): string {
    const { ctx } = this;
    const K = KINDS[kind];
    if (!K) return 'error: flat studio | salt | grid | ice | night';
    if (this.active) {
      if (kind === this.kind) return `already in the ${K.name.toLowerCase()} ("earth" goes back)`;
      this.swapKind(kind);
      return `${K.icon} ${K.name}: ${K.blurb}`;
    }
    const st = ctx.game.state;
    if (st === 'garage' || st === 'boot') return 'error: leave the garage first';
    const tp = ctx.features.teleport;
    if (tp?.busy) return 'error: a teleport is already running';
    // where you are on Earth, how you move (bookmark rules: air = off the ground by 1.5 m; a deck = 2.5 m over it)
    const r = this.captureReturn();
    const air = r.alt > 0;
    const dest: Dest = {
      id: `flat-${kind}`,
      name: K.name,
      icon: K.icon,
      ax: FLAT.centre.ax,
      az: FLAT.centre.az,
      blurb: `flat world · ${K.blurb}`,
    };
    this.pending = kind;
    if (!tp) return this.fallbackGo(kind, r);
    const rep = tp.go(dest, {
      exact: true,
      heading: r.heading,
      speed: r.speed,
      alt: air ? r.alt : 'ground',
      keepFlat: true,
      coverText: `Flat world · ${K.blurb}`,
      beforeAnchor: () => {
        this.ret = r;
        this.activate(kind);
      },
    });
    if (rep.startsWith('error')) {
      this.pending = null;
      return rep;
    }
    this.stats.enters++;
    return `${K.icon} entering the ${K.name.toLowerCase()}: ${K.blurb} ("earth" goes back)`;
  }

  leave(): string {
    const { ctx } = this;
    if (!this.active) return 'already on Earth';
    const r = this.ret;
    const tp = ctx.features.teleport;
    if (tp?.busy) return 'error: a teleport is already running';
    if (!r) {
      // no saved pose (loaded from a bookmark): back to the city
      if (tp) {
        const d = tp.resolve('city');
        if (d) tp.go(d, { beforeAnchor: () => this.deactivate() });
        else this.deactivate();
      } else this.deactivate();
      this.stats.leaves++;
      return '🌍 back to Earth (the city)';
    }
    const dest: Dest = { id: 'earth', name: 'Back to Earth', icon: '🌍', ax: r.ax, az: r.az, blurb: 'where you left' };
    if (!tp) {
      this.deactivate();
      this.ret = null;
      return 'back to Earth (no teleport feature: you stay where you are)';
    }
    const rep = tp.go(dest, {
      exact: true,
      heading: r.heading,
      speed: r.speed,
      alt: r.alt > 0 ? r.alt : 'ground',
      y: r.alt > 0 ? undefined : r.deckY,
      coverText: 'Earth · right where you left',
      beforeAnchor: () => {
        this.deactivate();
        this.ret = null;
      },
    });
    if (rep.startsWith('error')) return rep;
    this.stats.leaves++;
    return '🌍 back to Earth, right where you left';
  }

  /** `flat crack|break [ahead N]`: the ice at a point N m in front of you (default 30). */
  iceStrike(breakIt: boolean, ahead: number): string {
    if (!this.active || this.kind !== 'ice') return 'error: only on the ice sheet (flat ice first)';
    const hh = this.ctx.control.handoff(this.h);
    const p = this.tmp.set(hh.position.x + Math.sin(hh.yaw) * ahead, 0, hh.position.z + Math.cos(hh.yaw) * ahead);
    return this.ice.strike(p, breakIt);
  }

  restoreEarth(): void {
    if (!this.active) return;
    this.deactivate();
    this.ret = null;
  }

  reset(): boolean {
    const { ctx } = this;
    if (!this.active || ctx.game.mode !== 'plane') return false;
    const c = this.centreLocal(this.tmp);
    const hh = ctx.control.handoff(this.h);
    const yaw = hh.yaw;
    const back = FLAT.planeResetBack;
    const h = this.h;
    h.position.set(c.x - Math.sin(yaw) * back, FLAT.planeResetAgl, c.z - Math.cos(yaw) * back);
    h.agl = FLAT.planeResetAgl;
    h.grounded = false;
    h.yaw = yaw;
    h.pitch = 0;
    const def = registry.playable(ctx.control.active.id);
    const v = Math.max(def?.cruise ?? 110, 60);
    h.velocity.set(Math.sin(yaw) * v, 0, Math.cos(yaw) * v);
    ctx.ui.fade(() => {
      try {
        ctx.fx.clearAll();
        ctx.control.place(h);
        ctx.cameraRig.snap();
      } catch (err) {
        reportError('[flatworld] plane reset failed', err);
      }
    });
    return true;
  }

  // ─────────────────────────────── the swap ───────────────────────────────
  private captureReturn(): ReturnPose {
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

  /** At full cover: the world becomes the flat floor (kind). Idempotent; a second call only swaps the kind. */
  private activate(kind: FlatKind): void {
    const { ctx } = this;
    this.pending = null;
    if (!this.ground) {
      this.ground = new FlatGround(ctx);
    }
    this.kind = kind;
    this.ground.setKind(kind);
    const entering = !this.active;
    if (entering) {
      this.active = true;
      this.earthHour = ctx.env.clockHours;
      const tr = CONFIG.missiles?.traffic as { density?: number } | undefined;
      if (tr && typeof tr.density === 'number') {
        this.skyDensity = tr.density;
        tr.density = 0; // a CONFIG write, not the saved setting: the sky refills when you leave (or reload)
      }
      this.q.install(ctx, this.answers);
      this.suspend(true);
      this.ice.reset();
      this.makeFloor();
    }
    this.retagFloor();
    this.ground.setVisible(true);
    if (entering) this.ground.warmOthers(this.ice.prepare());
    this.profile(entering ? 'enter' : 'kind');
  }

  /** Earth comes back (at full cover). */
  private deactivate(): void {
    const { ctx } = this;
    this.pending = null;
    if (!this.active) return;
    this.active = false;
    this.q.restore();
    this.removeFloor();
    this.lamps.clear();
    this.ice.reset();
    this.ground?.setVisible(false);
    this.suspend(false);
    const tr = CONFIG.missiles?.traffic as { density?: number } | undefined;
    if (tr && this.skyDensity !== null) tr.density = this.skyDensity;
    this.skyDensity = null;
    ctx.events.emit('worldProfile', { profile: 'earth', hours: this.earthHour, change: 'leave' });
    this.kind = null;
  }

  private suspend(on: boolean): void {
    const { ctx } = this;
    for (const [what, fn] of [
      ['terrain', () => ctx.terrain?.setSuspended?.(on)],
      ['world', () => ctx.world.setSuspended?.(on)],
      ['highways', () => ctx.highways?.setSuspended?.(on)],
    ] as const) {
      try {
        fn();
      } catch (err) {
        reportError(`[flatworld] ${what} ${on ? 'suspend' : 'resume'} failed`, err);
      }
    }
  }

  private profile(change: 'enter' | 'kind'): void {
    const K = KINDS[this.kind ?? 'studio'];
    this.ctx.events.emit('worldProfile', { profile: 'flat', kind: K.id, hours: K.hours, weather: K.weather, fog: K.fog ?? undefined, change });
  }

  /** Already flat: another kind behind a white flash (materials swap, no warp). */
  private swapKind(kind: FlatKind): void {
    const { ctx } = this;
    this.stats.swaps++;
    ctx.ui.fade(() => {
      if (!this.active) return;
      this.kind = kind;
      this.ground?.setKind(kind);
      this.ground?.setVisible(true);
      this.ice.reset();
      this.rebuildFloor(); // ice holes close, the new surface tag
      this.profile('kind');
    });
  }

  /** No G02 (?no=teleport): a plain fade, the origin re-centred, you placed at the centre. */
  private fallbackGo(kind: FlatKind, r: ReturnPose): string {
    const { ctx } = this;
    ctx.ui.fade(() => {
      this.ret = r;
      this.activate(kind);
      const c = this.centreLocal(this.tmp);
      const step = CONFIG.world.originShiftStep || 128;
      const sx = Math.round(c.x / step) * step;
      const sz = Math.round(c.z / step) * step;
      if (sx || sz) ctx.origin.shift(sx, sz);
      const h = ctx.control.handoff(this.h);
      this.centreLocal(h.position);
      h.position.y = Math.max(0, r.alt);
      h.agl = r.alt;
      h.grounded = r.alt <= 0;
      ctx.control.place(h);
      ctx.cameraRig.snap();
    });
    this.stats.enters++;
    return `${KINDS[kind].icon} entering the ${KINDS[kind].name.toLowerCase()}`;
  }

  // ─────────────────────────────── floor collider ───────────────────────────────
  private surfaceNow(): SurfaceMaterial {
    return KINDS[this.kind ?? 'studio'].surface;
  }

  private makeFloor(): void {
    const { ctx } = this;
    if (this.body) return;
    const c = this.centreLocal(this.tmp);
    this.body = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(c.x, -1, c.z));
    this.rebuildFloor();
  }

  /**
   * The floor's colliders: one cuboid (16 km square, top at y 0), or, with ice holes, the ice around them (x-slab
   * rectangles) + the sea floor 40 m down. The body sits at local (0, −1, 0) after every origin shift.
   */
  rebuildFloor(): void {
    const { ctx } = this;
    const body = this.body;
    if (!body) return;
    const world = ctx.physics.world;
    for (const c of this.colliders) world.removeCollider(c, false);
    this.colliders.length = 0;
    const half = FLAT.floorHalf;
    const t = body.translation();
    const rects = this.ice.floorRects(half, t.x, t.z);
    const add = (cx: number, cy: number, cz: number, hx: number, hz: number) => {
      const desc = RAPIER.ColliderDesc.cuboid(hx, 1, hz).setTranslation(cx, cy, cz).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.9);
      this.colliders.push(world.createCollider(desc, body));
    };
    if (!rects.length) add(0, 0, 0, half, half);
    else {
      for (const r of rects) add(r[0], 0, r[1], r[2], r[3]);
      add(0, ICE_DEEP, 0, half, half);
    }
    this.retagFloor();
  }

  private retagFloor(): void {
    const mat = this.surfaceNow();
    for (const c of this.colliders) this.ctx.physics.tag(c, { kind: 'ground', material: mat });
  }

  private removeFloor(): void {
    if (!this.body) return;
    this.ctx.physics.removeBody(this.body);
    this.body = null;
    this.colliders.length = 0;
  }

  private respawnPose(yaw: number): Pose {
    const c = this.centreLocal(this.tmp);
    return { position: { x: c.x, y: 0, z: c.z }, yaw };
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  private onBlast(pos: THREE.Vector3, radius: number): void {
    if (!this.active || !this.kind) return;
    if (this.kind === 'grid') {
      // a neon ring rolls out across the floor from every blast
      const o = this.ctx.origin.offset;
      const r = FLAT_UNIFORMS.uRip.value[this.ripI++ % 4];
      r.set(pos.x + o.x - FLAT.centre.ax, pos.z + o.z - FLAT.centre.az, this.time, Math.min(2.5, 0.5 + radius / 25));
    } else if (this.kind === 'ice') this.ice.onBlast(pos, radius);
  }

  fixedUpdate(dt: number): void {
    if (this.active) this.ice.fixedUpdate(dt);
  }

  update(dt: number): void {
    if (this.ground) this.ice.update(dt);
  }

  uiUpdate(realDt: number): void {
    if (!this.ground) return;
    this.time += realDt;
    if (!this.active) return;
    const o = this.ctx.origin.offset;
    const U = FLAT_UNIFORMS;
    U.uFlatOff.value.set(o.x - FLAT.centre.ax, o.z - FLAT.centre.az);
    U.uFlatTime.value = this.time;
    U.uRipK.value.set(FLAT.rippleSpeed, FLAT.rippleLife);
    this.ground.update(U.uFlatOff.value);
    const ctx = this.ctx;
    const focus = ctx.game.mode === 'car' && ctx.vehicle.active ? ctx.vehicle.state.position : ctx.engine.camera.position;
    this.lamps.update(this.kind === 'night', focus, U.uFlatOff.value);
  }

  /** Where the camera / you are, for the agent state. */
  json(): Record<string, unknown> {
    const r = this.ret;
    return {
      active: this.active,
      kind: this.kind,
      pending: this.pending,
      centre: { ax: FLAT.centre.ax, az: FLAT.centre.az },
      ret: r ? { ax: Math.round(r.ax), az: Math.round(r.az), heading: Math.round(r.heading), speed: Math.round(r.speed), alt: r.alt, as: r.playable } : null,
      floor: !!this.body,
      ice: this.ice.json(),
      ...this.stats,
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    if (this.active) this.deactivate();
    this.lamps.clear();
    this.ice.dispose();
    this.ground?.dispose();
    this.ground = null;
  }
}
